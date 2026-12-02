//! A minimal Spotify access-point connection, for audio keys only.
//!
//! The access point is Spotify's long-lived TCP protocol (Diffie-Hellman over a
//! fixed group, signed by Spotify's key, then a Shannon-encrypted packet
//! stream). librespot runs its whole session over it; the native engine only
//! needs it for one thing the HTTP APIs don't give: the AES key of a track's
//! audio file. It signs in with the OAuth bearer itself (`SPOTIFY_TOKEN`), so it
//! needs no stored credential and no client-token.
//!
//! Ported from Sonora's `spotifyapis::access_point`, which proved this flow.

use std::collections::HashMap;
use std::time::Duration;

use bytes::{Buf, BytesMut};
use num_bigint::BigUint;
use ring::{hmac, signature};
use shannon::Shannon;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch, Mutex};
use tokio::time::{timeout, timeout_at, Instant};

use super::proto::{Fields, Msg};

const PING: u8 = 0x04;
const PONG: u8 = 0x49;
const LOGIN: u8 = 0xab;
const WELCOME: u8 = 0xac;
const LOGIN_FAILED: u8 = 0xad;
const REQUEST_KEY: u8 = 0x0c;
const KEY: u8 = 0x0d;
const KEY_FAILED: u8 = 0x0e;
const COUNTRY: u8 = 0x1b;
const PRODUCT: u8 = 0x50;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const KEY_TIMEOUT: Duration = Duration::from_secs(10);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
const PRODUCT_WAIT: Duration = Duration::from_secs(5);
const KEY_CACHE: usize = 128;
const PROTOCOL_VERSION: u64 = 124200290;
const MAX_EXCHANGE: usize = 64 * 1024;

