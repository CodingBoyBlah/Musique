//! Spotify Connect for the native engine: "Show as a Spotify Connect device".
//!
//! The device is announced the way Spotify's own apps do it: a websocket to the
//! dealer gives a connection id, and a `PUT /connect-state/v1/devices/{id}`
//! with that id registers the device and, from then on, reports what it plays.
//! Other apps then list "Musique", can move playback here, and control it.
//!
//! Commands arrive over the same websocket. Pause/resume/seek are carried out
//! here; anything that changes *what* plays (a transfer, play, skip, queue,
//! shuffle/repeat, volume) goes to the interface as a `native:connect` event,
//! because the interface owns the queue: the track then starts through its
//! normal path, exactly as if it had been clicked.
//!
//! Soloist is Spotify's own player and registers itself as this computer's
//! device, so while it is the audio source this device is never published
//! (Settings shows the switch disabled). Sonora draws the same line.

use std::io::Read;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use reqwest::Method;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Mutex, Notify};
use tokio_tungstenite::tungstenite::Message;

use super::proto::{Fields, Msg};
use super::{spclient, token};
use crate::state::AppState;

const PING_EVERY: Duration = Duration::from_secs(30);
const STATE_EVERY: Duration = Duration::from_secs(1);
/// connect-state `PutStateReason`
const NEW_DEVICE: u64 = 3;
const PLAYER_STATE_CHANGED: u64 = 4;
const VOLUME_CHANGED: u64 = 5;
/// connect-state `MemberType::CONNECT_STATE`
const CONNECT_STATE: u64 = 2;
/// How much of the queue is published either side of the current track
/// (Sonora carries 80 ahead): the window a jam's guests and remotes see.
pub(super) const NEXT_CARRIED: usize = 80;
pub(super) const PREV_CARRIED: usize = 20;

struct Running {
    task: tokio::task::JoinHandle<()>,
}

static RUNNING: Mutex<Option<Running>> = Mutex::const_new(None);
static POKE: OnceLock<Arc<Notify>> = OnceLock::new();

fn poker() -> Arc<Notify> {
    POKE.get_or_init(|| Arc::new(Notify::new())).clone()
}

/// Report the player's state now (a load, pause, seek or volume change).
pub fn poke() {
    if let Some(n) = POKE.get() {
        n.notify_one();
    }
}

/// Stop announcing the device (sign-out, account switch, engine change).
pub async fn stop() {
    // a jam hold never outlives the account or device it was made on
    hold(false);
    if let Some(running) = RUNNING.lock().await.take() {
        running.task.abort();
        forget();
        eprintln!("[native connect] device withdrawn");
    }
}

/// Whether the device should be up: the native engine plays, the listener
/// wants it listed, and a Spotify account is signed in.
async fn wanted(app: &AppHandle) -> bool {
    let (pool, auth) = {
        let s = app.state::<AppState>();
        (s.db.clone(), s.auth.clone())
    };
    let signed_in = auth.read().await.refresh_token.is_some();
    signed_in && !crate::apple::is_active() && super::chosen(&pool).await && super::connect_wanted(&pool).await
}

/// Start or stop the device to match the settings.
pub async fn apply(app: &AppHandle) {
    let want = wanted(app).await;
    let mut running = RUNNING.lock().await;
    let alive = running.as_ref().is_some_and(|r| !r.task.is_finished());
    if want && !alive {
        let app = app.clone();
        let poke = poker();
        *running = Some(Running { task: tokio::spawn(run(app, poke)) });
        eprintln!("[native connect] announcing this device");
    } else if !want && alive {
        if let Some(r) = running.take() {
            r.task.abort();
        }
        forget();
        hold(false);
        eprintln!("[native connect] device withdrawn");
    }
}

/// What the player is doing, as Connect reports it.
#[derive(Clone, Debug, PartialEq, Default)]
pub(super) struct Snapshot {
    pub track:       Option<String>,
    pub playing:     bool,
    pub position_ms: u32,
    pub duration_ms: u64,
    pub volume:      u32,
    pub queue:       Option<Arc<Queue>>,
}

/// A queue row as the interface hands it over: whether it was queued or comes
/// from the playing context, and in a jam who added it.
#[derive(Clone, Debug, PartialEq, Default, serde::Deserialize)]
pub struct QueueEntry {
    pub id:       String,
    #[serde(default)]
    pub uid:      String,
    #[serde(default)]
    pub added_by: Option<String>,
    #[serde(default)]
    pub provider: String,
}

/// The interface's queue around the current track. The interface owns it; the
/// device publishes it (prev/next_tracks), which is what a jam's guests and
/// other Spotify apps read.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Queue {
    pub current:        Option<QueueEntry>,
    pub prev:           Vec<QueueEntry>,
    pub next:           Vec<QueueEntry>,
    pub context_uri:    Option<String>,
    pub shuffle:        bool,
    pub repeat_context: bool,
    pub repeat_track:   bool,
    pub revision:       String,
}

impl Queue {
    /// Trimmed to the published window, with its `queue_revision`: a hash
    /// over what a remote can address (uri, uid, provider), as Sonora does.
    pub fn sealed(mut self) -> Self {
        use std::hash::{Hash, Hasher};
        self.next.truncate(NEXT_CARRIED);
        let drop = self.prev.len().saturating_sub(PREV_CARRIED);
        self.prev.drain(..drop);
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for e in self.prev.iter().chain(&self.current).chain(&self.next) {
            e.id.hash(&mut hasher);
            e.uid.hash(&mut hasher);
            e.provider.hash(&mut hasher);
        }
        self.revision = hasher.finish().to_string();
        self
    }
}

static QUEUE: std::sync::Mutex<Option<Arc<Queue>>> = std::sync::Mutex::new(None);

/// The interface's queue changed. `None`: nothing of ours to publish (a jam
/// guest follows the jam's queue, not its own). Returns its revision, which a
/// remote's `set_queue` names as the queue it edited.
pub fn set_queue(queue: Option<Queue>) -> Option<String> {
    let queue = queue.map(|q| Arc::new(q.sealed()));
    let revision = queue.as_ref().map(|q| q.revision.clone());
    *QUEUE.lock().unwrap_or_else(|e| e.into_inner()) = queue;
    poke();
    revision
}

