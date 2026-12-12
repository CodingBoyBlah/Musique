//! The track page (pathfinder `getTrack`): play count, artists with their
//! pictures, the album, disc and track number. And "You might also like"
//! under an album (`similarAlbumsBasedOnThisTrack`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use super::home_feed::{item_from, HomeItem};
use crate::{
    errors::AppError,
    internal::{
        cache,
        pathfinder::{self, get, get_str},
    },
    state::AppState,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TrackPageArtist {
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TrackPageAlbum {
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
    /// iso date as precise as Spotify knows it (yyyy, yyyy-mm or yyyy-mm-dd)
    pub release_date: Option<String>,
    pub album_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TrackPage {
    pub id: String,
    pub name: String,
    pub playcount: Option<i64>,
    pub duration_ms: i64,
    pub explicit: bool,
    pub artists: Vec<TrackPageArtist>,
    pub album: Option<TrackPageAlbum>,
    pub track_number: Option<i64>,
    pub disc_number: Option<i64>,
}

fn best_image(sources: Option<&Value>, want: i64) -> Option<String> {
    sources?
        .as_array()?
        .iter()
        .filter_map(|s| {
            let url = s.get("url")?.as_str()?;
            let w = s.get("width").or_else(|| s.get("maxWidth")).and_then(Value::as_i64).unwrap_or(0);
            url.starts_with("https://").then(|| (url.to_string(), w))
        })
        .min_by_key(|(_, w)| (w - want).abs())
        .map(|(u, _)| u)
}

fn id_of(uri: &str, kind: &str) -> Option<String> {
    uri.strip_prefix(&format!("spotify:{kind}:")).filter(|i| !i.is_empty()).map(str::to_string)
}

fn artist_ref(a: &Value) -> Option<TrackPageArtist> {
    let id = id_of(get_str(a, &["uri"])?, "artist")?;
    Some(TrackPageArtist {
        id,
        name: get_str(a, &["profile", "name"]).or_else(|| get_str(a, &["name"]))?.to_string(),
        image_url: best_image(get(a, &["visuals", "avatarImage", "sources"]), 300),
    })
}

pub(crate) fn track_from(data: &Value, fallback_id: &str) -> Option<TrackPage> {
    let t = get(data, &["trackUnion"])?;
    if get_str(t, &["__typename"]).is_some_and(|n| n == "NotFound") {
        return None;
    }
    let mut artists: Vec<TrackPageArtist> = Vec::new();
    for path in [&["firstArtist", "items"][..], &["otherArtists", "items"], &["artists", "items"]] {
        for a in get(t, path).and_then(Value::as_array).into_iter().flatten() {
            if let Some(r) = artist_ref(a) {
                if !artists.iter().any(|x| x.id == r.id) {
                    artists.push(r);
                }
            }
        }
    }
    let album = get(t, &["albumOfTrack"]).and_then(|a| {
        Some(TrackPageAlbum {
            id: id_of(get_str(a, &["uri"])?, "album")?,
            name: get_str(a, &["name"]).unwrap_or_default().to_string(),
            image_url: best_image(get(a, &["coverArt", "sources"]), 640),
            release_date: get_str(a, &["date", "isoString"])
                .map(|d| d.get(..10).unwrap_or(d).to_string())
                .or_else(|| get(a, &["date", "year"]).and_then(Value::as_i64).map(|y| y.to_string())),
            album_type: get_str(a, &["type"]).map(|s| s.to_lowercase()),
        })
    });
    Some(TrackPage {
        id: get_str(t, &["uri"]).and_then(|u| id_of(u, "track")).unwrap_or_else(|| fallback_id.to_string()),
        name: get_str(t, &["name"]).unwrap_or_default().to_string(),
        playcount: get(t, &["playcount"])
            .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .filter(|n| *n > 0),
        duration_ms: get(t, &["duration", "totalMilliseconds"]).and_then(Value::as_i64).unwrap_or(0),
        explicit: get_str(t, &["contentRating", "label"]) == Some("EXPLICIT"),
        artists,
        album,
        track_number: get(t, &["trackNumber"]).and_then(Value::as_i64),
        disc_number: get(t, &["discNumber"]).and_then(Value::as_i64),
    })
}

fn checked(id: &str) -> Result<&str, AppError> {
    let id = id.strip_prefix("spotify:track:").unwrap_or(id);
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not a song".into()));
    }
    Ok(id)
}

#[tauri::command]
pub async fn get_track_page(app: AppHandle, id: String) -> Result<TrackPage, AppError> {
    if crate::apple::is_active() {
        return Err(AppError::NotFound("The song page is Spotify's".into()));
    }
    let id = checked(&id)?.to_string();
    let pool = app.state::<AppState>().db.clone();
    let uri = format!("spotify:track:{id}");
    cache::cached_json(&pool, &uri, "track-page", 6 * cache::HOUR, || async {
        let data = pathfinder::query(&app, "getTrack", json!({ "uri": uri })).await?;
        track_from(&data, &id).ok_or_else(|| AppError::NotFound("Spotify has no such song".into()))
    })
    .await
}

/// "You might also like": albums Spotify recommends from one song of an album
#[tauri::command]
pub async fn get_similar_albums(app: AppHandle, track_id: String) -> Result<Vec<HomeItem>, AppError> {
    if crate::apple::is_active() {
        return Ok(Vec::new());
    }
    let id = checked(&track_id)?.to_string();
    let pool = app.state::<AppState>().db.clone();
    let uri = format!("spotify:track:{id}");
    cache::cached_json(&pool, &uri, "similar-albums", 12 * cache::HOUR, || async {
        let data = pathfinder::query(
            &app,
            "similarAlbumsBasedOnThisTrack",
            json!({ "uri": uri, "limit": 20, "albumsOnly": true }),
        )
        .await?;
        Ok(similar_from(&data))
    })
    .await
}

pub(crate) fn similar_from(data: &Value) -> Vec<HomeItem> {
    let mut out: Vec<HomeItem> = Vec::new();
    for it in get(data, &["seoRecommendedTrackAlbum", "items"]).and_then(Value::as_array).into_iter().flatten() {
        let d = it.get("data").unwrap_or(it);
        if let Some(h) = item_from(d).filter(|h| h.kind == "album") {
            if !out.iter().any(|x| x.id == h.id) {
                out.push(h);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_track_page() {
        let data = json!({"trackUnion": {
            "__typename": "Track", "uri": "spotify:track:t1", "name": "Song", "playcount": "123456",
            "duration": {"totalMilliseconds": 200000}, "contentRating": {"label": "EXPLICIT"},
            "trackNumber": 3, "discNumber": 1,
            "firstArtist": {"items": [{"uri": "spotify:artist:a1", "profile": {"name": "Band"},
                "visuals": {"avatarImage": {"sources": [{"url": "https://i/a", "width": 320}]}}}]},
            "otherArtists": {"items": [{"uri": "spotify:artist:a2", "profile": {"name": "Guest"}},
                                        {"uri": "spotify:artist:a1", "profile": {"name": "Band"}}]},
            "albumOfTrack": {"uri": "spotify:album:al", "name": "Record", "type": "ALBUM",
                "date": {"isoString": "2020-05-01T00:00:00Z"},
                "coverArt": {"sources": [{"url": "https://i/c", "width": 640}]}}
        }});
        let t = track_from(&data, "x").unwrap();
        assert_eq!(t.id, "t1");
        assert_eq!(t.playcount, Some(123456));
        assert!(t.explicit);
        assert_eq!(t.artists.len(), 2);
        assert_eq!(t.artists[0].image_url.as_deref(), Some("https://i/a"));
        let al = t.album.unwrap();
        assert_eq!(al.release_date.as_deref(), Some("2020-05-01"));
        assert_eq!(al.album_type.as_deref(), Some("album"));
    }

    #[test]
    fn reads_similar_albums_once_each() {
        let a = |id: &str| json!({"data": {"uri": format!("spotify:album:{id}"), "name": id,
            "artists": {"items": [{"profile": {"name": "X"}}]}}});
        let data = json!({"seoRecommendedTrackAlbum": {"items": [a("a"), a("b"), a("a"),
            {"data": {"uri": "spotify:track:t", "name": "t"}}]}});
        let out = similar_from(&data);
        assert_eq!(out.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
    }
}
