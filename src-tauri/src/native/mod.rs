//! The native Spotify engine: Spotify without librespot.
//!
//! Modelled on Sonora (github.com/sonorahq/sonora), whose Spotify integration
//! dropped librespot. What it does differently from the librespot engine:
//!
//! * **One sign-in, no keys.** One browser tab for Spotify's desktop client id
//!   (PKCE, nothing to paste). That single OAuth token is the bearer for
//!   everything: spclient, storage-resolve, the access point. No second
//!   "playback" grant, no login5/client-token session.
//! * **Audio** is fetched and decrypted here (`audio`) and played by the app's
//!   own local player and playout ring, like Apple Music and YouTube.
//! * **Audio keys** come from a minimal access-point connection signed in with
//!   that same token (`ap`), opened lazily on the first track.
//! * **Spotify Connect** is optional (`connect`): Settings → "Show as a Spotify
//!   Connect device". Off while Soloist plays, since Soloist registers itself.
//!
//! librespot stays the default engine; this one is chosen in Settings with
//! `spotify_engine = "native"`.

pub mod ap;
pub mod audio;
pub mod connect;
pub mod login5;
pub mod player;
pub mod proto;
pub mod spclient;
pub mod token;
pub mod webapi;

use sqlx::SqlitePool;

/// "Show as a Spotify Connect device" (`"1"` default, `"0"` off).
pub const CONNECT_KEY: &str = "spotify_connect_device";
/// Set by the native sign-in: the app's tokens belong to the desktop client.
pub const GRANT_KEY: &str = "spotify_native_grant";

/// Whether the native engine is the chosen Spotify player
/// (`playback_backend = "native"`).
pub async fn chosen(pool: &SqlitePool) -> bool {
    crate::auth::get_setting_value(pool, "playback_backend")
        .await
        .ok()
        .flatten()
        .is_some_and(|v| v.trim() == "native")
}

/// Whether the app's tokens came from the native (one-tab) sign-in.
pub async fn native_grant(pool: &SqlitePool) -> bool {
    crate::auth::get_setting_value(pool, GRANT_KEY).await.ok().flatten().as_deref() == Some("1")
        && token::native_grant(pool).await
}

/// At startup: answer the Web API from spclient if the tokens need it.
pub async fn init(pool: &SqlitePool) {
    let native = native_grant(pool).await;
    webapi::set_active(native);
    if native {
        if let Ok(Some(user)) = crate::auth::get_setting_value(pool, "spotify_user_id").await {
            webapi::set_username(&user);
        }
    }
}

/// Whether the listener wants this app listed as a Connect device.
pub async fn connect_wanted(pool: &SqlitePool) -> bool {
    crate::auth::get_setting_value(pool, CONNECT_KEY)
        .await
        .ok()
        .flatten()
        .is_none_or(|v| v.trim() != "0")
}

/// The configured Vorbis bitrate (`audio_quality`), shared with librespot.
pub async fn bitrate(pool: &SqlitePool) -> u32 {
    match crate::auth::get_setting_value(pool, "audio_quality").await.ok().flatten().as_deref() {
        Some("96") => 96,
        Some("160") => 160,
        _ => 320,
    }
}

/// Drop everything signed in (sign-out, account switch, engine change).
pub async fn reset() {
    connect::stop().await;
    ap::reset().await;
    token::reset().await;
}

/// `spotify.exe --native-probe [track id]`: signs in the way the native engine
/// does (the app's native grant, or librespot's saved credential through
/// login5), then resolves, keys, streams, decrypts and decodes the track, seeks
/// into it, and checks which APIs the bearer opens. Nothing is played aloud.
/// `--episode [id]` does the same for podcast episodes (`probe_episode`).
pub fn probe() -> i32 {
    let track = std::env::args()
        .skip_while(|a| a != "--native-probe")
        .nth(1)
        .filter(|a| !a.starts_with("--"))
        .unwrap_or_else(|| "4uLU6hMCjMI75M1A2tKUQC".into());
    let Ok(rt) = tokio::runtime::Runtime::new() else { return 10 };
    if std::env::args().any(|a| a == "--login") {
        return rt.block_on(probe_login(track));
    }
    if std::env::args().any(|a| a == "--apis") {
        return rt.block_on(probe_apis());
    }
    if std::env::args().any(|a| a == "--webapi") {
        return rt.block_on(probe_webapi());
    }
    if std::env::args().any(|a| a == "--connect") {
        return rt.block_on(probe_connect());
    }
    if std::env::args().any(|a| a == "--playlists") {
        return rt.block_on(probe_playlists());
    }
    if std::env::args().any(|a| a == "--jam-host") {
        return rt.block_on(probe_jam_host());
    }
    if std::env::args().any(|a| a == "--jam") {
        return rt.block_on(probe_jam());
    }
    if std::env::args().any(|a| a == "--episode") {
        let id = std::env::args()
            .skip_while(|a| a != "--episode")
            .nth(1)
            .filter(|a| !a.starts_with("--"));
        return rt.block_on(probe_episode(id));
    }
    rt.block_on(probe_engine(track))
}