// Spotify's public signing key and the fixed DH group of the protocol.
const SERVER_KEY: [u8; 256] = [
    0xac, 0xe0, 0x46, 0x0b, 0xff, 0xc2, 0x30, 0xaf, 0xf4, 0x6b, 0xfe, 0xc3, 0xbf, 0xbf, 0x86, 0x3d,
    0xa1, 0x91, 0xc6, 0xcc, 0x33, 0x6c, 0x93, 0xa1, 0x4f, 0xb3, 0xb0, 0x16, 0x12, 0xac, 0xac, 0x6a,
    0xf1, 0x80, 0xe7, 0xf6, 0x14, 0xd9, 0x42, 0x9d, 0xbe, 0x2e, 0x34, 0x66, 0x43, 0xe3, 0x62, 0xd2,
    0x32, 0x7a, 0x1a, 0x0d, 0x92, 0x3b, 0xae, 0xdd, 0x14, 0x02, 0xb1, 0x81, 0x55, 0x05, 0x61, 0x04,
    0xd5, 0x2c, 0x96, 0xa4, 0x4c, 0x1e, 0xcc, 0x02, 0x4a, 0xd4, 0xb2, 0x0c, 0x00, 0x1f, 0x17, 0xed,
    0xc2, 0x2f, 0xc4, 0x35, 0x21, 0xc8, 0xf0, 0xcb, 0xae, 0xd2, 0xad, 0xd7, 0x2b, 0x0f, 0x9d, 0xb3,
    0xc5, 0x32, 0x1a, 0x2a, 0xfe, 0x59, 0xf3, 0x5a, 0x0d, 0xac, 0x68, 0xf1, 0xfa, 0x62, 0x1e, 0xfb,
    0x2c, 0x8d, 0x0c, 0xb7, 0x39, 0x2d, 0x92, 0x47, 0xe3, 0xd7, 0x35, 0x1a, 0x6d, 0xbd, 0x24, 0xc2,
    0xae, 0x25, 0x5b, 0x88, 0xff, 0xab, 0x73, 0x29, 0x8a, 0x0b, 0xcc, 0xcd, 0x0c, 0x58, 0x67, 0x31,
    0x89, 0xe8, 0xbd, 0x34, 0x80, 0x78, 0x4a, 0x5f, 0xc9, 0x6b, 0x89, 0x9d, 0x95, 0x6b, 0xfc, 0x86,
    0xd7, 0x4f, 0x33, 0xa6, 0x78, 0x17, 0x96, 0xc9, 0xc3, 0x2d, 0x0d, 0x32, 0xa5, 0xab, 0xcd, 0x05,
    0x27, 0xe2, 0xf7, 0x10, 0xa3, 0x96, 0x13, 0xc4, 0x2f, 0x99, 0xc0, 0x27, 0xbf, 0xed, 0x04, 0x9c,
    0x3c, 0x27, 0x58, 0x04, 0xb6, 0xb2, 0x19, 0xf9, 0xc1, 0x2f, 0x02, 0xe9, 0x48, 0x63, 0xec, 0xa1,
    0xb6, 0x42, 0xa0, 0x9d, 0x48, 0x25, 0xf8, 0xb3, 0x9d, 0xd0, 0xe8, 0x6a, 0xf9, 0x48, 0x4d, 0xa1,
    0xc2, 0xba, 0x86, 0x30, 0x42, 0xea, 0x9d, 0xb3, 0x08, 0x6c, 0x19, 0x0e, 0x48, 0xb3, 0x9d, 0x66,
    0xeb, 0x00, 0x06, 0xa2, 0x5a, 0xee, 0xa1, 0x1b, 0x13, 0x87, 0x3c, 0xd7, 0x19, 0xe6, 0x55, 0xbd,
];
const PRIME: &[u8] = &[
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xc9, 0x0f, 0xda, 0xa2, 0x21, 0x68, 0xc2, 0x34,
    0xc4, 0xc6, 0x62, 0x8b, 0x80, 0xdc, 0x1c, 0xd1, 0x29, 0x02, 0x4e, 0x08, 0x8a, 0x67, 0xcc, 0x74,
    0x02, 0x0b, 0xbe, 0xa6, 0x3b, 0x13, 0x9b, 0x22, 0x51, 0x4a, 0x08, 0x79, 0x8e, 0x34, 0x04, 0xdd,
    0xef, 0x95, 0x19, 0xb3, 0xcd, 0x3a, 0x43, 0x1b, 0x30, 0x2b, 0x0a, 0x6d, 0xf2, 0x5f, 0x14, 0x37,
    0x4f, 0xe1, 0x35, 0x6d, 0x6d, 0x51, 0xc2, 0x45, 0xe4, 0x85, 0xb5, 0x76, 0x62, 0x5e, 0x7e, 0xc6,
    0xf4, 0x4c, 0x42, 0xe9, 0xa6, 0x3a, 0x36, 0x20, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
];

/// Why the access point refused a login or a key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyError {
    /// Spotify denied the key for this file (the track can't play here).
    Denied,
    Throttled,
    Premium,
    Region,
    Credentials,
    Refused,
    Network(String),
}

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Denied => f.write_str("Spotify denied the audio key"),
            Self::Throttled => f.write_str("Spotify throttled the audio-key request"),
            Self::Premium => f.write_str("Spotify streaming needs a Premium account"),
            Self::Region => f.write_str("Spotify restricted access in this region"),
            Self::Credentials => f.write_str("Spotify rejected the access-point sign-in"),
            Self::Refused => f.write_str("Spotify refused the access-point sign-in"),
            Self::Network(why) => write!(f, "cannot reach a Spotify access point: {why}"),
        }
    }
}

type FileKey = ([u8; 16], [u8; 20]);

struct Request {
    media:    FileKey,
    reply:    oneshot::Sender<Result<[u8; 16], KeyError>>,
    deadline: Instant,
}

/// One live, signed-in access point.
struct Point {
    requests: mpsc::Sender<Request>,
    premium:  watch::Receiver<Option<bool>>,
    country:  watch::Receiver<Option<String>>,
    username: String,
    task:     tokio::task::JoinHandle<()>,
}

impl Drop for Point {
    fn drop(&mut self) {
        self.task.abort();
    }
}

static POINT: Mutex<Option<std::sync::Arc<Point>>> = Mutex::const_new(None);

/// Drop the connection (sign-out, account switch, engine change).
pub async fn reset() {
    *POINT.lock().await = None;
}