async fn snapshot(app: &AppHandle) -> Snapshot {
    let (yt, pool) = {
        let s = app.state::<AppState>();
        (s.yt.clone(), s.db.clone())
    };
    let level = crate::auth::get_setting_value(&pool, "player_volume")
        .await
        .ok()
        .flatten()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(80)
        .min(100);
    let guard = yt.lock().await;
    let (track, playing, position_ms) = match guard.as_ref() {
        Some(p) if !p.is_ended() => (p.current_track(), p.is_playing(), p.position_ms()),
        _ => (None, false, 0),
    };
    drop(guard);
    let duration_ms = track.as_deref().map(super::player::duration_of).unwrap_or(0);
    let queue = QUEUE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Snapshot { track, playing, position_ms, duration_ms, volume: level * 65535 / 100, queue }
}

/// Who the device is.
pub(super) struct Identity<'a> {
    pub id:          &'a str,
    pub name:        &'a str,
    pub session_id:  &'a str,
    pub playback_id: &'a str,
}

/// What this report says about the device's standing.
pub(super) struct Report<'a> {
    pub message_id:   u32,
    pub active:       bool,
    pub last_sender:  &'a str,
    pub last_command: u32,
    pub started_at:   u64,
}

/// A connect-state `PutStateRequest`: the device, its capabilities and what
/// it plays.
pub(super) fn state_body(who: &Identity, report: &Report, snap: &Snapshot, reason: u64) -> Vec<u8> {
    let capabilities = Msg::new()
        .varint(2, 1) // can_be_player
        .varint(5, 1) // gaia_eq_connect_id
        .varint(7, 1) // is_observable
        .varint(8, 64) // volume_steps
        .string(9, "audio/track")
        .varint(10, 1) // command_acks
        .varint(16, 1) // is_controllable
        .varint(19, 1) // supports_transfer_command
        .varint(20, 1) // supports_command_request
        .varint(22, 1) // needs_full_player_state
        .varint(23, 1) // supports_gzip_pushes
        .varint(25, 1); // supports_set_options_command
    let info = Msg::new()
        .varint(1, 1)
        .varint(2, snap.volume as u64)
        .string(3, who.name)
        .msg(4, capabilities)
        .string(6, concat!("Musique ", env!("CARGO_PKG_VERSION")))
        .varint(7, 1) // COMPUTER
        .string(9, "3.2.6")
        .string(10, who.id)
        .string(13, crate::auth::PLAYBACK_CLIENT_ID)
        .string(14, "musique")
        .string(15, "Musique");
    let mut player = Msg::new().varint(1, now_ms()).double(9, 1.0);
    if let Some(id) = &snap.track {
        let uri = item_uri(id);
        let queue = snap.queue.as_deref();
        // a lone song is its own context
        let context = queue.and_then(|q| q.context_uri.as_deref()).filter(|c| !c.is_empty()).unwrap_or(&uri);
        // the interface's row for the song, unless the player has moved on
        let current = queue
            .and_then(|q| q.current.clone())
            .filter(|c| c.id == *id)
            .unwrap_or_else(|| QueueEntry { id: id.clone(), ..Default::default() });
        let flag = |f: fn(&Queue) -> bool| queue.is_some_and(f) as u64;
        let options = Msg::new()
            .varint(1, flag(|q| q.shuffle))
            .varint(2, flag(|q| q.repeat_context))
            .varint(3, flag(|q| q.repeat_track));
        player = player
            .string(2, context)
            .string(3, &format!("context://{context}"))
            .msg(7, provided(&current, context))
            .string(8, who.playback_id)
            .varint(10, snap.position_ms as u64)
            .varint(11, snap.duration_ms)
            .varint(12, 1) // a track is loaded
            .varint(13, (!snap.playing) as u64)
            .msg(16, options);
        for e in queue.map(|q| q.prev.as_slice()).unwrap_or_default() {
            player = player.msg(19, provided(e, context));
        }
        for e in queue.map(|q| q.next.as_slice()).unwrap_or_default() {
            player = player.msg(20, provided(e, context));
        }
        player = player.string(23, who.session_id);
        if let Some(q) = queue {
            player = player.string(24, &q.revision);
        }
    }
    Msg::new()
        .msg(2, Msg::new().msg(1, info).msg(2, player))
        .varint(3, CONNECT_STATE)
        .varint(4, report.active as u64)
        .varint(5, reason)
        .varint(6, report.message_id as u64)
        .string(7, report.last_sender)
        .varint(8, report.last_command as u64)
        .varint(9, report.started_at)
        .varint(12, now_ms())
        .into_vec()
}

/// A queue id's URI: an episode plays under its whole URI, a song under its
/// bare id.
fn item_uri(id: &str) -> String {
    if id.starts_with("spotify:") { id.to_string() } else { format!("spotify:track:{id}") }
}

/// A connect-state `ProvidedTrack` (Sonora's `for_queue`): a queued song says
/// so and, in a jam, who added it.
fn provided(e: &QueueEntry, context: &str) -> Msg {
    let entry = |k: &str, v: &str| Msg::new().string(1, k).string(2, v);
    let queued = e.provider == "queue";
    let mut m = Msg::new()
        .string(1, &item_uri(&e.id))
        .string(2, &e.uid)
        .msg(3, entry("context_uri", context))
        .msg(3, entry("entity_uri", context));
    if queued {
        m = m.msg(3, entry("is_queued", "true"));
    }
    if let Some(by) = e.added_by.as_deref().filter(|b| !b.is_empty()) {
        m = m.msg(3, entry("added_by", by));
    }
    let provider = if e.provider.is_empty() { "context" } else { e.provider.as_str() };
    m.string(6, provider)
}

