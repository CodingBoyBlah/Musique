//! spclient access over the live librespot session.
//!
//! the session carries spotify's first-party client identity, which is what
//! these endpoints are gated on (see the global notes on client ids - never
//! swap the session's id for the user's own, it 400s at clienttoken).

use librespot_core::{error::ErrorKind, Session};
use reqwest::{header::HeaderMap, Method};
use tauri::{AppHandle, Manager};

use crate::{errors::AppError, state::AppState};

/// librespot error -> ours. NotFound stays NotFound so callers can tell "this
/// entity has no credits/canvas/..." apart from the endpoint actually failing.
pub fn map_err(e: librespot_core::Error) -> AppError {
    match e.kind {
        ErrorKind::NotFound => AppError::NotFound(e.to_string()),
        ErrorKind::Unauthenticated | ErrorKind::PermissionDenied => AppError::Auth(e.to_string()),
        _ => AppError::Network(e.to_string()),
    }
}

async fn current(app: &AppHandle) -> Result<Option<Session>, AppError> {
    let playback = app
        .try_state::<AppState>()
        .ok_or_else(|| AppError::Playback("app state not ready".into()))?
        .playback
        .clone();
    let guard = playback.lock().await;
    // clone the handle out and drop the guard before any network i/o - holding
    // the playback mutex across a request would stall every transport control
    Ok(guard
        .as_ref()
        .filter(|inner| !inner.session_invalid())
        .map(|inner| inner.session()))
}

/// the live session, warming one up (non-interactively) when there isn't one.
pub async fn session(app: &AppHandle) -> Result<Session, AppError> {
    if let Some(s) = current(app).await? {
        return Ok(s);
    }
    crate::commands::playback::warm_session(app).await?;
    current(app)
        .await?
        .ok_or_else(|| AppError::Playback("spotify session unavailable".into()))
}

/// The native engine's bearer, when it is the chosen player: librespot stays
/// off then, and these helpers talk to spclient with the bearer instead.
async fn native_bearer(app: &AppHandle) -> Option<Result<crate::native::token::Bearer, AppError>> {
    let pool = app.try_state::<AppState>()?.db.clone();
    if !crate::native::chosen(&pool).await {
        return None;
    }
    Some(crate::native::token::bearer(app).await)
}

async fn native_request(
    bearer: &crate::native::token::Bearer,
    method: Method,
    endpoint: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> Result<bytes::Bytes, AppError> {
    let path = if endpoint.starts_with('/') { endpoint.to_string() } else { format!("/{endpoint}") };
    crate::native::spclient::fetch(&bearer.token, method, &path, headers, body).await
}

/// GET an spclient endpoint that speaks json
pub async fn get_json_value(app: &AppHandle, endpoint: &str) -> Result<serde_json::Value, AppError> {
    let bytes = get_json_bytes(app, endpoint).await?;
    serde_json::from_slice(&bytes).map_err(|e| AppError::Network(format!("decode {endpoint}: {e}")))
}

pub async fn get_json_bytes(app: &AppHandle, endpoint: &str) -> Result<bytes::Bytes, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        return native_request(&bearer?, Method::GET, endpoint, &[("Accept", "application/json")], None).await;
    }
    let s = session(app).await?;
    s.spclient()
        .request_as_json(&Method::GET, endpoint, None, None)
        .await
        .map_err(map_err)
}

/// send json to an spclient endpoint and read json back
pub async fn send_json(
    app: &AppHandle,
    method: Method,
    endpoint: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        let raw = body.map(|b| b.to_string().into_bytes());
        let headers: &[(&str, &str)] = if raw.is_some() {
            &[("Accept", "application/json"), ("Content-Type", "application/json")]
        } else {
            &[("Accept", "application/json")]
        };
        let bytes = native_request(&bearer?, method, endpoint, headers, raw).await?;
        if bytes.is_empty() {
            return Ok(serde_json::Value::Null);
        }
        return serde_json::from_slice(&bytes).map_err(|e| AppError::Network(format!("decode {endpoint}: {e}")));
    }
    let s = session(app).await?;
    let body = body.map(|b| b.to_string());
    let mut headers = HeaderMap::new();
    if body.is_some() {
        headers.insert(reqwest::header::CONTENT_TYPE, "application/json".parse().unwrap());
    }
    let bytes = s
        .spclient()
        .request_as_json(&method, endpoint, Some(headers), body.as_deref())
        .await
        .map_err(map_err)?;
    if bytes.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|e| AppError::Network(format!("decode {endpoint}: {e}")))
}

