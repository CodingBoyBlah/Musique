//! Spotify's own playlist folders: create, rename, delete, and move a
//! playlist (or a folder) into one. Folders live in the rootlist as a
//! `spotify:start-group:<id>:<name>` marker and a matching
//! `spotify:end-group:<id>`, so every edit is a playlist4 change on the
//! rootlist, applied on the revision it was computed against.

use librespot_protocol::playlist4_external::{
    op::Kind, source_info::Client, Add, ChangeInfo, Delta, Item, ListChanges, Mov, Op, Rem,
    SelectedListContent, SourceInfo,
};
use protobuf::{Message, MessageField};
use tauri::{AppHandle, Manager};

use crate::{errors::AppError, internal::{cache, spclient}, state::AppState};

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

/// Rootlist folder names are form-encoded (`+` for spaces), as Spotify writes them.
fn encode_name(name: &str) -> String {
    let mut out = String::new();
    for b in name.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn start_uri(id: &str, name: &str) -> String {
    format!("spotify:start-group:{id}:{}", encode_name(name))
}

fn end_uri(id: &str) -> String {
    format!("spotify:end-group:{id}")
}

fn checked_id(id: &str) -> Result<&str, AppError> {
    let id = id.rsplit_once(":folder:").map(|(_, id)| id).unwrap_or(id);
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not a folder".into()));
    }
    Ok(id)
}

fn checked_name(name: &str) -> Result<&str, AppError> {
    let name = name.trim();
    if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
        return Err(AppError::InvalidInput("A folder needs a name".into()));
    }
    Ok(name)
}

/// the folder's start marker and its matching end marker
pub(crate) fn folder_span(items: &[String], id: &str) -> Result<(usize, usize), AppError> {
    let prefix = format!("spotify:start-group:{id}:");
    let bare = format!("spotify:start-group:{id}");
    let start = items
        .iter()
        .position(|u| u.starts_with(&prefix) || *u == bare)
        .ok_or_else(|| AppError::NotFound("That folder isn't in your library".into()))?;
    let end_marker = end_uri(id);
    let end = items[start..]
        .iter()
        .position(|u| *u == end_marker)
        .map(|o| start + o)
        .ok_or_else(|| AppError::Network("folder has no end marker".into()))?;
    Ok((start, end))
}

/// where an item sits: one row for a playlist, start..=end for a folder.
/// `item` is `spotify:playlist:<id>` or `folder:<id>`.
pub(crate) fn item_span(items: &[String], item: &str) -> Result<(usize, usize), AppError> {
    if let Some(id) = item.strip_prefix("folder:") {
        return folder_span(items, checked_id(id)?);
    }
    let i = items
        .iter()
        .position(|u| u == item)
        .ok_or_else(|| AppError::NotFound("That playlist isn't in your library".into()))?;
    Ok((i, i))
}

fn op(kind: Kind) -> Op {
    let mut o = Op::new();
    o.set_kind(kind);
    o
}

fn item(uri: &str) -> Item {
    let mut i = Item::new();
    i.set_uri(uri.to_string());
    i
}

fn add_at(index: usize, uris: &[String]) -> Op {
    let mut add = Add::new();
    add.set_from_index(index as i32);
    add.items = uris.iter().map(|u| item(u)).collect();
    let mut o = op(Kind::ADD);
    o.add = MessageField::some(add);
    o
}

fn rem_at(index: usize, uri: &str) -> Op {
    let mut rem = Rem::new();
    rem.set_from_index(index as i32);
    rem.set_length(1);
    rem.items = vec![item(uri)];
    let mut o = op(Kind::REM);
    o.rem = MessageField::some(rem);
    o
}

/// `to` is the insertion point in the list as it was before the move
pub(crate) fn mov(from: usize, length: usize, to: usize) -> Op {
    let mut m = Mov::new();
    m.set_from_index(from as i32);
    m.set_length(length as i32);
    m.set_to_index(to as i32);
    let mut o = op(Kind::MOV);
    o.mov = MessageField::some(m);
    o
}

