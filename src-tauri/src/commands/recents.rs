//! Recents: Spotify's own listening history (what you played, newest first,
//! by day), from pathfinder `recents` on `spotify:list:recents:page`.
//!
//! Spotify nests the songs played from an album or playlist under that
//! album or playlist (`group_id_<n>` rows after a header carrying
//! `children_group_id`); here the header is kept and its children counted.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{
    errors::AppError,
    internal::pathfinder::{self, get, get_str},
};

const LIST_URI: &str = "spotify:list:recents:page";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RecentItem {
    /// album | playlist | artist | track | show | episode | collection | your-episodes
    pub kind: String,
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub image_url: Option<String>,
    /// yyyy-mm-dd the item was played
    pub date: Option<String>,
    /// songs played from it, when it is an album or playlist
    pub played_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentsPage {
    pub items: Vec<RecentItem>,
    pub next_offset: Option<u64>,
}

fn image(d: &Value) -> Option<String> {
    let paths: [&[&str]; 7] = [
        &["visualIdentityTrait", "squareCoverImage", "image", "data", "sources"],
        &["images", "items", "0", "sources"],
        &["coverArt", "sources"],
        &["visuals", "avatarImage", "sources"],
        &["albumOfTrack", "coverArt", "sources"],
        &["podcastV2", "data", "coverArt", "sources"],
        &["image", "sources"],
    ];
    paths.iter().find_map(|p| {
        get(d, p)?
            .as_array()?
            .iter()
            .filter_map(|s| {
                let url = s.get("url")?.as_str()?;
                let w = s.get("width").or_else(|| s.get("maxWidth")).and_then(Value::as_i64).unwrap_or(0);
                url.starts_with("https://").then(|| (url.to_string(), w))
            })
            .min_by_key(|(_, w)| (w - 300).abs())
            .map(|(u, _)| u)
    })
}

/// liked songs and your episodes come as user-scoped collection uris
fn collection_kind(uri: &str) -> Option<&'static str> {
    if uri.ends_with(":collection:your-episodes") || uri == "spotify:collection:your-episodes" {
        Some("your-episodes")
    } else if uri.ends_with(":collection") || uri == "spotify:collection:tracks" {
        Some("collection")
    } else {
        None
    }
}

fn kind_of(uri: &str, entity_type: &str) -> Option<(String, String)> {
    if let Some(k) = collection_kind(uri) {
        return Some((k.to_string(), String::new()));
    }
    // spotify:user:<x>:playlist:<id> is a playlist too
    let uri = match uri.rsplit_once(":playlist:") {
        Some((_, id)) => format!("spotify:playlist:{id}"),
        None => uri.to_string(),
    };
    let mut parts = uri.splitn(3, ':');
    let (_, kind, id) = (parts.next()?, parts.next()?, parts.next()?);
    let kind = match entity_type {
        "EntityTypeTrack" => "track",
        "EntityTypeAlbum" => "album",
        "EntityTypeArtist" => "artist",
        "EntityTypePlaylist" => "playlist",
        "EntityTypePodcastShow" => "show",
        "EntityTypePodcastEpisode" => "episode",
        _ => kind,
    };
    matches!(kind, "track" | "album" | "artist" | "playlist" | "show" | "episode")
        .then(|| (kind.to_string(), id.to_string()))
}

fn names(v: &Value) -> String {
    get(v, &["contributors", "items"])
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|a| get_str(a, &["profile", "name"]).or_else(|| get_str(a, &["name"])).or_else(|| get_str(a, &["data", "name"])))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default()
}

fn date_of(entry: &Value) -> Option<String> {
    let a = entry.get("addedAt")?;
    let (y, m, d) = (a.get("year")?.as_i64()?, a.get("month")?.as_i64()?, a.get("day")?.as_i64()?);
    (y >= 1970 && (1..=12).contains(&m) && (1..=31).contains(&d)).then(|| format!("{y:04}-{m:02}-{d:02}"))
}

struct Parsed {
    item: RecentItem,
    group_id: Option<String>,
    children_group_id: Option<String>,
}

