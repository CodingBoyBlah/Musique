//! Settings -> Storage: what Musique keeps on disk, and clearing what can go.
//!
//! The audio cache holds tracks exactly as Spotify's CDN serves them,
//! encrypted. Their keys are fetched from a live session on every play and are
//! never written to disk, so cached tracks cannot be played offline - keeping
//! keys or decrypted audio around would be getting round Spotify's protection.
//! "Keep played tracks" decides whether the cache is used at all.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::{
    commands::playback::{save_setting, setting_value},
    errors::AppError,
    state::AppState,
};

const DB_FILE: &str = "spotify-client.db";

fn storage_err(e: impl std::fmt::Display) -> AppError {
    AppError::NotFound(format!("storage: {e}"))
}

#[derive(Debug, Serialize, Default, PartialEq)]
pub struct StorageUsage {
    /// Spotify tracks kept for instant replays (librespot's cache).
    pub audio_cache_bytes: u64,
    /// The library, history and settings database, with its journal.
    pub database_bytes: u64,
    /// Copies of a database that failed to open, set aside at startup.
    pub old_backups_bytes: u64,
    /// The web view's own cache: artwork and other images, page storage.
    pub web_cache_bytes: u64,
}

fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else { return 0 };
    entries
        .flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_size(&e.path()),
            Ok(t) if t.is_file() => e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

/// The database's own files, and the quarantined copies beside it.
fn database_files(data_dir: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut live = Vec::new();
    let mut backups = Vec::new();
    let Ok(entries) = std::fs::read_dir(data_dir) else { return (live, backups) };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.starts_with(DB_FILE) || !e.path().is_file() {
            continue;
        }
        if name.contains(".corrupt-") {
            backups.push(e.path());
        } else {
            live.push(e.path());
        }
    }
    (live, backups)
}

fn file_size(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

/// Where the web view keeps its data on this platform.
fn web_cache_dirs(app: &AppHandle) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(local) = app.path().app_local_data_dir() {
        // WebView2 (Windows)
        dirs.push(local.join("EBWebView"));
    }
    if let Ok(cache) = app.path().app_cache_dir() {
        // WebKitGTK (Linux) and WKWebView's caches (macOS)
        dirs.push(cache);
    }
    dirs.retain(|d| d.is_dir());
    dirs.dedup();
    dirs
}

pub fn usage_in(data_dir: &Path, web_dirs: &[PathBuf]) -> StorageUsage {
    let (live, backups) = database_files(data_dir);
    StorageUsage {
        audio_cache_bytes: dir_size(&data_dir.join("audio_cache")),
        database_bytes: live.iter().map(|p| file_size(p)).sum(),
        old_backups_bytes: backups.iter().map(|p| file_size(p)).sum(),
        web_cache_bytes: web_dirs.iter().map(|d| dir_size(d)).sum(),
    }
}

#[tauri::command]
pub async fn get_storage_usage(app: AppHandle) -> Result<StorageUsage, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|e| storage_err(e))?;
    let web = web_cache_dirs(&app);
    tokio::task::spawn_blocking(move || usage_in(&data_dir, &web))
        .await
        .map_err(|e| storage_err(e))
}

/// Empty the audio cache. Files the player has open are skipped; they go the
/// next time.
fn clear_dir_files(dir: &Path) -> u64 {
    let mut freed = 0;
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    for e in entries.flatten() {
        let p = e.path();
        if p.is_dir() {
            freed += clear_dir_files(&p);
            let _ = std::fs::remove_dir(&p);
        } else {
            let len = file_size(&p);
            if std::fs::remove_file(&p).is_ok() {
                freed += len;
            }
        }
    }
    freed
}

#[tauri::command]
pub async fn clear_audio_cache(app: AppHandle) -> Result<StorageUsage, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|e| storage_err(e))?;
    let cache = data_dir.join("audio_cache");
    let freed = tokio::task::spawn_blocking(move || clear_dir_files(&cache))
        .await
        .map_err(|e| storage_err(e))?;
    eprintln!("[storage] cleared {freed} bytes of audio cache");
    get_storage_usage(app).await
}

#[tauri::command]
pub async fn clear_old_backups(app: AppHandle) -> Result<StorageUsage, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|e| storage_err(e))?;
    let (_, backups) = database_files(&data_dir);
    for p in backups {
        if let Err(e) = std::fs::remove_file(&p) {
            eprintln!("[storage] could not remove {}: {e}", p.display());
        }
    }
    get_storage_usage(app).await
}

/// Whether played tracks are kept in the audio cache (on unless turned off).
pub async fn keep_played_tracks(pool: &sqlx::SqlitePool) -> bool {
    setting_value(pool, "keep_played_tracks").await.as_deref() != Some("0")
}

#[tauri::command]
pub async fn get_keep_played_tracks(app: AppHandle) -> Result<bool, AppError> {
    let pool = app.state::<AppState>().db.clone();
    Ok(keep_played_tracks(&pool).await)
}

/// Like the cache limit, the cache is the player's from the moment it is
/// built: the change takes hold with the next session - at once when nothing
/// is playing, after this track otherwise.
#[tauri::command]
pub async fn set_keep_played_tracks(app: AppHandle, enabled: bool) -> Result<(), AppError> {
    let s = app.state::<AppState>();
    let pool = s.db.clone();
    let playback = s.playback.clone();
    drop(s);
    save_setting(&pool, "keep_played_tracks", if enabled { "1" } else { "0" }).await?;
    let mut guard = playback.lock().await;
    let playing = guard.as_ref().map(|i| i.is_playing()).unwrap_or(false);
    if !playing {
        *guard = None;
    } else if let Some(inner) = guard.as_ref() {
        inner.needs_rebuild.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_each_kind_of_file_where_it_belongs() {
        let root = std::env::temp_dir().join(format!("musique-storage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let audio = root.join("audio_cache").join("2a");
        let web = root.join("web");
        std::fs::create_dir_all(&audio).unwrap();
        std::fs::create_dir_all(&web).unwrap();
        std::fs::write(audio.join("track"), vec![0u8; 1000]).unwrap();
        std::fs::write(root.join(DB_FILE), vec![0u8; 300]).unwrap();
        std::fs::write(root.join(format!("{DB_FILE}-wal")), vec![0u8; 20]).unwrap();
        std::fs::write(root.join(format!("{DB_FILE}.corrupt-17")), vec![0u8; 50]).unwrap();
        std::fs::write(root.join("instance.lock"), b"1").unwrap();
        std::fs::write(web.join("img"), vec![0u8; 7]).unwrap();

        let u = usage_in(&root, &[web.clone()]);
        assert_eq!(
            u,
            StorageUsage { audio_cache_bytes: 1000, database_bytes: 320, old_backups_bytes: 50, web_cache_bytes: 7 }
        );

        assert_eq!(clear_dir_files(&root.join("audio_cache")), 1000);
        assert_eq!(usage_in(&root, &[web]).audio_cache_bytes, 0);
        assert!(root.join("audio_cache").is_dir(), "the cache folder itself stays");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