/// a playlist4 list (the rootlist, or one playlist) as an edit sees it: its
/// revision and every item uri in order
pub(crate) struct Rootlist {
    pub base: String,
    pub revision: Vec<u8>,
    pub items: Vec<String>,
}

async fn rootlist(app: &AppHandle) -> Result<Rootlist, AppError> {
    let user = spclient::username(app).await?;
    snapshot(app, format!("/playlist/v2/user/{}/rootlist", urlencode(&user))).await
}

pub(crate) async fn snapshot(app: &AppHandle, base: String) -> Result<Rootlist, AppError> {
    let bytes = spclient::get_protobuf(app, &format!("{base}?decorate=revision&from=0&length=100000")).await?;
    let list = SelectedListContent::parse_from_bytes(&bytes).map_err(|e| AppError::Network(format!("rootlist: {e}")))?;
    let items = list
        .contents
        .as_ref()
        .map(|c| c.items.iter().map(|i| i.uri().to_string()).collect())
        .unwrap_or_default();
    Ok(Rootlist { base, revision: list.revision().to_vec(), items })
}

pub(crate) async fn apply(app: &AppHandle, root: &Rootlist, ops: Vec<Op>) -> Result<(), AppError> {
    let mut source = SourceInfo::new();
    source.set_client(Client::CLIENT);
    let mut info = ChangeInfo::new();
    info.source = MessageField::some(source);
    let mut delta = Delta::new();
    delta.ops = ops;
    delta.info = MessageField::some(info);
    let mut changes = ListChanges::new();
    if !root.revision.is_empty() {
        changes.set_base_revision(root.revision.clone());
    }
    changes.deltas = vec![delta];
    changes.set_want_resulting_revisions(true);
    let body = changes.write_to_bytes().map_err(|e| AppError::Network(format!("encode changes: {e}")))?;
    let done = spclient::post_raw_protobuf(app, &format!("{}/changes", root.base), &body).await;
    // the folder tree is cached in two places; both are wrong now
    let pool = app.state::<AppState>().db.clone();
    cache::remove(&pool, "spotify:me", "rootlist2").await;
    crate::native::webapi::clear_caches();
    done.map(drop)
}

/// a new, empty folder at the top of the library. returns its id
#[tauri::command]
pub async fn create_playlist_folder(app: AppHandle, name: String) -> Result<String, AppError> {
    let name = checked_name(&name)?;
    let id = format!("{:016x}", rand::random::<u64>());
    let root = rootlist(&app).await?;
    apply(&app, &root, vec![add_at(0, &[start_uri(&id, name), end_uri(&id)])]).await?;
    Ok(id)
}

#[tauri::command]
pub async fn rename_playlist_folder(app: AppHandle, id: String, name: String) -> Result<(), AppError> {
    let name = checked_name(&name)?;
    let id = checked_id(&id)?;
    let root = rootlist(&app).await?;
    let (start, _) = folder_span(&root.items, id)?;
    let old = root.items[start].clone();
    apply(&app, &root, vec![rem_at(start, &old), add_at(start, &[start_uri(id, name)])]).await
}

/// removes the folder only; what was in it moves up a level
#[tauri::command]
pub async fn delete_playlist_folder(app: AppHandle, id: String) -> Result<(), AppError> {
    let id = checked_id(&id)?;
    let root = rootlist(&app).await?;
    let (start, end) = folder_span(&root.items, id)?;
    let (s_uri, e_uri) = (root.items[start].clone(), root.items[end].clone());
    // the end first, so the start's index still holds
    apply(&app, &root, vec![rem_at(end, &e_uri), rem_at(start, &s_uri)]).await
}

/// move `item` (`spotify:playlist:<id>` or `folder:<id>`) to the top of
/// `folder_id`, or out to the top of the library when none
#[tauri::command]
pub async fn move_to_playlist_folder(app: AppHandle, item: String, folder_id: Option<String>) -> Result<(), AppError> {
    let root = rootlist(&app).await?;
    let (from, last) = item_span(&root.items, &item)?;
    let to = match folder_id.as_deref() {
        Some(f) => {
            let (start, _) = folder_span(&root.items, checked_id(f)?)?;
            if (from..=last).contains(&start) {
                return Err(AppError::InvalidInput("A folder can't go inside itself".into()));
            }
            start + 1
        }
        None => 0,
    };
    if to == from {
        return Ok(());
    }
    apply(&app, &root, vec![mov(from, last - from + 1, to)]).await
}

