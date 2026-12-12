//! Spotify collection sets beyond Liked Songs, read and written through
//! collection-v2 the way the official clients do:
//!
//! - `playcontextbans`: songs hidden inside one playlist ("Hide song"). Each
//!   entry is a track uri plus the playlist (context) it is hidden in.
//! - `ignoreinrecs`: playlists left out of the taste profile ("Exclude from
//!   your taste profile").

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::{
    errors::AppError,
    internal::spclient,
    native::proto::{Fields, Msg},
};

const COLLECTION_TYPE: &str = "application/vnd.collection-v2.spotify.proto";
const BANS: &str = "playcontextbans";
const IGNORE_IN_RECS: &str = "ignoreinrecs";
/// "Your Episodes": the podcast episodes you saved
const LISTEN_LATER: &str = "listenlater";
const TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Entry {
    pub uri: String,
    pub context_uri: Option<String>,
}

/// set name -> (fetched at, entries). a set is read whole, then answered from
/// here for a moment so a page of rows doesn't each fetch it
static SETS: Mutex<Option<HashMap<String, (Instant, Vec<Entry>)>>> = Mutex::new(None);

/// `spotify:user:<x>:playlist:<id>` and `spotify:playlist:<id>` are one context
pub(crate) fn canonical_context(uri: &str) -> String {
    match uri.rsplit_once(":playlist:") {
        Some((_, id)) if !id.is_empty() => format!("spotify:playlist:{id}"),
        _ => uri.to_string(),
    }
}

fn valid_uri(uri: &str) -> Result<(), AppError> {
    if !uri.starts_with("spotify:") || uri.len() > 200 || uri.chars().any(char::is_control) {
        return Err(AppError::InvalidInput("expected a Spotify uri".into()));
    }
    Ok(())
}

pub(crate) fn parse_page(body: &[u8]) -> Option<(Vec<Entry>, String)> {
    let f = Fields::parse(body)?;
    let mut items = Vec::new();
    for item in f.all_bytes(1).into_iter().filter_map(Fields::parse) {
        // field 3: removed
        if item.varint(3).unwrap_or(0) != 0 {
            continue;
        }
        if let Some(uri) = item.string(1) {
            items.push(Entry {
                uri: uri.to_string(),
                context_uri: item.string(4).filter(|c| !c.is_empty()).map(canonical_context),
            });
        }
    }
    Some((items, f.string(2).unwrap_or_default().to_string()))
}

async fn read_set(app: &AppHandle, set: &str, fresh: bool) -> Result<Vec<Entry>, AppError> {
    if !fresh {
        if let Some((at, items)) = SETS.lock().unwrap().as_ref().and_then(|m| m.get(set)) {
            if at.elapsed() < TTL {
                return Ok(items.clone());
            }
        }
    }
    let user = spclient::username(app).await?;
    let mut items = Vec::new();
    let mut token = String::new();
    for _ in 0..50 {
        let mut req = Msg::new().string(1, &user).string(2, set);
        if !token.is_empty() {
            req = req.string(3, &token);
        }
        let body = spclient::post_bytes(app, "/collection/v2/paging", COLLECTION_TYPE, &req.varint(4, 2000).into_vec()).await?;
        let (page, next) = parse_page(&body).ok_or_else(|| AppError::Network("unreadable collection page".into()))?;
        items.extend(page);
        if next.is_empty() {
            break;
        }
        token = next;
    }
    SETS.lock().unwrap().get_or_insert_with(HashMap::new).insert(set.to_string(), (Instant::now(), items.clone()));
    Ok(items)
}

pub(crate) fn write_request(user: &str, set: &str, entries: &[Entry], saved: bool, now_secs: u64, update_id: &str) -> Vec<u8> {
    let mut req = Msg::new().string(1, user).string(2, set);
    for e in entries {
        let mut item = Msg::new().string(1, &e.uri);
        item = if saved { item.varint(2, now_secs) } else { item.varint(3, 1) };
        if let Some(ctx) = &e.context_uri {
            item = item.string(4, ctx);
        }
        req = req.msg(3, item);
    }
    req.string(4, update_id).into_vec()
}

async fn write_set(app: &AppHandle, set: &str, entries: &[Entry], saved: bool) -> Result<(), AppError> {
    let user = spclient::username(app).await?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let update_id: String = rand::random::<[u8; 16]>().iter().map(|b| format!("{b:02x}")).collect();
    let body = write_request(&user, set, entries, saved, now, &update_id);
    let done = spclient::post_bytes(app, "/collection/v2/write", COLLECTION_TYPE, &body).await;
    if let Some(m) = SETS.lock().unwrap().as_mut() {
        m.remove(set);
    }
    done.map(drop)
}