async fn probe_engine(track: String) -> i32 {
    {
        let Some(app_data) = probe_app_data() else {
            eprintln!("[native-probe] cannot find the app data folder");
            return 12;
        };
        let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
        let pool = match sqlx::SqlitePool::connect(&db_url).await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("[native-probe] db open failed: {e}");
                return 13;
            }
        };
        let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
        let started = std::time::Instant::now();
        let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
            Ok(b) => b,
            Err(e) => {
                eprintln!("[native-probe] no bearer: {e}");
                return 3;
            }
        };
        eprintln!(
            "[native-probe] bearer via {} in {}ms (user {:?})",
            if FRESH.get().is_some() {
                "this one-tab sign-in"
            } else if token::native_grant(&pool).await {
                "native sign-in"
            } else {
                "login5 carry-over"
            },
            started.elapsed().as_millis(),
            bearer.username
        );

        // which APIs this one token opens
        for (name, url) in [
            ("web api /v1/me", "https://api.spotify.com/v1/me"),
            ("web api /v1/me/tracks", "https://api.spotify.com/v1/me/tracks?limit=1"),
            ("web api /v1/search", "https://api.spotify.com/v1/search?q=radiohead&type=track&limit=1"),
        ] {
            let status = crate::http::client()
                .get(url)
                .bearer_auth(&bearer.token)
                .send()
                .await
                .map(|r| (r.status().as_u16(), r.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string)));
            eprintln!("[native-probe] {name}: {status:?}");
        }
        // the spclient surfaces that replace the Web API for this client
        for path in [
            "/user-profile-view/v3/profile/{user}?playlist_limit=1&artist_limit=1&episode_limit=0",
            "/melody/v1/product_state",
            "/searchview/km/v4/search/radiohead?limit=1&entityVersion=2&catalogue=&country=IN",
            "/metadata/4/track/0000000000000000000000000000000",
        ] {
            let path = path.replace("{user}", &bearer.username);
            let r = spclient::request(&bearer.token, reqwest::Method::GET, &path, &[("Accept", "application/json")], None).await;
            eprintln!("[native-probe] spclient {path}: {:?}", r.map(|(s, b)| (s.as_u16(), String::from_utf8_lossy(&b[..b.len().min(160)]).to_string())));
        }

        let endpoints = match spclient::endpoints().await {
            Ok(e) => e,
            Err(e) => {
                eprintln!("[native-probe] discovery failed: {e}");
                return 4;
            }
        };
        eprintln!(
            "[native-probe] discovered {} access points, {} spclients, {} dealers",
            endpoints.accesspoint.len(),
            endpoints.spclient.len(),
            endpoints.dealer.len()
        );
        let t = std::time::Instant::now();
        let resolved = match audio::resolve(&bearer, &track, bitrate(&pool).await).await {
            Ok(r) => r,
            Err(e) => {
                eprintln!("[native-probe] metadata failed: {e}");
                return 5;
            }
        };
        eprintln!(
            "[native-probe] metadata {}ms: file {} at {} kbps, {} ms long",
            t.elapsed().as_millis(),
            resolved.file_hex(),
            resolved.kbps(),
            resolved.duration_ms
        );
        let t = std::time::Instant::now();
        let (urls, key) = tokio::join!(audio::cdn_urls(&bearer, &resolved), audio::key(&bearer, &endpoints, &resolved));
        let urls = match urls {
            Ok(u) => u,
            Err(e) => {
                eprintln!("[native-probe] storage-resolve failed: {e}");
                return 6;
            }
        };
        let key = match key {
            Ok(k) => k,
            Err(e) => {
                eprintln!("[native-probe] audio key failed: {e}");
                return 7;
            }
        };
        eprintln!("[native-probe] {} CDN urls + audio key in {}ms", urls.len(), t.elapsed().as_millis());
        if let Some(country) = ap::country().await {
            eprintln!("[native-probe] account market {country}");
        }
        let t = std::time::Instant::now();
        let opened = match audio::open_stream(&urls, key, resolved.clone()).await {
            Ok(o) => o,
            Err(e) => {
                eprintln!("[native-probe] CDN failed: {e}");
                return 8;
            }
        };
        eprintln!(
            "[native-probe] stream open {}ms, replay gain {:?} -> x{:.2}",
            t.elapsed().as_millis(),
            opened.replay_gain,
            audio::normalisation_gain(opened.replay_gain)
        );
        let duration_ms = resolved.duration_ms;
        let reader = opened.reader;
        let report = tokio::task::spawn_blocking(move || -> Result<String, String> {
            use rodio::Source;
            let len = reader.len();
            let mut decoder = rodio::Decoder::builder()
                .with_data(reader)
                .with_byte_len(len)
                .with_seekable(true)
                .with_mime_type("audio/ogg")
                .build()
                .map_err(|e| format!("decoder: {e}"))?;
            let rate = decoder.sample_rate();
            let channels = decoder.channels();
            let rms = |d: &mut rodio::Decoder<audio::Decrypted>, n: usize| {
                let mut sum = 0f64;
                let mut got = 0usize;
                for s in d.by_ref().take(n) {
                    sum += (s as f64) * (s as f64);
                    got += 1;
                }
                (got, (sum / got.max(1) as f64).sqrt())
            };
            let two_seconds = rate as usize * channels as usize * 2;
            let (got, start_rms) = rms(&mut decoder, two_seconds);
            let seek_to = std::time::Duration::from_millis((duration_ms / 2).max(1000));
            let t = std::time::Instant::now();
            decoder.try_seek(seek_to).map_err(|e| format!("seek: {e}"))?;
            let seek_ms = t.elapsed().as_millis();
            let (got2, mid_rms) = rms(&mut decoder, two_seconds);
            Ok(format!(
                "{rate}Hz x{channels}: decoded {got} samples from the start (rms {start_rms:.4}), seek to {}s in {seek_ms}ms, {got2} samples after (rms {mid_rms:.4})",
                seek_to.as_secs()
            ))
        })
        .await;
        match report {
            Ok(Ok(r)) => {
                eprintln!("[native-probe] {r}");
                eprintln!("[native-probe] OK - track plays through the native engine");
                0
            }
            Ok(Err(e)) => {
                eprintln!("[native-probe] decode failed: {e}");
                9
            }
            Err(e) => {
                eprintln!("[native-probe] decode task: {e}");
                9
            }
        }
    }
}

/// The bearer of a `--login` run, which every probe step then uses.
static FRESH: std::sync::OnceLock<token::Bearer> = std::sync::OnceLock::new();

async fn probe_bearer(
    pool: &SqlitePool,
    auth_state: &tokio::sync::RwLock<crate::state::AuthState>,
    app_data: &std::path::Path,
) -> Result<token::Bearer, crate::errors::AppError> {
    match FRESH.get() {
        Some(b) => Ok(b.clone()),
        None => token::bearer_with(pool, auth_state, app_data).await,
    }
}

/// `--native-probe --login`: the one-tab sign-in, end to end. Opens the same
/// tab the app opens (Spotify for Desktop, approval screen), takes the
/// redirect on 127.0.0.1:8989, swaps the code and refreshes once the way the
/// app does, reads the profile from Spotify's own APIs, then runs the engine,
/// Web API and Connect probes on that token alone (no librespot sign-in).
/// Nothing is stored: the app's own sign-in and keyring stay as they are.
async fn probe_login(track: String) -> i32 {
    use crate::auth::{call_token_endpoint, http, PLAYBACK_CLIENT_ID};
    let tab = crate::commands::auth::native_tab();
    let listener = match http::open_redirect(http::CALLBACK_PORT).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[login-probe] port {}: {e}", http::CALLBACK_PORT);
            return 20;
        }
    };
    eprintln!("[login-probe] open this tab and approve:
{}", tab.url);
    #[cfg(windows)]
    let _ = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &tab.url]).spawn();
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(&tab.url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let _ = std::process::Command::new("xdg-open").arg(&tab.url).spawn();
    let started = std::time::Instant::now();
    let code = match listener.wait(&tab.state).await {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[login-probe] no redirect: {e}");
            return 21;
        }
    };
    eprintln!("[login-probe] redirect received after {}s", started.elapsed().as_secs());
    let grant = match call_token_endpoint(&[
        ("grant_type", "authorization_code"),
        ("code", &code),
        ("redirect_uri", &tab.redirect),
        ("client_id", PLAYBACK_CLIENT_ID),
        ("code_verifier", &tab.verifier),
    ])
    .await
    {
        Ok(g) => g,
        Err(e) => {
            eprintln!("[login-probe] code exchange: {e}");
            return 22;
        }
    };
    let Some(refresh) = grant.refresh_token.clone() else {
        eprintln!("[login-probe] no refresh token");
        return 22;
    };
    eprintln!("[login-probe] token granted, valid {}s", grant.expires_in);
    // the app refreshes under the same client id (auth::do_refresh)
    let token = match call_token_endpoint(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh),
        ("client_id", PLAYBACK_CLIENT_ID),
    ])
    .await
    {
        Ok(r) => {
            eprintln!("[login-probe] refresh OK");
            r.access_token
        }
        Err(e) => {
            eprintln!("[login-probe] refresh failed: {e}");
            return 23;
        }
    };
    let profile = match webapi::profile_signing_in(&token).await {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[login-probe] profile: {e}");
            return 24;
        }
    };
    let username = profile["id"].as_str().unwrap_or_default().to_string();
    eprintln!(
        "[login-probe] signed in: product {:?}, profile fields {:?}",
        profile["product"].as_str(),
        profile.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>())
    );
    webapi::set_active(true);
    webapi::set_username(&username);
    let _ = FRESH.set(token::Bearer { token, username, device_id: connect::random_hex(40) });

    let engine = probe_engine(track).await;
    let web = probe_webapi().await;
    let device = probe_connect().await;
    eprintln!("[login-probe] engine {engine}, web api {web}, connect {device} (0 = ok)");
    if engine == 0 && web == 0 && device == 0 { 0 } else { 1 }
}

