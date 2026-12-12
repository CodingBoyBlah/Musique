//! Spotify's Search landing page and category pages (pathfinder `browseAll`,
//! `browsePage`, `browseSection`), with the web player's own variables.
//!
//! The landing page is Spotify's list of sections ("Start browsing", "Browse
//! all") made of coloured category tiles. A category page (Pop, Made For You,
//! Charts...) is a header and shelves of playlists, albums, shows or more
//! tiles; each shelf has its own "Show all" page.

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

const INTEGRATION: &str = "INTEGRATION_WEB_PLAYER";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrowseTile {
    /// spotify:page:<id>
    pub uri: String,
    pub title: String,
    pub color: Option<String>,
    pub image_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowseSection {
    /// spotify:section:<id>, opens the shelf's "Show all"
    pub uri: String,
    pub title: String,
    pub subtitle: String,
    pub tiles: Vec<BrowseTile>,
    pub items: Vec<HomeItem>,
    pub total: u64,
    pub next_offset: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowsePage {
    pub uri: String,
    pub title: String,
    pub subtitle: String,
    pub color: Option<String>,
    pub image_url: Option<String>,
    pub sections: Vec<BrowseSection>,
    pub next_offset: Option<u64>,
}

fn label(v: Option<&Value>) -> Option<String> {
    let v = v?;
    v.as_str()
        .or_else(|| get_str(v, &["transformedLabel"]))
        .or_else(|| get_str(v, &["text"]))
        .or_else(|| get_str(v, &["originalLabel"]))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// `spotify:page:<id>`, also accepting the `spotify:genre:<id>` spelling
pub(crate) fn page_uri(uri: &str) -> Option<String> {
    let id = uri.strip_prefix("spotify:page:").or_else(|| uri.strip_prefix("spotify:genre:"))?;
    valid_id(id).then(|| format!("spotify:page:{id}"))
}

fn section_uri(uri: &str) -> Option<&str> {
    uri.strip_prefix("spotify:section:").filter(|id| valid_id(id)).map(|_| uri)
}

fn artwork(v: &Value, path: &[&str]) -> Option<String> {
    get(v, path)?
        .as_array()?
        .iter()
        .filter_map(|s| {
            let url = s.get("url")?.as_str()?;
            url.starts_with("https://")
                .then(|| (url, s.get("width").and_then(Value::as_i64).unwrap_or(0)))
        })
        .min_by_key(|(_, w)| (w - 300).abs())
        .map(|(u, _)| u.to_string())
}

fn hex(v: &Value, path: &[&str]) -> Option<String> {
    get_str(v, path).map(str::to_string)
}

/// a category card, or a client feature that is itself a browse page
fn tile(item: &Value) -> Option<BrowseTile> {
    let data = get(item, &["content", "data"])?;
    match get_str(data, &["__typename"])? {
        "BrowseSectionContainer" => {
            let card = get(data, &["data", "cardRepresentation"])?;
            let uri = page_uri(get_str(item, &["uri"])?)?;
            Some(BrowseTile {
                uri,
                title: label(card.get("title"))?,
                color: hex(card, &["backgroundColor", "hex"]),
                image_url: artwork(card, &["artwork", "sources"]),
            })
        }
        "BrowseClientFeature" => {
            let uri = page_uri(get_str(data, &["featureUri"])?)?;
            Some(BrowseTile {
                uri,
                title: label(data.get("title"))?,
                color: hex(data, &["backgroundColor", "hex"]),
                image_url: artwork(data, &["artwork", "sources"]).or_else(|| artwork(data, &["iconOverlay", "sources"])),
            })
        }
        _ => None,
    }
}

fn parse_section(section: &Value, uri: &str) -> BrowseSection {
    let meta = section.get("data").unwrap_or(&Value::Null);
    let mut tiles: Vec<BrowseTile> = Vec::new();
    let mut items: Vec<HomeItem> = Vec::new();
    for item in get(section, &["sectionItems", "items"]).and_then(Value::as_array).into_iter().flatten() {
        if let Some(t) = tile(item) {
            if !tiles.iter().any(|x| x.uri == t.uri) {
                tiles.push(t);
            }
        } else if let Some(e) = item_from(item) {
            if !items.iter().any(|x| x.kind == e.kind && x.id == e.id) {
                items.push(e);
            }
        }
    }
    BrowseSection {
        uri: uri.to_string(),
        title: label(meta.get("title")).unwrap_or_default(),
        subtitle: label(meta.get("subtitle")).unwrap_or_default(),
        tiles,
        items,
        total: get(section, &["sectionItems", "totalCount"]).and_then(Value::as_u64).unwrap_or(0),
        next_offset: get(section, &["sectionItems", "pagingInfo", "nextOffset"])
            .and_then(Value::as_u64)
            .filter(|n| *n > 0),
    }
}

pub(crate) fn parse_page(uri: &str, container: &Value) -> BrowsePage {
    let header = container.get("header").unwrap_or(&Value::Null);
    let sections = get(container, &["sections", "items"])
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|s| parse_section(s, get_str(s, &["uri"]).unwrap_or("")))
                .filter(|s| !s.tiles.is_empty() || !s.items.is_empty())
                .collect()
        })
        .unwrap_or_default();
    BrowsePage {
        uri: uri.to_string(),
        title: label(header.get("title")).unwrap_or_default(),
        subtitle: label(header.get("subtitle")).unwrap_or_default(),
        color: hex(header, &["color", "hex"]),
        image_url: artwork(header, &["backgroundImage", "sources"]),
        sections,
        next_offset: get(container, &["sections", "pagingInfo", "nextOffset"])
            .and_then(Value::as_u64)
            .filter(|n| *n > 0),
    }
}

