//! The Web API, answered from Spotify's own APIs, for a native sign-in.
//!
//! A native sign-in's token belongs to Spotify's desktop client id. That id is
//! shared by every librespot install, so api.spotify.com rate-limits it for
//! good (HTTP 429 on every call, Retry-After 30s and climbing, measured). Sonora
//! never calls the Web API for the same reason. Musique's library, pages and
//! search are written against Web API JSON, so while the app holds a native
//! token, `spotify::spotify_get` and friends hand their URL here instead, and
//! this module answers from spclient (collection, playlist4, extended metadata,
//! searchview, user-profile-view) in the Web API's shape. Callers can't tell.
//!
//! What has no first-party equivalent (top items, recently played, new
//! releases) answers with an empty page; what isn't covered yet (playlist
//! edits, the remote-player endpoints, podcasts) fails with a clear message.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::Method;
use serde_json::{json, Value};

use super::audio::base62;
use super::proto::{Fields, Msg};
use super::spclient;
use crate::errors::AppError;

/// Whether the app's tokens are a native sign-in's (set at startup and sign-in).
static ACTIVE: AtomicBool = AtomicBool::new(false);
/// The account's canonical username, once known.
static USERNAME: Mutex<Option<String>> = Mutex::new(None);

pub fn set_active(active: bool) {
    ACTIVE.store(active, Ordering::Relaxed);
    if !active {
        *USERNAME.lock().unwrap() = None;
        clear_caches();
    }
}

/// Whether Web API calls should be answered here.
pub fn active() -> bool {
    ACTIVE.load(Ordering::Relaxed)
}

pub fn set_username(name: &str) {
    if !name.trim().is_empty() {
        *USERNAME.lock().unwrap() = Some(name.trim().to_string());
    }
}

const TRACK_V4: u64 = 10;
const ALBUM_V4: u64 = 9;
const ARTIST_V4: u64 = 8;
const EPISODE_V4: u64 = 12;
const COLLECTION_TYPE: &str = "application/vnd.collection-v2.spotify.proto";
const API: &str = "https://api.spotify.com/v1";
/// How long a library listing is reused across the pages of one sync.
const LIST_TTL: Duration = Duration::from_secs(45);

// ─── caches ──────────────────────────────────────────────────────────────────

/// (extension kind, uri) -> payload. Catalogue data barely changes; paging
/// through a library would otherwise fetch the same entities over and over.
static METADATA: Mutex<Option<HashMap<(u64, String), Vec<u8>>>> = Mutex::new(None);
const METADATA_CAP: usize = 20_000;
/// set name -> (fetched at, items newest first)
static COLLECTIONS: Mutex<Option<HashMap<String, (Instant, Vec<(String, i64)>)>>> = Mutex::new(None);
static ROOTLIST: Mutex<Option<(Instant, Vec<Value>)>> = Mutex::new(None);

fn clear_caches() {
    *COLLECTIONS.lock().unwrap() = None;
    *ROOTLIST.lock().unwrap() = None;
}

// ─── small helpers ───────────────────────────────────────────────────────────

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn image_url(file_id: &[u8]) -> String {
    format!("https://i.scdn.co/image/{}", hex(file_id))
}

fn id_of(gid_bytes: Option<&[u8]>) -> Option<String> {
    let g = <[u8; 16]>::try_from(gid_bytes?).ok()?;
    Some(base62(&g))
}

fn uri_id(uri: &str) -> &str {
    uri.rsplit(':').next().unwrap_or(uri)
}