/// The devices in a connect-state `Cluster` (the PUT's answer): (id, name),
/// and which one is active.
pub(super) fn cluster_devices(data: &[u8]) -> (String, Vec<(String, String)>) {
    let Some(f) = Fields::parse(data) else { return (String::new(), Vec::new()) };
    let devices = f
        .all_bytes(4)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|entry| {
            let id = entry.string(1)?.to_string();
            let name = entry.msg(2).and_then(|info| info.string(3).map(str::to_string)).unwrap_or_default();
            Some((id, name))
        })
        .collect();
    (f.string(2).unwrap_or_default().to_string(), devices)
}

/// The account's Connect cluster as Spotify last sent it (each state PUT
/// answers with it, and the dealer pushes changes), with this device's id:
/// the device picker and remote control read it, since the Web API refuses
/// the native token.
static CLUSTER: std::sync::Mutex<Option<(String, Vec<u8>)>> = std::sync::Mutex::new(None);

pub(super) fn remember(our_id: &str, cluster: &[u8]) {
    if Fields::parse(cluster).is_some_and(|f| f.string(2).is_some() || !f.all_bytes(4).is_empty()) {
        *CLUSTER.lock().unwrap_or_else(|e| e.into_inner()) = Some((our_id.to_string(), cluster.to_vec()));
    }
}