// ── reordering a playlist ────────────────────────────────────────────────────

/// where the `n`th (0-based) copy of `uri` sits in the list
pub(crate) fn nth_index(items: &[String], uri: &str, n: usize) -> Option<usize> {
    items.iter().enumerate().filter(|(_, u)| *u == uri).nth(n).map(|(i, _)| i)
}

fn checked_track(id: &str) -> Result<String, AppError> {
    let id = id.strip_prefix("spotify:track:").unwrap_or(id);
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not a song".into()));
    }
    Ok(format!("spotify:track:{id}"))
}

/// Move one song within a playlist you can edit: the `occurrence`th copy of
/// `track_id` goes right before the `before_occurrence`th copy of
/// `before_track_id`, or to the end when there is none. Songs are found by
/// uri in the live list, so rows the app doesn't show can't shift the target.
#[tauri::command]
pub async fn move_playlist_track(
    app: AppHandle,
    playlist_id: String,
    track_id: String,
    occurrence: usize,
    before_track_id: Option<String>,
    before_occurrence: usize,
) -> Result<(), AppError> {
    if crate::apple::is_active() {
        return Err(AppError::InvalidInput("Apple Music playlists can't be reordered here".into()));
    }
    if playlist_id.is_empty() || !playlist_id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not a playlist".into()));
    }
    let list = snapshot(&app, format!("/playlist/v2/playlist/{playlist_id}")).await?;
    let uri = checked_track(&track_id)?;
    let from = nth_index(&list.items, &uri, occurrence)
        .ok_or_else(|| AppError::NotFound("That song isn't in the playlist any more".into()))?;
    let to = match before_track_id.as_deref() {
        Some(b) => nth_index(&list.items, &checked_track(b)?, before_occurrence)
            .ok_or_else(|| AppError::NotFound("The playlist changed. Try again.".into()))?,
        None => list.items.len(),
    };
    if to == from || to == from + 1 {
        return Ok(());
    }
    apply(&app, &list, vec![mov(from, 1, to)]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn items(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn names_round_trip_the_rootlist_format() {
        assert_eq!(start_uri("ab", "Road trip & more"), "spotify:start-group:ab:Road+trip+%26+more");
        assert_eq!(end_uri("ab"), "spotify:end-group:ab");
    }

    #[test]
    fn spans_cover_whole_folders_and_single_playlists() {
        let list = items(&[
            "spotify:playlist:x",
            "spotify:start-group:aa:A",
            "spotify:start-group:bb:B",
            "spotify:end-group:bb",
            "spotify:end-group:aa",
            "spotify:playlist:y",
        ]);
        assert_eq!(folder_span(&list, "aa").unwrap(), (1, 4));
        assert_eq!(folder_span(&list, "bb").unwrap(), (2, 3));
        assert_eq!(item_span(&list, "folder:aa").unwrap(), (1, 4));
        assert_eq!(item_span(&list, "spotify:playlist:y").unwrap(), (5, 5));
        assert!(item_span(&list, "spotify:playlist:z").is_err());
    }

    #[test]
    fn finds_the_nth_copy() {
        let list = items(&["spotify:track:a", "spotify:track:b", "spotify:track:a"]);
        assert_eq!(nth_index(&list, "spotify:track:a", 0), Some(0));
        assert_eq!(nth_index(&list, "spotify:track:a", 1), Some(2));
        assert_eq!(nth_index(&list, "spotify:track:a", 2), None);
        assert_eq!(checked_track("abc").unwrap(), "spotify:track:abc");
        assert!(checked_track("a:b").is_err());
    }

    #[test]
    fn rejects_bad_ids_and_names() {
        assert!(checked_id("a/b").is_err());
        assert_eq!(checked_id("spotify:user:me:folder:abc").unwrap(), "abc");
        assert!(checked_name("   ").is_err());
    }
}
