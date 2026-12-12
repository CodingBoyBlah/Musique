//! Editing your own profile, as the official clients do it:
//! - the display name: `/identity/v3/user/username/<user>` with a protobuf
//!   update (field mask "name" + the new value)
//! - the photo: upload the JPEG to image-upload.spotify.com for a token, then
//!   `/identity/v3/profile-image/<user>/<token>`; DELETE on the same path
//!   without a token removes it.

use tauri::AppHandle;

use crate::{errors::AppError, internal::spclient, native::proto::Msg};

const PROFILE_IMAGE_UPLOAD: &str = "https://image-upload.spotify.com/v4/user-profile";

fn component(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

pub(crate) fn name_update(name: &str) -> Vec<u8> {
    Msg::new()
        .msg(1, Msg::new().string(1, "name"))
        .msg(2, Msg::new().msg(2, Msg::new().string(1, name)))
        .into_vec()
}

#[tauri::command]
pub async fn set_display_name(app: AppHandle, name: String) -> Result<(), AppError> {
    if crate::apple::is_active() {
        return Err(AppError::InvalidInput("Apple Music profiles are edited in Apple's apps".into()));
    }
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 32 || name.chars().any(char::is_control) {
        return Err(AppError::InvalidInput("A name needs 1 to 32 characters".into()));
    }
    let user = spclient::username(&app).await?;
    spclient::post_raw_protobuf(&app, &format!("/identity/v3/user/username/{}", component(&user)), &name_update(name)).await?;
    Ok(())
}

/// a JPEG (at least 300×300, under 10 MB) as the profile picture
#[tauri::command]
pub async fn set_profile_image(app: AppHandle, jpeg: Vec<u8>) -> Result<(), AppError> {
    if crate::apple::is_active() {
        return Err(AppError::InvalidInput("Apple Music profiles are edited in Apple's apps".into()));
    }
    if jpeg.len() < 4 || jpeg.len() > 10 * 1024 * 1024 || jpeg[..2] != [0xFF, 0xD8] {
        return Err(AppError::InvalidInput("The photo must be a JPEG under 10 MB".into()));
    }
    let (token, client_token) = spclient::first_party_tokens(&app).await?;
    let mut req = crate::http::client()
        .post(PROFILE_IMAGE_UPLOAD)
        .bearer_auth(&token)
        .header("accept", "application/json")
        .header("content-type", "image/jpeg")
        .header("app-platform", "WebPlayer")
        .timeout(std::time::Duration::from_secs(60))
        .body(jpeg);
    if !client_token.is_empty() {
        req = req.header("client-token", client_token);
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        return Err(AppError::Network(format!("Spotify didn't take the photo ({})", resp.status())));
    }
    let reply: serde_json::Value = resp.json().await.map_err(|e| AppError::Network(format!("upload reply: {e}")))?;
    let upload = reply
        .get("uploadToken")
        .and_then(|t| t.as_str())
        .filter(|t| !t.is_empty())
        .ok_or_else(|| AppError::Network("Spotify didn't accept the photo".into()))?;
    let user = spclient::username(&app).await?;
    spclient::send_json(
        &app,
        reqwest::Method::POST,
        &format!("/identity/v3/profile-image/{}/{}", component(&user), component(upload)),
        None,
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn remove_profile_image(app: AppHandle) -> Result<(), AppError> {
    if crate::apple::is_active() {
        return Err(AppError::InvalidInput("Apple Music profiles are edited in Apple's apps".into()));
    }
    let user = spclient::username(&app).await?;
    spclient::send_json(&app, reqwest::Method::DELETE, &format!("/identity/v3/profile-image/{}", component(&user)), None).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::proto::Fields;

    #[test]
    fn name_update_has_the_mask_and_the_value() {
        let raw = name_update("New Name");
        let f = Fields::parse(&raw).unwrap();
        assert_eq!(f.msg(1).unwrap().string(1), Some("name"));
        assert_eq!(f.msg(2).unwrap().msg(2).unwrap().string(1), Some("New Name"));
    }
}
