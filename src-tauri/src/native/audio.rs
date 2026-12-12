//! A Spotify track's audio, fetched and decrypted without librespot.
//!
//! 1. extended-metadata (TRACK_V4) lists the track's audio files; the Ogg
//!    Vorbis one at the chosen bitrate is picked, or a market alternative's.
//!    A podcast episode (EPISODE_V4) is the same, keyed by the episode's gid
//!    (librespot asks for its key no differently), unless its show is hosted
//!    elsewhere: then the metadata carries the publisher's plain URL instead.
//! 2. storage-resolve signs CDN URLs for that file. Mirrors are tried in order
//!    until one answers: one regional edge returning HTTP 500 once killed all
//!    playback on librespot (see the CDN fallthrough note), so a failing mirror
//!    is skipped, never fatal.
//! 3. The access point hands over the file's AES key (`ap`).
//! 4. The file streams in ranged requests (`episode_audio::remote`, the same
//!    reader podcasts use), is decrypted with AES-128-CTR as it is read, and
//!    its 0xa7-byte Spotify header is skipped so the decoder sees plain Ogg.

use std::io::{self, Read, Seek, SeekFrom};

use aes::cipher::{KeyIvInit, StreamCipher, StreamCipherSeek};
use reqwest::Method;

use super::proto::{Fields, Msg};
use super::spclient::{self, Endpoints};
use super::token::Bearer;
use crate::episode_audio::remote::{self, RemoteFile, RemoteHandle};
use crate::errors::AppError;

type Cipher = ctr::Ctr128BE<aes::Aes128>;

const METADATA: &str = "/extended-metadata/v0/extended-metadata";
const STORAGE_RESOLVE: &str = "/storage-resolve/files/audio/interactive";
/// `ExtensionKind::TRACK_V4`
const TRACK_V4: u64 = 10;
/// `ExtensionKind::SHOW_V4`
const SHOW_V4: u64 = 11;
/// `ExtensionKind::EPISODE_V4`
const EPISODE_V4: u64 = 12;
/// Spotify's header in front of the Ogg stream of every Vorbis file.
pub const HEADER_LEN: u64 = 0xa7;
/// Where in that header the track's ReplayGain (gain dB, peak) sits.
const GAIN_OFFSET: u64 = 144;
const AUDIO_IV: [u8; 16] = [
    0x72, 0xe0, 0x67, 0xfb, 0xdd, 0xcb, 0xcf, 0x77, 0xeb, 0xe8, 0xbc, 0x64, 0x3f, 0x63, 0x0d, 0x93,
];

/// The track (or episode) and file chosen for playback.
#[derive(Clone, Debug)]
pub struct Resolved {
    pub track:       [u8; 16],
    pub file:        [u8; 20],
    /// Spotify's `AudioFile.Format`: 0/1/2 = Ogg Vorbis 96/160/320, 3-6 = MP3
    /// 256/320/160/96 (episodes only).
    pub format:      u64,
    pub duration_ms: u64,
}

impl Resolved {
    pub fn kbps(&self) -> u32 {
        match self.format {
            0 | 6 => 96,
            1 | 5 => 160,
            3 => 256,
            _ => 320,
        }
    }

    pub fn is_vorbis(&self) -> bool {
        self.format <= 2
    }

    /// Bytes in front of the audio: Spotify's header, on Vorbis files only.
    pub fn header_len(&self) -> u64 {
        if self.is_vorbis() { HEADER_LEN } else { 0 }
    }

    pub fn mime(&self) -> &'static str {
        if self.is_vorbis() { "audio/ogg" } else { "audio/mpeg" }
    }

    pub fn file_hex(&self) -> String {
        self.file.iter().map(|b| format!("{b:02x}")).collect()
    }
}

const BASE62: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/// `spotify:track:<id>` or a bare id -> the 16-byte gid.
pub fn gid(id: &str) -> Option<[u8; 16]> {
    let id = id.rsplit(':').next()?;
    if id.len() != 22 {
        return None;
    }
    let mut n: u128 = 0;
    for c in id.bytes() {
        let digit = BASE62.iter().position(|&b| b == c)? as u128;
        n = n.checked_mul(62)?.checked_add(digit)?;
    }
    Some(n.to_be_bytes())
}