/// The signed-in point for `username`, opened on first use and after it closes.
async fn point(addresses: &[String], token: &str, username: &str, device_id: &str) -> Result<std::sync::Arc<Point>, KeyError> {
    let mut held = POINT.lock().await;
    if let Some(p) = held.as_ref() {
        if !p.requests.is_closed() && p.username.eq_ignore_ascii_case(username) {
            return Ok(p.clone());
        }
    }
    let (socket, canonical) = open_session(addresses, token, device_id).await?;
    if !username.is_empty() && !canonical.eq_ignore_ascii_case(username) {
        return Err(KeyError::Credentials);
    }
    let (tx, rx) = mpsc::channel(32);
    let (premium_tx, mut premium) = watch::channel(None);
    let (country_tx, country) = watch::channel(None);
    let task = tokio::spawn(async move {
        if let Err(e) = serve(socket, rx, premium_tx, country_tx).await {
            eprintln!("[native] access point closed: {e}");
        }
    });
    let p = std::sync::Arc::new(Point { requests: tx, premium: premium.clone(), country, username: canonical, task });
    // Spotify announces the account type right after login. A free account is
    // refused here, before any track is tried.
    match timeout(PRODUCT_WAIT, premium.wait_for(|s| s.is_some())).await {
        Ok(Ok(state)) if *state == Some(false) => return Err(KeyError::Premium),
        Ok(Err(_)) => return Err(KeyError::Network("closed after sign-in".into())),
        _ => {}
    }
    *held = Some(p.clone());
    Ok(p)
}

/// The AES key of `file` (a track's audio file), from the access point.
pub async fn audio_key(
    addresses: &[String],
    token: &str,
    username: &str,
    device_id: &str,
    track: [u8; 16],
    file: [u8; 20],
) -> Result<[u8; 16], KeyError> {
    // one reconnect: a point that died between keys is reopened, not reported
    for attempt in 0..2 {
        let p = point(addresses, token, username, device_id).await?;
        if *p.premium.borrow() == Some(false) {
            return Err(KeyError::Premium);
        }
        let (reply, answer) = oneshot::channel();
        let deadline = Instant::now() + KEY_TIMEOUT;
        let sent = p.requests.send(Request { media: (track, file), reply, deadline }).await;
        if sent.is_err() {
            reset().await;
            continue;
        }
        match timeout_at(deadline, answer).await {
            Ok(Ok(result)) => return result,
            Ok(Err(_)) if attempt == 0 => {
                reset().await;
                continue;
            }
            Ok(Err(_)) => return Err(KeyError::Network("access point closed".into())),
            Err(_) => return Err(KeyError::Network("no audio key in time".into())),
        }
    }
    Err(KeyError::Network("access point closed".into()))
}

/// The account's market, as the access point announced it (if it has).
pub async fn country() -> Option<String> {
    POINT.lock().await.as_ref().and_then(|p| p.country.borrow().clone())
}

/// Sign in to the first access point that answers, returning its canonical
/// username for the token.
pub async fn open_session(addresses: &[String], token: &str, device: &str) -> Result<(Socket, String), KeyError> {
    let mut last = KeyError::Network("Spotify listed no access point".into());
    for address in addresses {
        let Some((host, port)) = address.rsplit_once(':') else { continue };
        let Ok(port) = port.parse::<u16>() else { continue };
        if !host.ends_with(".spotify.com")
            || !host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
        {
            continue;
        }
        match timeout(CONNECT_TIMEOUT, login(host, port, token, device)).await {
            Ok(Ok(session)) => return Ok(session),
            // a refusal is about the account, not this host
            Ok(Err(e @ (KeyError::Premium | KeyError::Region | KeyError::Credentials | KeyError::Refused))) => return Err(e),
            Ok(Err(e)) => last = e,
            Err(_) => last = KeyError::Network(format!("{host} timed out")),
        }
    }
    Err(last)
}

