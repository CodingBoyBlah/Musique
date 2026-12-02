//! Playing a Spotify track through the native engine.
//!
//! The audio goes through the same local player Apple Music and YouTube use
//! (`playback::youtube::YtPlayback`, its prebuffer thread and playout ring),
//! so position events, lyrics timing, volume, EQ and media keys all behave the
//! same. This file only fetches and decrypts (`audio`) and hands the decoder
//! over; `commands::playback` routes the transport commands here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use super::audio::{self, Decrypted, Opened};
use super::{spclient, token};
use crate::{errors::AppError, state::AppState};

/// Bumped by every load and pause, so a load that finishes after a newer
/// command never starts its audio over it.
static REQUEST: AtomicU64 = AtomicU64::new(0);

/// Tracks opened ahead of time (the queue's next), by track id.
static PREPARED: Mutex<Option<HashMap<String, (Instant, Opened)>>> = Mutex::new(None);
const PREPARED_TTL: Duration = Duration::from_secs(10 * 60);
const PREPARED_MAX: usize = 3;

/// The stream playing now, so a seek can fetch its bytes first.
struct Active {
    id:          String,
    handle:      crate::episode_audio::remote::RemoteHandle,
    len:         u64,
    duration_ms: u64,
}
static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);

/// Length of `id` if it is the stream playing now.
pub fn duration_of(id: &str) -> u64 {
    ACTIVE.lock().unwrap().as_ref().filter(|a| a.id == id).map_or(0, |a| a.duration_ms)
}

pub fn claim() -> u64 {
    REQUEST.fetch_add(1, Ordering::SeqCst) + 1
}

fn current(ticket: u64) -> bool {
    REQUEST.load(Ordering::SeqCst) == ticket
}

fn bare_id(id: &str) -> &str {
    id.rsplit(':').next().unwrap_or(id)
}

/// Resolve, key and start downloading `id`.
async fn open(app: &AppHandle, id: &str) -> Result<Opened, AppError> {
    let pool = app.state::<AppState>().db.clone();
    let bearer = token::bearer(app).await?;
    let (endpoints, kbps) = tokio::join!(spclient::endpoints(), super::bitrate(&pool));
    let endpoints = endpoints?;
    let resolved = audio::resolve(&bearer, id, kbps).await?;
    let (urls, key) = tokio::join!(audio::cdn_urls(&bearer, &resolved), audio::key(&bearer, &endpoints, &resolved));
    audio::open_stream(&urls?, key?, resolved).await
}

fn take_prepared(id: &str) -> Option<Opened> {
    let mut prepared = PREPARED.lock().unwrap();
    let map = prepared.as_mut()?;
    map.retain(|_, (at, _)| at.elapsed() < PREPARED_TTL);
    map.remove(id).map(|(_, opened)| opened)
}

/// Open the queue's next track ahead of time, so it starts at once.
pub async fn preload(app: &AppHandle, id: &str) {
    let id = bare_id(id);
    if audio::gid(id).is_none() {
        return;
    }
    if PREPARED.lock().unwrap().as_ref().is_some_and(|m| m.contains_key(id)) {
        return;
    }
    match open(app, id).await {
        Ok(opened) => {
            let mut prepared = PREPARED.lock().unwrap();
            let map = prepared.get_or_insert_with(HashMap::new);
            if map.len() >= PREPARED_MAX {
                if let Some(oldest) = map.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                    map.remove(&oldest);
                }
            }
            map.insert(id.to_string(), (Instant::now(), opened));
            eprintln!("[native] preloaded {id}");
        }
        Err(e) => eprintln!("[native] preload {id}: {e}"),
    }
}

/// Forget everything opened ahead (quality change, sign-out).
pub fn clear_prepared() {
    *PREPARED.lock().unwrap() = None;
}

/// Whether an error means the track itself can't play (rather than the
/// network or the sign-in failing).
fn unplayable(e: &AppError) -> bool {
    matches!(e, AppError::Playback(m) if m.contains("isn't available") || m.contains("denied") || m.contains("didn't grant"))
}

/// Load `id` and play it from `position_ms`.
pub async fn play(app: &AppHandle, id: &str, position_ms: u32) -> Result<(), AppError> {
    load(app, id, position_ms, false).await
}