pub fn base62(gid: &[u8; 16]) -> String {
    let mut n = u128::from_be_bytes(*gid);
    let mut out = [b'0'; 22];
    for slot in out.iter_mut().rev() {
        *slot = BASE62[(n % 62) as usize];
        n /= 62;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Preferred Vorbis formats for the configured bitrate, best match first.
fn preference(kbps: u32) -> [u64; 3] {
    match kbps {
        96 => [0, 1, 2],
        160 => [1, 0, 2],
        _ => [2, 1, 0],
    }
}

struct TrackMeta {
    gid:          Option<[u8; 16]>,
    duration_ms:  u64,
    files:        Vec<(u64, [u8; 20])>,
    alternatives: Vec<[u8; 16]>,
}

fn parse_track(data: &[u8]) -> Option<TrackMeta> {
    let f = Fields::parse(data)?;
    let files = f
        .all_bytes(12)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|file| {
            let id = <[u8; 20]>::try_from(file.bytes(1)?).ok()?;
            Some((file.varint(2).unwrap_or(u64::MAX), id))
        })
        .collect();
    let alternatives = f
        .all_bytes(13)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|alt| <[u8; 16]>::try_from(alt.bytes(1)?).ok())
        .collect();
    Some(TrackMeta {
        gid: f.bytes(1).and_then(|g| <[u8; 16]>::try_from(g).ok()),
        duration_ms: f.sint32(7).map_or(0, |d| d.max(0) as u64),
        files,
        alternatives,
    })
}

/// TRACK_V4 metadata for each URI, in request order (missing ones skipped).
async fn track_metadata(token: &str, uris: &[String]) -> Result<Vec<TrackMeta>, AppError> {
    Ok(extended(token, uris, TRACK_V4).await?.iter().filter_map(|v| parse_track(v)).collect())
}

/// The `kind` extension payload of each URI, in request order (missing ones
/// skipped).
async fn extended(token: &str, uris: &[String], kind: u64) -> Result<Vec<Vec<u8>>, AppError> {
    let mut request = Msg::new();
    for uri in uris {
        request = request.msg(2, Msg::new().string(1, uri).msg(2, Msg::new().varint(1, kind)));
    }
    let body = spclient::fetch(
        token,
        Method::POST,
        METADATA,
        &[("Content-Type", "application/x-protobuf"), ("Accept", "application/x-protobuf")],
        Some(request.into_vec()),
    )
    .await?;
    let response = Fields::parse(&body).ok_or_else(|| AppError::Playback("unreadable metadata".into()))?;
    let mut found: Vec<(String, Vec<u8>)> = Vec::new();
    for group in response.all_bytes(2).into_iter().filter_map(Fields::parse) {
        if group.varint(2) != Some(kind) {
            continue;
        }
        for entry in group.all_bytes(3).into_iter().filter_map(Fields::parse) {
            let Some(uri) = entry.string(2) else { continue };
            let Some(value) = entry.msg(3).and_then(|any| any.bytes(2)) else { continue };
            found.push((uri.to_string(), value.to_vec()));
        }
    }
    Ok(uris
        .iter()
        .filter_map(|uri| {
            let i = found.iter().position(|(u, _)| u == uri)?;
            Some(found.swap_remove(i).1)
        })
        .collect())
}

fn pick(meta: &TrackMeta, kbps: u32) -> Option<(u64, [u8; 20])> {
    preference(kbps)
        .into_iter()
        .find_map(|want| meta.files.iter().find(|(format, _)| *format == want).copied())
}

/// The file to play for `id` at `kbps`, following market relinking.
pub async fn resolve(bearer: &Bearer, id: &str, kbps: u32) -> Result<Resolved, AppError> {
    let gid = gid(id).ok_or_else(|| AppError::InvalidInput(format!("not a Spotify track id: {id}")))?;
    let uri = format!("spotify:track:{}", base62(&gid));
    let meta = track_metadata(&bearer.token, std::slice::from_ref(&uri))
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Playback("Spotify sent no metadata for this track".into()))?;
    if let Some((format, file)) = pick(&meta, kbps) {
        return Ok(Resolved { track: meta.gid.unwrap_or(gid), file, format, duration_ms: meta.duration_ms });
    }
    // not playable in this market as is: one of its relinked versions may be
    let alternatives: Vec<String> = meta
        .alternatives
        .iter()
        .map(|g| format!("spotify:track:{}", base62(g)))
        .collect();
    if !alternatives.is_empty() {
        for alt in track_metadata(&bearer.token, &alternatives).await? {
            if let (Some(track), Some((format, file))) = (alt.gid, pick(&alt, kbps)) {
                let duration_ms = if alt.duration_ms > 0 { alt.duration_ms } else { meta.duration_ms };
                return Ok(Resolved { track, file, format, duration_ms });
            }
        }
    }
    Err(AppError::Playback("This track isn't available to play".into()))
}