async fn login(host: &str, port: u16, token: &str, device: &str) -> Result<(Socket, String), KeyError> {
    let net = |e: std::io::Error| KeyError::Network(e.to_string());
    let tcp = TcpStream::connect((host, port)).await.map_err(net)?;
    let _ = tcp.set_nodelay(true);
    let mut socket = handshake(tcp).await?;
    let (cpu, os) = system();
    let packet = Msg::new()
        // login_credentials: typ = SPOTIFY_TOKEN, auth_data = the bearer
        .msg(10, Msg::new().varint(20, 3).string(30, token))
        .msg(
            50,
            Msg::new()
                .varint(10, cpu)
                .varint(60, os)
                .string(90, "Musique")
                .string(100, device),
        )
        .string(70, concat!("Musique ", env!("CARGO_PKG_VERSION")));
    socket.send(LOGIN, &packet.into_vec()).await?;
    let (command, body) = socket.recv().await?;
    match command {
        WELCOME => {
            let f = Fields::parse(&body).ok_or(KeyError::Refused)?;
            Ok((socket, f.string(10).unwrap_or_default().to_string()))
        }
        LOGIN_FAILED => {
            let code = Fields::parse(&body).and_then(|f| f.varint(10)).unwrap_or(0);
            Err(failure(code))
        }
        _ => Err(KeyError::Network("unexpected login answer".into())),
    }
}

fn failure(code: u64) -> KeyError {
    match code {
        2 => KeyError::Network("Spotify asked for another access point".into()),
        9 => KeyError::Region,
        11 => KeyError::Premium,
        12 | 13 => KeyError::Credentials,
        _ => KeyError::Refused,
    }
}

fn system() -> (u64, u64) {
    let cpu = match std::env::consts::ARCH {
        "x86" => 1,
        "x86_64" => 2,
        "aarch64" | "arm" => 5,
        _ => 0,
    };
    let os = match std::env::consts::OS {
        "windows" => 1,
        "macos" => 2,
        "linux" => 5,
        _ => 0,
    };
    (cpu, os)
}

fn platform() -> u64 {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64" | "aarch64") => 39,
        ("windows", _) => 0,
        ("macos", "x86_64") => 9,
        ("macos", _) => 1,
        (_, "x86_64") => 8,
        (_, "arm" | "aarch64") => 17,
        _ => 2,
    }
}

async fn serve(
    mut socket: Socket,
    mut requests: mpsc::Receiver<Request>,
    premium: watch::Sender<Option<bool>>,
    country: watch::Sender<Option<String>>,
) -> Result<(), KeyError> {
    let mut cache: HashMap<FileKey, [u8; 16]> = HashMap::new();
    let mut next = 0u32;
    let mut pending: Option<(u32, Request)> = None;
    let idle = tokio::time::sleep(IDLE_TIMEOUT);
    tokio::pin!(idle);

    loop {
        let expiry = pending.as_ref().map(|(_, r)| r.deadline);
        tokio::select! {
            frame = socket.recv() => {
                let (command, body) = frame?;
                idle.as_mut().reset(Instant::now() + IDLE_TIMEOUT);
                match command {
                    PING => socket.send(PONG, &[0; 4]).await?,
                    PRODUCT => {
                        if let Some(is_premium) = product(&body) {
                            premium.send_replace(Some(is_premium));
                            if !is_premium {
                                cache.clear();
                            }
                        }
                    }
                    COUNTRY if body.len() == 2 && body.iter().all(u8::is_ascii_alphabetic) => {
                        country.send_replace(Some(String::from_utf8_lossy(&body).to_ascii_uppercase()));
                    }
                    KEY | KEY_FAILED => {
                        let Some(seq) = body.get(..4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]])) else { continue };
                        if pending.as_ref().is_none_or(|(want, _)| *want != seq) {
                            continue;
                        }
                        let (_, request) = pending.take().expect("pending key");
                        let result = if command == KEY {
                            body.get(4..20)
                                .and_then(|k| <[u8; 16]>::try_from(k).ok())
                                .ok_or_else(|| KeyError::Network("invalid audio key".into()))
                        } else if body.get(4..6) == Some([0, 1].as_slice()) {
                            Err(KeyError::Denied)
                        } else {
                            Err(KeyError::Throttled)
                        };
                        if let Ok(key) = &result {
                            if cache.len() >= KEY_CACHE {
                                cache.clear();
                            }
                            cache.insert(request.media, *key);
                        }
                        let _ = request.reply.send(result);
                    }
                    _ => {}
                }
            }
            request = requests.recv(), if pending.is_none() => {
                let Some(request) = request else { return Ok(()) };
                if request.reply.is_closed() || Instant::now() >= request.deadline {
                    continue;
                }
                if *premium.borrow() == Some(false) {
                    let _ = request.reply.send(Err(KeyError::Premium));
                    continue;
                }
                if let Some(key) = cache.get(&request.media) {
                    let _ = request.reply.send(Ok(*key));
                    continue;
                }
                let (track, file) = request.media;
                let mut body = Vec::with_capacity(42);
                body.extend_from_slice(&file);
                body.extend_from_slice(&track);
                body.extend_from_slice(&next.to_be_bytes());
                body.extend_from_slice(&[0; 2]);
                socket.send(REQUEST_KEY, &body).await?;
                pending = Some((next, request));
                next = next.wrapping_add(1);
            }
            () = async {
                if let Some(at) = expiry { tokio::time::sleep_until(at).await }
            }, if expiry.is_some() => {
                if let Some((_, request)) = pending.take() {
                    let _ = request.reply.send(Err(KeyError::Network("audio-key request timed out".into())));
                }
            }
            () = &mut idle => return Err(KeyError::Network("access point went quiet".into())),
        }
    }
}