/// the tracks hidden in one playlist (track uris)
#[tauri::command]
pub async fn get_hidden_tracks(app: AppHandle, context_uri: String) -> Result<Vec<String>, AppError> {
    if crate::apple::is_active() {
        return Ok(Vec::new());
    }
    let ctx = canonical_context(&context_uri);
    Ok(read_set(&app, BANS, false)
        .await?
        .into_iter()
        .filter(|e| e.context_uri.as_deref() == Some(ctx.as_str()))
        .map(|e| e.uri)
        .collect())
}

/// hide (or show again) a track in one playlist
#[tauri::command]
pub async fn set_track_hidden(app: AppHandle, track_uri: String, context_uri: String, hidden: bool) -> Result<(), AppError> {
    valid_uri(&track_uri)?;
    valid_uri(&context_uri)?;
    let entry = Entry { uri: track_uri, context_uri: Some(canonical_context(&context_uri)) };
    write_set(&app, BANS, &[entry], hidden).await
}

/// playlists left out of the taste profile (playlist uris)
#[tauri::command]
pub async fn get_taste_excluded(app: AppHandle) -> Result<Vec<String>, AppError> {
    if crate::apple::is_active() {
        return Ok(Vec::new());
    }
    Ok(read_set(&app, IGNORE_IN_RECS, false).await?.into_iter().map(|e| canonical_context(&e.uri)).collect())
}

#[tauri::command]
pub async fn set_taste_excluded(app: AppHandle, playlist_uri: String, excluded: bool) -> Result<(), AppError> {
    valid_uri(&playlist_uri)?;
    let entry = Entry { uri: canonical_context(&playlist_uri), context_uri: None };
    write_set(&app, IGNORE_IN_RECS, &[entry], excluded).await
}

fn valid_episode(id: &str) -> Result<String, AppError> {
    let id = id.strip_prefix("spotify:episode:").unwrap_or(id);
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not an episode".into()));
    }
    Ok(id.to_string())
}

/// Your Episodes: saved episode ids, newest saved first
#[tauri::command]
pub async fn get_saved_episode_ids(app: AppHandle) -> Result<Vec<String>, AppError> {
    if crate::apple::is_active() {
        return Ok(Vec::new());
    }
    // the set pages oldest first
    let mut ids: Vec<String> = read_set(&app, LISTEN_LATER, false)
        .await?
        .into_iter()
        .filter_map(|e| e.uri.strip_prefix("spotify:episode:").map(str::to_string))
        .collect();
    ids.reverse();
    Ok(ids)
}

/// add an episode to (or take it out of) Your Episodes
#[tauri::command]
pub async fn set_episode_saved(app: AppHandle, id: String, saved: bool) -> Result<(), AppError> {
    let id = valid_episode(&id)?;
    let entry = Entry { uri: format!("spotify:episode:{id}"), context_uri: None };
    write_set(&app, LISTEN_LATER, &[entry], saved).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contexts_are_canonical() {
        assert_eq!(canonical_context("spotify:user:bob:playlist:abc"), "spotify:playlist:abc");
        assert_eq!(canonical_context("spotify:playlist:abc"), "spotify:playlist:abc");
        assert_eq!(canonical_context("spotify:album:x"), "spotify:album:x");
    }

    #[test]
    fn a_ban_round_trips_with_its_context() {
        let e = Entry { uri: "spotify:track:t".into(), context_uri: Some("spotify:playlist:p".into()) };
        let req = write_request("me", BANS, &[e.clone()], true, 1700000000, "id");
        let f = Fields::parse(&req).unwrap();
        assert_eq!(f.string(2), Some(BANS));
        let item = Fields::parse(f.all_bytes(3)[0]).unwrap();
        assert_eq!(item.string(1), Some("spotify:track:t"));
        assert_eq!(item.string(4), Some("spotify:playlist:p"));
        assert_eq!(item.varint(2), Some(1700000000));

        // a paging answer carries items in field 1, removed ones flagged in 3
        let page = Msg::new()
            .msg(1, Msg::new().string(1, "spotify:track:t").varint(2, 1).string(4, "spotify:user:x:playlist:p"))
            .msg(1, Msg::new().string(1, "spotify:track:gone").varint(3, 1))
            .into_vec();
        let (items, next) = parse_page(&page).unwrap();
        assert_eq!(items, vec![e]);
        assert!(next.is_empty());
    }
}