struct EpisodeMeta {
    gid:          Option<[u8; 16]>,
    duration_ms:  u64,
    files:        Vec<(u64, [u8; 20])>,
    /// The publisher's own file, for a show Spotify doesn't host.
    external_url: Option<String>,
}

/// metadata.proto `Episode`: gid 1, duration 7, audio 12 (the same
/// `AudioFile` a track has), external_url 83.
fn parse_episode(data: &[u8]) -> Option<EpisodeMeta> {
    let f = Fields::parse(data)?;
    let files = f
        .all_bytes(12)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|file| {
            let id = <[u8; 20]>::try_from(file.bytes(1)?).ok()?;
            Some((file.varint(2).unwrap_or(u64::MAX), id))
        })
        .collect();
    Some(EpisodeMeta {
        gid: f.bytes(1).and_then(|g| <[u8; 16]>::try_from(g).ok()),
        duration_ms: f.sint32(7).map_or(0, |d| d.max(0) as u64),
        files,
        external_url: f
            .string(83)
            .map(str::trim)
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
            .map(str::to_string),
    })
}

/// Formats for an episode at `kbps`, best first: librespot's order, Vorbis
/// then MP3 at each step, since most podcasts only come at 96.
fn episode_preference(kbps: u32) -> [u64; 7] {
    match kbps {
        96 => [0, 6, 1, 5, 3, 2, 4],
        160 => [1, 5, 0, 6, 3, 2, 4],
        _ => [2, 4, 3, 1, 5, 0, 6],
    }
}

/// Where an episode's audio comes from.
#[derive(Clone, Debug)]
pub enum EpisodeAudio {
    /// Spotify's own file: keyed and decrypted like a track's.
    Spotify(Resolved),
    /// The publisher's file, plain over HTTP.
    External { url: String, duration_ms: u64 },
}

/// Spotify's file when it has one, else the publisher's URL, else nothing.
fn episode_path(meta: &EpisodeMeta, fallback_gid: [u8; 16], kbps: u32) -> Option<EpisodeAudio> {
    let file = episode_preference(kbps)
        .into_iter()
        .find_map(|want| meta.files.iter().find(|(format, _)| *format == want).copied());
    if let Some((format, file)) = file {
        let track = meta.gid.unwrap_or(fallback_gid);
        return Some(EpisodeAudio::Spotify(Resolved { track, file, format, duration_ms: meta.duration_ms }));
    }
    meta.external_url
        .clone()
        .map(|url| EpisodeAudio::External { url, duration_ms: meta.duration_ms })
}

/// How to play episode `id` at `kbps`. `Ok(None)`: Spotify has no audio for
/// it, so it can only come from somewhere else (its RSS feed, YouTube).
pub async fn resolve_episode(bearer: &Bearer, id: &str, kbps: u32) -> Result<Option<EpisodeAudio>, AppError> {
    let gid = gid(id).ok_or_else(|| AppError::InvalidInput(format!("not a Spotify episode id: {id}")))?;
    let uri = format!("spotify:episode:{}", base62(&gid));
    let meta = extended(&bearer.token, std::slice::from_ref(&uri), EPISODE_V4)
        .await?
        .first()
        .and_then(|v| parse_episode(v));
    Ok(meta.and_then(|m| episode_path(&m, gid, kbps)))
}