/// POST bytes of any content type (collection-v2 speaks its own) and read
/// the answer back in the same type
pub async fn post_bytes(app: &AppHandle, endpoint: &str, content_type: &str, body: &[u8]) -> Result<bytes::Bytes, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        return native_request(
            &bearer?,
            Method::POST,
            endpoint,
            &[("Content-Type", content_type), ("Accept", content_type)],
            Some(body.to_vec()),
        )
        .await;
    }
    let s = session(app).await?;
    let mut headers = HeaderMap::new();
    headers.insert(reqwest::header::CONTENT_TYPE, content_type.parse().map_err(|_| AppError::InvalidInput("content type".into()))?);
    headers.insert(reqwest::header::ACCEPT, content_type.parse().map_err(|_| AppError::InvalidInput("content type".into()))?);
    s.spclient()
        .request(&Method::POST, endpoint, Some(headers), Some(body))
        .await
        .map_err(map_err)
}

/// GET an spclient endpoint that answers in protobuf
pub async fn get_protobuf(app: &AppHandle, endpoint: &str) -> Result<bytes::Bytes, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        return native_request(&bearer?, Method::GET, endpoint, &[("Accept", "application/x-protobuf")], None).await;
    }
    let s = session(app).await?;
    let mut headers = HeaderMap::new();
    headers.insert(reqwest::header::ACCEPT, "application/x-protobuf".parse().unwrap());
    s.spclient()
        .request(&Method::GET, endpoint, Some(headers), None)
        .await
        .map_err(map_err)
}

/// POST pre-encoded protobuf bytes (for messages we hand-encode via `wire`)
pub async fn post_raw_protobuf(app: &AppHandle, endpoint: &str, body: &[u8]) -> Result<bytes::Bytes, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        return native_request(
            &bearer?,
            Method::POST,
            endpoint,
            &[("Content-Type", "application/x-protobuf"), ("Accept", "application/x-protobuf")],
            Some(body.to_vec()),
        )
        .await;
    }
    let s = session(app).await?;
    let mut headers = HeaderMap::new();
    headers.insert(reqwest::header::CONTENT_TYPE, "application/x-protobuf".parse().unwrap());
    headers.insert(reqwest::header::ACCEPT, "application/x-protobuf".parse().unwrap());
    s.spclient()
        .request(&Method::POST, endpoint, Some(headers), Some(body))
        .await
        .map_err(map_err)
}

/// the signed-in user's canonical spotify username (what spclient paths want)
pub async fn username(app: &AppHandle) -> Result<String, AppError> {
    if let Some(bearer) = native_bearer(app).await {
        let bearer = bearer?;
        if !bearer.username.is_empty() {
            return Ok(bearer.username);
        }
        return crate::native::webapi::username(&bearer.token).await;
    }
    Ok(session(app).await?.username())
}

/// the signed-in user's username for keying cached pages, without waiting on
/// the session. sign-in stores the account id (`spotify_user_id`), the same
/// canonical username the session reports; a cold start that went through
/// `username` sat behind the whole access-point connect (the warm-up holds the
/// playback lock while it connects) just to look up a page it already had.
pub async fn account_username(app: &AppHandle) -> Result<String, AppError> {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(Some(id)) = crate::auth::get_setting_value(&state.db, "spotify_user_id").await {
            if !id.trim().is_empty() {
                return Ok(id);
            }
        }
    }
    username(app).await
}

/// a first-party bearer token (login5) plus the matching client-token. this is
/// the pair the official client sends to api-partner / pathfinder
pub async fn first_party_tokens(app: &AppHandle) -> Result<(String, String), AppError> {
    if let Some(bearer) = native_bearer(app).await {
        // first-party already; pathfinder takes it without a client-token
        return Ok((bearer?.token, String::new()));
    }
    let s = session(app).await?;
    let token = s.login5().auth_token().await.map_err(map_err)?;
    let client_token = s.spclient().client_token().await.map_err(map_err)?;
    Ok((token.access_token, client_token))
}