fn parse_entry(entry: &Value) -> Option<Parsed> {
    let wrap = entry.get("entity")?;
    let uri = get_str(wrap, &["_uri"]).or_else(|| get_str(wrap, &["data", "uri"]))?;
    let data = wrap.get("data").unwrap_or(wrap);
    if matches!(get_str(data, &["__typename"]), Some("NotFound" | "RestrictedContent" | "GenericError")) {
        return None;
    }
    let (kind, id) = kind_of(uri, get_str(data, &["entityTypeTrait", "type"]).unwrap_or(""))?;
    let identity = data.get("identityTrait").unwrap_or(&Value::Null);
    let title = get_str(identity, &["name"]).map(str::trim).unwrap_or("").to_string();
    let parent = get_str(identity, &["contentHierarchyParent", "identityTrait", "name"])
        .or_else(|| get_str(identity, &["contentHierarchyParent", "name"]))
        .map(str::to_string);
    let who = names(identity);
    let subtitle = match kind.as_str() {
        "track" | "album" => if who.is_empty() { "Song".into() } else { who },
        "episode" => parent.clone().unwrap_or_else(|| "Podcast episode".into()),
        "show" => if who.is_empty() { "Podcast".into() } else { who },
        "artist" => "Artist".into(),
        "playlist" => if who.is_empty() { "Playlist".into() } else { format!("Playlist · {who}") },
        _ => String::new(),
    };
    let title = if !title.is_empty() {
        title
    } else {
        match kind.as_str() {
            "collection" => "Liked Songs".into(),
            "your-episodes" => "Your Episodes".into(),
            _ => parent.unwrap_or_default(),
        }
    };
    let mut group_id = None;
    let mut children_group_id = None;
    for attr in entry.get("formatListAttributes").and_then(Value::as_array).into_iter().flatten() {
        let key = get_str(attr, &["key"]).unwrap_or("");
        let val = get_str(attr, &["value"]).unwrap_or("");
        if let Some(g) = key.strip_prefix("group_id_") {
            group_id = Some(g.to_string());
        } else if key == "children_group_id" && !val.is_empty() {
            children_group_id = Some(val.to_string());
        }
    }
    Some(Parsed {
        item: RecentItem { kind, id, title, subtitle, image_url: image(data), date: date_of(entry), played_count: 0 },
        group_id,
        children_group_id,
    })
}

pub(crate) fn parse_page(data: &Value) -> RecentsPage {
    let list = get(data, &["lists", "0"]).unwrap_or(&Value::Null);
    let mut out: Vec<(RecentItem, Option<String>)> = Vec::new();
    for entry in get(list, &["items", "items"]).and_then(Value::as_array).into_iter().flatten() {
        let Some(p) = parse_entry(entry) else { continue };
        // a song played from an album or playlist: count it on that row
        if let Some(gid) = p.group_id.filter(|g| g != "0") {
            if let Some((parent, _)) = out
                .iter_mut()
                .rev()
                .find(|(it, cg)| it.date == p.item.date && cg.as_deref() == Some(gid.as_str()))
            {
                parent.played_count += 1;
                if parent.image_url.is_none() {
                    parent.image_url = p.item.image_url;
                }
                continue;
            }
        }
        if p.item.title.is_empty() {
            continue;
        }
        out.push((p.item, p.children_group_id));
    }
    RecentsPage {
        items: out.into_iter().map(|(i, _)| i).collect(),
        next_offset: get(list, &["items", "pagingInfo", "nextOffset"]).and_then(Value::as_u64).filter(|n| *n > 0),
    }
}

#[tauri::command]
pub async fn get_recents(app: AppHandle, offset: Option<u32>) -> Result<RecentsPage, AppError> {
    if crate::apple::is_active() {
        return Err(AppError::NotFound("Recents is Spotify's listening history".into()));
    }
    let data = pathfinder::query(
        &app,
        "recents",
        json!({ "uris": [LIST_URI], "offset": offset.unwrap_or(0), "limit": 50 }),
    )
    .await?;
    Ok(parse_page(&data))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(uri: &str, name: &str, ty: &str, attrs: Value) -> Value {
        json!({
            "addedAt": {"year": 2026, "month": 12, "day": 10},
            "formatListAttributes": attrs,
            "entity": {"_uri": uri, "data": {
                "entityTypeTrait": {"type": ty},
                "identityTrait": {"name": name, "contributors": {"items": [{"name": "Band"}]}},
                "visualIdentityTrait": {"squareCoverImage": {"image": {"data": {"sources": [{"url": "https://i/x", "width": 300}]}}}}
            }}
        })
    }

    #[test]
    fn groups_songs_under_their_album() {
        let data = json!({"lists": [{"__typename": "List", "items": {"pagingInfo": {"nextOffset": 50}, "items": [
            entry("spotify:album:a1", "Record", "EntityTypeAlbum", json!([{"key": "children_group_id", "value": "7"}])),
            entry("spotify:track:t1", "Song", "EntityTypeTrack", json!([{"key": "group_id_7", "value": ""}])),
            entry("spotify:track:t2", "Song 2", "EntityTypeTrack", json!([{"key": "group_id_7", "value": ""}])),
            entry("spotify:user:me:collection", "", "", json!([])),
            entry("spotify:user:bob:playlist:p1", "Mix", "EntityTypePlaylist", json!([])),
            entry("spotify:local:x", "Local", "", json!([])),
        ]}}]});
        let page = parse_page(&data);
        assert_eq!(page.next_offset, Some(50));
        assert_eq!(page.items.len(), 3);
        assert_eq!(page.items[0].kind, "album");
        assert_eq!(page.items[0].played_count, 2);
        assert_eq!(page.items[0].date.as_deref(), Some("2026-12-10"));
        assert_eq!(page.items[1].title, "Liked Songs");
        assert_eq!(page.items[2].id, "p1");
        assert_eq!(page.items[2].image_url.as_deref(), Some("https://i/x"));
    }
}