/// `--native-probe --apis`: what each first-party endpoint the native engine
/// reads answers with this account's bearer. Read-only.
async fn probe_apis() -> i32 {
    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[apis] no bearer: {e}");
            return 3;
        }
    };
    let user = bearer.username.clone();
    let show = |name: &str, r: Result<(reqwest::StatusCode, bytes::Bytes), crate::errors::AppError>| match r {
        Ok((s, b)) => {
            let text: String = String::from_utf8_lossy(&b[..b.len().min(300)]).chars().map(|c| if c.is_control() { '.' } else { c }).collect();
            eprintln!("[apis] {name}: {} ({} bytes) {text}", s.as_u16(), b.len());
        }
        Err(e) => eprintln!("[apis] {name}: ERR {e}"),
    };
    let t = &bearer.token;
    let coll = proto::Msg::new().string(1, &user).string(2, "collection").varint(4, 5).into_vec();
    show("collection/v2/paging", spclient::request(t, reqwest::Method::POST, "/collection/v2/paging",
        &[("Content-Type", "application/vnd.collection-v2.spotify.proto"), ("Accept", "application/vnd.collection-v2.spotify.proto")], Some(coll)).await);
    let artists = proto::Msg::new().string(1, &user).string(2, "artist").varint(4, 3).into_vec();
    show("collection artist", spclient::request(t, reqwest::Method::POST, "/collection/v2/paging",
        &[("Content-Type", "application/vnd.collection-v2.spotify.proto"), ("Accept", "application/vnd.collection-v2.spotify.proto")], Some(artists)).await);
    show("rootlist", spclient::request(t, reqwest::Method::GET,
        &format!("/playlist/v2/user/{user}/rootlist?decorate=revision,attributes,length,owner,capabilities&from=0&length=3"), &[], None).await);
    show("playlist", spclient::request(t, reqwest::Method::GET, "/playlist/v2/playlist/37i9dQZF1DXcBWIGoYBM5M?from=0&length=2", &[], None).await);
    if let Ok((_, b)) = spclient::request(t, reqwest::Method::GET, "/playlist/v2/playlist/37i9dQZF1DXcBWIGoYBM5M?decorate=revision,attributes,length,owner,capabilities&from=0&length=2", &[], None).await {
        if let Some(fields) = crate::internal::wire::fields(&b) {
            for (n, v) in fields {
                let shown = match v {
                    crate::internal::wire::Value::Varint(x) => format!("varint {x}"),
                    crate::internal::wire::Value::Bytes(bb) => format!("{} bytes: {}", bb.len(), String::from_utf8_lossy(&bb[..bb.len().min(60)]).chars().map(|c| if c.is_control() { '.' } else { c }).collect::<String>()),
                    other => format!("{other:?}"),
                };
                eprintln!("[apis]   playlist field {n}: {shown}");
            }
        }
    }
    show("searchview", spclient::request(t, reqwest::Method::GET,
        "/searchview/v3/search?query=radiohead&entity_types=track&limit=2&timestamp=0&request_id=00000000-0000-4000-8000-000000000000", &[("app-platform", "Linux")], None).await);
    let mut ext = proto::Msg::new();
    for (uri, kind) in [("spotify:album:6dVIqQ8qmQ5GBnJ9shOYGE", 7u64), ("spotify:artist:4Z8W4fKeB5YxbusRsdQVPb", 9u64)] {
        ext = ext.msg(2, proto::Msg::new().string(1, uri).msg(2, proto::Msg::new().varint(1, kind)));
    }
    show("extended-metadata album+artist", spclient::request(t, reqwest::Method::POST, "/extended-metadata/v0/extended-metadata",
        &[("Content-Type", "application/x-protobuf"), ("Accept", "application/x-protobuf")], Some(ext.into_vec())).await);
    show("color-lyrics", spclient::request(t, reqwest::Method::GET, "/color-lyrics/v2/track/4uLU6hMCjMI75M1A2tKUQC?format=json&vocalRemoval=false", &[("app-platform", "WebPlayer"), ("Accept", "application/json")], None).await);
    let pf = crate::http::client()
        .post("https://api-partner.spotify.com/pathfinder/v2/query")
        .bearer_auth(t)
        .json(&serde_json::json!({"operationName":"profileAttributes","variables":{},"extensions":{"persistedQuery":{"version":1,"sha256Hash":"53bcb064f6cd18c23f752bc324a791194d20df612d8e1239c735144ab0399ced"}}}))
        .send().await;
    match pf {
        Ok(r) => { let s = r.status(); let b = r.text().await.unwrap_or_default(); eprintln!("[apis] pathfinder (no client-token): {} {}", s.as_u16(), &b[..b.len().min(200)]); }
        Err(e) => eprintln!("[apis] pathfinder: ERR {e}"),
    }
    0
}

