//! Collaborators on a playlist: "Invite collaborators" mints a week-long
//! contributor grant (playlist-permission), shared as `?pt=<token>`; the
//! people already in it come from pathfinder `fetchPlaylist` members.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{
    errors::AppError,
    internal::{
        pathfinder::{self, get, get_str},
        spclient,
    },
};

const INVITE_TTL_MS: u64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlaylistMember {
    pub username: String,
    pub name: Option<String>,
    pub image_url: Option<String>,
    pub is_owner: bool,
}

fn checked(id: &str) -> Result<&str, AppError> {
    let id = id.strip_prefix("spotify:playlist:").unwrap_or(id);
    if id.is_empty() || id.len() > 32 || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(AppError::InvalidInput("not a playlist".into()));
    }
    Ok(id)
}

/// a link anyone can open within a week to become a collaborator
#[tauri::command]
pub async fn create_playlist_invite(app: AppHandle, id: String) -> Result<String, AppError> {
    if crate::apple::is_active() {
        return Err(AppError::InvalidInput("Apple Music playlists have no collaborators".into()));
    }
    let id = checked(&id)?;
    let body = json!({ "permission": { "permissionLevel": "CONTRIBUTOR" }, "ttlMs": INVITE_TTL_MS });
    let reply = spclient::send_json(
        &app,
        reqwest::Method::POST,
        &format!("/playlist-permission/v1/playlist/{id}/permission-grant"),
        Some(&body),
    )
    .await?;
    let token = get_str(&reply, &["token"])
        .filter(|t| !t.is_empty())
        .ok_or_else(|| AppError::Network("Spotify didn't create an invite link".into()))?;
    Ok(format!("https://open.spotify.com/playlist/{id}?pt={}", url::form_urlencoded::byte_serialize(token.as_bytes()).collect::<String>()))
}

fn avatar(v: &Value) -> Option<String> {
    get(v, &["avatarImage", "sources"])?
        .as_array()?
        .iter()
        .filter_map(|s| {
            let url = s.get("url")?.as_str()?;
            let w = s.get("width").and_then(Value::as_i64).unwrap_or(0);
            url.starts_with("https://").then(|| (url.to_string(), w))
        })
        .min_by_key(|(_, w)| (w - 160).abs())
        .map(|(u, _)| u)
}

fn member(user: &Value, is_owner: bool) -> Option<PlaylistMember> {
    let username = get_str(user, &["username"])
        .filter(|s| !s.is_empty())
        .or_else(|| get_str(user, &["uri"]).and_then(|u| u.strip_prefix("spotify:user:")).filter(|s| !s.is_empty()))?;
    Some(PlaylistMember {
        username: username.to_string(),
        name: get_str(user, &["name"]).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        image_url: avatar(user),
        is_owner,
    })
}

pub(crate) fn members_from(data: &Value) -> Vec<PlaylistMember> {
    let Some(pl) = get(data, &["playlistV2"]).or_else(|| get(data, &["data", "playlistV2"])) else {
        return Vec::new();
    };
    let mut out: Vec<PlaylistMember> = Vec::new();
    if let Some(m) = get(pl, &["ownerV2", "data"]).and_then(|o| member(o, true)) {
        out.push(m);
    }
    for it in get(pl, &["members", "items"]).and_then(Value::as_array).into_iter().flatten() {
        let level = get_str(it, &["permissionLevel"]).unwrap_or("");
        if matches!(level, "VIEWER" | "BLOCKED") {
            continue;
        }
        let owner = it.get("isOwner").and_then(Value::as_bool) == Some(true) || level == "OWNER";
        let Some(m) = get(it, &["user", "data"]).and_then(|u| member(u, owner)) else { continue };
        if !out.iter().any(|x| x.username == m.username) {
            out.push(m);
        }
    }
    out
}

/// the owner first, then everyone who can edit the playlist
#[tauri::command]
pub async fn get_playlist_collaborators(app: AppHandle, id: String) -> Result<Vec<PlaylistMember>, AppError> {
    if crate::apple::is_active() {
        return Ok(Vec::new());
    }
    let id = checked(&id)?;
    let data = pathfinder::query(
        &app,
        "fetchPlaylist",
        json!({ "uri": format!("spotify:playlist:{id}"), "offset": 0, "limit": 1, "enableWatchFeedEntrypoint": false }),
    )
    .await?;
    Ok(members_from(&data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_first_then_editors_once_each() {
        let data = json!({"playlistV2": {
            "ownerV2": {"data": {"username": "me", "name": "Me"}},
            "members": {"items": [
                {"permissionLevel": "CONTRIBUTOR", "user": {"data": {"uri": "spotify:user:sam", "name": "Sam",
                    "avatarImage": {"sources": [{"url": "https://i/s", "width": 160}]}}}},
                {"permissionLevel": "VIEWER", "user": {"data": {"username": "lurker"}}},
                {"permissionLevel": "OWNER", "isOwner": true, "user": {"data": {"username": "me"}}}
            ]}
        }});
        let m = members_from(&data);
        assert_eq!(m.len(), 2);
        assert!(m[0].is_owner);
        assert_eq!(m[1].username, "sam");
        assert_eq!(m[1].image_url.as_deref(), Some("https://i/s"));
    }
}
