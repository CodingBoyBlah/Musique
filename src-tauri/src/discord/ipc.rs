//! A small Discord RPC client over the local IPC socket.
//!
//! This replaces the `discord-rich-presence` crate, which had three problems:
//! it only looked for the socket under `XDG_RUNTIME_DIR` / `TMPDIR` / `TMP` /
//! `TEMP` (never `/tmp` or the real macOS per-user temp dir), it reported a
//! rejected handshake (wrong client id) as a success, and it never read
//! Discord's replies, so a rejected activity was invisible and the replies
//! piled up unread in the socket.
//!
//! The protocol: every frame is `opcode: u32 LE, length: u32 LE, json`. The
//! handshake (op 0) is answered with a READY dispatch, or with a CLOSE (op 2)
//! when the client id is bad. Each command (op 1) gets exactly one reply that
//! echoes its nonce, with `evt: "ERROR"` when Discord refused it.

use std::io::{Read, Write};
use std::path::PathBuf;
#[cfg(unix)]
use std::time::Duration;

use serde_json::{json, Value};

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

/// Longest a reply is waited for on Unix. Discord answers in milliseconds;
/// this only stops a hung Discord from wedging the presence thread.
#[cfg(unix)]
const IO_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug)]
pub enum IpcError {
    /// No Discord socket accepted a connection.
    NotFound,
    /// Discord closed the connection or a read/write failed.
    Io(String),
    /// Discord answered the handshake with something other than READY
    /// (usually "Invalid Client ID").
    Handshake(String),
    /// Discord refused the command (`evt: "ERROR"`), with its message.
    Rejected(String),
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IpcError::NotFound => write!(f, "no Discord IPC socket found"),
            IpcError::Io(e) => write!(f, "IPC i/o failed: {e}"),
            IpcError::Handshake(e) => write!(f, "handshake refused: {e}"),
            IpcError::Rejected(e) => write!(f, "command refused: {e}"),
        }
    }
}

trait Stream: Read + Write + Send {}
impl<T: Read + Write + Send> Stream for T {}

pub struct Conn {
    stream: Box<dyn Stream>,
    nonce:  u64,
    /// Where the socket was found, for the log.
    pub path: String,
}