/// `--native-probe --webapi`: every Web API call the app makes, answered by
/// `webapi` from Spotify's own APIs and decoded into the app's own types, the
/// way a native sign-in will see them. Read-only.
async fn probe_webapi() -> i32 {
    use crate::spotify::types::*;
    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[webapi] no bearer: {e}");
            return 3;
        }
    };
    webapi::set_username(&bearer.username);
    let t = bearer.token.as_str();
    let mut failed = 0;
    macro_rules! check {
        ($ty:ty, $url:expr, $summary:expr) => {{
            let started = std::time::Instant::now();
            match webapi::get(t, $url).await {
                Ok(v) => match serde_json::from_value::<$ty>(v) {
                    Ok(x) => {
                        let f: &dyn Fn(&$ty) -> String = &$summary;
                        eprintln!("[webapi] OK  {:<62} {:>5}ms  {}", $url.trim_start_matches("https://api.spotify.com/v1"), started.elapsed().as_millis(), f(&x));
                    }
                    Err(e) => {
                        failed += 1;
                        eprintln!("[webapi] BAD {} decode: {e}", $url);
                    }
                },
                Err(e) => {
                    failed += 1;
                    eprintln!("[webapi] ERR {}: {e}", $url);
                }
            }
        }};
    }
    check!(crate::auth::profile::SpotifyProfile, "https://api.spotify.com/v1/me", |p| format!("{} / {:?} / {:?} / {} followers", p.id, p.display_name, p.product, p.followers.as_ref().map_or(0, |f| f.total)));
    check!(SpSavedTrackPage, "https://api.spotify.com/v1/me/tracks?limit=50&offset=0", |p| format!("{} of {} liked, first {:?}", p.items.len(), p.total, p.items.first().and_then(|i| i.track.as_ref()).map(|t| &t.name)));
    check!(SpSavedTrackPage, "https://api.spotify.com/v1/me/tracks?limit=50&offset=50", |p| format!("{} more, next {:?}", p.items.len(), p.next.is_some()));
    check!(SpSavedAlbumPage, "https://api.spotify.com/v1/me/albums?limit=50&offset=0", |p| format!("{} of {} albums, first {:?}", p.items.len(), p.total, p.items.first().and_then(|i| i.as_ref()).map(|a| &a.album.name)));
    check!(SpFollowedArtistsResponse, "https://api.spotify.com/v1/me/following?type=artist&limit=50", |p| format!("{} artists, first {:?}", p.artists.items.len(), p.artists.items.first().map(|a| &a.name)));
    check!(SpUserPlaylistPage, "https://api.spotify.com/v1/me/playlists?limit=50&offset=0", |p| format!("{} of {} playlists, first {:?} ({} tracks)", p.items.len(), p.total, p.items.first().map(|x| &x.name), p.items.first().map_or(0, |x| x.total_tracks())));
    check!(SpPlaylist, "https://api.spotify.com/v1/playlists/37i9dQZF1DXcBWIGoYBM5M", |p| format!("{:?} by {:?}, {} items", p.name, p.owner.as_ref().and_then(|o| o.display_name.clone()), p.track_page().map_or(0, |t| t.items.len())));
    check!(SpPlaylistTrackPage, "https://api.spotify.com/v1/playlists/37i9dQZF1DXcBWIGoYBM5M/tracks?offset=10&limit=10", |p| format!("{} items of {}, first {:?}", p.items.len(), p.total, p.items.first().and_then(|i| i.track()).map(|t| &t.name)));
    check!(SpAlbum, "https://api.spotify.com/v1/albums/6dVIqQ8qmQ5GBnJ9shOYGE", |a| format!("{:?} {:?} {} tracks, {} images", a.name, a.release_date, a.tracks.as_ref().map_or(0, |t| t.items.len()), a.images.as_ref().map_or(0, |i| i.len())));
    check!(SpArtist, "https://api.spotify.com/v1/artists/4Z8W4fKeB5YxbusRsdQVPb", |a| format!("{:?}, {} images, genres {:?}", a.name, a.images.as_ref().map_or(0, |i| i.len()), a.genres));
    check!(SpTopTracks, "https://api.spotify.com/v1/artists/4Z8W4fKeB5YxbusRsdQVPb/top-tracks?market=from_token", |t| format!("{} top tracks, first {:?}", t.tracks.len(), t.tracks.first().map(|x| &x.name)));
    check!(SpPage<SpAlbumSimple>, "https://api.spotify.com/v1/artists/4Z8W4fKeB5YxbusRsdQVPb/albums?include_groups=album,single&limit=10", |p| format!("{} releases, first {:?}", p.items.len(), p.items.first().map(|a| &a.name)));
    check!(SpTrack, "https://api.spotify.com/v1/tracks/4uLU6hMCjMI75M1A2tKUQC", |t| format!("{:?} by {:?}, isrc {:?}, album {:?}", t.name, t.artists.first().map(|a| &a.name), t.external_ids.as_ref().and_then(|e| e.isrc.clone()), t.album.as_ref().map(|a| &a.name)));
    check!(SpSearchResponse, "https://api.spotify.com/v1/search?q=radiohead&type=track,artist,album,playlist&limit=5", |r| format!("{} tracks, {} artists, {} albums, {} playlists", r.tracks.as_ref().map_or(0, |p| p.items.len()), r.artists.as_ref().map_or(0, |p| p.items.len()), r.albums.as_ref().map_or(0, |p| p.items.len()), r.playlists.as_ref().map_or(0, |p| p.items.len())));
    check!(Vec<bool>, "https://api.spotify.com/v1/me/albums/contains?ids=6dVIqQ8qmQ5GBnJ9shOYGE,01MRGgNbfWrE291tQjw9ta", |v| format!("{v:?}"));
    check!(SpPage<SpTrack>, "https://api.spotify.com/v1/me/top/tracks?limit=50&time_range=short_term", |p| format!("{} (no first-party source: empty by design)", p.items.len()));
    eprintln!("[webapi] {} failed", failed);
    if failed == 0 { 0 } else { 1 }
}

/// `--native-probe --connect`: registers this computer as an inactive Connect
/// device (it takes over nothing), checks Spotify lists it, and leaves: the
/// device goes when the dealer connection closes.
async fn probe_connect() -> i32 {
    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[connect-probe] no bearer: {e}");
            return 3;
        }
    };
    let (socket, connection) = match connect::dealer(&bearer.token).await {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[connect-probe] dealer: {e}");
            return 4;
        }
    };
    eprintln!("[connect-probe] dealer connected (connection id {} chars)", connection.len());
    let id = connect::random_hex(40);
    let session = connect::random_hex(32);
    let playback = connect::random_hex(32);
    let body = connect::state_body(
        &connect::Identity { id: &id, name: "Musique (probe)", session_id: &session, playback_id: &playback },
        &connect::Report { message_id: 1, active: false, last_sender: "", last_command: 0, started_at: 0 },
        &connect::Snapshot { volume: 52428, ..Default::default() },
        3,
    );
    let answer = spclient::request(
        &bearer.token,
        reqwest::Method::PUT,
        &format!("/connect-state/v1/devices/{id}"),
        &[
            ("X-Spotify-Connection-Id", &connection),
            ("Content-Type", "application/x-protobuf"),
            ("Accept", "application/x-protobuf"),
        ],
        Some(body),
    )
    .await;
    drop(socket);
    match answer {
        Ok((status, bytes)) if status.is_success() => {
            let (active, devices) = connect::cluster_devices(&bytes);
            let listed = devices.iter().any(|(d, _)| *d == id);
            connect::remember(&id, &bytes);
            eprintln!("[connect-probe] picker rows: {}", connect::devices());
            match connect::player() {
                Some((state, track)) => eprintln!("[connect-probe] active player: {state} track {track:?}"),
                None => eprintln!("[connect-probe] nothing playing on the account"),
            }
            eprintln!("[connect-probe] up next: {:?}", connect::queue());
            eprintln!("[connect-probe] PUT {status}: {} devices on the account, ours listed: {listed}", devices.len());
            for (d, name) in &devices {
                eprintln!(
                    "[connect-probe]   {name:?}{}{}",
                    if *d == id { " <- this probe" } else { "" },
                    if *d == active { " (active)" } else { "" }
                );
            }
            if listed { 0 } else { 1 }
        }
        Ok((status, bytes)) => {
            eprintln!("[connect-probe] PUT refused: {status} {}", String::from_utf8_lossy(&bytes[..bytes.len().min(200)]));
            1
        }
        Err(e) => {
            eprintln!("[connect-probe] PUT failed: {e}");
            1
        }
    }
}