fn forget() {
    *CLUSTER.lock().unwrap_or_else(|e| e.into_inner()) = None;
    *LINK.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

/// The announced device and the dealer connection it is registered on: what
/// a social-connect (Jam) call is bound to.
#[derive(Clone, Debug)]
pub struct Link {
    pub connection: String,
    pub device:     String,
}

static LINK: std::sync::Mutex<Option<Link>> = std::sync::Mutex::new(None);

/// The device as announced right now, if it is.
pub fn link() -> Option<Link> {
    LINK.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// A jam guest paused just for themselves (librespot's jam hold): the host's
/// pause, resume and seek then leave the player alone.
static HELD: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn hold(on: bool) {
    HELD.store(on, std::sync::atomic::Ordering::Relaxed);
}

fn held() -> bool {
    HELD.load(std::sync::atomic::Ordering::Relaxed)
}

fn known() -> Option<(String, Vec<u8>)> {
    CLUSTER.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The Web API's name for a connect-state `DeviceType`.
fn device_type(kind: u64) -> &'static str {
    match kind {
        1 => "Computer",
        2 => "Tablet",
        3 => "Smartphone",
        4 => "Speaker",
        5 => "TV",
        6 => "AVR",
        7 => "STB",
        8 => "AudioDongle",
        9 => "GameConsole",
        10 => "CastVideo",
        11 => "CastAudio",
        12 => "Automobile",
        13 => "Smartwatch",
        14 => "Chromebook",
        _ => "Unknown",
    }
}

/// A cluster's devices in the Web API's `/me/player/devices` shape.
fn devices_value(cluster: &[u8]) -> Vec<Value> {
    let Some(f) = Fields::parse(cluster) else { return Vec::new() };
    let active = f.string(2).unwrap_or_default();
    f.all_bytes(4)
        .into_iter()
        .filter_map(Fields::parse)
        .filter_map(|entry| {
            let id = entry.string(1)?.to_string();
            let info = entry.msg(2)?;
            let caps = info.msg(4);
            if caps.as_ref().is_some_and(|c| c.varint(12).unwrap_or(0) != 0) {
                return None; // a hidden observer, not somewhere to play
            }
            let steps = caps.as_ref().and_then(|c| c.varint(8)).unwrap_or(0);
            let fixed = caps.as_ref().is_some_and(|c| c.varint(13).unwrap_or(0) != 0);
            let volume = info.varint(2).map(|v| (v.min(65535) * 100 / 65535) as u32);
            Some(json!({
                "id": id,
                "is_active": id == active,
                "is_private_session": info.varint(11).unwrap_or(0) != 0,
                "is_restricted": false,
                "name": info.string(3).unwrap_or_default(),
                "type": device_type(info.varint(7).unwrap_or(0)),
                "volume_percent": volume,
                "supports_volume": steps > 0 && !fixed,
            }))
        })
        .collect()
}

/// `/me/player/devices` from the cached cluster. Empty while the device is
/// not announced: without it Spotify sends this app no cluster.
pub fn devices() -> Value {
    let devices = known().map(|(_, c)| devices_value(&c)).unwrap_or_default();
    json!({ "devices": devices })
}

/// `/me/player` from the cached cluster, minus the `item`: what the active
/// device plays (its track id), or `None` when nothing does.
pub fn player() -> Option<(Value, Option<String>)> {
    let (_, cluster) = known()?;
    let f = Fields::parse(&cluster)?;
    let active = f.string(2).filter(|a| !a.is_empty())?.to_string();
    let device = devices_value(&cluster).into_iter().find(|d| d["id"].as_str() == Some(&active))?;
    let state = f.msg(3)?;
    let playing = state.varint(12).unwrap_or(0) != 0 && state.varint(13).unwrap_or(0) == 0;
    let at = state.varint(1).unwrap_or(0);
    let mut progress = state.varint(10).unwrap_or(0);
    if playing && at > 0 {
        progress += now_ms().saturating_sub(at);
    }
    if let Some(duration) = state.varint(11).filter(|d| *d > 0) {
        progress = progress.min(duration);
    }
    let options = state.msg(16);
    let flag = |n| options.as_ref().and_then(|o| o.varint(n)).unwrap_or(0) != 0;
    let repeat = if flag(3) { "track" } else if flag(2) { "context" } else { "off" };
    let track = state
        .msg(7)
        .and_then(|t| t.string(1).map(str::to_string))
        .filter(|u| u.starts_with("spotify:track:"))
        .map(|u| u.rsplit(':').next().unwrap_or_default().to_string());
    Some((
        json!({
            "device": device,
            "is_playing": playing,
            "progress_ms": progress,
            "timestamp": now_ms(),
            "shuffle_state": flag(1),
            "repeat_state": repeat,
        }),
        track,
    ))
}

/// The active device's track and the tracks after it (ids), from the cluster.
pub fn queue() -> (Option<String>, Vec<String>) {
    let playing = |f: &Fields| f.string(2).is_some_and(|a| !a.is_empty());
    let Some(state) = known().and_then(|(_, c)| Fields::parse(&c).filter(playing).and_then(|f| f.bytes(3).map(<[u8]>::to_vec))) else {
        return (None, Vec::new());
    };
    let Some(state) = Fields::parse(&state) else { return (None, Vec::new()) };
    let id = |t: Fields| {
        t.string(1)
            .filter(|u| u.starts_with("spotify:track:"))
            .map(|u| u.rsplit(':').next().unwrap_or_default().to_string())
    };
    let current = state.msg(7).and_then(id);
    // PlayerState.next_tracks
    let next = state.all_bytes(20).into_iter().filter_map(Fields::parse).filter_map(id).take(50).collect();
    (current, next)
}

/// The device a remote command goes to: the one named, else the active one.
pub fn target(named: Option<String>) -> Option<String> {
    named.filter(|d| !d.is_empty()).or_else(|| {
        let (_, cluster) = known()?;
        Fields::parse(&cluster)?.string(2).filter(|a| !a.is_empty()).map(str::to_string)
    })
}

/// The device commands are sent from: this one when it is announced, else
/// the target itself ("from whichever device is active").
fn sender(to: &str) -> String {
    known().map(|(ours, _)| ours).filter(|o| !o.is_empty()).unwrap_or_else(|| to.to_string())
}

async fn post_json(token: &str, method: Method, path: &str, body: &Value) -> Result<(), crate::errors::AppError> {
    let (status, bytes) = spclient::request_once(
        token,
        method,
        path,
        &[("Content-Type", "application/json")],
        Some(body.to_string().into_bytes()),
    )
    .await?;
    if status.is_success() {
        return Ok(());
    }
    Err(crate::errors::AppError::Network(format!(
        "Spotify Connect {status}: {}",
        String::from_utf8_lossy(&bytes[..bytes.len().min(200)])
    )))
}

/// A player command (`{"command": {...}}`) to another device.
pub async fn command_to(token: &str, to: &str, body: &Value) -> Result<(), crate::errors::AppError> {
    let path = format!("/connect-state/v1/player/command/from/{}/to/{to}", sender(to));
    post_json(token, Method::POST, &path, body).await
}

/// Move playback to `to`.
pub async fn transfer_to(token: &str, to: &str, play: bool) -> Result<(), crate::errors::AppError> {
    let from = target(None).unwrap_or_else(|| sender(to));
    let body = json!({ "transfer_options": { "restore_paused": "restore" } });
    let path = format!("/connect-state/v1/connect/transfer/from/{from}/to/{to}");
    post_json(token, Method::POST, &path, &body).await?;
    if !play {
        // the web api's play=false means arrive paused
        tokio::time::sleep(Duration::from_millis(400)).await;
        command_to(token, to, &json!({ "command": { "endpoint": "pause" } })).await?;
    }
    Ok(())
}

/// Set another device's volume (0-100).
pub async fn volume_to(token: &str, to: &str, percent: u32) -> Result<(), crate::errors::AppError> {
    let path = format!("/connect-state/v1/connect/volume/from/{}/to/{to}", sender(to));
    post_json(token, Method::PUT, &path, &json!({ "volume": percent.min(100) * 65535 / 100 })).await
}

struct Device {
    app:          AppHandle,
    id:           String,
    name:         String,
    connection:   String,
    message_id:   u32,
    active:       bool,
    active_since: Instant,
    last_sender:  String,
    last_command: u32,
    started_at:   u64,
    session_id:   String,
    playback_id:  String,
    sent:         Option<(Instant, Snapshot)>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(super) fn random_hex(n: usize) -> String {
    (0..n).map(|_| format!("{:x}", rand::random::<u8>() & 0x0f)).collect()
}

impl Device {
    fn body(&mut self, snap: &Snapshot, reason: u64) -> Vec<u8> {
        self.message_id = self.message_id.wrapping_add(1);
        state_body(
            &Identity { id: &self.id, name: &self.name, session_id: &self.session_id, playback_id: &self.playback_id },
            &Report {
                message_id: self.message_id,
                active: self.active,
                last_sender: &self.last_sender,
                last_command: self.last_command,
                started_at: self.started_at,
            },
            snap,
            reason,
        )
    }

    async fn put(&mut self, snap: &Snapshot, reason: u64) {
        let body = self.body(snap, reason);
        let bearer = match token::bearer(&self.app).await {
            Ok(b) => b,
            Err(e) => {
                eprintln!("[native connect] no bearer: {e}");
                return;
            }
        };
        let path = format!("/connect-state/v1/devices/{}", self.id);
        let result = spclient::request(
            &bearer.token,
            Method::PUT,
            &path,
            &[
                ("X-Spotify-Connection-Id", &self.connection),
                ("Content-Type", "application/x-protobuf"),
                ("Accept", "application/x-protobuf"),
            ],
            Some(body),
        )
        .await;
        match result {
            Ok((status, cluster)) if status.is_success() => {
                remember(&self.id, &cluster);
                let link = Link { connection: self.connection.clone(), device: self.id.clone() };
                let fresh = LINK
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .replace(link)
                    .is_none_or(|old| old.connection != self.connection);
                // jam calls were refused while the device was down: look again
                if fresh {
                    let _ = self.app.emit("social:jam-updated", Value::Null);
                }
            }
            Ok((status, _)) => eprintln!("[native connect] state refused: {status}"),
            Err(e) => eprintln!("[native connect] state not sent: {e}"),
        }
        self.sent = Some((Instant::now(), snap.clone()));
    }

    /// Whether `snap` differs from what was last reported, beyond the clock
    /// running on.
    fn changed(&self, snap: &Snapshot) -> bool {
        let Some((at, last)) = &self.sent else { return true };
        if last.track != snap.track || last.playing != snap.playing || last.volume != snap.volume || last.queue != snap.queue {
            return true;
        }
        let expected = if last.playing { last.position_ms as u64 + at.elapsed().as_millis() as u64 } else { last.position_ms as u64 };
        (snap.position_ms as u64).abs_diff(expected) > 2500
    }

    async fn publish(&mut self) {
        let snap = snapshot(&self.app).await;
        if snap.track != self.sent.as_ref().and_then(|(_, s)| s.track.clone()) {
            self.playback_id = random_hex(32);
        }
        // playing here makes this the account's active device, as on any
        // Spotify app
        if snap.playing && snap.track.is_some() && !self.active {
            self.active = true;
            self.active_since = Instant::now();
            self.started_at = now_ms();
        }
        if self.changed(&snap) {
            let volume_only = self.sent.as_ref().is_some_and(|(_, s)| s.volume != snap.volume && s.track == snap.track && s.playing == snap.playing && s.queue == snap.queue);
            self.put(&snap, if volume_only { VOLUME_CHANGED } else { PLAYER_STATE_CHANGED }).await;
        }
    }

    /// Another device became the active one: playback moved there.
    async fn lost_active(&mut self, now_active: &str) {
        if !self.active || now_active.is_empty() || now_active == self.id {
            return;
        }
        // a cluster push racing our own claim is not a handover
        if self.active_since.elapsed() < Duration::from_secs(3) {
            return;
        }
        eprintln!("[native connect] playback moved to another device");
        self.active = false;
        let _ = super::player::pause(&self.app).await;
        let snap = snapshot(&self.app).await;
        self.put(&snap, PLAYER_STATE_CHANGED).await;
    }

    /// A player command from another device. Returns whether it was handled.
    async fn command(&mut self, request: &Value) -> bool {
        let command = &request["command"];
        let endpoint = command["endpoint"].as_str().unwrap_or_default();
        self.last_sender = request["sent_by_device_id"].as_str().unwrap_or_default().to_string();
        self.last_command = request["message_id"].as_u64().unwrap_or(0) as u32;
        eprintln!("[native connect] command {endpoint}");
        let emit = |payload: Value| {
            let _ = self.app.emit("native:connect", payload);
        };
        match endpoint {
            "transfer" => {
                let Some(state) = command["data"]
                    .as_str()
                    .and_then(|d| base64::engine::general_purpose::STANDARD.decode(d).ok())
                else {
                    return false;
                };
                let Some(t) = parse_transfer(&state) else { return false };
                self.active = true;
                self.active_since = Instant::now();
                self.started_at = now_ms();
                emit(json!({
                    "action": "transfer",
                    "track_id": t.track_id,
                    "position_ms": t.position_ms,
                    "paused": t.paused,
                    "context_uri": t.context_uri,
                    "queue": t.queue,
                }));
                true
            }
            "play" => {
                let options = &command["options"];
                let skip = &options["skip_to"];
                let pages: Vec<String> = command["context"]["pages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|p| p["tracks"].as_array().cloned().unwrap_or_default())
                    .filter_map(|t| t["uri"].as_str().map(str::to_string))
                    .filter(|u| u.starts_with("spotify:track:"))
                    .collect();
                let track = skip["track_uri"]
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| skip["track_index"].as_u64().and_then(|i| pages.get(i as usize).cloned()))
                    .or_else(|| pages.first().cloned());
                self.active = true;
                self.active_since = Instant::now();
                emit(json!({
                    "action": "play",
                    "track_id": track.as_deref().map(|u| u.rsplit(':').next().unwrap_or(u)),
                    "position_ms": options["seek_to"].as_u64().unwrap_or(0),
                    "paused": options["initially_paused"].as_bool().unwrap_or(false),
                    "context_uri": command["context"]["uri"].as_str(),
                    "queue": pages.iter().map(|u| u.rsplit(':').next().unwrap_or(u)).collect::<Vec<_>>(),
                }));
                true
            }
            // a jam guest keeps the jam's clock from these (lib/jam.ts); one
            // who paused for themselves stays paused through the host's
            "pause" | "resume" => {
                let playing = endpoint == "resume";
                emit(json!({ "action": "state", "playing": playing }));
                if held() {
                    return true;
                }
                if playing { super::player::resume(&self.app).await } else { super::player::pause(&self.app).await }.is_ok()
            }
            "seek_to" => {
                let value = command["value"].as_i64().or_else(|| command["position"].as_i64()).unwrap_or(0);
                let relative = command["relative"].as_str() == Some("current");
                if held() {
                    if !relative {
                        emit(json!({ "action": "state", "position_ms": value.max(0) }));
                    }
                    return true;
                }
                let target = if relative { (snapshot(&self.app).await.position_ms as i64 + value).max(0) } else { value.max(0) };
                emit(json!({ "action": "state", "position_ms": target }));
                super::player::seek(&self.app, target as u32).await.is_ok()
            }
            // a named track is a jump to it (a queue row picked in a jam);
            // anything else named (an episode) is a plain skip below
            "skip_next" | "skip_prev" if skip_target(command).is_some() => {
                emit(skip_target(command).unwrap_or_default());
                true
            }
            "skip_next" => {
                emit(json!({ "action": "next" }));
                true
            }
            "skip_prev" => {
                emit(json!({ "action": "prev" }));
                true
            }
            "add_to_queue" => {
                let Some(entry) = queue_entry(&command["track"]) else { return false };
                emit(json!({ "action": "queue", "track_id": entry["id"], "queued_by": entry["queued_by"] }));
                true
            }
            // what comes next, replaced whole: how a jam hands out its edits
            "set_queue" => {
                let tracks: Vec<Value> =
                    command["next_tracks"].as_array().into_iter().flatten().filter_map(queue_entry).collect();
                emit(json!({ "action": "set_queue", "tracks": tracks, "queue_revision": command["queue_revision"].as_str() }));
                true
            }
            // smart shuffle's lens on the playing context; nothing to change here
            "update_context" => true,
            "set_shuffling_context" => {
                emit(json!({ "action": "options", "shuffle": command["value"].as_bool() }));
                true
            }
            "set_repeating_context" => {
                emit(json!({ "action": "options", "repeat_context": command["value"].as_bool() }));
                true
            }
            "set_repeating_track" => {
                emit(json!({ "action": "options", "repeat_track": command["value"].as_bool() }));
                true
            }
            "set_options" => {
                let options = [
                    command["shuffling_context"].as_bool(),
                    command["repeating_context"].as_bool(),
                    command["repeating_track"].as_bool(),
                ];
                // `modes` alone (a jam's {"jam": "on"}) asks nothing of the player
                if options.iter().any(Option::is_some) {
                    emit(json!({
                        "action": "options",
                        "shuffle": options[0],
                        "repeat_context": options[1],
                        "repeat_track": options[2],
                    }));
                }
                true
            }
            _ => false,
        }
    }
}

/// A connect `ProvidedTrack` (json) as the interface's queue row: the track id
/// and, in a jam, who added it. Episodes and anything else are skipped.
fn queue_entry(track: &Value) -> Option<Value> {
    let uri = track["uri"].as_str().filter(|u| u.starts_with("spotify:track:"))?;
    let meta = &track["metadata"];
    let queued_by = ["added_by", "added_by_username", "adder", "queued_by"]
        .iter()
        .find_map(|k| meta[*k].as_str().filter(|s| !s.is_empty()));
    Some(json!({
        "id": uri.rsplit(':').next().unwrap_or(uri),
        "uri": uri,
        "uid": track["uid"].as_str().unwrap_or_default(),
        "provider": track["provider"].as_str().unwrap_or("context"),
        "queued_by": queued_by,
    }))
}

/// `skip_next`/`skip_prev` naming a track: play that one.
fn skip_target(command: &Value) -> Option<Value> {
    let entry = queue_entry(&command["track"])?;
    Some(json!({ "action": "skip_to", "track_id": entry["id"] }))
}

struct Transfer {
    track_id:    Option<String>,
    position_ms: u64,
    paused:      bool,
    context_uri: Option<String>,
    queue:       Vec<String>,
}

fn track_id_of(t: &Fields) -> Option<String> {
    if let Some(uri) = t.string(1).filter(|u| u.starts_with("spotify:track:")) {
        return Some(uri.rsplit(':').next()?.to_string());
    }
    let gid = <[u8; 16]>::try_from(t.bytes(3)?).ok()?;
    Some(super::audio::base62(&gid))
}

/// connect-state `TransferState`: what was playing, where, and what's queued.
fn parse_transfer(data: &[u8]) -> Option<Transfer> {
    let f = Fields::parse(data)?;
    let playback = f.msg(2)?;
    let paused = playback.varint(4).unwrap_or(0) != 0;
    let at = playback.varint(1).unwrap_or(0);
    let mut position = playback.varint(2).unwrap_or(0);
    if !paused && at > 0 {
        position += now_ms().saturating_sub(at);
    }
    let queue = f
        .msg(4)
        .map(|q| q.all_bytes(1).into_iter().filter_map(Fields::parse).filter_map(|t| track_id_of(&t)).collect())
        .unwrap_or_default();
    Some(Transfer {
        track_id: playback.msg(5).and_then(|t| track_id_of(&t)),
        position_ms: position,
        paused,
        context_uri: f.msg(3).and_then(|s| s.msg(2)).and_then(|c| c.string(1)).map(str::to_string),
        queue,
    })
}

fn header<'a>(v: &'a Value, name: &str) -> Option<&'a str> {
    v["headers"].as_object()?.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).and_then(|(_, v)| v.as_str())
}

