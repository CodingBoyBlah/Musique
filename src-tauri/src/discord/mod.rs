//! Discord Rich Presence: "Listening to Musique" with the track, the cover and
//! a progress bar.
//!
//! Presence runs on its own thread so a slow or hung Discord can never hold up
//! the OS media controls. The media-controls thread forwards every player
//! event here through a [`Handle`]. All of it is best effort: with Discord
//! closed every update is a no-op, and a periodic retry picks Discord up when
//! it starts after Musique.

mod ipc;

use std::sync::{mpsc, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// The "Musique" Discord application. Discord shows the application's name
/// after "Listening to", so this id decides what people see.
/// `DISCORD_CLIENT_ID` overrides it.
const DEFAULT_CLIENT_ID: &str = "1580894476866682882";

/// How long an unchanged activity goes before it is sent again anyway, and
/// how often a closed Discord is looked for again.
const RETRY_EVERY: Duration = Duration::from_secs(15);

#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub title:       String,
    pub artist:      String,
    pub album:       String,
    pub cover_url:   Option<String>,
    pub track_url:   Option<String>,
    pub duration_ms: u64,
    /// "spotify" or "apple": which service the buttons and badge name
    #[serde(default)]
    pub provider:    Option<String>,
}

/// Everything presence needs, sent whole on every change so a missed or
/// reordered message can never leave Discord out of step with the player.
pub struct State {
    pub enabled:     bool,
    pub track:       Option<Meta>,
    pub position_ms: u64,
    pub playing:     bool,
}

/// Sends the player state to the presence thread. Fire-and-forget.
#[derive(Clone)]
pub struct Handle(mpsc::SyncSender<State>);

impl Handle {
    pub fn set(&self, state: State) {
        let _ = self.0.try_send(state);
    }
}

/// The presence thread, started on first use. It doesn't depend on the OS
/// media controls, so a media-controls init that fails or hangs can't take
/// Discord down with it.
pub fn handle() -> &'static Handle {
    static HANDLE: OnceLock<Handle> = OnceLock::new();
    HANDLE.get_or_init(spawn)
}