/// A show's episode URIs as its metadata lists them (`Show.episode`, 70),
/// for the probe.
pub async fn show_episodes(token: &str, show_uri: &str) -> Result<Vec<String>, AppError> {
    let shows = extended(token, &[show_uri.to_string()], SHOW_V4).await?;
    let Some(show) = shows.first().and_then(|v| Fields::parse(v)) else { return Ok(Vec::new()) };
    Ok(show
        .all_bytes(70)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|e| <[u8; 16]>::try_from(e.bytes(1)?).ok())
        .map(|g| format!("spotify:episode:{}", base62(&g)))
        .collect())
}

/// Signed CDN URLs for a file, best first.
pub async fn cdn_urls(bearer: &Bearer, resolved: &Resolved) -> Result<Vec<String>, AppError> {
    let body = spclient::fetch(
        &bearer.token,
        Method::GET,
        &format!("{STORAGE_RESOLVE}/{}", resolved.file_hex()),
        &[("Accept", "application/x-protobuf")],
        None,
    )
    .await?;
    let f = Fields::parse(&body).ok_or_else(|| AppError::Playback("unreadable storage answer".into()))?;
    if f.varint(1).unwrap_or(0) != 0 {
        return Err(AppError::Playback("Spotify didn't grant a download for this file".into()));
    }
    let urls: Vec<String> = f
        .all_bytes(2)
        .into_iter()
        .filter_map(|b| std::str::from_utf8(b).ok())
        .filter(|u| u.starts_with("https://"))
        .map(str::to_string)
        .collect();
    if urls.is_empty() {
        return Err(AppError::Playback("Spotify listed no CDN for this file".into()));
    }
    Ok(urls)
}

/// The AES key of the resolved file.
pub async fn key(bearer: &Bearer, endpoints: &Endpoints, resolved: &Resolved) -> Result<[u8; 16], AppError> {
    super::ap::audio_key(
        &endpoints.accesspoint,
        &bearer.token,
        &bearer.username,
        &bearer.device_id,
        resolved.track,
        resolved.file,
    )
    .await
    .map_err(|e| match e {
        super::ap::KeyError::Premium => AppError::Auth(e.to_string()),
        super::ap::KeyError::Credentials | super::ap::KeyError::Refused => AppError::Auth(e.to_string()),
        _ => AppError::Playback(e.to_string()),
    })
}

/// A track ready to decode: its decrypted stream and what's known about it.
pub struct Opened {
    pub reader:      Decrypted,
    pub handle:      RemoteHandle,
    pub resolved:    Resolved,
    /// ReplayGain from the file header: (gain dB, peak).
    pub replay_gain: Option<(f32, f32)>,
}

/// Open the first CDN mirror that answers, starting the download.
pub async fn open_stream(urls: &[String], key: [u8; 16], resolved: Resolved) -> Result<Opened, AppError> {
    let mut last = AppError::Playback("no CDN mirror".into());
    let header = resolved.header_len();
    for url in urls {
        match remote::open(url, None).await {
            Ok(opened) if opened.len > header => {
                let mut reader = Decrypted::new(opened.reader, key, header);
                let replay_gain = if resolved.is_vorbis() { reader.replay_gain() } else { None };
                return Ok(Opened { reader, handle: opened.handle, resolved, replay_gain });
            }
            Ok(_) => last = AppError::Playback("the CDN sent an empty file".into()),
            Err(e) => {
                eprintln!("[native] CDN mirror failed, trying the next: {e}");
                last = e;
            }
        }
    }
    Err(last)
}

/// The file as plain audio: decrypted as it is read, Spotify's header hidden.
pub struct Decrypted {
    file:   RemoteFile,
    cipher: Cipher,
    /// bytes hidden in front (`HEADER_LEN` on Vorbis, 0 on an episode's MP3)
    header: u64,
    /// position in the audio stream (the file position minus the header)
    pos:    u64,
}

impl Decrypted {
    fn new(file: RemoteFile, key: [u8; 16], header: u64) -> Self {
        let mut d = Self { file, cipher: Cipher::new(&key.into(), &AUDIO_IV.into()), header, pos: 0 };
        let _ = d.seek_raw(header);
        d
    }

    /// Length of the audio stream.
    pub fn len(&self) -> u64 {
        self.file.len().saturating_sub(self.header)
    }

    fn seek_raw(&mut self, at: u64) -> io::Result<()> {
        self.file.seek(SeekFrom::Start(at))?;
        self.cipher.seek(at);
        Ok(())
    }