/// spotify's image cdn url for a raw image file id
pub fn image_url(file_id: &[u8]) -> Option<String> {
    if file_id.is_empty() {
        return None;
    }
    const HEX_CHARS: &[u8; 16] = b"0123456789abcdef";
    const PREFIX: &str = "https://i.scdn.co/image/";
    let mut s = String::with_capacity(PREFIX.len() + file_id.len() * 2);
    s.push_str(PREFIX);
    for &b in file_id {
        s.push(HEX_CHARS[(b >> 4) as usize] as char);
        s.push(HEX_CHARS[(b & 0x0f) as usize] as char);
    }
    Some(s)
}

/// a playlist's cover from its playlist4 attributes. `picture` is only set
/// when someone uploaded a custom image; spotify-made lists (blends, daily
/// mixes, radios, "This Is", seed mixes) leave it empty and carry a rendered
/// cover in `picture_size` instead, keyed default/small/large/xlarge
pub fn list_picture(
    a: &librespot_protocol::playlist4_external::ListAttributes,
) -> Option<String> {
    if a.has_picture() {
        if let Some(url) = image_url(a.picture()) {
            return Some(url);
        }
    }
    let sizes = &a.picture_size;
    ["default", "large", "xlarge", "small"]
        .iter()
        .find_map(|want| sizes.iter().find(|p| p.target_name() == *want))
        .or_else(|| sizes.first())
        .map(|p| p.url().to_string())
        .filter(|u| !u.is_empty())
}

/// `spotify:image:<hex>` / bare hex / full url -> https url
pub fn image_uri_to_url(uri: &str) -> Option<String> {
    if uri.starts_with("http") {
        return Some(uri.to_string());
    }
    let id = uri.strip_prefix("spotify:image:").unwrap_or(uri);
    if id.is_empty() {
        return None;
    }
    Some(format!("https://i.scdn.co/image/{id}"))
}

/// last path segment of a spotify uri ("spotify:track:abc" -> "abc")
pub fn uri_id(uri: &str) -> &str {
    uri.rsplit(':').next().unwrap_or(uri)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_helpers() {
        assert_eq!(
            image_url(&[0xab, 0x67, 0x01]).as_deref(),
            Some("https://i.scdn.co/image/ab6701")
        );
        let id_20 = [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc];
        assert_eq!(
            image_url(&id_20).as_deref(),
            Some("https://i.scdn.co/image/123456789abcdef0112233445566778899aabbcc")
        );
        assert_eq!(image_url(&[]), None);
        assert_eq!(
            image_uri_to_url("spotify:image:ab67").as_deref(),
            Some("https://i.scdn.co/image/ab67")
        );
        assert_eq!(uri_id("spotify:track:abc"), "abc");
        assert_eq!(uri_id("abc"), "abc");
    }

    #[test]
    fn list_picture_prefers_upload_then_default_size() {
        use librespot_protocol::playlist4_external::{ListAttributes, PictureSize};
        let size = |name: &str, url: &str| {
            let mut p = PictureSize::new();
            p.set_target_name(name.into());
            p.set_url(url.into());
            p
        };

        // blend / daily mix shape: no upload, rendered covers by size
        let mut a = ListAttributes::new();
        a.picture_size.push(size("small", "https://x/small"));
        a.picture_size.push(size("default", "https://x/default"));
        assert_eq!(list_picture(&a).as_deref(), Some("https://x/default"));

        // an uploaded picture wins
        a.set_picture(vec![0xab, 0x67]);
        assert_eq!(list_picture(&a).as_deref(), Some("https://i.scdn.co/image/ab67"));

        // unknown size names still give something
        let mut b = ListAttributes::new();
        b.picture_size.push(size("weird", "https://x/weird"));
        assert_eq!(list_picture(&b).as_deref(), Some("https://x/weird"));

        assert_eq!(list_picture(&ListAttributes::new()), None);
    }
}