fn spawn() -> Handle {
    let (tx, rx) = mpsc::sync_channel::<State>(64);
    let spawned = std::thread::Builder::new().name("discord-presence".into()).spawn(move || {
        let client_id = std::env::var("DISCORD_CLIENT_ID")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CLIENT_ID.to_string());
        let mut p = Presence::new(client_id);
        loop {
            match rx.recv_timeout(RETRY_EVERY) {
                Ok(state) => {
                    p.handle(state);
                    // only the newest state matters; fold anything queued
                    // behind it before talking to Discord
                    while let Ok(state) = rx.try_recv() {
                        p.handle(state);
                    }
                    p.sync();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    p.sent = None;
                    p.sync();
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
    });
    if let Err(e) = spawned {
        eprintln!("[discord] presence thread failed to start: {e}");
    }
    Handle(tx)
}

/// What Discord should be showing, kept in step with the player.
struct Presence {
    client_id: String,
    conn:      Option<ipc::Conn>,
    enabled:   bool,
    meta:      Option<Meta>,
    /// Where the track was at `at`, and whether it was playing.
    position_ms: u64,
    at:          Instant,
    playing:     bool,
    /// The activity last sent (None = cleared) and when.
    sent: Option<(Option<Value>, Instant)>,
    /// The last failure, so the log says it once rather than every retry.
    last_error: Option<String>,
}

impl Presence {
    fn new(client_id: String) -> Self {
        Self {
            client_id,
            conn: None,
            enabled: false,
            meta: None,
            position_ms: 0,
            at: Instant::now(),
            playing: false,
            sent: None,
            last_error: None,
        }
    }

    fn handle(&mut self, state: State) {
        self.enabled = state.enabled;
        self.meta = state.track;
        self.position_ms = state.position_ms;
        self.at = Instant::now();
        self.playing = state.playing;
    }

    /// The activity for the current state: the track while it plays, nothing
    /// while paused, stopped or turned off.
    fn wanted(&self) -> Option<Value> {
        let meta = self.meta.as_ref().filter(|_| self.enabled && self.playing)?;
        let now_s = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let position_s = (self.position_ms + self.at.elapsed().as_millis() as u64) / 1000;
        Some(activity(meta, now_s.saturating_sub(position_s)))
    }

    /// Brings Discord in line with [`Presence::wanted`].
    fn sync(&mut self) {
        let wanted = self.wanted();
        if let Some((sent, at)) = &self.sent {
            // the same activity, or a start time within a couple of seconds
            // of it (the clock and the player drift a little), isn't resent
            // until the retry interval has passed
            if same_activity(sent.as_ref(), wanted.as_ref()) && at.elapsed() < RETRY_EVERY {
                return;
            }
        }
        if wanted.is_none() && self.conn.is_none() {
            // nothing to show and nothing showing
            self.sent = Some((None, Instant::now()));
            return;
        }
        if self.conn.is_none() {
            match ipc::Conn::connect(&self.client_id) {
                Ok(conn) => {
                    eprintln!("[discord] connected via {}", conn.path);
                    self.conn = Some(conn);
                }
                Err(e) => {
                    self.note_error(e.to_string());
                    return;
                }
            }
        }
        let Some(conn) = self.conn.as_mut() else { return };
        let mut result = conn.set_activity(wanted.clone());
        if let (Err(ipc::IpcError::Rejected(_)), Some(a)) = (&result, wanted.as_ref()) {
            // an older Discord that doesn't know the newer fields: drop them
            // and send the plain card
            result = conn.set_activity(Some(without_newer_fields(a)));
        }
        match result {
            Ok(()) => {
                self.last_error = None;
                self.sent = Some((wanted, Instant::now()));
            }
            Err(ipc::IpcError::Rejected(e)) => {
                // Discord is there but refused this activity; don't resend it
                // in a loop, try again on the next change or retry
                self.note_error(format!("activity refused: {e}"));
                self.sent = Some((wanted, Instant::now()));
            }
            Err(e) => {
                self.note_error(e.to_string());
                self.conn = None;
                self.sent = None;
            }
        }
    }

    fn note_error(&mut self, e: String) {
        if self.last_error.as_deref() != Some(e.as_str()) {
            eprintln!("[discord] {e}");
            self.last_error = Some(e);
        }
    }
}

fn same_activity(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            let start = |v: &Value| v["timestamps"]["start"].as_u64().unwrap_or(0);
            let strip = |v: &Value| {
                let mut v = v.clone();
                v.as_object_mut().map(|o| o.remove("timestamps"));
                v
            };
            start(a).abs_diff(start(b)) <= 2 && strip(a) == strip(b)
        }
        _ => false,
    }
}

/// Musique's logo, shown as the small badge on the cover. Discord proxies
/// https images, so this works with any client id.
const LOGO_URL: &str = "https://raw.githubusercontent.com/CodingBoyBlah/Musique/main/src-tauri/icons/128x128@2x.png";
const HOMEPAGE: &str = "https://musique.boyblah.dev/";

/// The SET_ACTIVITY payload for a playing track that started at `start_s`:
///
/// ```text
///  Listening to Musique
///  [cover]  Paranoid Android          <- links to the track
///   (logo)  Radiohead
///           OK Computer
///           1:02 ━━━━━━━━━━━━──── 6:23
///  [ Open in Spotify ]  [ Get Musique ]
/// ```
fn activity(meta: &Meta, start_s: u64) -> Value {
    let track_url = meta.track_url.as_deref().filter(|u| u.starts_with("https://") && u.len() <= 512);
    let apple = meta.provider.as_deref() == Some("apple")
        || track_url.is_some_and(|u| u.contains("music.apple.com"));
    let service = if apple { "Apple Music" } else { "Spotify" };

    let mut assets = serde_json::Map::new();
    match meta.cover_url.as_deref().map(hi_res_cover).filter(|u| u.starts_with("https://") && u.len() <= 256) {
        Some(cover) => {
            assets.insert("large_image".into(), cover.into());
            if let Some(album) = text(&meta.album) {
                assets.insert("large_text".into(), album.into());
            }
            assets.insert("small_image".into(), LOGO_URL.into());
            assets.insert("small_text".into(), format!("Musique · {service}").into());
        }
        None => {
            assets.insert("large_image".into(), LOGO_URL.into());
            assets.insert("large_text".into(), text(&meta.album).unwrap_or_else(|| "Musique".into()).into());
        }
    }
    if let Some(url) = track_url {
        assets.insert("large_url".into(), url.into());
    }
    assets.insert("small_url".into(), HOMEPAGE.into());

    let mut a = json!({
        // 2 = Listening: "Listening to <app name>" and a progress bar
        "type": 2,
        // the member list says "Listening to Musique", not the song
        "status_display_type": 0,
        "details": text(&meta.title).unwrap_or_else(|| "Unknown track".into()),
        "assets": assets,
        "instance": false,
    });
    if let Some(url) = track_url {
        a["details_url"] = url.into();
    }
    if let Some(artist) = text(&meta.artist) {
        a["state"] = artist.into();
    }
    if meta.duration_ms > 0 {
        a["timestamps"] = json!({ "start": start_s, "end": start_s + meta.duration_ms / 1000 });
    }
    let mut buttons = Vec::new();
    if let Some(url) = track_url {
        buttons.push(json!({ "label": format!("Open in {service}"), "url": url }));
    }
    buttons.push(json!({ "label": "Get Musique", "url": HOMEPAGE }));
    a["buttons"] = buttons.into();
    a
}