/// `--native-probe --playlists`: playlist edits through the Web API router
/// the app uses, on a throwaway playlist that is deleted at the end.
async fn probe_playlists() -> i32 {
    use reqwest::Method;
    use serde_json::json;
    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[playlists] no bearer: {e}");
            return 3;
        }
    };
    webapi::set_username(&bearer.username);
    let t = bearer.token.as_str();
    const API: &str = "https://api.spotify.com/v1";
    let mut failed = 0;
    macro_rules! step {
        ($label:expr, $fut:expr) => {{
            let started = std::time::Instant::now();
            let r = $fut.await;
            match &r {
                Ok(_) => eprintln!("[playlists] OK  {:<44} {:>5}ms", $label, started.elapsed().as_millis()),
                Err(e) => {
                    failed += 1;
                    eprintln!("[playlists] BAD {}: {e}", $label);
                }
            }
            r
        }};
    }
    let created = step!(
        "create",
        webapi::write(t, &Method::POST, &format!("{API}/users/{}/playlists", bearer.username),
            Some(&json!({ "name": "Musique probe (delete me)", "description": "made by --native-probe", "public": false })))
    );
    let Ok(created) = created else { return 1 };
    let id = created["id"].as_str().unwrap_or_default().to_string();
    let read = |label: &'static str| {
        let id = id.clone();
        async move {
            let v = webapi::get(t, &format!("{API}/playlists/{id}")).await?;
            let uris: Vec<String> = v["tracks"]["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|i| i["track"]["id"].as_str().map(str::to_string))
                .collect();
            eprintln!("[playlists]     {label}: {:?} / {:?} / tracks {uris:?}", v["name"].as_str(), v["description"].as_str());
            Ok::<_, crate::errors::AppError>((v, uris))
        }
    };
    let listed = webapi::get(t, &format!("{API}/me/playlists?limit=50")).await.ok();
    let in_library = listed.as_ref().and_then(|l| l["items"].as_array()).is_some_and(|a| a.iter().any(|p| p["id"].as_str() == Some(&id)));
    eprintln!("[playlists]     in the library after create: {in_library}");
    if !in_library {
        failed += 1;
    }
    let _ = step!("read back", read("created"));
    let _ = step!("rename + describe", webapi::write(t, &Method::PUT, &format!("{API}/playlists/{id}"),
        Some(&json!({ "name": "Musique probe (renamed)", "description": "edited" }))));
    let _ = step!("add 2 tracks", webapi::write(t, &Method::POST, &format!("{API}/playlists/{id}/tracks"),
        Some(&json!({ "uris": ["spotify:track:4uLU6hMCjMI75M1A2tKUQC", "spotify:track:6nJPHXRpKYv2yqtalEjKy5"] }))));
    let _ = step!("insert at position 0", webapi::write(t, &Method::POST, &format!("{API}/playlists/{id}/tracks"),
        Some(&json!({ "uris": ["spotify:track:6nJPHXRpKYv2yqtalEjKy5"], "position": 0 }))));
    if let Ok((_, uris)) = step!("read back", read("after adds")) {
        let want = ["6nJPHXRpKYv2yqtalEjKy5", "4uLU6hMCjMI75M1A2tKUQC", "6nJPHXRpKYv2yqtalEjKy5"];
        if uris != want {
            failed += 1;
            eprintln!("[playlists] BAD order, wanted {want:?}");
        }
    }
    let _ = step!("remove every copy of one", webapi::write(t, &Method::DELETE, &format!("{API}/playlists/{id}/tracks"),
        Some(&json!({ "tracks": [{ "uri": "spotify:track:6nJPHXRpKYv2yqtalEjKy5" }] }))));
    if let Ok((v, uris)) = step!("read back", read("after remove")) {
        if uris != ["4uLU6hMCjMI75M1A2tKUQC"] || v["name"].as_str() != Some("Musique probe (renamed)") {
            failed += 1;
            eprintln!("[playlists] BAD state after edits");
        }
    }
    let _ = step!("make public", webapi::write(t, &Method::PUT, &format!("{API}/playlists/{id}"), Some(&json!({ "public": true }))));
    let _ = step!("collaborative", webapi::write(t, &Method::PUT, &format!("{API}/playlists/{id}"), Some(&json!({ "collaborative": true, "public": false }))));
    let _ = step!("unfollow (delete)", webapi::write(t, &Method::DELETE, &format!("{API}/playlists/{id}/followers"), None));
    let listed = webapi::get(t, &format!("{API}/me/playlists?limit=50")).await.ok();
    let gone = !listed.as_ref().and_then(|l| l["items"].as_array()).is_some_and(|a| a.iter().any(|p| p["id"].as_str() == Some(&id)));
    eprintln!("[playlists]     gone from the library: {gone}");
    if !gone {
        failed += 1;
    }
    let _ = step!("follow again", webapi::write(t, &Method::PUT, &format!("{API}/playlists/{id}/followers"), Some(&json!({ "public": false }))));
    let _ = step!("unfollow again", webapi::write(t, &Method::DELETE, &format!("{API}/playlists/{id}/followers"), None));
    eprintln!("[playlists] {failed} failed");
    if failed == 0 { 0 } else { 1 }
}

/// `--native-probe --jam`: social-connect on the native bearer. Lists a probe
/// Connect device, reads the current Jam, then (only when there is none, so a
/// real one is never touched) starts a throwaway Jam on the probe device,
/// listens for its dealer pushes and ends it.
async fn probe_jam() -> i32 {
    use futures_util::StreamExt;
    use reqwest::Method;
    use crate::commands::social::{jam_from, native_social};

    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[jam-probe] no bearer: {e}");
            return 3;
        }
    };
    let t = bearer.token.as_str();
    let (mut socket, connection) = match connect::dealer(t).await {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[jam-probe] dealer: {e}");
            return 4;
        }
    };
    let id = connect::random_hex(40);
    let (session, playback) = (connect::random_hex(32), connect::random_hex(32));
    let body = connect::state_body(
        &connect::Identity { id: &id, name: "Musique (probe)", session_id: &session, playback_id: &playback },
        &connect::Report { message_id: 1, active: false, last_sender: "", last_command: 0, started_at: 0 },
        &connect::Snapshot { volume: 52428, ..Default::default() },
        3,
    );
    let put = spclient::request(
        t,
        Method::PUT,
        &format!("/connect-state/v1/devices/{id}"),
        &[
            ("X-Spotify-Connection-Id", &connection),
            ("Content-Type", "application/x-protobuf"),
            ("Accept", "application/x-protobuf"),
        ],
        Some(body),
    )
    .await;
    match &put {
        Ok((s, _)) => eprintln!("[jam-probe] device listed: PUT {s}"),
        Err(e) => {
            eprintln!("[jam-probe] device PUT failed: {e}");
            return 4;
        }
    }

    // dealer frames for a while: jam pushes, and any player command
    async fn listen(socket: &mut connect::Socket, secs: u64) {
        let until = tokio::time::Instant::now() + std::time::Duration::from_secs(secs);
        while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(until, socket.next()).await {
            let text = match frame {
                tokio_tungstenite::tungstenite::Message::Text(t) => t.to_string(),
                tokio_tungstenite::tungstenite::Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                _ => continue,
            };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            if let Some(update) = connect::jam_push(&v) {
                let raw = &v["payloads"][0];
                let kind = if raw.is_object() { "object" } else if raw.is_string() { "string" } else { "other" };
                eprintln!(
                    "[jam-probe] push {} (payload {kind}): reason {} session {}",
                    v["uri"], update["reason"], update["session"]["session_id"]
                );
            } else if v["type"] == "request" {
                eprintln!("[jam-probe] player command {}", v["message_ident"]);
            } else if let Some(uri) = v["uri"].as_str().filter(|u| u.contains("social")) {
                eprintln!("[jam-probe] other social push {uri}");
            }
        }
    }

    let current = native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await;
    match current {
        Err(crate::errors::AppError::NotFound(_)) => eprintln!("[jam-probe] current: 404, no jam (expected)"),
        Ok(v) => {
            let jam = jam_from(&v);
            eprintln!(
                "[jam-probe] current: already in a jam ({:?}, host {:?}); leaving it alone",
                jam.as_ref().map(|j| &j.session_id),
                jam.as_ref().map(|j| j.is_host)
            );
            return 0;
        }
        Err(e) => {
            eprintln!("[jam-probe] current: {e}");
            return 1;
        }
    }

    let started = native_social(
        t,
        &connection,
        Method::GET,
        &format!("/social-connect/v2/sessions/current_or_new?activate=true&local_device_id={id}&type=REMOTE"),
        None,
    )
    .await;
    let jam = match started.map(|v| jam_from(&v)) {
        Ok(Some(j)) => j,
        Ok(None) => {
            eprintln!("[jam-probe] current_or_new: no session in the answer");
            return 1;
        }
        Err(e) => {
            eprintln!("[jam-probe] current_or_new: {e}");
            return 1;
        }
    };
    eprintln!(
        "[jam-probe] started {} (host {}, {} member(s), invite {}, host device {:?})",
        jam.session_id,
        jam.is_host,
        jam.members.len(),
        jam.join_url.is_some(),
        jam.host_device_id.as_deref().map(|d| d == id)
    );
    listen(&mut socket, 4).await;
    let again = native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await;
    eprintln!("[jam-probe] current now: {:?}", again.map(|v| jam_from(&v).map(|j| j.session_id)));

    let ended = native_social(
        t,
        &connection,
        Method::DELETE,
        &format!("/social-connect/v3/sessions/{}?local_device_id={id}", jam.session_id),
        None,
    )
    .await;
    eprintln!("[jam-probe] end: {:?}", ended.as_ref().map(|_| "ok"));
    listen(&mut socket, 4).await;
    let after = native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await;
    match &after {
        Err(crate::errors::AppError::NotFound(_)) => eprintln!("[jam-probe] current after end: 404 (gone)"),
        other => eprintln!("[jam-probe] current after end: {:?}", other.as_ref().map(|v| jam_from(v).map(|j| j.session_id.clone()))),
    }
    drop(socket);
    if ended.is_ok() { 0 } else { 1 }
}