    fn decrypt(&mut self, buf: &mut [u8]) {
        self.cipher.apply_keystream(buf);
    }

    /// The track's ReplayGain from Spotify's header, read before playback.
    fn replay_gain(&mut self) -> Option<(f32, f32)> {
        self.seek_raw(GAIN_OFFSET).ok()?;
        let mut v = [0u8; 8];
        let read = self.file.read_exact(&mut v);
        if read.is_ok() {
            self.decrypt(&mut v);
        }
        self.seek_raw(self.header + self.pos).ok()?;
        read.ok()?;
        let gain = f32::from_le_bytes(v[..4].try_into().ok()?);
        let peak = f32::from_le_bytes(v[4..].try_into().ok()?);
        (gain.is_finite() && gain.abs() < 40.0).then_some((gain, if peak.is_finite() && peak > 0.0 { peak } else { 1.0 }))
    }
}

impl Read for Decrypted {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        self.decrypt(&mut buf[..n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Decrypted {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let len = self.len() as i128;
        let next = match to {
            SeekFrom::Start(p) => p as i128,
            SeekFrom::End(d) => len + d as i128,
            SeekFrom::Current(d) => self.pos as i128 + d as i128,
        };
        if next < 0 {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "seek before start"));
        }
        let next = next as u64;
        self.seek_raw(self.header + next)?;
        self.pos = next;
        Ok(next)
    }
}

/// The linear gain that brings a track to Spotify's reference level from its
/// ReplayGain, without clipping its peak, and by no more than 6 dB either way
/// (the same bounds the other local sources keep).
pub fn normalisation_gain(replay_gain: Option<(f32, f32)>) -> f32 {
    let Some((gain_db, peak)) = replay_gain else { return 1.0 };
    let mut factor = 10f32.powf(gain_db.clamp(-6.0, 6.0) / 20.0);
    if peak > 0.0 && factor * peak > 1.0 {
        factor = 1.0 / peak;
    }
    factor.clamp(0.5, 2.0)
}