fn container<'a>(data: &'a Value, key: &str) -> Option<&'a Value> {
    data.get(key).filter(|c| get_str(c, &["__typename"]) == Some("BrowseSectionContainer"))
}

/// the search landing page: "Start browsing" and "Browse all". cached for a
/// day (it changes rarely) and refreshed behind the stored copy
#[tauri::command]
pub async fn get_browse_all(app: AppHandle) -> Result<BrowsePage, AppError> {
    let pool = app.state::<AppState>().db.clone();
    let handle = app.clone();
    cache::swr_json(&app, &pool, "spotify:browse", "all", 24 * 60 * 60_000, json!(["browse", "all"]), move || async move {
        let data = pathfinder::query(
            &handle,
            "browseAll",
            json!({
                "pagePagination": {"offset": 0, "limit": 10},
                "sectionPagination": {"offset": 0, "limit": 99},
                "browseEndUserIntegration": INTEGRATION,
            }),
        )
        .await?;
        let c = container(&data, "browseStart")
            .ok_or_else(|| AppError::NotFound("browseAll has no sections".into()))?;
        let page = parse_page("spotify:app:search", c);
        if page.sections.is_empty() {
            return Err(AppError::NotFound("browseAll came back empty".into()));
        }
        Ok(page)
    })
    .await
}

/// one category page; `offset` pages its shelves ten at a time
#[tauri::command]
pub async fn get_browse_page(app: AppHandle, uri: String, offset: Option<u32>) -> Result<BrowsePage, AppError> {
    let uri = page_uri(&uri).ok_or_else(|| AppError::InvalidInput("not a browse page".into()))?;
    let offset = offset.unwrap_or(0).min(1000);
    let data = pathfinder::query(
        &app,
        "browsePage",
        json!({
            "pagePagination": {"offset": offset, "limit": 10},
            "sectionPagination": {"offset": 0, "limit": 10},
            "uri": uri,
            "browseEndUserIntegration": INTEGRATION,
            "includeEpisodeContentRatingsV2": false,
        }),
    )
    .await?;
    let c = container(&data, "browse").ok_or_else(|| AppError::NotFound("This category isn't available".into()))?;
    Ok(parse_page(&uri, c))
}

/// one shelf's "Show all", twenty at a time
#[tauri::command]
pub async fn get_browse_section(app: AppHandle, uri: String, offset: Option<u32>) -> Result<BrowseSection, AppError> {
    let uri = section_uri(&uri).ok_or_else(|| AppError::InvalidInput("not a browse section".into()))?.to_string();
    let offset = offset.unwrap_or(0).min(10_000);
    let data = pathfinder::query(
        &app,
        "browseSection",
        json!({
            "pagination": {"offset": offset, "limit": 20},
            "uri": uri,
            "browseEndUserIntegration": INTEGRATION,
            "includeEpisodeContentRatingsV2": false,
        }),
    )
    .await?;
    let s = data
        .get("browseSection")
        .filter(|s| get_str(s, &["__typename"]) == Some("BrowseSection"))
        .ok_or_else(|| AppError::NotFound("This shelf isn't available".into()))?;
    Ok(parse_section(s, &uri))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn landing_page_keeps_sections_and_tiles() {
        let card = |id: &str, title: &str| {
            json!({"uri": format!("spotify:page:{id}"), "content": {"data": {
                "__typename": "BrowseSectionContainer", "data": {"cardRepresentation": {
                    "title": {"transformedLabel": title}, "backgroundColor": {"hex": "#DC148C"},
                    "artwork": {"sources": [{"url": "https://i/pop", "width": 274}]}}}}}})
        };
        let c = json!({"__typename": "BrowseSectionContainer", "sections": {"items": [
            {"uri": "spotify:section:start", "data": {"title": {"transformedLabel": "Start browsing"}},
             "sectionItems": {"items": [card("music", "Music")]}},
            {"uri": "spotify:section:all", "data": {"title": {"transformedLabel": "Browse all"}},
             "sectionItems": {"items": [card("pop", "Pop"), card("pop", "Pop"), card("bad..x", "Bad")]}},
            {"uri": "spotify:section:empty", "data": {}, "sectionItems": {"items": []}}
        ]}});
        let page = parse_page("spotify:app:search", &c);
        assert_eq!(page.sections.len(), 2);
        assert_eq!(page.sections[0].title, "Start browsing");
        assert_eq!(page.sections[1].tiles.len(), 1);
        assert_eq!(page.sections[1].tiles[0].color.as_deref(), Some("#DC148C"));
    }

    #[test]
    fn category_page_keeps_header_and_shelves() {
        let c = json!({"__typename": "BrowseSectionContainer",
            "header": {"title": {"transformedLabel": "Pop"}, "color": {"hex": "#148A08"}},
            "sections": {"pagingInfo": {"nextOffset": 10}, "items": [{"uri": "spotify:section:abc",
                "data": {"title": {"transformedLabel": "Popular playlists"}},
                "sectionItems": {"totalCount": 40, "pagingInfo": {"nextOffset": 10}, "items": [
                    {"uri": "spotify:playlist:p1", "content": {"data": {"__typename": "Playlist",
                        "uri": "spotify:playlist:p1", "name": "Today's Pop"}}}]}}]}});
        let page = parse_page("spotify:page:pop", &c);
        assert_eq!(page.title, "Pop");
        assert_eq!(page.next_offset, Some(10));
        assert_eq!(page.sections[0].items[0].name, "Today's Pop");
        assert_eq!(page.sections[0].total, 40);
    }

    #[test]
    fn only_real_uris_are_requested() {
        assert_eq!(page_uri("spotify:genre:abc123").as_deref(), Some("spotify:page:abc123"));
        assert!(page_uri("spotify:page:a/b").is_none());
        assert!(section_uri("spotify:section:a:b").is_none());
    }
}