/// A dealer payload: base64, gzipped when the headers say so.
pub(super) fn decode_payload(envelope: &Value, raw: &str) -> Option<Vec<u8>> {
    let bytes = base64::engine::general_purpose::STANDARD.decode(raw).ok()?;
    if header(envelope, "Transfer-Encoding").is_some_and(|e| e.eq_ignore_ascii_case("gzip")) {
        let mut out = Vec::new();
        flate2::read::MultiGzDecoder::new(bytes.as_slice()).take(16 << 20).read_to_end(&mut out).ok()?;
        return Some(out);
    }
    Some(bytes)
}

/// A dealer message on social-connect's `session_update` topic, as the
/// `social:jam-updated` event carries it. The payload is JSON: the object
/// itself (what Spotify sends today), JSON text, or base64 of either.
pub(super) fn jam_push(envelope: &Value) -> Option<Value> {
    let uri = envelope["uri"].as_str()?;
    if !uri.contains("social-connect/v2/session_update") {
        return None;
    }
    let decoded = match envelope["payloads"].as_array()?.first()? {
        Value::Object(_) => envelope["payloads"][0].clone(),
        Value::String(raw) => serde_json::from_str(raw)
            .ok()
            .or_else(|| decode_payload(envelope, raw).and_then(|b| serde_json::from_slice(&b).ok()))?,
        _ => return None,
    };
    Some(crate::internal::dealer::jam_update(&decoded))
}

