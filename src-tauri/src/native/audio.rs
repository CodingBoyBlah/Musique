//! A Spotify track's audio, fetched and decrypted without librespot.
//!
//! 1. extended-metadata (TRACK_V4) lists the track's audio files; the Ogg
//!    Vorbis one at the chosen bitrate is picked, or a market alternative's.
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
/// Spotify's header in front of the Ogg stream of every Vorbis file.
pub const HEADER_LEN: u64 = 0xa7;
/// Where in that header the track's ReplayGain (gain dB, peak) sits.
const GAIN_OFFSET: u64 = 144;
const AUDIO_IV: [u8; 16] = [
    0x72, 0xe0, 0x67, 0xfb, 0xdd, 0xcb, 0xcf, 0x77, 0xeb, 0xe8, 0xbc, 0x64, 0x3f, 0x63, 0x0d, 0x93,
];

/// The track and file chosen for playback.
#[derive(Clone, Debug)]
pub struct Resolved {
    pub track:       [u8; 16],
    pub file:        [u8; 20],
    /// Spotify's `AudioFile.Format`: 0/1/2 = Ogg Vorbis 96/160/320.
    pub format:      u64,
    pub duration_ms: u64,
}

impl Resolved {
    pub fn kbps(&self) -> u32 {
        match self.format {
            0 => 96,
            1 => 160,
            _ => 320,
        }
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
    let mut request = Msg::new();
    for uri in uris {
        request = request.msg(2, Msg::new().string(1, uri).msg(2, Msg::new().varint(1, TRACK_V4)));
    }
    let body = spclient::fetch(
        token,
        Method::POST,
        METADATA,
        &[("Content-Type", "application/x-protobuf"), ("Accept", "application/x-protobuf")],
        Some(request.into_vec()),
    )
    .await?;
    let response = Fields::parse(&body).ok_or_else(|| AppError::Playback("unreadable track metadata".into()))?;
    let mut found: Vec<(String, TrackMeta)> = Vec::new();
    for group in response.all_bytes(2).into_iter().filter_map(Fields::parse) {
        if group.varint(2) != Some(TRACK_V4) {
            continue;
        }
        for entry in group.all_bytes(3).into_iter().filter_map(Fields::parse) {
            let Some(uri) = entry.string(2) else { continue };
            let Some(value) = entry.msg(3).and_then(|any| any.bytes(2)) else { continue };
            if let Some(meta) = parse_track(value) {
                found.push((uri.to_string(), meta));
            }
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
    for url in urls {
        match remote::open(url, None).await {
            Ok(opened) if opened.len > HEADER_LEN => {
                let mut reader = Decrypted::new(opened.reader, key);
                let replay_gain = reader.replay_gain();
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

/// The file as plain Ogg: decrypted as it is read, Spotify's header hidden.
pub struct Decrypted {
    file:   RemoteFile,
    cipher: Cipher,
    /// position in the Ogg stream (the file position minus the header)
    pos:    u64,
}

impl Decrypted {
    fn new(file: RemoteFile, key: [u8; 16]) -> Self {
        let mut d = Self { file, cipher: Cipher::new(&key.into(), &AUDIO_IV.into()), pos: 0 };
        let _ = d.seek_raw(HEADER_LEN);
        d
    }

    /// Length of the Ogg stream.
    pub fn len(&self) -> u64 {
        self.file.len().saturating_sub(HEADER_LEN)
    }

    fn seek_raw(&mut self, at: u64) -> io::Result<()> {
        self.file.seek(SeekFrom::Start(at))?;
        self.cipher.seek(at);
        Ok(())
    }

    /// The track's ReplayGain from Spotify's header, read before playback.
    fn replay_gain(&mut self) -> Option<(f32, f32)> {
        self.seek_raw(GAIN_OFFSET).ok()?;
        let mut v = [0u8; 8];
        let read = self.file.read_exact(&mut v);
        if read.is_ok() {
            self.cipher.apply_keystream(&mut v);
        }
        self.seek_raw(HEADER_LEN + self.pos).ok()?;
        read.ok()?;
        let gain = f32::from_le_bytes(v[..4].try_into().ok()?);
        let peak = f32::from_le_bytes(v[4..].try_into().ok()?);
        (gain.is_finite() && gain.abs() < 40.0).then_some((gain, if peak.is_finite() && peak > 0.0 { peak } else { 1.0 }))
    }
}

impl Read for Decrypted {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        self.cipher.apply_keystream(&mut buf[..n]);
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
        self.seek_raw(HEADER_LEN + next)?;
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

/// Byte of the Ogg stream to fetch ahead of a seek to `position_ms`.
pub fn byte_for(len: u64, duration_ms: u64, position_ms: u32) -> Option<u64> {
    (duration_ms > 0).then(|| {
        let at = (len as u128 * position_ms as u128 / duration_ms as u128) as u64;
        HEADER_LEN + at.saturating_sub(64 * 1024)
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
