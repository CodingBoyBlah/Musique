//! The bearer the native engine sends: who is signed in, and how.
//!
//! Two ways in, both ending in a first-party token for Spotify's desktop client
//! (`auth::PLAYBACK_CLIENT_ID`):
//!
//! 1. The native sign-in: one browser tab ("Spotify for Desktop"), PKCE, no
//!    client id or secret asked of anyone. Its access/refresh tokens are the
//!    app's main tokens, renewed by `auth::get_valid_token` like any others.
//! 2. A sign-in carried over from the librespot engine: librespot's saved
//!    reusable credential, traded for a bearer through login5. Switching
//!    engines therefore never sends the listener back to the browser.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use base64::Engine as _;
use sqlx::SqlitePool;
use tauri::{AppHandle, Manager};
use tokio::sync::{Mutex, RwLock};

use crate::{auth, errors::AppError, state::AuthState};

/// A usable bearer and whose it is.
#[derive(Clone, Debug)]
pub struct Bearer {
    pub token:     String,
    /// The account's canonical username, when known (empty: trust the token).
    pub username:  String,
    pub device_id: String,
}

struct Carried {
    token:    String,
    username: String,
    expires:  Instant,
}

static CARRIED: Mutex<Option<Carried>> = Mutex::const_new(None);

/// Forget the carried-over bearer (sign-out, account switch).
pub async fn reset() {
    *CARRIED.lock().await = None;
}

/// Whether the app's own tokens were minted for the desktop client id.
pub async fn native_grant(pool: &SqlitePool) -> bool {
    auth::get_setting_value(pool, "spotify_auth_client_id")
        .await
        .ok()
        .flatten()
        .is_some_and(|id| id.trim() == auth::PLAYBACK_CLIENT_ID)
}

/// This install's Connect device id for the native engine: 40 hex characters,
/// made once and kept, distinct from librespot's so the two never collide in
/// the device list while switching.
pub async fn device_id(pool: &SqlitePool) -> String {
    if let Ok(Some(id)) = auth::get_setting_value(pool, "native_device_id").await {
        if id.len() == 40 && id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return id;
        }
    }
    let mut bytes = [0u8; 20];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut bytes);
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let _ = auth::upsert_setting(pool, "native_device_id", &id).await;
    id
}

pub fn credentials_file(app_data: &Path) -> PathBuf {
    app_data.join("credentials").join("credentials.json")
}

/// librespot's saved credential: `{username, auth_type, auth_data}`.
fn saved_credential(file: &Path) -> Option<(String, Vec<u8>)> {
    let body = std::fs::read(file).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&body).ok()?;
    // AUTHENTICATION_STORED_SPOTIFY_CREDENTIALS
    if v["auth_type"].as_i64() != Some(1) {
        return None;
    }
    let username = v["username"].as_str().filter(|u| !u.is_empty())?.to_string();
    let data = base64::engine::general_purpose::STANDARD
        .decode(v["auth_data"].as_str()?)
        .ok()?;
    Some((username, data))
}

/// Whether a bearer can be had without the browser.
pub async fn available(pool: &SqlitePool, auth_state: &RwLock<AuthState>, app_data: &Path) -> bool {
    let signed_in = auth_state.read().await.refresh_token.is_some();
    signed_in && (native_grant(pool).await || saved_credential(&credentials_file(app_data)).is_some())
}

/// A bearer for the native engine.
pub async fn bearer_with(
    pool: &SqlitePool,
    auth_state: &RwLock<AuthState>,
    app_data: &Path,
) -> Result<Bearer, AppError> {
    let device_id = device_id(pool).await;
    if native_grant(pool).await {
        let token = auth::get_valid_token(pool, auth_state).await?;
        return Ok(Bearer { token, username: String::new(), device_id });
    }

    let mut carried = CARRIED.lock().await;
    if let Some(c) = carried.as_ref() {
        if c.expires > Instant::now() {
            return Ok(Bearer { token: c.token.clone(), username: c.username.clone(), device_id });
        }
    }
    let file = credentials_file(app_data);
    let (username, credential) = tokio::task::spawn_blocking(move || saved_credential(&file))
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            AppError::Auth("The native Spotify engine needs you to sign in again (one browser tab).".into())
        })?;
    let granted = super::login5::login(auth::PLAYBACK_CLIENT_ID, &device_id, &username, &credential).await?;
    let lifetime = granted.lifetime.saturating_sub(Duration::from_secs(60));
    *carried = Some(Carried {
        token:    granted.access_token.clone(),
        username: granted.username.clone(),
        expires:  Instant::now() + lifetime,
    });
    eprintln!("[native] carried the librespot sign-in over through login5");
    Ok(Bearer { token: granted.access_token, username: granted.username, device_id })
}

pub async fn bearer(app: &AppHandle) -> Result<Bearer, AppError> {
    let (pool, auth_state) = {
        let s = app.state::<crate::state::AppState>();
        (s.db.clone(), s.auth.clone())
    };
    let app_data = app.path().app_data_dir().unwrap_or_else(|_| PathBuf::from("."));
    bearer_with(&pool, &auth_state, &app_data).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_librespots_saved_credential() {
        let dir = std::env::temp_dir().join(format!("musique-native-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("credentials.json");
        std::fs::write(&file, r#"{"username":"listener","auth_type":1,"auth_data":"AQID"}"#).unwrap();
        assert_eq!(saved_credential(&file), Some(("listener".into(), vec![1, 2, 3])));
        std::fs::write(&file, r#"{"username":"listener","auth_type":3,"auth_data":"AQID"}"#).unwrap();
        assert_eq!(saved_credential(&file), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