async fn run(app: AppHandle, poke: Arc<Notify>) {
    let mut delay = Duration::from_secs(2);
    loop {
        let ended = session(&app, &poke).await;
        forget();
        match ended {
            Ok(()) => delay = Duration::from_secs(2),
            Err(e) => eprintln!("[native connect] dealer: {e}; reconnecting in {}s", delay.as_secs()),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(60));
    }
}

pub(super) type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Open a dealer websocket and wait for the message naming the connection.
pub(super) async fn dealer(token: &str) -> Result<(Socket, String), String> {
    let endpoints = spclient::endpoints().await.map_err(|e| e.to_string())?;
    let host = endpoints.dealer.first().cloned().ok_or("no dealer")?;
    let host = host.strip_suffix(":443").unwrap_or(&host).to_string();
    let url = format!("wss://{host}/?access_token={token}");
    let (mut socket, _) = tokio_tungstenite::connect_async(url.as_str()).await.map_err(|e| e.to_string())?;
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), socket.next())
            .await
            .map_err(|_| "no hello from the dealer")?
            .ok_or("dealer closed")?
            .map_err(|e| e.to_string())?;
        let Message::Text(text) = frame else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        if v["uri"].as_str().is_some_and(|u| u.starts_with("hm://pusher/v1/connections/")) {
            if let Some(id) = header(&v, "Spotify-Connection-Id") {
                return Ok((socket, id.to_string()));
            }
        }
    }
}