/// Load `id` at `position_ms`, playing or paused there (a jam guest's paused
/// handover, so the host's resume and seek then act on the right song).
pub async fn load(app: &AppHandle, id: &str, position_ms: u32, paused: bool) -> Result<(), AppError> {
    let asked = Instant::now();
    let track_id = bare_id(id).to_string();
    let ticket = claim();
    crate::commands::playback::ensure_local_player(app).await?;
    let yt = app.state::<AppState>().yt.clone();
    {
        let guard = yt.lock().await;
        if !current(ticket) {
            return Ok(());
        }
        if let Some(player) = guard.as_ref() {
            player.pause()?;
        }
    }

    let opened = match take_prepared(&track_id) {
        Some(o) => o,
        None => match open(app, &track_id).await {
            Ok(o) => o,
            Err(e) if unplayable(&e) => {
                eprintln!("[native] {track_id} unavailable: {e}");
                // a newer load took over meanwhile: this one must not skip it
                if !current(ticket) {
                    return Ok(());
                }
                let _ = app.emit(
                    "player:event",
                    crate::playback::PlayerMsg::Unavailable { track_id: Some(track_id.clone()) },
                );
                return Ok(());
            }
            Err(e) => return Err(e),
        },
    };
    if !current(ticket) {
        eprintln!("[native] dropping superseded load of {track_id}");
        return Ok(());
    }
    let loaded = asked.elapsed();
    let duration_ms = opened.resolved.duration_ms;
    let pool = app.state::<AppState>().db.clone();
    let normalise = crate::auth::get_setting_value(&pool, "audio_normalisation")
        .await
        .ok()
        .flatten()
        .is_some_and(|v| v == "1");
    let gain = if normalise { audio::normalisation_gain(opened.replay_gain) } else { 1.0 };
    let handle = opened.handle.clone();
    let len = opened.reader.len();
    if position_ms > 0 {
        if let Some(byte) = audio::byte_for(len, duration_ms, position_ms) {
            handle.prefetch(byte, Duration::from_secs(4)).await;
        }
    }

    let reader = opened.reader;
    let decoder = tokio::task::spawn_blocking(move || open_decoder(reader, position_ms))
        .await
        .map_err(|e| AppError::Playback(format!("decoder task: {e}")))??;
    if !current(ticket) {
        eprintln!("[native] dropping superseded load of {track_id}");
        return Ok(());
    }

    let guard = yt.lock().await;
    if !current(ticket) {
        return Ok(());
    }
    if let Some(player) = guard.as_ref() {
        player.play_source(&track_id, decoder, duration_ms, gain, position_ms);
        if paused {
            player.pause()?;
        }
    }
    drop(guard);
    *ACTIVE.lock().unwrap() = Some(Active { id: track_id.clone(), handle, len, duration_ms });
    eprintln!(
        "[native] {track_id} playing in {}ms (load {}ms, {} kbps)",
        asked.elapsed().as_millis(),
        loaded.as_millis(),
        opened.resolved.kbps()
    );
    super::connect::poke();
    Ok(())
}

/// The Ogg decoder over the decrypted stream, at `position_ms`. Blocking: it
/// reads the stream's head (and the bytes at the seek target).
fn open_decoder(reader: Decrypted, position_ms: u32) -> Result<rodio::Decoder<Decrypted>, AppError> {
    use rodio::Source;
    let len = reader.len();
    let mut decoder = rodio::Decoder::builder()
        .with_data(reader)
        .with_byte_len(len)
        .with_seekable(true)
        .with_gapless(true)
        .with_mime_type("audio/ogg")
        .build()
        .map_err(|e| AppError::Playback(format!("decode: {e}")))?;
    if position_ms > 0 {
        if let Err(e) = decoder.try_seek(Duration::from_millis(position_ms as u64)) {
            // plays from the top rather than not at all
            eprintln!("[native] start seek to {position_ms}ms failed: {e}");
        }
    }
    Ok(decoder)
}

pub async fn pause(app: &AppHandle) -> Result<(), AppError> {
    claim();
    let yt = app.state::<AppState>().yt.clone();
    let guard = yt.lock().await;
    if let Some(player) = guard.as_ref() {
        player.pause()?;
    }
    drop(guard);
    super::connect::poke();
    Ok(())
}

pub async fn resume(app: &AppHandle) -> Result<(), AppError> {
    let (ended, track) = {
        let yt = app.state::<AppState>().yt.clone();
        let guard = yt.lock().await;
        match guard.as_ref() {
            Some(p) => (p.is_ended(), p.current_track()),
            None => (false, None),
        }
    };
    match (ended, track) {
        (true, Some(id)) => play(app, &id, 0).await,
        (false, Some(_)) => {
            claim();
            let yt = app.state::<AppState>().yt.clone();
            let guard = yt.lock().await;
            if let Some(player) = guard.as_ref() {
                player.resume()?;
            }
            drop(guard);
            super::connect::poke();
            Ok(())
        }
        (_, None) => Ok(()),
    }
}

/// The ▶ button: carry on with `id` if it is what's loaded, else load it.
pub async fn resume_or_play(app: &AppHandle, id: &str, position_ms: u32) -> Result<(), AppError> {
    let track_id = bare_id(id);
    let (resumable, drifted) = {
        let yt = app.state::<AppState>().yt.clone();
        let guard = yt.lock().await;
        match guard.as_ref() {
            Some(p) if p.current_track().as_deref() == Some(track_id) && !p.is_ended() => {
                (true, position_ms > 0 && p.position_ms().abs_diff(position_ms) > 2000)
            }
            _ => (false, false),
        }
    };
    if !resumable {
        return play(app, track_id, position_ms).await;
    }
    if drifted {
        seek(app, position_ms).await?;
    }
    claim();
    let yt = app.state::<AppState>().yt.clone();
    let guard = yt.lock().await;
    if let Some(player) = guard.as_ref() {
        player.resume()?;
    }
    drop(guard);
    super::connect::poke();
    Ok(())
}

pub async fn seek(app: &AppHandle, position_ms: u32) -> Result<(), AppError> {
    let (ended, track) = {
        let yt = app.state::<AppState>().yt.clone();
        let guard = yt.lock().await;
        match guard.as_ref() {
            Some(p) => (p.is_ended(), p.current_track()),
            None => return Ok(()),
        }
    };
    let Some(id) = track else { return Ok(()) };
    if ended {
        return play(app, &id, position_ms).await;
    }
    // fetch the bytes around the target before the decoder goes looking
    let target = ACTIVE
        .lock()
        .unwrap()
        .as_ref()
        .filter(|a| a.id == id)
        .and_then(|a| audio::byte_for(a.len, a.duration_ms, position_ms).map(|b| (a.handle.clone(), b)));
    let yt = app.state::<AppState>().yt.clone();
    {
        let guard = yt.lock().await;
        if let Some(player) = guard.as_ref() {
            player.seek(position_ms)?;
        }
    }
    if let Some((handle, byte)) = target {
        handle.prefetch(byte, Duration::from_secs(6)).await;
    }
    super::connect::poke();
    Ok(())
}