impl Conn {
    /// Connects to the first Discord socket that accepts the handshake.
    pub fn connect(client_id: &str) -> Result<Conn, IpcError> {
        let mut last = IpcError::NotFound;
        for path in socket_candidates() {
            let Some(stream) = open(&path) else { continue };
            let mut conn = Conn { stream, nonce: 0, path: path.display().to_string() };
            match conn.handshake(client_id) {
                Ok(()) => return Ok(conn),
                // a bad client id fails the same way on every socket
                Err(e @ IpcError::Handshake(_)) => return Err(e),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    fn handshake(&mut self, client_id: &str) -> Result<(), IpcError> {
        self.send(OP_HANDSHAKE, &json!({ "v": 1, "client_id": client_id }))?;
        loop {
            let (op, body) = self.recv()?;
            match op {
                OP_FRAME if body["evt"] == "READY" => return Ok(()),
                OP_FRAME if body["evt"] == "ERROR" => {
                    return Err(IpcError::Handshake(message(&body)));
                }
                OP_CLOSE => return Err(IpcError::Handshake(message(&body))),
                OP_PING => self.send(OP_PONG, &body)?,
                _ => {}
            }
        }
    }

    /// Sets (or with `None`, clears) the activity and waits for Discord's
    /// verdict on it.
    pub fn set_activity(&mut self, activity: Option<Value>) -> Result<(), IpcError> {
        self.nonce += 1;
        let nonce = format!("musique-{}-{}", std::process::id(), self.nonce);
        self.send(
            OP_FRAME,
            &json!({
                "cmd": "SET_ACTIVITY",
                "args": { "pid": std::process::id(), "activity": activity },
                "nonce": nonce,
            }),
        )?;
        loop {
            let (op, body) = self.recv()?;
            match op {
                OP_FRAME if body["nonce"] == nonce.as_str() => {
                    return if body["evt"] == "ERROR" {
                        Err(IpcError::Rejected(message(&body)))
                    } else {
                        Ok(())
                    };
                }
                OP_CLOSE => return Err(IpcError::Io(format!("closed by Discord: {}", message(&body)))),
                OP_PING => self.send(OP_PONG, &body)?,
                _ => {}
            }
        }
    }

    fn send(&mut self, op: u32, body: &Value) -> Result<(), IpcError> {
        let data = body.to_string();
        let mut frame = Vec::with_capacity(8 + data.len());
        frame.extend_from_slice(&op.to_le_bytes());
        frame.extend_from_slice(&(data.len() as u32).to_le_bytes());
        frame.extend_from_slice(data.as_bytes());
        self.stream.write_all(&frame).map_err(|e| IpcError::Io(e.to_string()))?;
        self.stream.flush().map_err(|e| IpcError::Io(e.to_string()))
    }

    fn recv(&mut self) -> Result<(u32, Value), IpcError> {
        let mut header = [0u8; 8];
        self.stream.read_exact(&mut header).map_err(|e| IpcError::Io(e.to_string()))?;
        let op = u32::from_le_bytes(header[0..4].try_into().unwrap());
        let len = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
        if len > 1 << 20 {
            return Err(IpcError::Io(format!("frame of {len} bytes")));
        }
        let mut data = vec![0u8; len];
        self.stream.read_exact(&mut data).map_err(|e| IpcError::Io(e.to_string()))?;
        let body = serde_json::from_slice(&data).unwrap_or(Value::Null);
        Ok((op, body))
    }
}

fn message(body: &Value) -> String {
    let data = if body["data"].is_object() { &body["data"] } else { body };
    match (data["code"].as_i64(), data["message"].as_str()) {
        (Some(code), Some(msg)) => format!("{code} {msg}"),
        (None, Some(msg)) => msg.to_string(),
        _ => body.to_string(),
    }
}

#[cfg(windows)]
fn open(path: &std::path::Path) -> Option<Box<dyn Stream>> {
    // the pipe is a file opened read+write; a missing index just fails to open
    let file = std::fs::OpenOptions::new().read(true).write(true).open(path).ok()?;
    Some(Box::new(file))
}

#[cfg(unix)]
fn open(path: &std::path::Path) -> Option<Box<dyn Stream>> {
    let stream = std::os::unix::net::UnixStream::connect(path).ok()?;
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    Some(Box::new(stream))
}

#[cfg(windows)]
fn socket_candidates() -> Vec<PathBuf> {
    (0..10).map(|i| PathBuf::from(format!(r"\\.\pipe\discord-ipc-{i}"))).collect()
}

#[cfg(unix)]
fn socket_candidates() -> Vec<PathBuf> {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let mut bases: Vec<String> = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
        .iter()
        .filter_map(|k| env(k))
        .collect();
    // inside a snap our XDG_RUNTIME_DIR is /run/user/<uid>/snap.<name>; the
    // real one (where Discord lives) is its parent
    if env("SNAP").is_some() {
        if let Some(parent) = env("XDG_RUNTIME_DIR").and_then(|d| {
            std::path::Path::new(&d).parent().map(|p| p.display().to_string())
        }) {
            bases.push(parent);
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(dir) = darwin_user_temp_dir() {
        bases.push(dir);
    }
    #[cfg(target_os = "linux")]
    bases.push(format!("/run/user/{}", unsafe { libc::getuid() }));
    bases.push("/tmp".into());
    candidates_in(&bases)
}

/// Every socket path to try, in order, for these base directories. Only the
/// ones that exist are returned.
#[cfg(unix)]
fn candidates_in(bases: &[String]) -> Vec<PathBuf> {
    const SUBDIRS: [&str; 9] = [
        "",
        "app/com.discordapp.Discord",
        "app/com.discordapp.DiscordCanary",
        "app/dev.vencord.Vesktop",
        ".flatpak/com.discordapp.Discord/xdg-run",
        ".flatpak/dev.vencord.Vesktop/xdg-run",
        "snap.discord",
        "snap.discord-canary",
        "snap.vesktop",
    ];
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for base in bases {
        let base = std::path::Path::new(base);
        if !base.is_dir() {
            continue;
        }
        for sub in SUBDIRS {
            for i in 0..10 {
                let p = base.join(sub).join(format!("discord-ipc-{i}"));
                if p.exists() && seen.insert(p.clone()) {
                    out.push(p);
                }
            }
        }
    }
    out
}

/// The per-user temp dir Discord's `os.tmpdir()` resolves to on macOS
/// (`/var/folders/.../T/`), read from the system rather than `$TMPDIR`, which
/// is missing or different when the app is started by something other than
/// Finder / launchd.
#[cfg(target_os = "macos")]
fn darwin_user_temp_dir() -> Option<String> {
    const CS_DARWIN_USER_TEMP_DIR: libc::c_int = 65537;
    let mut buf = vec![0u8; 1024];
    let n = unsafe { libc::confstr(CS_DARWIN_USER_TEMP_DIR, buf.as_mut_ptr().cast(), buf.len()) };
    if n == 0 || n > buf.len() {
        return None;
    }
    buf.truncate(n - 1);
    String::from_utf8(buf).ok()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn finds_sockets_in_every_known_layout() {
        let root = std::env::temp_dir().join(format!("musique-discord-{}", std::process::id()));
        let flatpak = root.join("app/com.discordapp.Discord");
        let snap = root.join("snap.discord");
        std::fs::create_dir_all(&flatpak).unwrap();
        std::fs::create_dir_all(&snap).unwrap();
        std::fs::write(root.join("discord-ipc-3"), "").unwrap();
        std::fs::write(flatpak.join("discord-ipc-0"), "").unwrap();
        std::fs::write(snap.join("discord-ipc-1"), "").unwrap();

        let base = root.display().to_string();
        let found = candidates_in(&[base.clone(), "/no/such/dir".into(), base]);
        assert_eq!(
            found,
            vec![
                root.join("discord-ipc-3"),
                flatpak.join("discord-ipc-0"),
                snap.join("discord-ipc-1"),
            ]
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_the_darwin_user_temp_dir() {
        let dir = darwin_user_temp_dir().expect("confstr");
        assert!(std::path::Path::new(&dir).is_dir(), "{dir}");
    }
}