/// One dealer connection, from hello to close.
async fn session(app: &AppHandle, poke: &Notify) -> Result<(), String> {
    let pool = app.state::<AppState>().db.clone();
    let bearer = token::bearer(app).await.map_err(|e| e.to_string())?;
    let (mut socket, connection) = dealer(&bearer.token).await?;

    let name = crate::auth::get_setting_value(&pool, "device_name")
        .await
        .ok()
        .flatten()
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| crate::auth::DEFAULT_DEVICE_NAME.to_string());
    let mut device = Device {
        app: app.clone(),
        id: token::device_id(&pool).await,
        name,
        connection,
        message_id: 0,
        active: false,
        active_since: Instant::now(),
        last_sender: String::new(),
        last_command: 0,
        started_at: 0,
        session_id: random_hex(32),
        playback_id: random_hex(32),
        sent: None,
    };
    let snap = snapshot(app).await;
    device.put(&snap, NEW_DEVICE).await;
    eprintln!("[native connect] listed as \"{}\"", device.name);

    let mut ping = tokio::time::interval(PING_EVERY);
    ping.tick().await;
    let mut tick = tokio::time::interval(STATE_EVERY);
    loop {
        tokio::select! {
            _ = ping.tick() => {
                socket.send(Message::Text(r#"{"type":"ping"}"#.into())).await.map_err(|e| e.to_string())?;
            }
            _ = tick.tick() => device.publish().await,
            _ = poke.notified() => device.publish().await,
            frame = socket.next() => {
                let frame = frame.ok_or("dealer closed")?.map_err(|e| e.to_string())?;
                let text = match frame {
                    Message::Text(t) => t.to_string(),
                    Message::Binary(b) => String::from_utf8_lossy(&b).into_owned(),
                    Message::Close(_) => return Ok(()),
                    _ => continue,
                };
                let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                match v["type"].as_str() {
                    Some("request") => {
                        let key = v["key"].as_str().unwrap_or_default().to_string();
                        let handled = match v["payload"]["compressed"].as_str().and_then(|p| decode_payload(&v, p)) {
                            Some(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                                Ok(request) => device.command(&request).await,
                                Err(_) => false,
                            },
                            None => false,
                        };
                        let reply = json!({ "type": "reply", "key": key, "payload": { "success": handled } });
                        socket.send(Message::Text(reply.to_string().into())).await.map_err(|e| e.to_string())?;
                        device.publish().await;
                    }
                    Some("message") => {
                        let uri = v["uri"].as_str().unwrap_or_default().to_string();
                        let payload = v["payloads"].as_array().and_then(|p| p.first()).and_then(|p| p.as_str()).and_then(|p| decode_payload(&v, p));
                        if uri.starts_with("hm://connect-state/v1/cluster") {
                            let cluster = payload.as_deref().and_then(Fields::parse).and_then(|u| u.bytes(1).map(<[u8]>::to_vec));
                            if let Some(c) = &cluster {
                                remember(&device.id, c);
                            }
                            let active = cluster
                                .as_deref()
                                .and_then(Fields::parse)
                                .and_then(|c| c.string(2).map(str::to_string))
                                .unwrap_or_default();
                            device.lost_active(&active).await;
                        } else if uri.starts_with("hm://connect-state/v1/connect/volume") {
                            if let Some(volume) = payload.as_deref().and_then(Fields::parse).and_then(|f| f.varint(1)) {
                                let level = (volume.min(65535) * 100 / 65535) as u8;
                                let _ = app.emit("native:connect", json!({ "action": "volume", "level": level }));
                            }
                        } else if let Some(update) = jam_push(&v) {
                            let _ = app.emit("social:jam-updated", update);
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn episodes_publish_under_their_own_uri() {
        assert_eq!(item_uri("4uLU6hMCjMI75M1A2tKUQC"), "spotify:track:4uLU6hMCjMI75M1A2tKUQC");
        assert_eq!(item_uri("spotify:episode:6wD2Ym7vceIzpCUzKx1SUr"), "spotify:episode:6wD2Ym7vceIzpCUzKx1SUr");
    }

    #[test]
    fn reads_a_transfer() {
        let gid = super::super::audio::gid("4uLU6hMCjMI75M1A2tKUQC").unwrap();
        let data = Msg::new()
            .msg(
                2,
                Msg::new()
                    .varint(2, 61_000)
                    .varint(4, 1)
                    .msg(5, Msg::new().bytes(3, &gid)),
            )
            .msg(3, Msg::new().msg(2, Msg::new().string(1, "spotify:playlist:x")))
            .msg(4, Msg::new().msg(1, Msg::new().string(1, "spotify:track:0OdUWJ0sBjDrqHygGUXeCF")))
            .into_vec();
        let t = parse_transfer(&data).unwrap();
        assert_eq!(t.track_id.as_deref(), Some("4uLU6hMCjMI75M1A2tKUQC"));
        assert_eq!(t.position_ms, 61_000);
        assert!(t.paused);
        assert_eq!(t.context_uri.as_deref(), Some("spotify:playlist:x"));
        assert_eq!(t.queue, vec!["0OdUWJ0sBjDrqHygGUXeCF"]);
    }

    #[test]
    fn reads_jam_queue_commands() {
        let set: Value = serde_json::from_str(
            r#"{"endpoint": "set_queue", "next_tracks": [
                {"uri": "spotify:track:aaa", "uid": "q0", "provider": "queue", "metadata": {"added_by_username": "pal"}},
                {"uri": "spotify:episode:eee", "provider": "context"},
                {"uri": "spotify:track:bbb", "provider": "context", "metadata": {}}]}"#,
        )
        .unwrap();
        let rows: Vec<Value> = set["next_tracks"].as_array().unwrap().iter().filter_map(queue_entry).collect();
        assert_eq!(rows.len(), 2, "episodes are left out");
        assert_eq!(rows[0]["id"], "aaa");
        assert_eq!(rows[0]["provider"], "queue");
        assert_eq!(rows[0]["queued_by"], "pal");
        assert!(rows[1]["queued_by"].is_null());

        let skip = json!({ "endpoint": "skip_next", "track": { "uri": "spotify:track:ccc", "uid": "x" } });
        assert_eq!(skip_target(&skip), Some(json!({ "action": "skip_to", "track_id": "ccc" })));
        assert_eq!(skip_target(&json!({ "endpoint": "skip_next" })), None);
        // an episode named is no jump: the command falls through to a plain skip
        assert_eq!(skip_target(&json!({ "endpoint": "skip_next", "track": { "uri": "spotify:episode:e" } })), None);
    }

    #[test]
    fn publishes_the_queue() {
        let entry = |id: &str, uid: &str, provider: &str, by: Option<&str>| QueueEntry {
            id: id.into(),
            uid: uid.into(),
            provider: provider.into(),
            added_by: by.map(str::to_string),
        };
        let queue = Queue {
            current: Some(entry("cur", "u0", "context", None)),
            prev: (0..30).map(|i| entry(&format!("p{i}"), "", "context", None)).collect(),
            next: std::iter::once(entry("aaa", "u1", "queue", Some("pal")))
                .chain((0..100).map(|i| entry(&format!("n{i}"), "", "context", None)))
                .collect(),
            context_uri: Some("spotify:playlist:x".into()),
            shuffle: true,
            repeat_track: true,
            ..Default::default()
        }
        .sealed();
        let snap = Snapshot { track: Some("cur".into()), playing: true, queue: Some(Arc::new(queue.clone())), ..Default::default() };
        let body = state_body(
            &Identity { id: "dev", name: "M", session_id: "s", playback_id: "p" },
            &Report { message_id: 1, active: true, last_sender: "", last_command: 0, started_at: 0 },
            &snap,
            PLAYER_STATE_CHANGED,
        );
        let f = Fields::parse(&body).unwrap();
        let device = f.msg(2).unwrap();
        let caps = device.msg(1).unwrap().msg(4).unwrap();
        assert_eq!(caps.varint(22), Some(1), "needs_full_player_state");
        assert_eq!(caps.varint(25), Some(1), "supports_set_options_command");
        let player = device.msg(2).unwrap();
        assert_eq!(player.string(2), Some("spotify:playlist:x"));
        assert_eq!(player.string(3), Some("context://spotify:playlist:x"));
        assert_eq!(player.string(24), Some(queue.revision.as_str()));
        let options = player.msg(16).unwrap();
        assert_eq!((options.varint(1), options.varint(2), options.varint(3)), (Some(1), Some(0), Some(1)));
        assert_eq!(player.msg(7).unwrap().string(2), Some("u0"));

        let next = player.all_bytes(20);
        assert_eq!(next.len(), NEXT_CARRIED, "capped like Sonora");
        let first = Fields::parse(next[0]).unwrap();
        assert_eq!(first.string(1), Some("spotify:track:aaa"));
        assert_eq!(first.string(2), Some("u1"));
        assert_eq!(first.string(6), Some("queue"));
        let meta: Vec<(String, String)> = first
            .all_bytes(3)
            .into_iter()
            .filter_map(Fields::parse)
            .map(|m| (m.string(1).unwrap().to_string(), m.string(2).unwrap().to_string()))
            .collect();
        assert!(meta.contains(&("is_queued".into(), "true".into())));
        assert!(meta.contains(&("added_by".into(), "pal".into())));
        assert!(meta.contains(&("context_uri".into(), "spotify:playlist:x".into())));
        assert_eq!(Fields::parse(next[1]).unwrap().string(6), Some("context"));

        let prev = player.all_bytes(19);
        assert_eq!(prev.len(), PREV_CARRIED);
        assert_eq!(Fields::parse(prev[0]).unwrap().string(1), Some("spotify:track:p10"), "the most recent are kept");

        // a reorder is a new revision; the same queue keeps it
        let mut moved = queue.clone();
        moved.next.swap(0, 1);
        assert_ne!(moved.sealed().revision, queue.revision);
        assert_eq!(queue.clone().sealed().revision, queue.revision);

        // the player moved on before the interface said so: no stale row for it
        let ahead = Snapshot { track: Some("other".into()), ..snap };
        let body = state_body(
            &Identity { id: "dev", name: "M", session_id: "s", playback_id: "p" },
            &Report { message_id: 2, active: true, last_sender: "", last_command: 0, started_at: 0 },
            &ahead,
            PLAYER_STATE_CHANGED,
        );
        let player = Fields::parse(&body).unwrap().msg(2).unwrap().msg(2).unwrap();
        let track = player.msg(7).unwrap();
        assert_eq!(track.string(1), Some("spotify:track:other"));
        assert_eq!(track.string(2), Some(""));
    }

    #[test]
    fn reads_jam_pushes() {
        let push = json!({
            "type": "message",
            "uri": "social-connect/v2/session_update",
            "payloads": [{ "reason": "YOU_JOINED", "session": { "session_id": "s1", "session_owner_id": "h" } }],
        });
        let update = jam_push(&push).unwrap();
        assert_eq!(update["reason"], "YOU_JOINED");
        assert_eq!(update["session"]["session_id"], "s1");

        // JSON text and base64 payloads read the same
        let text = r#"{"reason":"SESSION_DELETED"}"#;
        let as_text = json!({ "uri": "hm://social-connect/v2/session_update", "payloads": [text] });
        assert_eq!(jam_push(&as_text).unwrap()["reason"], "SESSION_DELETED");
        let b64 = base64::engine::general_purpose::STANDARD.encode(text);
        let as_b64 = json!({ "uri": "social-connect/v2/session_update", "payloads": [b64] });
        assert_eq!(jam_push(&as_b64).unwrap()["reason"], "SESSION_DELETED");

        assert!(jam_push(&json!({ "uri": "hm://connect-state/v1/cluster", "payloads": [{}] })).is_none());
    }
}
