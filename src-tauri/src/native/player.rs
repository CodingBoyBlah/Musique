//! Playing a Spotify track through the native engine.
//!
//! The audio goes through the same local player Apple Music and YouTube use
//! (`playback::youtube::YtPlayback`, its prebuffer thread and playout ring),
//! so position events, lyrics timing, volume, EQ and media keys all behave the
//! same. This file only fetches and decrypts (`audio`) and hands the decoder
//! over; `commands::playback` routes the transport commands here.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use super::audio::{self, Decrypted, Opened};
use crate::episode_audio::remote::{RemoteFile, RemoteHandle};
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
    handle:      RemoteHandle,
    /// bytes in front of the audio (Spotify's Vorbis header, else 0)
    header:      u64,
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

pub fn is_current(ticket: u64) -> bool {
    current(ticket)
}

fn bare_id(id: &str) -> &str {
    id.rsplit(':').next().unwrap_or(id)
}

fn is_episode(id: &str) -> bool {
    id.starts_with("spotify:episode:")
}

/// The id the local player reports: a song's bare id, an episode's whole URI
/// (what the YouTube path always reported for episodes).
fn player_id(id: &str) -> &str {
    if is_episode(id) { id } else { bare_id(id) }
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
    // an episode streams from its first chunk; nothing to gain ahead
    if is_episode(id) {
        return;
    }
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
    let track_id = player_id(id).to_string();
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

    if is_episode(&track_id) {
        return load_episode(app, &track_id, position_ms, paused, ticket, asked).await;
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
        if let Some(byte) = audio::byte_for(audio::HEADER_LEN, len, duration_ms, position_ms) {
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
    *ACTIVE.lock().unwrap() = Some(Active { id: track_id.clone(), handle, header: audio::HEADER_LEN, len, duration_ms });
    eprintln!(
        "[native] {track_id} playing in {}ms (load {}ms, {} kbps)",
        asked.elapsed().as_millis(),
        loaded.as_millis(),
        opened.resolved.kbps()
    );
    super::connect::poke();
    Ok(())
}

/// Load a podcast episode from Spotify's own audio, the way librespot does:
/// a Spotify-hosted file through the same storage-resolve, key and decrypt
/// path as a song, or the publisher's file for a show hosted elsewhere. It
/// plays as an episode (`play_episode`: podcast speed, its own clock), so
/// position, seek and end-of-track events are the songs' own. When Spotify
/// has no playable audio for it, or what it has won't key or decode, the
/// show's feed or YouTube (the path every episode took before) plays it.
async fn load_episode(
    app: &AppHandle,
    id: &str,
    position_ms: u32,
    paused: bool,
    ticket: u64,
    asked: Instant,
) -> Result<(), AppError> {
    let elsewhere = |why: String| async move {
        if !current(ticket) {
            return Ok(());
        }
        eprintln!("[native] {id}: {why}, trying its feed");
        crate::commands::playback::episode_elsewhere(app, id, position_ms, paused, ticket).await
    };
    let opened = match open_episode(app, id).await {
        Ok(Some(o)) => o,
        Ok(None) => return elsewhere("Spotify has no audio for it".into()).await,
        Err(e) => return elsewhere(format!("Spotify's audio failed ({e})")).await,
    };
    if !current(ticket) {
        eprintln!("[native] dropping superseded load of {id}");
        return Ok(());
    }
    let loaded = asked.elapsed();
    let EpisodeOpened { input, handle, duration_ms, header, len, how } = opened;
    if position_ms > 0 {
        if let Some(byte) = audio::byte_for(header, len, duration_ms, position_ms) {
            handle.prefetch(byte, Duration::from_secs(8)).await;
        }
    }
    let clock = Arc::new(AtomicU64::new(0));
    let source_clock = Arc::clone(&clock);
    // probing and the first seek read the file, which can wait on the network
    let decoded = tokio::task::spawn_blocking(move || -> Result<_, AppError> {
        let (mut decoder, segments) = episode_decoder(input)?;
        let mut start = 0u32;
        if position_ms > 0 {
            match decoder.try_seek(Duration::from_millis(position_ms as u64)) {
                Ok(()) => start = position_ms,
                // plays from the top rather than not at all
                Err(e) => eprintln!("[native] episode seek to {position_ms}ms on load failed: {e}"),
            }
        }
        Ok((crate::episode_audio::source::EpisodeSource::new(decoder, source_clock, start as u64), segments, start))
    })
    .await
    .map_err(|e| AppError::Playback(format!("decoder task: {e}")))
    .and_then(|r| r);
    // a file the decoder can't read (an outside AAC or HLS, say) still plays
    // from the feed
    let (source, segments, started_at) = match decoded {
        Ok(d) => d,
        Err(e) => return elsewhere(format!("{how} won't decode ({e})")).await,
    };
    if !current(ticket) {
        eprintln!("[native] dropping superseded load of {id}");
        return Ok(());
    }

    let stream = crate::playback::youtube::EpisodeStream { handle: handle.clone(), duration_ms, segments };
    let yt = app.state::<AppState>().yt.clone();
    let guard = yt.lock().await;
    if !current(ticket) {
        return Ok(());
    }
    if let Some(player) = guard.as_ref() {
        player.play_episode(id, source, clock, stream, started_at);
        if paused {
            player.pause()?;
        }
    }
    drop(guard);
    *ACTIVE.lock().unwrap() = Some(Active { id: id.to_string(), handle, header, len, duration_ms });
    eprintln!(
        "[native] episode {id} playing in {}ms (load {}ms, {how})",
        asked.elapsed().as_millis(),
        loaded.as_millis()
    );
    super::connect::poke();
    Ok(())
}

/// What an episode's decoder reads.
pub enum EpisodeInput {
    /// Spotify's file, decrypted, with its container type
    Spotify(Decrypted, &'static str),
    /// the publisher's file, with the type its server named
    Remote(RemoteFile, Option<String>),
}

pub struct EpisodeOpened {
    pub input:       EpisodeInput,
    pub handle:      RemoteHandle,
    pub duration_ms: u64,
    /// bytes in front of the audio stream, and its length (seek aiming)
    pub header:      u64,
    pub len:         u64,
    /// which path, for the log
    pub how:         String,
}

/// Resolve and start downloading an episode; `None` when Spotify has no
/// audio for it.
async fn open_episode(app: &AppHandle, id: &str) -> Result<Option<EpisodeOpened>, AppError> {
    let pool = app.state::<AppState>().db.clone();
    let bearer = token::bearer(app).await?;
    let kbps = super::bitrate(&pool).await;
    open_episode_with(&bearer, id, kbps).await
}

/// `open_episode` for a given bearer (the probe has no app).
pub async fn open_episode_with(bearer: &token::Bearer, id: &str, kbps: u32) -> Result<Option<EpisodeOpened>, AppError> {
    match audio::resolve_episode(bearer, id, kbps).await? {
        None => Ok(None),
        Some(audio::EpisodeAudio::Spotify(resolved)) => {
            let endpoints = spclient::endpoints().await?;
            let (urls, key) =
                tokio::join!(audio::cdn_urls(bearer, &resolved), audio::key(bearer, &endpoints, &resolved));
            let key = match key {
                Ok(key) => key,
                // once more: a lone key request sometimes goes unanswered.
                // Never unkeyed: an encrypted MP3 "decodes" as loud noise
                Err(e) => {
                    eprintln!("[native] episode key failed ({e}), asking again");
                    audio::key(bearer, &endpoints, &resolved).await?
                }
            };
            let urls = urls?;
            let host = host_of(&urls[0]);
            let how = format!(
                "Spotify-hosted {} {} kbps, file {}, CDN {host}",
                if resolved.is_vorbis() { "Ogg Vorbis" } else { "MP3" },
                resolved.kbps(),
                resolved.file_hex()
            );
            let mime = resolved.mime();
            let duration_ms = resolved.duration_ms;
            let opened = audio::open_stream(&urls, key, resolved).await?;
            let len = opened.reader.len();
            let header = opened.resolved.header_len();
            Ok(Some(EpisodeOpened {
                input: EpisodeInput::Spotify(opened.reader, mime),
                handle: opened.handle,
                duration_ms,
                header,
                len,
                how,
            }))
        }
        Some(audio::EpisodeAudio::External { url, duration_ms }) => {
            let opened = crate::episode_audio::remote::open(&url, None).await?;
            // the container without its codec parameters, which the probe
            // doesn't match on
            let mime = opened
                .content_type
                .as_deref()
                .map(|m| m.split(';').next().unwrap_or_default().trim().to_string())
                .filter(|m| m.starts_with("audio/"));
            let how = format!("externally hosted {}, {}", mime.as_deref().unwrap_or("audio"), host_of(&url));
            Ok(Some(EpisodeOpened {
                header: 0,
                len: opened.len,
                input: EpisodeInput::Remote(opened.reader, mime),
                handle: opened.handle,
                duration_ms,
                how,
            }))
        }
    }
}

fn host_of(url: &str) -> String {
    url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default()
}

/// The decoder over an episode, and a fragmented mp4's index if it has one.
/// Blocking: it reads the file's head.
pub fn episode_decoder(
    input: EpisodeInput,
) -> Result<(Box<dyn rodio::Source + Send>, Option<Arc<crate::episode_audio::mp4::Segments>>), AppError> {
    match input {
        EpisodeInput::Spotify(reader, mime) => {
            let len = reader.len();
            let decoder = rodio::Decoder::builder()
                .with_data(reader)
                .with_byte_len(len)
                .with_seekable(true)
                // accurate mp3 seeking reads from byte 0 (see episode_audio)
                .with_coarse_seek(true)
                .with_mime_type(mime)
                .build()
                .map_err(|e| AppError::Playback(format!("episode decode: {e}")))?;
            Ok((Box::new(decoder), None))
        }
        EpisodeInput::Remote(file, mime) => {
            let decoder = crate::episode_audio::source::EpisodeDecoder::open(file, mime)
                .map_err(|e| AppError::Playback(format!("episode decode: {e}")))?;
            let segments = decoder.segments();
            Ok((Box::new(decoder), segments))
        }
    }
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
    let track_id = player_id(id);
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
    let mut target = ACTIVE
        .lock()
        .unwrap()
        .as_ref()
        .filter(|a| a.id == id)
        .and_then(|a| audio::byte_for(a.header, a.len, a.duration_ms, position_ms).map(|b| (a.handle.clone(), b)));
    let yt = app.state::<AppState>().yt.clone();
    {
        let guard = yt.lock().await;
        if let Some(player) = guard.as_ref() {
            player.seek(position_ms)?;
            // an episode knows its own spot (exact in a fragmented mp4), and
            // one the feed fallback plays has no ACTIVE entry at all
            if let Some(episode) = player.episode_stream() {
                target = episode.byte_for(position_ms).map(|b| (episode.handle.clone(), b));
            }
        }
    }
    if let Some((handle, byte)) = target {
        handle.prefetch(byte, Duration::from_secs(6)).await;
    }
    super::connect::poke();
    Ok(())
}