/// The same activity without the fields older Discord builds don't know
/// (clickable title / images, member-list display), for when one refuses them.
fn without_newer_fields(a: &Value) -> Value {
    let mut a = a.clone();
    if let Some(o) = a.as_object_mut() {
        o.remove("details_url");
        o.remove("state_url");
        o.remove("status_display_type");
    }
    if let Some(o) = a["assets"].as_object_mut() {
        o.remove("large_url");
        o.remove("small_url");
    }
    a
}

/// The biggest cover the CDN has: Spotify's 640px image, Apple's 512px one.
fn hi_res_cover(url: &str) -> String {
    for small in ["ab67616d00001e02", "ab67616d00004851"] {
        if url.contains("i.scdn.co/image/") && url.contains(small) {
            return url.replacen(small, "ab67616d0000b273", 1);
        }
    }
    if url.contains("mzstatic.com") {
        // .../source/300x300bb.jpg -> .../source/512x512bb.jpg
        if let Some(slash) = url.rfind('/') {
            let (dir, file) = url.split_at(slash + 1);
            if let Some(x) = file.find('x') {
                let w = &file[..x];
                let rest = &file[x + 1..];
                let h_len = rest.chars().take_while(|c| c.is_ascii_digit()).count();
                if !w.is_empty() && w.chars().all(|c| c.is_ascii_digit()) && h_len > 0 {
                    return format!("{dir}512x512{}", &rest[h_len..]);
                }
            }
        }
    }
    url.to_string()
}