/// `<type>premium</type>` in the product-info XML.
fn product(body: &[u8]) -> Option<bool> {
    let text = std::str::from_utf8(body).ok()?;
    let start = text.find("<type>")? + "<type>".len();
    let end = start + text[start..].find("</type>")?;
    let kind = text[start..end].trim();
    (!kind.is_empty()).then(|| kind == "premium")
}

/// The encrypted packet stream after the handshake.
pub struct Socket {
    tcp:      TcpStream,
    tx:       Shannon,
    rx:       Shannon,
    sent:     u32,
    received: u32,
    buf:      BytesMut,
    header:   Option<(u8, usize)>,
}

impl Socket {
    async fn send(&mut self, command: u8, payload: &[u8]) -> Result<(), KeyError> {
        let len = u16::try_from(payload.len()).map_err(|_| KeyError::Network("packet too large".into()))?;
        let mut out = Vec::with_capacity(3 + payload.len() + 4);
        out.push(command);
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(payload);
        self.tx.nonce_u32(self.sent);
        self.sent = self.sent.wrapping_add(1);
        self.tx.encrypt(&mut out);
        let mut mac = [0u8; 4];
        self.tx.finish(&mut mac);
        out.extend_from_slice(&mac);
        timeout(WRITE_TIMEOUT, self.tcp.write_all(&out))
            .await
            .map_err(|_| KeyError::Network("write timed out".into()))?
            .map_err(|e| KeyError::Network(e.to_string()))
    }

    /// Cancel safe: bytes read so far stay in `buf` for the next call.
    async fn recv(&mut self) -> Result<(u8, Vec<u8>), KeyError> {
        loop {
            if self.header.is_none() && self.buf.len() >= 3 {
                let mut head = self.buf.split_to(3);
                self.rx.nonce_u32(self.received);
                self.received = self.received.wrapping_add(1);
                self.rx.decrypt(&mut head);
                let command = head.get_u8();
                self.header = Some((command, head.get_u16() as usize));
            }
            if let Some((command, len)) = self.header {
                if self.buf.len() >= len + 4 {
                    let mut payload = self.buf.split_to(len);
                    self.rx.decrypt(&mut payload);
                    let mac = self.buf.split_to(4);
                    self.rx
                        .check_mac(&mac)
                        .map_err(|_| KeyError::Network("packet failed its MAC".into()))?;
                    self.header = None;
                    return Ok((command, payload.to_vec()));
                }
            }
            let n = self
                .tcp
                .read_buf(&mut self.buf)
                .await
                .map_err(|e| KeyError::Network(e.to_string()))?;
            if n == 0 {
                return Err(KeyError::Network("Spotify closed the connection".into()));
            }
        }
    }
}