/// `--native-probe --jam-host`: hosting a Jam on the native device. Lists a
/// probe device, and (only when nothing else plays on the account, so no one's
/// music is touched) makes it active and paused with a fake song and three
/// queued after it. Then, only when no Jam is running, starts a throwaway one
/// on it, checks the Jam names the probe as its host device and the cluster
/// echoes the published queue, and ends it.
async fn probe_jam_host() -> i32 {
    use futures_util::{SinkExt, StreamExt};
    use reqwest::Method;
    use crate::commands::social::{jam_from, native_social};
    use proto::Fields;

    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[jam-host] no bearer: {e}");
            return 3;
        }
    };
    let t = bearer.token.as_str();
    let (mut socket, connection) = match connect::dealer(t).await {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[jam-host] dealer: {e}");
            return 4;
        }
    };
    let id = connect::random_hex(40);
    let (session, playback) = (connect::random_hex(32), connect::random_hex(32));
    let who = connect::Identity { id: &id, name: "Musique (probe)", session_id: &session, playback_id: &playback };
    let entry = |track: &str, uid: &str, provider: &str, by: Option<&str>| connect::QueueEntry {
        id: track.into(),
        uid: uid.into(),
        provider: provider.into(),
        added_by: by.map(str::to_string),
    };
    let queue = connect::Queue {
        current: Some(entry("4uLU6hMCjMI75M1A2tKUQC", "musique-1", "context", None)),
        next: vec![
            entry("4cOdK2wGLETKBW3PvgPWqT", "musique-2", "queue", Some(bearer.username.as_str())),
            entry("0OdUWJ0sBjDrqHygGUXeCF", "musique-3", "context", None),
            entry("3n3Ppam7vgaVa1iaRUc9Lp", "musique-4", "context", None),
        ],
        ..Default::default()
    }
    .sealed();
    let playing = connect::Snapshot {
        track: Some("4uLU6hMCjMI75M1A2tKUQC".into()),
        playing: false,
        position_ms: 1000,
        duration_ms: 213_000,
        volume: 52428,
        queue: Some(std::sync::Arc::new(queue.clone())),
    };
    let idle = connect::Snapshot { volume: 52428, ..Default::default() };
    let mut message_id = 0;
    let mut put = |active: bool, snap: &connect::Snapshot, reason: u64| {
        message_id += 1;
        let body = connect::state_body(
            &who,
            &connect::Report { message_id, active, last_sender: "", last_command: 0, started_at: if active { 1 } else { 0 } },
            snap,
            reason,
        );
        let (t, id, connection) = (t.to_string(), id.clone(), connection.clone());
        async move {
            spclient::request(
                &t,
                Method::PUT,
                &format!("/connect-state/v1/devices/{id}"),
                &[
                    ("X-Spotify-Connection-Id", &connection),
                    ("Content-Type", "application/x-protobuf"),
                    ("Accept", "application/x-protobuf"),
                ],
                Some(body),
            )
            .await
        }
    };

    let cluster = match put(false, &idle, 3).await {
        Ok((s, c)) if s.is_success() => c,
        other => {
            eprintln!("[jam-host] device PUT failed: {:?}", other.map(|(s, _)| s));
            return 4;
        }
    };
    let busy = Fields::parse(&cluster).and_then(|c| {
        let active = c.string(2).filter(|a| !a.is_empty())?.to_string();
        let state = c.msg(3)?;
        let playing = state.varint(12).unwrap_or(0) != 0 && state.varint(13).unwrap_or(0) == 0;
        playing.then_some(active)
    });
    if let Some(active) = busy {
        eprintln!("[jam-host] another device ({active}) is playing on the account; not taking playback over. Re-run when nothing plays.");
        drop(socket);
        return 0;
    }
    eprintln!("[jam-host] device listed; nothing playing elsewhere");

    let current = native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await;
    match current {
        Err(crate::errors::AppError::NotFound(_)) => eprintln!("[jam-host] current: 404, no jam (expected)"),
        Ok(v) => {
            eprintln!("[jam-host] already in a jam ({:?}); leaving it alone", jam_from(&v).map(|j| j.session_id));
            drop(socket);
            return 0;
        }
        Err(e) => {
            eprintln!("[jam-host] current: {e}");
            return 1;
        }
    }

    // active and paused: nothing is heard anywhere
    match put(true, &playing, 4).await {
        Ok((s, _)) => eprintln!("[jam-host] active, paused, 3 queued: PUT {s} (revision {})", queue.revision),
        Err(e) => {
            eprintln!("[jam-host] state PUT failed: {e}");
            return 4;
        }
    }

    // dealer frames: jam pushes, and any command social-connect sends the host
    async fn listen(socket: &mut connect::Socket, secs: u64) {
        let until = tokio::time::Instant::now() + std::time::Duration::from_secs(secs);
        while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(until, socket.next()).await {
            let text = match frame {
                tokio_tungstenite::tungstenite::Message::Text(t) => t.to_string(),
                tokio_tungstenite::tungstenite::Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                _ => continue,
            };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
            if let Some(update) = connect::jam_push(&v) {
                eprintln!("[jam-host] push: reason {} host device {}", update["reason"], update["session"]["host_active_device_id"]);
            } else if v["type"] == "request" {
                let endpoint = v["payload"]["compressed"]
                    .as_str()
                    .and_then(|p| connect::decode_payload(&v, p))
                    .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
                    .map(|r| r["command"]["endpoint"].to_string());
                eprintln!("[jam-host] command to the host: {} {endpoint:?}", v["message_ident"]);
                let reply = serde_json::json!({ "type": "reply", "key": v["key"], "payload": { "success": true } });
                let _ = socket.send(tokio_tungstenite::tungstenite::Message::Text(reply.to_string().into())).await;
            }
        }
    }

    let started = native_social(
        t,
        &connection,
        Method::GET,
        &format!("/social-connect/v2/sessions/current_or_new?activate=true&local_device_id={id}&type=REMOTE"),
        None,
    )
    .await;
    let jam = match started.map(|v| jam_from(&v)) {
        Ok(Some(j)) => j,
        other => {
            eprintln!("[jam-host] current_or_new: {:?}", other.err());
            let _ = put(false, &idle, 4).await;
            return 1;
        }
    };
    eprintln!(
        "[jam-host] started {} (host {}, invite {}, host device is ours: {:?})",
        jam.session_id,
        jam.is_host,
        jam.join_url.is_some(),
        jam.host_device_id.as_deref().map(|d| d == id)
    );
    listen(&mut socket, 4).await;

    let mut ok = jam.is_host;
    match native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await {
        Ok(v) => {
            let host = jam_from(&v).and_then(|j| j.host_device_id);
            eprintln!("[jam-host] current: host_active_device_id is ours: {:?}", host.as_deref().map(|d| d == id));
            ok &= host.as_deref() == Some(id.as_str());
        }
        Err(e) => {
            eprintln!("[jam-host] current: {e}");
            ok = false;
        }
    }
    // the cluster, as the next state PUT answers it
    match put(true, &playing, 4).await {
        Ok((_, cluster)) => {
            let c = Fields::parse(&cluster);
            let active = c.as_ref().and_then(|c| c.string(2)).unwrap_or_default().to_string();
            let state = c.as_ref().and_then(|c| c.msg(3));
            let rows: Vec<String> = state
                .as_ref()
                .map(|s| {
                    s.all_bytes(20)
                        .into_iter()
                        .filter_map(Fields::parse)
                        .map(|t| {
                            let by = t
                                .all_bytes(3)
                                .into_iter()
                                .filter_map(Fields::parse)
                                .find(|m| m.string(1) == Some("added_by"))
                                .and_then(|m| m.string(2).map(str::to_string));
                            format!("{} [{}{}]", t.string(1).unwrap_or_default(), t.string(6).unwrap_or_default(), by.map(|b| format!(" by {b}")).unwrap_or_default())
                        })
                        .collect()
                })
                .unwrap_or_default();
            let revision = state.as_ref().and_then(|s| s.string(24)).unwrap_or_default().to_string();
            let echoed: Vec<String> = queue.next.iter().map(|e| format!("spotify:track:{}", e.id)).collect();
            let matches = rows.len() == echoed.len() && rows.iter().zip(&echoed).all(|(r, u)| r.starts_with(u.as_str()));
            eprintln!("[jam-host] cluster: active device is ours: {}", active == id);
            eprintln!("[jam-host] cluster: next_tracks {rows:?}");
            eprintln!("[jam-host] cluster: queue_revision echoed: {} ; next_tracks echo our queue: {matches}", revision == queue.revision);
            ok &= active == id && matches;
        }
        Err(e) => {
            eprintln!("[jam-host] cluster PUT failed: {e}");
            ok = false;
        }
    }

    let ended = native_social(t, &connection, Method::DELETE, &format!("/social-connect/v3/sessions/{}", jam.session_id), None).await;
    eprintln!("[jam-host] end: {:?}", ended.as_ref().map(|_| "ok"));
    listen(&mut socket, 3).await;
    match native_social(t, &connection, Method::GET, &format!("/social-connect/v2/sessions/current?local_device_id={id}"), None).await {
        Err(crate::errors::AppError::NotFound(_)) => eprintln!("[jam-host] current after end: 404 (gone)"),
        other => eprintln!("[jam-host] current after end: {:?}", other.map(|v| jam_from(&v).map(|j| j.session_id))),
    }
    // give playback up again before the device goes
    let _ = put(false, &idle, 4).await;
    drop(socket);
    if ok && ended.is_ok() { 0 } else { 1 }
}