/// A details/state/text field as Discord accepts it: 2 to 128 characters.
fn text(s: &str) -> Option<String> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    let n = s.chars().count();
    let mut out = if n > 128 { s.chars().take(125).collect::<String>() + "..." } else { s.to_string() };
    if n < 2 {
        out.push(' ');
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta() -> Meta {
        Meta {
            title: "Paranoid Android".into(),
            artist: "Radiohead".into(),
            album: "OK Computer".into(),
            cover_url: Some("https://i.scdn.co/image/abc".into()),
            track_url: Some("https://open.spotify.com/track/6LgJvl0Xdtc73RJ1mmpotq".into()),
            duration_ms: 383_000,
            provider: Some("spotify".into()),
        }
    }

    #[test]
    fn activity_is_a_listening_activity_with_a_timeline() {
        let a = activity(&meta(), 1_000);
        assert_eq!(a["type"], 2);
        assert_eq!(a["details"], "Paranoid Android");
        assert_eq!(a["state"], "Radiohead");
        assert_eq!(a["timestamps"]["start"], 1_000);
        assert_eq!(a["timestamps"]["end"], 1_383);
        assert_eq!(a["assets"]["large_image"], "https://i.scdn.co/image/abc");
        assert_eq!(a["assets"]["large_text"], "OK Computer");
        assert_eq!(a["assets"]["small_image"], LOGO_URL);
        assert_eq!(a["assets"]["small_text"], "Musique · Spotify");
        assert_eq!(a["details_url"], "https://open.spotify.com/track/6LgJvl0Xdtc73RJ1mmpotq");
        assert_eq!(a["status_display_type"], 0);
        assert_eq!(a["buttons"][0]["label"], "Open in Spotify");
        assert_eq!(a["buttons"][1]["label"], "Get Musique");
    }

    #[test]
    fn fields_stay_inside_discords_limits() {
        let mut m = meta();
        m.title = "x".repeat(300);
        m.artist = "y".into();
        m.cover_url = Some(format!("https://example.com/{}", "a".repeat(300)));
        m.track_url = Some("https://music.apple.com/us/song/1".into());
        let a = activity(&m, 0);
        let details = a["details"].as_str().unwrap();
        assert_eq!(details.chars().count(), 128);
        assert!(details.ends_with("..."));
        assert_eq!(a["state"], "y ");
        assert_eq!(a["assets"]["large_image"], LOGO_URL, "an unusable cover falls back to the logo");
        assert!(a["assets"].get("small_image").is_none());
        assert_eq!(a["buttons"][0]["label"], "Open in Apple Music");
    }

    fn state(enabled: bool, track: bool, playing: bool) -> State {
        State { enabled, track: track.then(meta), position_ms: 10_000, playing }
    }

    #[test]
    fn shows_the_track_only_while_on_and_playing() {
        let mut p = Presence::new("1".into());
        assert!(p.wanted().is_none(), "off until the app says otherwise");
        p.handle(state(true, true, true));
        assert!(p.wanted().is_some());
        p.handle(state(true, true, false));
        assert!(p.wanted().is_none(), "paused");
        p.handle(state(false, true, true));
        assert!(p.wanted().is_none(), "turned off");
        p.handle(state(true, false, true));
        assert!(p.wanted().is_none(), "nothing loaded");
        p.handle(state(true, true, true));
        assert!(p.wanted().is_some(), "turned on mid-song shows it straight away");
    }

    /// Against the Discord running on this machine:
    /// `cargo test --lib discord::tests::live -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live() {
        let bad = ipc::Conn::connect("1");
        assert!(matches!(bad, Err(ipc::IpcError::Handshake(_))), "a bad id is refused: {:?}", bad.err().map(|e| e.to_string()));

        let id = std::env::var("DISCORD_CLIENT_ID").unwrap_or_else(|_| DEFAULT_CLIENT_ID.into());
        let mut conn = ipc::Conn::connect(&id).expect("connect");
        println!("connected via {}", conn.path);
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        conn.set_activity(Some(activity(&meta(), now - 60))).expect("set activity");
        println!("activity set; check Discord now");
        std::thread::sleep(Duration::from_secs(
            std::env::var("HOLD_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(3),
        ));
        conn.set_activity(None).expect("clear activity");
    }

    /// The whole path the app uses (the presence thread, fed the way the
    /// `set_discord_presence` command feeds it):
    /// `cargo test --lib discord::tests::live_thread -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_thread() {
        let hold = std::env::var("HOLD_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(5);
        handle().set(state(false, true, true));
        std::thread::sleep(Duration::from_secs(1));
        println!("toggle on mid-song; check Discord now");
        handle().set(state(true, true, true));
        std::thread::sleep(Duration::from_secs(hold));
        handle().set(state(true, true, false));
        std::thread::sleep(Duration::from_secs(1));
    }

    #[test]
    fn covers_are_upgraded_to_the_biggest_size() {
        assert_eq!(
            hi_res_cover("https://i.scdn.co/image/ab67616d00001e02ff9ca10b55ce82ae553c8228"),
            "https://i.scdn.co/image/ab67616d0000b273ff9ca10b55ce82ae553c8228"
        );
        assert_eq!(
            hi_res_cover("https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/source/300x300bb.jpg"),
            "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/source/512x512bb.jpg"
        );
        assert_eq!(hi_res_cover("https://example.com/x.jpg"), "https://example.com/x.jpg");
    }

    #[test]
    fn the_plain_card_drops_only_the_newer_fields() {
        let a = without_newer_fields(&activity(&meta(), 1_000));
        assert!(a.get("details_url").is_none() && a.get("status_display_type").is_none());
        assert!(a["assets"].get("large_url").is_none());
        assert_eq!(a["assets"]["small_image"], LOGO_URL);
        assert_eq!(a["buttons"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn a_drifting_clock_is_not_a_new_activity() {
        let a = activity(&meta(), 1_000);
        assert!(same_activity(Some(&a), Some(&activity(&meta(), 1_001))));
        assert!(!same_activity(Some(&a), Some(&activity(&meta(), 1_030))), "a seek");
        assert!(!same_activity(Some(&a), None));
    }
}