async fn handshake(mut tcp: TcpStream) -> Result<Socket, KeyError> {
    let net = |e: std::io::Error| KeyError::Network(e.to_string());
    let mut entropy = [0u8; 95 + 16];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut entropy);
    let (private, nonce) = entropy.split_at(95);
    let modulus = BigUint::from_bytes_be(PRIME);
    let private = BigUint::from_bytes_be(private);
    let public = BigUint::from(2u8).modpow(&private, &modulus);

    let hello = Msg::new()
        .msg(
            10,
            Msg::new().varint(10, 0).varint(20, 0).varint(30, platform()).varint(40, PROTOCOL_VERSION),
        )
        .varint(30, 0) // Shannon
        .msg(50, Msg::new().msg(10, Msg::new().bytes(10, &public.to_bytes_be()).varint(20, 1)))
        .bytes(60, nonce)
        .bytes(70, &[0x1e])
        .into_vec();
    let mut transcript = framed(&[0, 4], &hello);
    tcp.write_all(&transcript).await.map_err(net)?;

    let length = tcp.read_u32().await.map_err(net)?;
    let size = (length as usize)
        .checked_sub(4)
        .filter(|s| *s <= MAX_EXCHANGE)
        .ok_or_else(|| KeyError::Network("invalid handshake length".into()))?;
    transcript.extend_from_slice(&length.to_be_bytes());
    let start = transcript.len();
    transcript.resize(start + size, 0);
    tcp.read_exact(&mut transcript[start..]).await.map_err(net)?;

    let response = Fields::parse(&transcript[start..]).ok_or_else(|| KeyError::Network("unreadable handshake".into()))?;
    if let Some(failed) = response.msg(30) {
        return Err(failure(failed.varint(10).unwrap_or(0)));
    }
    let dh = response
        .msg(10)
        .and_then(|c| c.msg(10))
        .and_then(|c| c.msg(10))
        .ok_or_else(|| KeyError::Network("no handshake challenge".into()))?;
    let gs = dh.bytes(10).ok_or_else(|| KeyError::Network("no server key".into()))?.to_vec();
    let gs_signature = dh.bytes(30).unwrap_or_default();
    signature::RsaPublicKeyComponents { n: SERVER_KEY.as_slice(), e: &[1, 0, 1] }
        .verify(&signature::RSA_PKCS1_2048_8192_SHA1_FOR_LEGACY_USE_ONLY, &gs, gs_signature)
        .map_err(|_| KeyError::Network("access-point signature did not verify".into()))?;
    let remote = BigUint::from_bytes_be(&gs);
    let one = BigUint::from(1u8);
    if !(remote > one && remote < &modulus - &one) {
        return Err(KeyError::Network("invalid handshake key".into()));
    }
    let shared = remote.modpow(&private, &modulus).to_bytes_be();
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &shared);
    let mut material = Vec::with_capacity(100);
    for index in 1..=5u8 {
        let mut mac = hmac::Context::with_key(&key);
        mac.update(&transcript);
        mac.update(&[index]);
        material.extend_from_slice(mac.sign().as_ref());
    }
    let proof = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &material[..20]), &transcript);
    let answer = Msg::new()
        .msg(10, Msg::new().msg(10, Msg::new().bytes(10, proof.as_ref())))
        .msg(20, Msg::new())
        .msg(30, Msg::new())
        .into_vec();
    tcp.write_all(&framed(&[], &answer)).await.map_err(net)?;
    Ok(Socket {
        tcp,
        tx: Shannon::new(&material[20..52]),
        rx: Shannon::new(&material[52..84]),
        sent: 0,
        received: 0,
        buf: BytesMut::with_capacity(8192),
        header: None,
    })
}

fn framed(prefix: &[u8], payload: &[u8]) -> Vec<u8> {
    let length = (prefix.len() + 4 + payload.len()) as u32;
    let mut out = Vec::with_capacity(length as usize);
    out.extend_from_slice(prefix);
    out.extend_from_slice(&length.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_product_type() {
        assert_eq!(product(b"<products><product><type>premium</type></product></products>"), Some(true));
        assert_eq!(product(b"<products><product><type>free</type></product></products>"), Some(false));
        assert_eq!(product(b"<x/>"), None);
    }
}