/// Seconds since the epoch -> RFC 3339 UTC, the Web API's timestamp format.
fn iso(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn query(url: &url::Url, key: &str) -> Option<String> {
    url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}

fn query_num(url: &url::Url, key: &str, default: usize) -> usize {
    query(url, key).and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// `ids=a,b` from the query, or `{"ids": [...]}` from a body.
fn ids(url: &url::Url, body: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = query(url, "ids")
        .map(|v| v.split(',').map(|s| uri_id(s.trim()).to_string()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    if out.is_empty() {
        if let Some(list) = body.and_then(|b| b["ids"].as_array()) {
            out = list.iter().filter_map(|v| v.as_str()).map(|s| uri_id(s).to_string()).collect();
        }
    }
    out
}

fn page(items: Vec<Value>, total: usize, offset: usize, limit: usize, next_base: &str) -> Value {
    let next = (offset + items.len() < total && !items.is_empty())
        .then(|| format!("{next_base}offset={}&limit={limit}", offset + items.len()));
    json!({ "items": items, "total": total, "offset": offset, "limit": limit, "next": next })
}

fn unsupported(path: &str) -> AppError {
    AppError::Network(format!("{path} isn't available with the native Spotify engine yet"))
}

// ─── who is signed in ────────────────────────────────────────────────────────

/// The canonical username for `token`: cached, else from the access point's
/// welcome (which names the account a token belongs to).
pub async fn username(token: &str) -> Result<String, AppError> {
    if let Some(name) = USERNAME.lock().unwrap().clone() {
        return Ok(name);
    }
    let endpoints = spclient::endpoints().await?;
    let device = hex(&rand::random::<[u8; 20]>());
    let (_, name) = super::ap::open_session(&endpoints.accesspoint, token, &device)
        .await
        .map_err(|e| AppError::Auth(e.to_string()))?;
    if name.is_empty() {
        return Err(AppError::Auth("Spotify didn't say whose sign-in this is".into()));
    }
    set_username(&name);
    Ok(name)
}

/// `GET /me` for a token just granted: whose it is is asked afresh, never
/// taken from a previous account's cache.
pub async fn profile_signing_in(token: &str) -> Result<Value, AppError> {
    *USERNAME.lock().unwrap() = None;
    me(token).await
}

/// `GET /me`, from user-profile-view and the account's product state.
pub async fn me(token: &str) -> Result<Value, AppError> {
    let user = username(token).await?;
    let profile_path = format!(
        "/user-profile-view/v3/profile/{}?playlist_limit=0&artist_limit=0&episode_limit=0",
        urlencode(&user)
    );
    let (profile, product) = tokio::join!(
        spclient::fetch(token, Method::GET, &profile_path, &[("Accept", "application/json")], None),
        spclient::fetch(token, Method::GET, "/melody/v1/product_state", &[("Accept", "application/json")], None),
    );
    let profile: Value = profile.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let product: Value = product.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
    let images: Vec<Value> = profile["image_url"]
        .as_str()
        .filter(|u| !u.is_empty())
        .map(|u| vec![json!({ "url": u })])
        .unwrap_or_default();
    let explicit_filter = product["filter-explicit-content"].as_str() == Some("1");
    Ok(json!({
        "id": user,
        "display_name": profile["name"].as_str().unwrap_or(&user),
        "email": Value::Null,
        "country": product["country"].as_str(),
        "product": product["product"].as_str().or(product["type"].as_str()),
        "images": images,
        "followers": { "total": profile["followers_count"].as_i64().unwrap_or(0) },
        "external_urls": { "spotify": format!("https://open.spotify.com/user/{user}") },
        "explicit_content": { "filter_enabled": explicit_filter, "filter_locked": false },
    }))
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

// ─── catalogue metadata ──────────────────────────────────────────────────────

/// Extension payloads for `uris`, from cache where possible.
async fn extended(token: &str, uris: &[String], kind: u64) -> Result<HashMap<String, Vec<u8>>, AppError> {
    let mut found = HashMap::new();
    let mut missing = Vec::new();
    {
        let cache = METADATA.lock().unwrap();
        for uri in uris {
            match cache.as_ref().and_then(|c| c.get(&(kind, uri.clone()))) {
                Some(bytes) => {
                    found.insert(uri.clone(), bytes.clone());
                }
                None if !missing.contains(uri) => missing.push(uri.clone()),
                None => {}
            }
        }
    }
    let requests = missing.chunks(400).map(|chunk| {
        let mut request = Msg::new();
        for uri in chunk {
            request = request.msg(2, Msg::new().string(1, uri).msg(2, Msg::new().varint(1, kind)));
        }
        let body = request.into_vec();
        async move {
            spclient::fetch(
                token,
                Method::POST,
                "/extended-metadata/v0/extended-metadata",
                &[("Content-Type", "application/x-protobuf"), ("Accept", "application/x-protobuf")],
                Some(body),
            )
            .await
        }
    });
    for response in futures_util::future::join_all(requests).await {
        let body = response?;
        let Some(f) = Fields::parse(&body) else { continue };
        let mut cache = METADATA.lock().unwrap();
        let cache = cache.get_or_insert_with(HashMap::new);
        if cache.len() > METADATA_CAP {
            cache.clear();
        }
        for group in f.all_bytes(2).into_iter().filter_map(Fields::parse) {
            if group.varint(2) != Some(kind) {
                continue;
            }
            for entry in group.all_bytes(3).into_iter().filter_map(Fields::parse) {
                let (Some(uri), Some(value)) = (entry.string(2), entry.msg(3).and_then(|a| a.bytes(2))) else {
                    continue;
                };
                cache.insert((kind, uri.to_string()), value.to_vec());
                found.insert(uri.to_string(), value.to_vec());
            }
        }
    }
    Ok(found)
}

/// Images of a cover/portrait group, largest first, as Web API image objects.
fn images(f: &Fields, single: u32, group: u32) -> Vec<Value> {
    fn one(img: Fields) -> Option<(u64, Value)> {
        let file = img.bytes(1)?;
        let width = img.sint32(3).unwrap_or(0);
        let height = img.sint32(4).unwrap_or(0);
        // DEFAULT=0 SMALL=1 LARGE=2 XLARGE=3, ranked largest first
        let rank = match img.varint(2).unwrap_or(0) {
            3 => 4,
            2 => 3,
            0 => 2,
            _ => 1,
        };
        let mut v = json!({ "url": image_url(file) });
        if width > 0 {
            v["width"] = json!(width);
            v["height"] = json!(height);
        }
        Some((rank, v))
    }
    let mut raw: Vec<(u64, Value)> = f
        .msg(group)
        .map(|g| g.all_bytes(1).into_iter().filter_map(Fields::parse).filter_map(one).collect())
        .unwrap_or_default();
    if raw.is_empty() {
        raw = f.all_bytes(single).into_iter().filter_map(Fields::parse).filter_map(one).collect();
    }
    raw.sort_by(|a, b| b.0.cmp(&a.0));
    raw.into_iter().map(|(_, v)| v).collect()
}

fn artist_simple(f: &Fields) -> Option<Value> {
    let id = id_of(f.bytes(1))?;
    Some(json!({
        "id": id,
        "name": f.string(2).unwrap_or_default(),
        "uri": format!("spotify:artist:{id}"),
        "type": "artist",
    }))
}

fn album_type(kind: Option<u64>) -> &'static str {
    match kind {
        Some(2) => "single",
        Some(3) => "compilation",
        Some(4) => "ep",
        _ => "album",
    }
}

fn release_date(f: &Fields) -> Option<String> {
    let date = f.msg(6)?;
    let year = date.sint32(1)?;
    Some(match (date.sint32(2), date.sint32(3)) {
        (Some(m), Some(d)) if m > 0 && d > 0 => format!("{year:04}-{m:02}-{d:02}"),
        (Some(m), _) if m > 0 => format!("{year:04}-{m:02}"),
        _ => format!("{year:04}"),
    })
}

/// An `Album` message as a Web API simplified album.
fn album_simple(f: &Fields) -> Option<Value> {
    let id = id_of(f.bytes(1))?;
    let artists: Vec<Value> = f.all_bytes(3).into_iter().filter_map(Fields::parse).filter_map(|a| artist_simple(&a)).collect();
    Some(json!({
        "id": id,
        "name": f.string(2).unwrap_or_default(),
        "uri": format!("spotify:album:{id}"),
        "type": "album",
        "album_type": album_type(f.varint(4)),
        "images": images(f, 9, 17),
        "release_date": release_date(f),
        "artists": artists,
        "label": f.string(5),
        "popularity": f.sint32(7),
    }))
}

/// A `Track` message as a Web API track.
fn track(f: &Fields) -> Option<Value> {
    let id = id_of(f.bytes(1))?;
    let artists: Vec<Value> = f.all_bytes(4).into_iter().filter_map(Fields::parse).filter_map(|a| artist_simple(&a)).collect();
    let isrc = f
        .all_bytes(10)
        .into_iter()
        .filter_map(Fields::parse)
        .find(|x| x.string(1).is_some_and(|t| t.eq_ignore_ascii_case("isrc")))
        .and_then(|x| x.string(2).map(str::to_string));
    Some(json!({
        "id": id,
        "name": f.string(2).unwrap_or_default(),
        "uri": format!("spotify:track:{id}"),
        "type": "track",
        "duration_ms": f.sint32(7).unwrap_or(0).max(0),
        "explicit": f.varint(9).unwrap_or(0) != 0,
        "popularity": f.sint32(8),
        "track_number": f.sint32(5),
        "disc_number": f.sint32(6),
        "artists": artists,
        "album": f.msg(3).and_then(|a| album_simple(&a)),
        "external_ids": { "isrc": isrc },
        "is_local": false,
        "is_playable": true,
        "preview_url": Value::Null,
    }))
}

fn artist_full(f: &Fields) -> Option<Value> {
    let id = id_of(f.bytes(1))?;
    let genres: Vec<&str> = f.all_bytes(9).into_iter().filter_map(|b| std::str::from_utf8(b).ok()).collect();
    Some(json!({
        "id": id,
        "name": f.string(2).unwrap_or_default(),
        "uri": format!("spotify:artist:{id}"),
        "type": "artist",
        "images": images(f, 11, 17),
        "genres": genres,
        "popularity": f.sint32(3),
        "followers": { "total": Value::Null },
    }))
}

/// Full Web API tracks for track ids, in order (unknown ones dropped).
async fn tracks(token: &str, track_ids: &[String]) -> Result<Vec<Value>, AppError> {
    let uris: Vec<String> = track_ids.iter().map(|id| format!("spotify:track:{}", uri_id(id))).collect();
    let found = extended(token, &uris, TRACK_V4).await?;
    Ok(uris
        .iter()
        .filter_map(|u| found.get(u).and_then(|b| Fields::parse(b)).and_then(|f| track(&f)))
        .collect())
}

/// An `Episode` message (gid 1, name 2, duration 7, description 64,
/// publish_time 66, cover 68, explicit 70, show 71: gid 1, name 2,
/// publisher 66, cover 69) as a Web API episode. What the feed fallback and
/// the episode page read.
fn episode(f: &Fields) -> Option<Value> {
    let id = id_of(f.bytes(1))?;
    let release_date = f.msg(66).and_then(|d| {
        let (y, m, day) = (d.sint32(1)?, d.sint32(2).unwrap_or(0), d.sint32(3).unwrap_or(0));
        Some(if m > 0 && day > 0 { format!("{y:04}-{m:02}-{day:02}") } else { format!("{y:04}") })
    });
    let show = f.msg(71).and_then(|sh| {
        let show_id = id_of(sh.bytes(1))?;
        Some(json!({
            "id": show_id,
            "name": sh.string(2).unwrap_or_default(),
            "publisher": sh.string(66).unwrap_or_default(),
            "images": images(&sh, 0, 69),
            "uri": format!("spotify:show:{show_id}"),
            "type": "show",
        }))
    });
    Some(json!({
        "id": id,
        "name": f.string(2).unwrap_or_default(),
        "uri": format!("spotify:episode:{id}"),
        "type": "episode",
        "description": f.string(64),
        "release_date": release_date,
        "duration_ms": f.sint32(7).unwrap_or(0).max(0),
        "explicit": f.varint(70) == Some(1),
        "images": images(f, 0, 68),
        "show": show,
    }))
}

async fn albums_simple(token: &str, album_ids: &[String]) -> Result<Vec<Value>, AppError> {
    let uris: Vec<String> = album_ids.iter().map(|id| format!("spotify:album:{}", uri_id(id))).collect();
    let found = extended(token, &uris, ALBUM_V4).await?;
    Ok(uris
        .iter()
        .filter_map(|u| found.get(u).and_then(|b| Fields::parse(b)).and_then(|f| album_simple(&f)))
        .collect())
}

async fn artists_full(token: &str, artist_ids: &[String]) -> Result<Vec<Value>, AppError> {
    let uris: Vec<String> = artist_ids.iter().map(|id| format!("spotify:artist:{}", uri_id(id))).collect();
    let found = extended(token, &uris, ARTIST_V4).await?;
    Ok(uris
        .iter()
        .filter_map(|u| found.get(u).and_then(|b| Fields::parse(b)).and_then(|f| artist_full(&f)))
        .collect())
}

/// A full album with its tracks (`GET /albums/{id}`).
async fn album_full(token: &str, id: &str) -> Result<Value, AppError> {
    let uri = format!("spotify:album:{id}");
    let found = extended(token, std::slice::from_ref(&uri), ALBUM_V4).await?;
    let bytes = found.get(&uri).ok_or_else(|| AppError::NotFound(format!("album {id}")))?;
    let f = Fields::parse(bytes).ok_or_else(|| AppError::Network("unreadable album".into()))?;
    let mut album = album_simple(&f).ok_or_else(|| AppError::NotFound(format!("album {id}")))?;
    let mut order: Vec<(i32, String)> = Vec::new();
    for disc in f.all_bytes(11).into_iter().filter_map(Fields::parse) {
        let number = disc.sint32(1).unwrap_or(1);
        for t in disc.all_bytes(3).into_iter().filter_map(Fields::parse) {
            if let Some(tid) = id_of(t.bytes(1)) {
                order.push((number, tid));
            }
        }
    }
    let ids: Vec<String> = order.iter().map(|(_, t)| t.clone()).collect();
    let mut items = tracks(token, &ids).await?;
    for item in &mut items {
        // album pages carry simplified tracks: no album inside
        if let Some(o) = item.as_object_mut() {
            o.remove("album");
        }
    }
    let total = items.len();
    album["total_tracks"] = json!(total);
    album["tracks"] = json!({ "items": items, "total": total, "next": Value::Null });
    album["genres"] = json!([]);
    Ok(album)
}

// ─── the library ─────────────────────────────────────────────────────────────

/// Every item of a collection set ("collection": tracks and albums, "artist":
/// followed artists), newest first, reused for a moment across pages.
async fn collection(token: &str, set: &str, fresh: bool) -> Result<Vec<(String, i64)>, AppError> {
    if !fresh {
        if let Some((at, items)) = COLLECTIONS.lock().unwrap().as_ref().and_then(|c| c.get(set)) {
            if at.elapsed() < LIST_TTL {
                return Ok(items.clone());
            }
        }
    }
    let user = username(token).await?;
    let mut items: Vec<(String, i64)> = Vec::new();
    let mut next = String::new();
    for _ in 0..200 {
        let mut request = Msg::new().string(1, &user).string(2, set);
        if !next.is_empty() {
            request = request.string(3, &next);
        }
        request = request.varint(4, 2000);
        let body = spclient::fetch(
            token,
            Method::POST,
            "/collection/v2/paging",
            &[("Content-Type", COLLECTION_TYPE), ("Accept", COLLECTION_TYPE)],
            Some(request.into_vec()),
        )
        .await?;
        let f = Fields::parse(&body).ok_or_else(|| AppError::Network("unreadable collection page".into()))?;
        for item in f.all_bytes(1).into_iter().filter_map(Fields::parse) {
            if item.varint(3).unwrap_or(0) != 0 {
                continue;
            }
            if let Some(uri) = item.string(1) {
                items.push((uri.to_string(), item.varint(2).unwrap_or(0) as i64));
            }
        }
        next = f.string(2).unwrap_or_default().to_string();
        if next.is_empty() {
            break;
        }
    }
    items.sort_by(|a, b| b.1.cmp(&a.1));
    COLLECTIONS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(set.to_string(), (Instant::now(), items.clone()));
    Ok(items)
}

async fn collection_write(token: &str, set: &str, uris: &[String], saved: bool) -> Result<(), AppError> {
    let user = username(token).await?;
    let mut request = Msg::new().string(1, &user).string(2, set);
    for uri in uris {
        let mut item = Msg::new().string(1, uri);
        if saved {
            item = item.varint(2, now_secs() as u64);
        } else {
            item = item.varint(3, 1);
        }
        request = request.msg(3, item);
    }
    let update_id = hex(&rand::random::<[u8; 16]>());
    request = request.string(4, &update_id);
    spclient::fetch(
        token,
        Method::POST,
        "/collection/v2/write",
        &[("Content-Type", COLLECTION_TYPE), ("Accept", COLLECTION_TYPE)],
        Some(request.into_vec()),
    )
    .await?;
    if let Some(c) = COLLECTIONS.lock().unwrap().as_mut() {
        c.remove(set);
    }
    Ok(())
}

async fn contains(token: &str, set: &str, prefix: &str, wanted: &[String]) -> Result<Value, AppError> {
    let items = collection(token, set, false).await?;
    let have: std::collections::HashSet<&str> = items.iter().map(|(u, _)| u.as_str()).collect();
    Ok(json!(wanted.iter().map(|id| have.contains(format!("{prefix}{id}").as_str())).collect::<Vec<_>>()))
}

async fn saved_tracks(token: &str, offset: usize, limit: usize) -> Result<Value, AppError> {
    let all: Vec<(String, i64)> = collection(token, "collection", offset == 0)
        .await?
        .into_iter()
        .filter(|(u, _)| u.starts_with("spotify:track:"))
        .collect();
    let slice: Vec<&(String, i64)> = all.iter().skip(offset).take(limit).collect();
    let ids: Vec<String> = slice.iter().map(|(u, _)| uri_id(u).to_string()).collect();
    let by_id: HashMap<String, Value> = tracks(token, &ids)
        .await?
        .into_iter()
        .filter_map(|t| Some((t["id"].as_str()?.to_string(), t)))
        .collect();
    let items: Vec<Value> = slice
        .iter()
        .map(|(u, at)| json!({ "added_at": iso(*at), "track": by_id.get(uri_id(u)) }))
        .collect();
    Ok(page(items, all.len(), offset, limit, &format!("{API}/me/tracks?")))
}

async fn saved_albums(token: &str, offset: usize, limit: usize) -> Result<Value, AppError> {
    let all: Vec<(String, i64)> = collection(token, "collection", offset == 0)
        .await?
        .into_iter()
        .filter(|(u, _)| u.starts_with("spotify:album:"))
        .collect();
    let slice: Vec<&(String, i64)> = all.iter().skip(offset).take(limit).collect();
    let ids: Vec<String> = slice.iter().map(|(u, _)| uri_id(u).to_string()).collect();
    let by_id: HashMap<String, Value> = albums_simple(token, &ids)
        .await?
        .into_iter()
        .filter_map(|a| Some((a["id"].as_str()?.to_string(), a)))
        .collect();
    let items: Vec<Value> = slice
        .iter()
        .map(|(u, at)| match by_id.get(uri_id(u)) {
            Some(album) => json!({ "added_at": iso(*at), "album": album }),
            None => Value::Null,
        })
        .collect();
    Ok(page(items, all.len(), offset, limit, &format!("{API}/me/albums?")))
}

async fn followed_artists(token: &str) -> Result<Value, AppError> {
    let ids: Vec<String> = collection(token, "artist", true)
        .await?
        .into_iter()
        .filter(|(u, _)| u.starts_with("spotify:artist:"))
        .map(|(u, _)| uri_id(&u).to_string())
        .collect();
    let items = artists_full(token, &ids).await?;
    let total = items.len();
    Ok(json!({ "artists": { "items": items, "total": total, "next": Value::Null, "cursors": { "after": Value::Null } } }))
}

/// playlist4 `ListAttributes` -> (name, description, images, collaborative)
fn list_attributes(attrs: Option<Fields>) -> (String, Option<String>, Vec<Value>, bool) {
    let Some(a) = attrs else { return (String::new(), None, Vec::new(), false) };
    let mut images: Vec<Value> = Vec::new();
    if let Some(p) = a.bytes(3).filter(|p| !p.is_empty()) {
        images.push(json!({ "url": image_url(p) }));
    }
    if images.is_empty() {
        // Spotify-made lists keep a rendered cover per size instead
        let sizes: Vec<(String, String)> = a
            .all_bytes(13)
            .into_iter()
            .filter_map(Fields::parse)
            .filter_map(|s| Some((s.string(1)?.to_string(), s.string(2)?.to_string())))
            .collect();
        for want in ["large", "default", "xlarge", "small"] {
            if let Some((_, url)) = sizes.iter().find(|(n, _)| n == want) {
                images.push(json!({ "url": url }));
            }
        }
    }
    (
        a.string(1).unwrap_or_default().to_string(),
        a.string(2).map(str::to_string).filter(|d| !d.is_empty()),
        images,
        a.varint(4).unwrap_or(0) != 0,
    )
}

fn owner(username: &str) -> Value {
    let display = if username == "spotify" { "Spotify" } else { username };
    json!({ "id": username, "display_name": display, "type": "user" })
}

async fn rootlist(token: &str, fresh: bool) -> Result<Vec<Value>, AppError> {
    if !fresh {
        if let Some((at, items)) = ROOTLIST.lock().unwrap().as_ref() {
            if at.elapsed() < LIST_TTL {
                return Ok(items.clone());
            }
        }
    }
    let user = username(token).await?;
    let path = format!(
        "/playlist/v2/user/{}/rootlist?decorate=revision,attributes,length,owner,capabilities&from=0&length=10000",
        urlencode(&user)
    );
    let body = spclient::fetch(token, Method::GET, &path, &[("Accept", "application/x-protobuf")], None).await?;
    let f = Fields::parse(&body).ok_or_else(|| AppError::Network("unreadable playlist list".into()))?;
    let contents = f.msg(5);
    let items = contents.as_ref().map(|c| c.all_bytes(3)).unwrap_or_default();
    let metas = contents.as_ref().map(|c| c.all_bytes(4)).unwrap_or_default();
    let mut out = Vec::new();
    for (i, raw) in items.iter().enumerate() {
        let Some(item) = Fields::parse(raw) else { continue };
        let Some(uri) = item.string(1) else { continue };
        if !uri.starts_with("spotify:playlist:") {
            continue; // folder markers
        }
        let meta = metas.get(i).and_then(|m| Fields::parse(m));
        let (name, description, images, collaborative) = list_attributes(meta.as_ref().and_then(|m| m.msg(2)));
        let owner_name = meta.as_ref().and_then(|m| m.string(5)).unwrap_or(&user).to_string();
        let id = uri_id(uri);
        out.push(json!({
            "id": id,
            "name": name,
            "uri": uri,
            "type": "playlist",
            "description": description,
            "images": images,
            "owner": owner(&owner_name),
            "snapshot_id": meta.as_ref().and_then(|m| m.bytes(1)).map(hex),
            "tracks": { "total": meta.as_ref().and_then(|m| m.varint(3)).unwrap_or(0) },
            "collaborative": collaborative,
            "public": Value::Null,
        }));
    }
    *ROOTLIST.lock().unwrap() = Some((Instant::now(), out.clone()));
    Ok(out)
}

/// A playlist's header and one page of its items, from playlist4.
async fn playlist(token: &str, id: &str, offset: usize, limit: usize) -> Result<(Value, Value), AppError> {
    let path = format!(
        "/playlist/v2/playlist/{id}?decorate=revision,attributes,length,owner,capabilities&from={offset}&length={limit}"
    );
    let body = spclient::fetch(token, Method::GET, &path, &[("Accept", "application/x-protobuf")], None).await?;
    let f = Fields::parse(&body).ok_or_else(|| AppError::Network("unreadable playlist".into()))?;
    // playlist4 SelectedListContent: revision 1, length 2, attributes 3,
    // contents 5, owner 16 (measured)
    let (name, description, images, collaborative) = list_attributes(f.msg(3));
    let total = f.varint(2).unwrap_or(0) as usize;
    let owner_name = f.string(16).unwrap_or_default().to_string();
    let entries: Vec<(String, Option<i64>)> = f
        .msg(5)
        .map(|c| {
            c.all_bytes(3)
                .into_iter()
                .filter_map(Fields::parse)
                .filter_map(|item| {
                    let uri = item.string(1)?.to_string();
                    let at = item.msg(2).and_then(|a| a.varint(2)).map(|ms| ms as i64 / 1000);
                    Some((uri, at))
                })
                .collect()
        })
        .unwrap_or_default();
    let ids: Vec<String> = entries
        .iter()
        .filter(|(u, _)| u.starts_with("spotify:track:"))
        .map(|(u, _)| uri_id(u).to_string())
        .collect();
    let by_id: HashMap<String, Value> = tracks(token, &ids)
        .await?
        .into_iter()
        .filter_map(|t| Some((t["id"].as_str()?.to_string(), t)))
        .collect();
    let items: Vec<Value> = entries
        .iter()
        .map(|(u, at)| {
            json!({
                "added_at": at.map(iso),
                "track": by_id.get(uri_id(u)),
                "is_local": u.starts_with("spotify:local:"),
            })
        })
        .collect();
    let tracks_page = page(items, total, offset, limit, &format!("{API}/playlists/{id}/tracks?"));
    let header = json!({
        "id": id,
        "name": name,
        "uri": format!("spotify:playlist:{id}"),
        "type": "playlist",
        "description": description,
        "images": images,
        "owner": owner(&owner_name),
        "snapshot_id": f.bytes(1).map(hex),
        "collaborative": collaborative,
        "public": Value::Null,
        "followers": { "total": Value::Null },
    });
    Ok((header, tracks_page))
}

async fn artist_top_tracks(token: &str, id: &str) -> Result<Value, AppError> {
    let uri = format!("spotify:artist:{id}");
    let found = extended(token, std::slice::from_ref(&uri), ARTIST_V4).await?;
    let f = found
        .get(&uri)
        .and_then(|b| Fields::parse(b))
        .ok_or_else(|| AppError::NotFound(format!("artist {id}")))?;
    let country = super::ap::country().await.unwrap_or_default();
    let groups: Vec<Fields> = f.all_bytes(4).into_iter().filter_map(Fields::parse).collect();
    let chosen = groups
        .iter()
        .find(|g| g.string(1).is_some_and(|c| c.eq_ignore_ascii_case(&country)))
        .or_else(|| groups.first());
    let ids: Vec<String> = chosen
        .map(|g| g.all_bytes(2).into_iter().filter_map(Fields::parse).filter_map(|t| id_of(t.bytes(1))).collect())
        .unwrap_or_default();
    Ok(json!({ "tracks": tracks(token, &ids).await? }))
}

async fn artist_albums(token: &str, id: &str, url: &url::Url) -> Result<Value, AppError> {
    let uri = format!("spotify:artist:{id}");
    let found = extended(token, std::slice::from_ref(&uri), ARTIST_V4).await?;
    let f = found
        .get(&uri)
        .and_then(|b| Fields::parse(b))
        .ok_or_else(|| AppError::NotFound(format!("artist {id}")))?;
    let groups = query(url, "include_groups").unwrap_or_else(|| "album,single,compilation,appears_on".into());
    let mut ids: Vec<String> = Vec::new();
    for (name, field) in [("album", 5), ("single", 6), ("compilation", 7), ("appears_on", 8)] {
        if !groups.split(',').any(|g| g.trim() == name) {
            continue;
        }
        for group in f.all_bytes(field).into_iter().filter_map(Fields::parse) {
            // each group lists one release (and its regional duplicates)
            if let Some(first) = group.all_bytes(1).into_iter().filter_map(Fields::parse).next() {
                if let Some(aid) = id_of(first.bytes(1)) {
                    ids.push(aid);
                }
            }
        }
    }
    let offset = query_num(url, "offset", 0);
    let limit = query_num(url, "limit", 20);
    let total = ids.len();
    let slice: Vec<String> = ids.into_iter().skip(offset).take(limit).collect();
    let items = albums_simple(token, &slice).await?;
    Ok(page(items, total, offset, limit, &format!("{API}/artists/{id}/albums?include_groups={groups}&")))
}

// ─── search ──────────────────────────────────────────────────────────────────

/// One search hit: uri, name, image, and (for playlists) owner and length.
struct Hit {
    uri:    String,
    name:   String,
    image:  Option<String>,
    owner:  String,
    tracks: u64,
}

async fn searchview(token: &str, q: &str, kind: &str, limit: usize) -> Result<Vec<Hit>, AppError> {
    let path = format!(
        "/searchview/v3/search?query={}&entity_types={kind}&limit={limit}&timestamp={}&request_id={}",
        urlencode(q),
        now_secs() * 1000,
        uuid4()
    );
    let body = spclient::fetch(token, Method::GET, &path, &[("app-platform", "Linux")], None).await?;
    let f = Fields::parse(&body).ok_or_else(|| AppError::Network("unreadable search".into()))?;
    Ok(f
        .all_bytes(1)
        .into_iter()
        .filter_map(|hit| {
            let e = Fields::parse(hit)?;
            let image = e.string(3).and_then(|i| {
                if i.starts_with("http") {
                    Some(i.to_string())
                } else {
                    i.strip_prefix("spotify:image:").map(|h| format!("https://i.scdn.co/image/{h}"))
                }
            });
            let playlist = e.msg(7);
            Some(Hit {
                uri: e.string(1)?.to_string(),
                name: e.string(2).unwrap_or_default().to_string(),
                image,
                owner: playlist.as_ref().and_then(|p| p.string(5)).unwrap_or_default().to_string(),
                tracks: playlist.as_ref().and_then(|p| p.varint(3)).unwrap_or(0),
            })
        })
        .collect())
}

/// The URIs searchview finds for `q` among `kind` (the episode probe).
pub(super) async fn search_uris(token: &str, q: &str, kind: &str, limit: usize) -> Result<Vec<String>, AppError> {
    Ok(searchview(token, q, kind, limit).await?.into_iter().map(|h| h.uri).collect())
}

fn uuid4() -> String {
    let b: [u8; 16] = rand::random();
    let h = hex(&b);
    format!("{}-{}-4{}-8{}-{}", &h[..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

async fn search(token: &str, url: &url::Url) -> Result<Value, AppError> {
    let q = query(url, "q").unwrap_or_default();
    let limit = query_num(url, "limit", 20).clamp(1, 50);
    let offset = query_num(url, "offset", 0);
    let types = query(url, "type").unwrap_or_else(|| "track".into());
    let mut out = json!({});
    if q.trim().is_empty() || offset > 0 {
        // searchview has no paging; later pages are simply empty
        for t in types.split(',') {
            out[format!("{}s", t.trim())] = json!({ "items": [], "total": 0, "next": Value::Null });
        }
        return Ok(out);
    }
    let kinds: Vec<&str> = types.split(',').map(str::trim).collect();
    // every type at once: searchview answers one entity type per request
    let searched = futures_util::future::join_all(kinds.iter().map(|kind| {
        let q = q.clone();
        async move {
            match *kind {
                "track" | "album" | "artist" | "playlist" => searchview(token, &q, kind, limit).await.unwrap_or_default(),
                _ => Vec::new(),
            }
        }
    }))
    .await;
    for (kind, hits) in kinds.iter().zip(searched) {
        let key = format!("{kind}s");
        let ids: Vec<String> = hits.iter().map(|h| uri_id(&h.uri).to_string()).collect();
        let items: Vec<Value> = match *kind {
            "track" => tracks(token, &ids).await?,
            "album" => albums_simple(token, &ids).await?,
            "artist" => artists_full(token, &ids).await?,
            "playlist" => hits
                .iter()
                .filter(|h| h.uri.starts_with("spotify:playlist:"))
                .map(|h| {
                    json!({
                        "id": uri_id(&h.uri),
                        "name": h.name,
                        "uri": h.uri,
                        "description": Value::Null,
                        "images": h.image.as_ref().map(|url| vec![json!({ "url": url })]).unwrap_or_default(),
                        "owner": { "display_name": h.owner, "id": Value::Null },
                        "tracks": { "total": h.tracks },
                    })
                })
                .collect(),
            _ => Vec::new(),
        };
        let total = items.len();
        out[key] = json!({ "items": items, "total": total, "limit": limit, "offset": 0, "next": Value::Null });
    }
    Ok(out)
}

// ─── playlist edits (playlist4 changes, the way Sonora writes them) ─────────

const PROTOBUF: &str = "application/x-protobuf";

/// playlist4 `ListChanges`: one delta applying `ops` in turn, on `revision`
/// (or on whatever the list holds when there is none).
fn list_changes(revision: Option<&[u8]>, ops: Vec<Msg>) -> Vec<u8> {
    let mut delta = Msg::new();
    for op in ops {
        delta = delta.msg(2, op);
    }
    // ChangeInfo.source.client = CLIENT
    delta = delta.msg(4, Msg::new().msg(10, Msg::new().varint(1, 2)));
    let mut changes = Msg::new();
    if let Some(r) = revision {
        changes = changes.bytes(1, r);
    }
    changes.msg(2, delta).varint(3, 1).into_vec()
}

fn item_msg(uri: &str) -> Msg {
    Msg::new().string(1, uri)
}

/// Op ADD: `uris` at `index`, or at the end.
fn op_add(uris: &[String], index: Option<usize>) -> Msg {
    let mut add = Msg::new();
    if let Some(i) = index {
        add = add.varint(1, i as u64);
    }
    for uri in uris {
        add = add.msg(2, item_msg(uri));
    }
    if index.is_none() {
        add = add.varint(4, 1); // add_last
    }
    Msg::new().varint(1, 2).msg(2, add)
}

/// Op REM: the one `uri` at `index` in the base revision.
fn op_rem(uri: &str, index: usize) -> Msg {
    let rem = Msg::new().varint(1, index as u64).varint(2, 1).msg(3, item_msg(uri)).varint(7, 1);
    Msg::new().varint(1, 3).msg(3, rem)
}

/// Op UPDATE_LIST_ATTRIBUTES: name, description, collaborative.
fn op_list_attributes(name: Option<&str>, description: Option<&str>, collaborative: Option<bool>) -> Msg {
    let mut values = Msg::new();
    if let Some(n) = name {
        values = values.string(1, n);
    }
    if let Some(d) = description {
        values = values.string(2, d);
    }
    if let Some(c) = collaborative {
        values = values.varint(4, c as u64);
    }
    Msg::new().varint(1, 6).msg(6, Msg::new().msg(1, Msg::new().msg(1, values)))
}

/// Op UPDATE_ITEM_ATTRIBUTES on a rootlist entry: its public flag.
fn op_public(index: usize, public: bool) -> Msg {
    let update = Msg::new()
        .varint(1, index as u64)
        .msg(2, Msg::new().msg(1, Msg::new().varint(10, public as u64)));
    Msg::new().varint(1, 5).msg(5, update)
}

/// A list's revision and every item uri in order (folder markers included,
/// so indices match what Spotify applies an edit to).
async fn list_snapshot(token: &str, base: &str) -> Result<(Vec<u8>, Vec<String>), AppError> {
    let path = format!("{base}?decorate=revision&from=0&length=100000");
    let body = spclient::fetch(token, Method::GET, &path, &[("Accept", PROTOBUF)], None).await?;
    let f = Fields::parse(&body).ok_or_else(|| AppError::Network("unreadable list".into()))?;
    let revision = f
        .bytes(1)
        .filter(|r| !r.is_empty())
        .ok_or_else(|| AppError::Network("list has no revision".into()))?
        .to_vec();
    let uris = f
        .msg(5)
        .map(|c| {
            c.all_bytes(3)
                .into_iter()
                .map(|raw| Fields::parse(raw).and_then(|i| i.string(1).map(str::to_string)).unwrap_or_default())
                .collect()
        })
        .unwrap_or_default();
    Ok((revision, uris))
}

async fn rootlist_base(token: &str) -> Result<String, AppError> {
    Ok(format!("/playlist/v2/user/{}/rootlist", urlencode(&username(token).await?)))
}

async fn post_changes(token: &str, path: &str, body: Vec<u8>) -> Result<bytes::Bytes, AppError> {
    spclient::fetch_once(token, Method::POST, path, &[("Content-Type", PROTOBUF), ("Accept", PROTOBUF)], Some(body)).await
}

async fn edit_playlist(token: &str, id: &str, revision: Option<&[u8]>, ops: Vec<Msg>) -> Result<(), AppError> {
    let done = post_changes(token, &format!("/playlist/v2/playlist/{id}/changes"), list_changes(revision, ops)).await;
    *ROOTLIST.lock().unwrap() = None;
    done.map(drop)
}

async fn edit_rootlist(token: &str, revision: Option<&[u8]>, ops: Vec<Msg>) -> Result<(), AppError> {
    let path = format!("{}/changes", rootlist_base(token).await?);
    let done = post_changes(token, &path, list_changes(revision, ops)).await;
    *ROOTLIST.lock().unwrap() = None;
    done.map(drop)
}

/// An op on this playlist's rootlist entry, at its index in the current revision.
async fn edit_rootlist_entry(token: &str, id: &str, op: impl FnOnce(&str, usize) -> Msg) -> Result<(), AppError> {
    let uri = format!("spotify:playlist:{id}");
    let (revision, items) = list_snapshot(token, &rootlist_base(token).await?).await?;
    let index = items
        .iter()
        .position(|u| *u == uri)
        .ok_or_else(|| AppError::NotFound(format!("playlist {id} is not in your library")))?;
    edit_rootlist(token, Some(&revision), vec![op(&uri, index)]).await
}

/// Follow: add to the library, at the top as Spotify's apps do. Already
/// followed is a no-op, like the Web API.
async fn follow_playlist(token: &str, id: &str) -> Result<(), AppError> {
    let uri = format!("spotify:playlist:{id}");
    let (revision, items) = list_snapshot(token, &rootlist_base(token).await?).await?;
    if items.contains(&uri) {
        return Ok(());
    }
    edit_rootlist(token, Some(&revision), vec![op_add(&[uri], Some(0))]).await
}

/// Unfollow: every library entry for it (a double follow leaves two).
async fn unfollow_playlist(token: &str, id: &str) -> Result<(), AppError> {
    let uri = format!("spotify:playlist:{id}");
    let (revision, items) = list_snapshot(token, &rootlist_base(token).await?).await?;
    let ops: Vec<Msg> = removals(&items, &[uri]).into_iter().map(|(i, u)| op_rem(&u, i)).collect();
    if ops.is_empty() {
        return Ok(());
    }
    edit_rootlist(token, Some(&revision), ops).await
}

/// POST /users/{id}/playlists.
async fn create_playlist(token: &str, body: Option<&Value>) -> Result<Value, AppError> {
    let b = body.cloned().unwrap_or(Value::Null);
    let name = b["name"].as_str().map(str::trim).filter(|n| !n.is_empty()).unwrap_or("New Playlist").to_string();
    let reply = post_changes(
        token,
        "/playlist/v2/playlist",
        list_changes(None, vec![op_list_attributes(Some(&name), None, None)]),
    )
    .await?;
    let uri = Fields::parse(&reply)
        .and_then(|f| f.string(1).map(str::to_string))
        .filter(|u| u.starts_with("spotify:playlist:"))
        .ok_or_else(|| AppError::Network("Spotify did not name the new playlist".into()))?;
    let id = uri_id(&uri).to_string();
    let description = b["description"].as_str().filter(|d| !d.trim().is_empty());
    // the playlist exists from here on, so a later step failing must not read
    // as "not created" (a retry would make a second one); only following,
    // without which it can't be seen at all, is an error.
    // Creating keeps no attributes on its own (Sonora names it again too).
    if let Err(e) = edit_playlist(token, &id, None, vec![op_list_attributes(Some(&name), description, None)]).await {
        eprintln!("[native] naming new playlist {id}: {e}");
    }
    follow_playlist(token, &id).await?;
    if let Some(public) = b["public"].as_bool() {
        if let Err(e) = edit_rootlist_entry(token, &id, |_, index| op_public(index, public)).await {
            eprintln!("[native] visibility of new playlist {id}: {e}");
        }
    }
    let user = username(token).await?;
    Ok(json!({
        "id": id,
        "uri": uri,
        "name": name,
        "type": "playlist",
        "owner": owner(&user),
        "tracks": { "total": 0 },
    }))
}

/// PUT /playlists/{id}: name, description, collaborative, public.
async fn change_playlist(token: &str, id: &str, body: Option<&Value>) -> Result<(), AppError> {
    let b = body.cloned().unwrap_or(Value::Null);
    let name = b["name"].as_str();
    let description = b["description"].as_str();
    let collaborative = b["collaborative"].as_bool();
    if name.is_some() || description.is_some() || collaborative.is_some() {
        edit_playlist(token, id, None, vec![op_list_attributes(name, description, collaborative)]).await?;
    }
    if let Some(public) = b["public"].as_bool() {
        edit_rootlist_entry(token, id, |_, index| op_public(index, public)).await?;
    }
    Ok(())
}

/// POST /playlists/{id}/tracks: `uris` at `position`, or at the end.
async fn add_playlist_items(token: &str, id: &str, url: &url::Url, body: Option<&Value>) -> Result<Value, AppError> {
    let mut uris: Vec<String> = body
        .and_then(|b| b["uris"].as_array())
        .map(|a| a.iter().filter_map(|u| u.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if uris.is_empty() {
        uris = query(url, "uris").map(|q| q.split(',').map(str::to_string).collect()).unwrap_or_default();
    }
    if uris.is_empty() {
        return Err(AppError::InvalidInput("nothing to add".into()));
    }
    let position = body
        .and_then(|b| b["position"].as_u64())
        .or_else(|| query(url, "position").and_then(|p| p.parse().ok()))
        .map(|p| p as usize);
    edit_playlist(token, id, None, vec![op_add(&uris, position)]).await?;
    Ok(json!({ "snapshot_id": Value::Null }))
}

/// Which items a removal takes out: every occurrence, highest index first so
/// removals in one delta don't shift the ones after them.
fn removals(items: &[String], wanted: &[String]) -> Vec<(usize, String)> {
    items.iter().enumerate().rev().filter(|(_, u)| wanted.contains(u)).map(|(i, u)| (i, u.clone())).collect()
}

/// DELETE /playlists/{id}/tracks: every occurrence of each uri, against one revision.
async fn remove_playlist_items(token: &str, id: &str, body: Option<&Value>) -> Result<Value, AppError> {
    let wanted: Vec<String> = body
        .and_then(|b| b["tracks"].as_array().or_else(|| b["items"].as_array()))
        .map(|a| a.iter().filter_map(|t| t["uri"].as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    if wanted.is_empty() {
        return Err(AppError::InvalidInput("nothing to remove".into()));
    }
    let (revision, items) = list_snapshot(token, &format!("/playlist/v2/playlist/{id}")).await?;
    let ops: Vec<Msg> = removals(&items, &wanted).into_iter().map(|(i, u)| op_rem(&u, i)).collect();
    if !ops.is_empty() {
        edit_playlist(token, id, Some(&revision), ops).await?;
    }
    Ok(json!({ "snapshot_id": Value::Null }))
}

/// The playlist write a Web API request names, if it is one.
async fn playlist_write(
    token: &str,
    method: &Method,
    segs: &[&str],
    url: &url::Url,
    body: Option<&Value>,
) -> Option<Result<Value, AppError>> {
    let done = match (method.clone(), segs) {
        (Method::POST, ["users", _, "playlists"] | ["me", "playlists"]) => create_playlist(token, body).await,
        (Method::PUT, ["playlists", id]) => change_playlist(token, id, body).await.map(|()| Value::Null),
        (Method::PUT, ["playlists", id, "followers"]) => async {
            follow_playlist(token, id).await?;
            if let Some(public) = body.and_then(|b| b["public"].as_bool()) {
                edit_rootlist_entry(token, id, |_, index| op_public(index, public)).await?;
            }
            Ok(Value::Null)
        }
        .await,
        (Method::DELETE, ["playlists", id, "followers"]) => unfollow_playlist(token, id).await.map(|()| Value::Null),
        (Method::POST, ["playlists", id, "tracks" | "items"]) => add_playlist_items(token, id, url, body).await,
        (Method::DELETE, ["playlists", id, "tracks" | "items"]) => remove_playlist_items(token, id, body).await,
        _ => return None,
    };
    Some(done)
}

// ─── remote control (Spotify Connect) ────────────────────────────────────────

/// `/me/player`: what the account's active device plays, from the Connect
/// cluster. `null` when nothing plays (the Web API's 204).
async fn remote_player(token: &str) -> Result<Value, AppError> {
    let Some((mut state, track)) = super::connect::player() else { return Ok(Value::Null) };
    state["item"] = match track {
        Some(id) => tracks(token, &[id]).await.ok().and_then(|t| t.into_iter().next()).unwrap_or(Value::Null),
        None => Value::Null,
    };
    Ok(state)
}

/// `/me/player/queue`: the active device's track and what follows it.
async fn remote_queue(token: &str) -> Result<Value, AppError> {
    let (current, next) = super::connect::queue();
    let mut wanted: Vec<String> = current.iter().cloned().collect();
    wanted.extend(next.iter().cloned());
    let found = if wanted.is_empty() { Vec::new() } else { tracks(token, &wanted).await.unwrap_or_default() };
    let by_id = |id: &str| found.iter().find(|t| t["id"].as_str() == Some(id)).cloned();
    Ok(json!({
        "currently_playing": current.as_deref().and_then(by_id),
        "queue": next.iter().filter_map(|id| by_id(id)).collect::<Vec<_>>(),
    }))
}

/// A Web API player write (`/me/player/...`) as a Connect command to the
/// device named by `device_id`, or to the active one.
async fn remote_command(token: &str, rest: &[&str], url: &url::Url, body: Option<&Value>) -> Result<(), AppError> {
    use super::connect;
    use crate::sonos::{command_body, PlayRequest, RemoteAction};
    if rest.is_empty() {
        // transfer: PUT /me/player {"device_ids": [..], "play": bool}
        let to = body
            .and_then(|b| b["device_ids"].as_array())
            .and_then(|d| d.first())
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::InvalidInput("no device to move playback to".into()))?;
        let play = body.and_then(|b| b["play"].as_bool()).unwrap_or(false);
        return connect::transfer_to(token, to, play).await;
    }
    let to = connect::target(query(url, "device_id"))
        .ok_or_else(|| AppError::NotFound("no active Spotify device".into()))?;
    let num = |key: &str| query(url, key).and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    let command = match rest {
        ["play"] => {
            let b = body.cloned().unwrap_or(Value::Null);
            let uris: Vec<String> =
                b["uris"].as_array().into_iter().flatten().filter_map(|u| u.as_str().map(str::to_string)).collect();
            let context_uri = b["context_uri"].as_str().map(str::to_string);
            if context_uri.is_none() && uris.is_empty() {
                command_body(RemoteAction::Play, None, 0, false, "")
            } else {
                let request = PlayRequest {
                    context_uri,
                    uris,
                    offset_uri: b["offset"]["uri"].as_str().map(str::to_string),
                    offset_position: b["offset"]["position"].as_u64().map(|p| p as u32),
                    position_ms: b["position_ms"].as_u64().unwrap_or(0) as u32,
                };
                command_body(RemoteAction::Play, Some(&request), 0, false, "")
            }
        }
        ["pause"] => command_body(RemoteAction::Pause, None, 0, false, ""),
        ["next"] => command_body(RemoteAction::Next, None, 0, false, ""),
        ["previous"] => command_body(RemoteAction::Previous, None, 0, false, ""),
        ["seek"] => command_body(RemoteAction::Seek, None, num("position_ms"), false, ""),
        ["shuffle"] => command_body(RemoteAction::Shuffle, None, 0, query(url, "state").as_deref() == Some("true"), ""),
        ["repeat"] => {
            let state = query(url, "state").unwrap_or_else(|| "off".into());
            command_body(RemoteAction::Repeat, None, 0, false, &state)
        }
        ["queue"] => {
            let uri = query(url, "uri").ok_or_else(|| AppError::InvalidInput("nothing to queue".into()))?;
            json!({ "command": { "endpoint": "add_to_queue", "track": { "uri": uri } } })
        }
        ["volume"] => return connect::volume_to(token, &to, num("volume_percent")).await,
        _ => return Err(unsupported(&format!("/me/player/{}", rest.join("/")))),
    };
    connect::command_to(token, &to, &command).await
}

// ─── the router ──────────────────────────────────────────────────────────────

fn empty_page() -> Value {
    json!({ "items": [], "total": 0, "next": Value::Null, "cursors": { "after": Value::Null } })
}

/// Answer a Web API `GET`.
pub async fn get(token: &str, raw_url: &str) -> Result<Value, AppError> {
    let url = url::Url::parse(raw_url).map_err(|e| AppError::InvalidInput(format!("{raw_url}: {e}")))?;
    let path = url.path().trim_start_matches("/v1").trim_end_matches('/').to_string();
    let segs: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    let offset = query_num(&url, "offset", 0);
    let limit = query_num(&url, "limit", 20).clamp(1, 100);
    match segs.as_slice() {
        ["me"] => me(token).await,
        ["me", "tracks"] => saved_tracks(token, offset, limit).await,
        ["me", "tracks", "contains"] => contains(token, "collection", "spotify:track:", &ids(&url, None)).await,
        ["me", "albums"] => saved_albums(token, offset, limit).await,
        ["me", "albums", "contains"] => contains(token, "collection", "spotify:album:", &ids(&url, None)).await,
        ["me", "following"] => followed_artists(token).await,
        ["me", "following", "contains"] => contains(token, "artist", "spotify:artist:", &ids(&url, None)).await,
        ["me", "playlists"] | ["users", _, "playlists"] => {
            let all = rootlist(token, offset == 0).await?;
            let total = all.len();
            let items: Vec<Value> = all.into_iter().skip(offset).take(limit).collect();
            Ok(page(items, total, offset, limit, &format!("{API}/me/playlists?")))
        }
        ["playlists", id] => {
            let (mut header, tracks_page) = playlist(token, id, 0, 100).await?;
            header["tracks"] = tracks_page;
            Ok(header)
        }
        ["playlists", id, "tracks"] | ["playlists", id, "items"] => {
            Ok(playlist(token, id, offset, limit).await?.1)
        }
        ["playlists", id, "followers", "contains"] => {
            let all = rootlist(token, false).await?;
            Ok(json!([all.iter().any(|p| p["id"].as_str() == Some(id))]))
        }
        ["albums", id] => album_full(token, id).await,
        ["albums"] => Ok(json!({ "albums": albums_simple(token, &ids(&url, None)).await? })),
        ["artists", id] => artists_full(token, &[id.to_string()])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| AppError::NotFound(format!("artist {id}"))),
        ["artists", id, "top-tracks"] => artist_top_tracks(token, id).await,
        ["artists", id, "albums"] => artist_albums(token, id, &url).await,
        ["artists"] => Ok(json!({ "artists": artists_full(token, &ids(&url, None)).await? })),
        ["tracks", id] => tracks(token, &[id.to_string()])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| AppError::NotFound(format!("track {id}"))),
        ["tracks"] => Ok(json!({ "tracks": tracks(token, &ids(&url, None)).await? })),
        ["episodes", id] => {
            let uri = format!("spotify:episode:{}", uri_id(id));
            let found = extended(token, std::slice::from_ref(&uri), EPISODE_V4).await?;
            found
                .get(&uri)
                .and_then(|b| Fields::parse(b))
                .and_then(|f| episode(&f))
                .ok_or_else(|| AppError::NotFound(format!("episode {id}")))
        }
        ["search"] => search(token, &url).await,
        ["me", "player", "devices"] => Ok(super::connect::devices()),
        ["me", "player"] | ["me", "player", "currently-playing"] => remote_player(token).await,
        ["me", "player", "queue"] => remote_queue(token).await,
        // no first-party equivalent: empty, so a sync still completes
        ["me", "top", _] | ["me", "player", "recently-played"] => Ok(empty_page()),
        ["browse", "new-releases"] => Ok(json!({ "albums": empty_page() })),
        _ => Err(unsupported(&path)),
    }
}

/// Answer a Web API write (`PUT`/`POST`/`DELETE`).
pub async fn write(token: &str, method: &Method, raw_url: &str, body: Option<&Value>) -> Result<Value, AppError> {
    let url = url::Url::parse(raw_url).map_err(|e| AppError::InvalidInput(format!("{raw_url}: {e}")))?;
    let path = url.path().trim_start_matches("/v1").trim_end_matches('/').to_string();
    let segs: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if let ["me", "player", rest @ ..] = segs.as_slice() {
        return remote_command(token, rest, &url, body).await.map(|()| Value::Null);
    }
    if let Some(done) = playlist_write(token, method, &segs, &url, body).await {
        return done;
    }
    let saved = match *method {
        Method::PUT | Method::POST => true,
        Method::DELETE => false,
        _ => return Err(unsupported(&path)),
    };
    let (set, prefix) = match segs.as_slice() {
        ["me", "tracks"] => ("collection", "spotify:track:"),
        ["me", "albums"] => ("collection", "spotify:album:"),
        ["me", "following"] if query(&url, "type").as_deref() != Some("user") => ("artist", "spotify:artist:"),
        _ => return Err(unsupported(&path)),
    };
    let uris: Vec<String> = ids(&url, body).into_iter().map(|id| format!("{prefix}{id}")).collect();
    if uris.is_empty() {
        return Err(AppError::InvalidInput("nothing to save".into()));
    }
    collection_write(token, set, &uris, saved).await?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn episode_reads_as_the_web_apis() {
        let gid = super::super::audio::gid("6wD2Ym7vceIzpCUzKx1SUr").unwrap();
        let show_gid = super::super::audio::gid("4rOoJ6Egrf8K2IrywzwOMk").unwrap();
        let data = Msg::new()
            .bytes(1, &gid)
            .string(2, "#2590")
            .varint(7, 2 * 9_238_868)
            .string(64, "talk")
            .msg(66, Msg::new().varint(1, 2 * 2026).varint(2, 2 * 12).varint(3, 2 * 2))
            .varint(70, 1)
            .msg(71, Msg::new().bytes(1, &show_gid).string(2, "The Joe Rogan Experience").string(66, "Joe Rogan"))
            .into_vec();
        let v = episode(&Fields::parse(&data).unwrap()).unwrap();
        assert_eq!(v["id"], "6wD2Ym7vceIzpCUzKx1SUr");
        assert_eq!(v["duration_ms"], 9_238_868);
        assert_eq!(v["release_date"], "2026-12-02");
        assert_eq!(v["explicit"], true);
        assert_eq!(v["show"]["id"], "4rOoJ6Egrf8K2IrywzwOMk");
        assert_eq!(v["show"]["publisher"], "Joe Rogan");
        // what the episode page and the feed fallback decode it with
        let item = crate::commands::podcasts::episode_from(&v, None).unwrap();
        assert_eq!(item.show_name.as_deref(), Some("The Joe Rogan Experience"));
    }

    #[test]
    fn playlist_changes_match_sonoras_layout() {
        // ListChanges{base_revision 1, deltas 2{ops 2, info 4{source 10{client 1}}}, want_resulting_revisions 3}
        let body = list_changes(Some(b"rev"), vec![op_rem("spotify:track:a", 4)]);
        let f = Fields::parse(&body).unwrap();
        assert_eq!(f.bytes(1), Some(&b"rev"[..]));
        assert_eq!(f.varint(3), Some(1));
        let delta = f.msg(2).unwrap();
        assert_eq!(delta.msg(4).and_then(|i| i.msg(10)).and_then(|s| s.varint(1)), Some(2));
        let op = delta.msg(2).unwrap();
        assert_eq!(op.varint(1), Some(3)); // REM
        let rem = op.msg(3).unwrap();
        assert_eq!((rem.varint(1), rem.varint(2), rem.varint(7)), (Some(4), Some(1), Some(1)));
        assert_eq!(rem.msg(3).and_then(|i| i.string(1).map(str::to_string)).as_deref(), Some("spotify:track:a"));
        // appending marks add_last and names no index
        let raw = op_add(&["spotify:track:b".into()], None).into_vec();
        let add = Fields::parse(&raw).unwrap().msg(2).unwrap();
        assert_eq!((add.varint(1), add.varint(4)), (None, Some(1)));
    }

    #[test]
    fn removes_every_occurrence_from_the_end() {
        let items: Vec<String> = ["a", "b", "a", "c", "a"].iter().map(|s| s.to_string()).collect();
        let picked: Vec<usize> = removals(&items, &["a".to_string()]).into_iter().map(|(i, _)| i).collect();
        assert_eq!(picked, vec![4, 2, 0]);
    }

    #[test]
    fn formats_web_api_timestamps() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn reads_ids_from_query_or_body() {
        let url = url::Url::parse("https://api.spotify.com/v1/me/tracks?ids=a,spotify:track:b").unwrap();
        assert_eq!(ids(&url, None), vec!["a", "b"]);
        let bare = url::Url::parse("https://api.spotify.com/v1/me/tracks").unwrap();
        assert_eq!(ids(&bare, Some(&json!({"ids": ["c"]}))), vec!["c"]);
    }

    #[test]
    fn decodes_a_track_message() {
        let gid = super::super::audio::gid("4uLU6hMCjMI75M1A2tKUQC").unwrap();
        let artist_gid = super::super::audio::gid("0OdUWJ0sBjDrqHygGUXeCF").unwrap();
        let data = Msg::new()
            .bytes(1, &gid)
            .string(2, "Never Gonna Give You Up")
            .msg(4, Msg::new().bytes(1, &artist_gid).string(2, "Rick Astley"))
            .varint(7, 2 * 213_573) // sint32 zigzag
            .varint(9, 0)
            .msg(10, Msg::new().string(1, "isrc").string(2, "GBARL9300135"))
            .into_vec();
        let t = track(&Fields::parse(&data).unwrap()).unwrap();
        assert_eq!(t["id"], "4uLU6hMCjMI75M1A2tKUQC");
        assert_eq!(t["duration_ms"], 213_573);
        assert_eq!(t["artists"][0]["name"], "Rick Astley");
        assert_eq!(t["external_ids"]["isrc"], "GBARL9300135");
    }

    #[test]
    fn pages_say_when_more_follow() {
        let p = page(vec![json!(1), json!(2)], 5, 0, 2, "https://x/?");
        assert_eq!(p["next"], "https://x/?offset=2&limit=2");
        let last = page(vec![json!(5)], 5, 4, 2, "https://x/?");
        assert!(last["next"].is_null());
    }
}