/// `--native-probe --episode [id]`: podcast episodes from Spotify's own audio.
/// Finds one Spotify-hosted and one externally hosted episode through search
/// (or takes `id`), says which path each takes, then opens, keys, decrypts and
/// decodes its first seconds and a seek into it. Nothing is played aloud.
async fn probe_episode(id: Option<String>) -> i32 {
    let Some(app_data) = probe_app_data() else { return 12 };
    let db_url = format!("sqlite:{}", app_data.join("spotify-client.db").display().to_string().replace('\\', "/"));
    let Ok(pool) = sqlx::SqlitePool::connect(&db_url).await else { return 13 };
    let auth_state = tokio::sync::RwLock::new(crate::auth::init_auth_state(&pool).await);
    let bearer = match probe_bearer(&pool, &auth_state, &app_data).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[episode] no bearer: {e}");
            return 3;
        }
    };
    let kbps = bitrate(&pool).await;
    eprintln!("[episode] bearer for {}, quality {kbps} kbps", bearer.username);

    let picks: Vec<(String, &str)> = match id {
        Some(id) => vec![(id, "given")],
        None => {
            let mut hosted = None;
            let mut external = None;
            let mut elsewhere: Option<String> = None;
            // shows on Spotify's own hosting first, then ones from big outside hosts
            for q in [
                "the joe rogan experience",
                "huberman lab",
                "the diary of a ceo",
                "the daily",
                "npr news now",
                "this american life",
                "stuff you should know",
                "radiolab",
            ] {
                if hosted.is_some() && external.is_some() {
                    break;
                }
                // searchview takes no episode type: the show, then its latest
                let uris = match webapi::search_uris(&bearer.token, q, "show", 1).await {
                    Ok(shows) => match shows.first() {
                        Some(show) => audio::show_episodes(&bearer.token, show).await.unwrap_or_default(),
                        None => Vec::new(),
                    },
                    Err(e) => {
                        eprintln!("[episode] search {q:?}: {e}");
                        continue;
                    }
                };
                let uris: Vec<String> = uris.into_iter().take(2).collect();
                for uri in uris.into_iter().filter(|u| u.starts_with("spotify:episode:")) {
                    match audio::resolve_episode(&bearer, &uri, kbps).await {
                        Ok(Some(audio::EpisodeAudio::Spotify(r))) => {
                            eprintln!("[episode] {q:?} {uri}: Spotify-hosted, format {} ({} kbps), {} ms", r.format, r.kbps(), r.duration_ms);
                            hosted.get_or_insert(uri);
                        }
                        Ok(Some(audio::EpisodeAudio::External { url, duration_ms })) => {
                            let host = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_string));
                            eprintln!("[episode] {q:?} {uri}: externally hosted on {host:?}, {duration_ms} ms");
                            external.get_or_insert(uri);
                        }
                        Ok(None) => {
                            eprintln!("[episode] {q:?} {uri}: no Spotify audio (feed fallback)");
                            elsewhere.get_or_insert(uri);
                        }
                        Err(e) => eprintln!("[episode] {q:?} {uri}: metadata failed: {e}"),
                    }
                }
            }
            // what the feed fallback (and the episode page) looks an episode up
            // by on a native sign-in
            if let Some(uri) = hosted.as_ref().or(elsewhere.as_ref()) {
                let url = format!("https://api.spotify.com/v1/episodes/{}", uri.rsplit(':').next().unwrap_or_default());
                match webapi::get(&bearer.token, &url).await {
                    Ok(v) => eprintln!(
                        "[episode] fallback lookup {uri}: {:?} from {:?} by {:?}, {} ms, released {:?}",
                        v["name"].as_str(),
                        v["show"]["name"].as_str(),
                        v["show"]["publisher"].as_str(),
                        v["duration_ms"],
                        v["release_date"].as_str()
                    ),
                    Err(e) => eprintln!("[episode] fallback lookup {uri}: {e}"),
                }
            }
            let mut picks = Vec::new();
            match hosted {
                Some(u) => picks.push((u, "Spotify-hosted")),
                None => eprintln!("[episode] found no Spotify-hosted episode"),
            }
            match external {
                Some(u) => picks.push((u, "externally hosted")),
                None => eprintln!("[episode] found no externally hosted episode"),
            }
            picks
        }
    };
    if picks.is_empty() {
        return 5;
    }

    let fallback_ids: Vec<String> = picks.iter().map(|(u, _)| u.clone()).collect();
    let mut failed = 0;
    for (uri, label) in picks {
        let t = std::time::Instant::now();
        let opened = match player::open_episode_with(&bearer, &uri, kbps).await {
            Ok(Some(o)) => o,
            Ok(None) => {
                eprintln!("[episode] {label} {uri}: Spotify has no audio; the app would use the feed");
                failed += 1;
                continue;
            }
            Err(e) => {
                eprintln!("[episode] {label} {uri}: open failed: {e}");
                failed += 1;
                continue;
            }
        };
        eprintln!(
            "[episode] {label} {uri}: {} - first chunk in {}ms, {} bytes, {} ms long",
            opened.how,
            t.elapsed().as_millis(),
            opened.len,
            opened.duration_ms
        );
        let report = tokio::task::spawn_blocking(move || decode_report(opened.input, opened.duration_ms))
        .await;
        match report {
            Ok(Ok(r)) => eprintln!("[episode] {label}: {r}"),
            Ok(Err(e)) => {
                eprintln!("[episode] {label}: decode failed: {e}");
                failed += 1;
            }
            Err(e) => {
                eprintln!("[episode] {label}: decode task: {e}");
                failed += 1;
            }
        }
    }
    if std::env::args().any(|a| a == "--fallback") {
        failed += probe_fallback(&pool, &bearer.token, &fallback_ids).await;
    }
    eprintln!("[episode] {failed} failed");
    if failed == 0 { 0 } else { 1 }
}