/// Byte of the file to fetch ahead of a seek to `position_ms`, for an audio
/// stream of `len` behind a `header` (Spotify's, on Vorbis only).
pub fn byte_for(header: u64, len: u64, duration_ms: u64, position_ms: u32) -> Option<u64> {
    (duration_ms > 0).then(|| {
        let at = (len as u128 * position_ms as u128 / duration_ms as u128) as u64;
        header + at.saturating_sub(64 * 1024)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base62_round_trips() {
        let id = "4uLU6hMCjMI75M1A2tKUQC";
        let g = gid(id).unwrap();
        assert_eq!(base62(&g), id);
        assert_eq!(gid(&format!("spotify:track:{id}")), Some(g));
        assert_eq!(gid("short"), None);
        assert_eq!(gid("!!!!!!!!!!!!!!!!!!!!!!"), None);
    }

    #[test]
    fn picks_the_configured_bitrate_first() {
        let meta = TrackMeta {
            gid: None,
            duration_ms: 1,
            files: vec![(1, [1; 20]), (2, [2; 20]), (8, [8; 20])],
            alternatives: vec![],
        };
        assert_eq!(pick(&meta, 320).unwrap().0, 2);
        assert_eq!(pick(&meta, 160).unwrap().0, 1);
        assert_eq!(pick(&meta, 96).unwrap().0, 1);
        let none = TrackMeta { files: vec![(8, [8; 20])], ..meta };
        assert!(pick(&none, 320).is_none());
    }

    fn episode_bytes(files: &[(u64, u8)], external: Option<&str>) -> Vec<u8> {
        let mut m = Msg::new().bytes(1, &[7; 16]).string(2, "ep").varint(7, 2 * 60_000);
        for (format, fill) in files {
            m = m.msg(12, Msg::new().bytes(1, &[*fill; 20]).varint(2, *format));
        }
        if let Some(url) = external {
            m = m.string(83, url);
        }
        m.into_vec()
    }

    #[test]
    fn parses_an_episode() {
        let meta = parse_episode(&episode_bytes(&[(0, 1), (6, 2)], Some(" https://cdn.example/ep.mp3 "))).unwrap();
        assert_eq!(meta.gid, Some([7; 16]));
        assert_eq!(meta.duration_ms, 60_000, "duration is a sint32");
        assert_eq!(meta.files, vec![(0, [1; 20]), (6, [2; 20])]);
        assert_eq!(meta.external_url.as_deref(), Some("https://cdn.example/ep.mp3"));
        // not a URL: no external path
        let odd = parse_episode(&episode_bytes(&[], Some("spotify:nothing"))).unwrap();
        assert!(odd.external_url.is_none());
    }

    #[test]
    fn episode_path_prefers_spotify_files_at_the_configured_bitrate() {
        let meta = parse_episode(&episode_bytes(&[(0, 1), (1, 3), (6, 2)], Some("https://x/ep.mp3"))).unwrap();
        let Some(EpisodeAudio::Spotify(r)) = episode_path(&meta, [9; 16], 160) else { panic!("spotify file") };
        assert_eq!((r.format, r.track, r.file), (1, [7; 16], [3; 20]), "keyed by the episode's own gid");
        assert!(r.is_vorbis());
        assert_eq!((r.header_len(), r.mime(), r.kbps()), (HEADER_LEN, "audio/ogg", 160));
        // 320 wanted, only 96 Vorbis and MP3 there: the best Vorbis still wins
        let Some(EpisodeAudio::Spotify(r)) = episode_path(&meta, [9; 16], 320) else { panic!() };
        assert_eq!(r.format, 1);
        let mp3_only = parse_episode(&episode_bytes(&[(6, 2), (8, 4)], None)).unwrap();
        let Some(EpisodeAudio::Spotify(r)) = episode_path(&mp3_only, [9; 16], 96) else { panic!() };
        assert_eq!((r.format, r.header_len(), r.mime(), r.kbps()), (6, 0, "audio/mpeg", 96));
    }

    #[test]
    fn episode_path_falls_back_to_the_publisher_then_to_nothing() {
        let external = parse_episode(&episode_bytes(&[(8, 4)], Some("https://pub.example/a.mp3"))).unwrap();
        match episode_path(&external, [9; 16], 320) {
            Some(EpisodeAudio::External { url, duration_ms }) => {
                assert_eq!((url.as_str(), duration_ms), ("https://pub.example/a.mp3", 60_000));
            }
            other => panic!("expected the publisher's file, got {other:?}"),
        }
        // AAC only (unplayable here) and no URL: the feed/YouTube path takes it
        let none = parse_episode(&episode_bytes(&[(8, 4)], None)).unwrap();
        assert!(episode_path(&none, [9; 16], 320).is_none());
        // no gid in the metadata: the asked-for one keys it
        let bare = EpisodeMeta { gid: None, duration_ms: 1, files: vec![(0, [1; 20])], external_url: None };
        let Some(EpisodeAudio::Spotify(r)) = episode_path(&bare, [9; 16], 96) else { panic!() };
        assert_eq!(r.track, [9; 16]);
    }

    #[test]
    fn seek_bytes_skip_the_header_only_where_there_is_one() {
        // half of a 1 MB stream, 64 KB early
        assert_eq!(byte_for(HEADER_LEN, 1 << 20, 1000, 500), Some(HEADER_LEN + (1 << 19) - 65536));
        assert_eq!(byte_for(0, 1 << 20, 1000, 500), Some((1 << 19) - 65536));
        assert_eq!(byte_for(0, 1 << 20, 0, 500), None);
    }

    #[test]
    fn decrypts_from_any_offset() {
        let key = [0x34; 16];
        let mut whole = vec![0x56u8; 64];
        Cipher::new(&key.into(), &AUDIO_IV.into()).apply_keystream(&mut whole);
        let mut part = vec![0x56u8; 45];
        let mut c = Cipher::new(&key.into(), &AUDIO_IV.into());
        c.seek(19u64);
        c.apply_keystream(&mut part);
        assert_eq!(part, whole[19..]);
    }

    #[test]
    fn normalisation_never_clips_the_peak() {
        assert_eq!(normalisation_gain(None), 1.0);
        assert!((normalisation_gain(Some((-6.0, 0.5))) - 0.501).abs() < 0.01);
        // +6 dB on a track peaking at 0.9 would clip; held to 1/0.9
        assert!((normalisation_gain(Some((6.0, 0.9))) - 1.111).abs() < 0.01);
    }
}