/// What the app falls back to when Spotify has no playable audio for an
/// episode (or it fails to decode or to key): the show's feed, else YouTube.
async fn probe_fallback(pool: &sqlx::SqlitePool, token: &str, uris: &[String]) -> i32 {
    // the app answers Web API calls from spclient on a native sign-in (the
    // desktop client is refused there); the fallback looks episodes up that way
    webapi::set_active(true);
    let mut failed = 0;
    for uri in uris {
        let id = uri.rsplit(':').next().unwrap_or_default();
        let t = std::time::Instant::now();
        let found = match crate::episode_audio::resolve(pool, token, id).await {
            Ok(f) => f,
            Err(e) => {
                eprintln!("[episode] fallback {uri}: resolve failed: {e}");
                failed += 1;
                continue;
            }
        };
        let opened = match crate::episode_audio::remote::open(&found.url, found.user_agent).await {
            Ok(o) => o,
            Err(e) => {
                eprintln!("[episode] fallback {uri}: open failed: {e}");
                failed += 1;
                continue;
            }
        };
        let mime = found
            .mime
            .clone()
            .or(opened.content_type.clone())
            .map(|m| m.split(';').next().unwrap_or_default().trim().to_string())
            .filter(|m| m.starts_with("audio/"));
        eprintln!(
            "[episode] fallback {uri}: via {} ({}), {} - first chunk in {}ms, {} bytes",
            found.via,
            url::Url::parse(&found.url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default(),
            mime.as_deref().unwrap_or("audio"),
            t.elapsed().as_millis(),
            opened.len
        );
        let duration_ms = found.duration_ms;
        let input = player::EpisodeInput::Remote(opened.reader, mime);
        match tokio::task::spawn_blocking(move || decode_report(input, duration_ms)).await {
            Ok(Ok(r)) => eprintln!("[episode] fallback: {r}"),
            Ok(Err(e)) => {
                eprintln!("[episode] fallback: decode failed: {e}");
                failed += 1;
            }
            Err(e) => {
                eprintln!("[episode] fallback: decode task: {e}");
                failed += 1;
            }
        }
    }
    failed
}

/// Decode two seconds from the start and two after a seek to the middle, as
/// the player would, and say how it went.
fn decode_report(input: player::EpisodeInput, duration_ms: u64) -> Result<String, String> {
    let (mut decoder, segments) = player::episode_decoder(input).map_err(|e| e.to_string())?;
    let rate = decoder.sample_rate();
    let channels = decoder.channels();
    let mut rms = |n: usize| {
        let mut sum = 0f64;
        let mut got = 0usize;
        for s in decoder.by_ref().take(n) {
            sum += (s as f64) * (s as f64);
            got += 1;
        }
        (got, (sum / got.max(1) as f64).sqrt())
    };
    let two_seconds = rate as usize * channels as usize * 2;
    let (got, start_rms) = rms(two_seconds);
    let seek_to = std::time::Duration::from_millis((duration_ms / 2).max(1000));
    let t = std::time::Instant::now();
    decoder.try_seek(seek_to).map_err(|e| format!("seek: {e}"))?;
    let seek_ms = t.elapsed().as_millis();
    let (got2, mid_rms) = {
        let mut sum = 0f64;
        let mut got = 0usize;
        for s in decoder.by_ref().take(two_seconds) {
            sum += (s as f64) * (s as f64);
            got += 1;
        }
        (got, (sum / got.max(1) as f64).sqrt())
    };
    if got == 0 || start_rms == 0.0 {
        return Err(format!("decoded {got} samples, all silent"));
    }
    Ok(format!(
        "{rate}Hz x{channels}{}: decoded {got} samples from the start (rms {start_rms:.4}), seek to {}s in {seek_ms}ms, {got2} samples after (rms {mid_rms:.4})",
        if segments.is_some() { " (fragmented mp4)" } else { "" },
        seek_to.as_secs()
    ))
}

fn probe_app_data() -> Option<std::path::PathBuf> {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA").map(std::path::PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
.map(std::path::PathBuf::from)
.or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share")));
    base.map(|b| b.join("dev.boyblah.musique"))
}
