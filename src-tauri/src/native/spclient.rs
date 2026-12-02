//! Service discovery and bearer-authenticated spclient requests.
//!
//! Everything the native engine reads goes through Spotify's own API hosts
//! (spclient) with the account's OAuth bearer from Spotify's desktop client id.
//! No client-token, no login5 session: that bearer is first-party already, which
//! is what these endpoints are gated on. (A developer app's token is refused
//! here; see the notes on client ids.)

use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};

use crate::errors::AppError;

const DISCOVERY: &str = "https://apresolve.spotify.com/v2?type=accesspoint&type=dealer&type=spclient";
/// Discovery answers are stable for hours; refreshed now and then all the same.
const DISCOVERY_TTL: Duration = Duration::from_secs(30 * 60);
const API_TIMEOUT: Duration = Duration::from_secs(20);

/// Spotify's hosts, in the order discovery ranks them.
#[derive(Clone, Debug, Default)]
pub struct Endpoints {
    pub accesspoint: Vec<String>,
    pub spclient:    Vec<String>,
    pub dealer:      Vec<String>,
}

static DISCOVERED: Mutex<Option<(Instant, Endpoints)>> = Mutex::new(None);

fn hosts(value: &serde_json::Value, key: &str) -> Vec<String> {
    let list = match &value[key] {
        // v2 splits spclient into regional/global; older answers are a flat list
        serde_json::Value::Object(groups) => ["regional", "global"]
            .iter()
            .flat_map(|g| groups.get(*g).and_then(|v| v.as_array()).cloned().unwrap_or_default())
            .collect(),
        serde_json::Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    let mut out: Vec<String> = Vec::new();
    for host in list.iter().filter_map(|v| v.as_str()) {
        // only Spotify's own hosts ever see the bearer
        let name = host.rsplit_once(':').map_or(host, |(h, _)| h);
        if name.ends_with(".spotify.com") && !out.iter().any(|h| h == host) {
            out.push(host.to_string());
        }
    }
    out
}

/// Spotify's access points, API hosts and dealers.
pub async fn endpoints() -> Result<Endpoints, AppError> {
    if let Some((at, found)) = DISCOVERED.lock().unwrap().as_ref() {
        if at.elapsed() < DISCOVERY_TTL {
            return Ok(found.clone());
        }
    }
    let value: serde_json::Value = crate::http::client()
        .get(DISCOVERY)
        .timeout(API_TIMEOUT)
        .send()
        .await
        .map_err(|e| AppError::Network(format!("spotify discovery: {e}")))?
        .error_for_status()
        .map_err(|e| AppError::Network(format!("spotify discovery: {e}")))?
        .json()
        .await
        .map_err(|e| AppError::Network(format!("spotify discovery: {e}")))?;
    let mut found = Endpoints {
        accesspoint: hosts(&value, "accesspoint"),
        spclient:    hosts(&value, "spclient"),
        dealer:      hosts(&value, "dealer"),
    };
    // Spotify's long-standing fallbacks, should discovery ever answer empty
    if found.accesspoint.is_empty() {
        found.accesspoint = vec!["ap.spotify.com:443".into(), "ap.spotify.com:4070".into()];
    }
    if found.spclient.is_empty() {
        found.spclient = vec!["spclient.wg.spotify.com:443".into()];
    }
    if found.dealer.is_empty() {
        found.dealer = vec!["dealer.spotify.com:443".into()];
    }
    *DISCOVERED.lock().unwrap() = Some((Instant::now(), found.clone()));
    Ok(found)
}

fn base(host: &str) -> String {
    let name = host.strip_suffix(":443").unwrap_or(host);
    format!("https://{name}")
}

/// Failures worth trying the next host for.
fn transient(status: Option<StatusCode>) -> bool {
    match status {
        Some(s) => matches!(s.as_u16(), 408 | 500 | 502 | 503 | 504),
        None => true,
    }
}

/// One request to spclient, tried on the next host when one is down. Returns
/// the status and body of the first answer that isn't a transient failure.
pub async fn request(
    token: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> Result<(StatusCode, bytes::Bytes), AppError> {
    request_on(token, method, path, headers, body, true).await
}

/// Like [`request`] for a write that must not land twice (a playlist edit, a
/// player command): the next host is only tried when this one could not be
/// reached at all, never after a timeout or a 5xx that may have applied it.
pub async fn request_once(
    token: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> Result<(StatusCode, bytes::Bytes), AppError> {
    request_on(token, method, path, headers, body, false).await
}

async fn request_on(
    token: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
    retry: bool,
) -> Result<(StatusCode, bytes::Bytes), AppError> {
    let found = endpoints().await?;
    let mut last = AppError::Network("spotify listed no API host".into());
    for host in found.spclient.iter().take(3) {
        let mut req = crate::http::client()
            .request(method.clone(), format!("{}{path}", base(host)))
            .bearer_auth(token)
            .timeout(API_TIMEOUT);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        if let Some(b) = &body {
            req = req.body(b.clone());
        }
        match req.send().await {
            Ok(res) if retry && transient(Some(res.status())) => {
                last = AppError::Network(format!("{path}: {}", res.status()));
            }
            Ok(res) => {
                let status = res.status();
                let bytes = res
                    .bytes()
                    .await
                    .map_err(|e| AppError::Network(format!("{path}: {e}")))?;
                return Ok((status, bytes));
            }
            Err(e) => {
                last = AppError::Network(format!("{path}: {e}"));
                if !retry && !e.is_connect() {
                    break;
                }
            }
        }
    }
    Err(last)
}

/// A request whose answer must be a success.
pub async fn fetch(
    token: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> Result<bytes::Bytes, AppError> {
    checked(path, request(token, method, path, headers, body).await?)
}

/// [`fetch`] for a write that must not land twice (see [`request_once`]).
pub async fn fetch_once(
    token: &str,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> Result<bytes::Bytes, AppError> {
    checked(path, request_once(token, method, path, headers, body).await?)
}

fn checked(path: &str, (status, bytes): (StatusCode, bytes::Bytes)) -> Result<bytes::Bytes, AppError> {
    match status.as_u16() {
        200..=299 => Ok(bytes),
        401 | 403 => Err(AppError::Auth(format!("{path}: Spotify refused the sign-in ({status})"))),
        404 => Err(AppError::NotFound(format!("{path}: {status}"))),
        _ => Err(AppError::Network(format!("{path}: {status}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_spotify_hosts_in_order() {
        let v = serde_json::json!({
            "accesspoint": ["ap-gew4.spotify.com:4070", "evil.example:443", "ap-gew4.spotify.com:4070"],
            "spclient": {"regional": ["gew4-spclient.spotify.com:443"], "global": ["spclient.wg.spotify.com:443"]},
        });
        assert_eq!(hosts(&v, "accesspoint"), vec!["ap-gew4.spotify.com:4070"]);
        assert_eq!(hosts(&v, "spclient"), vec!["gew4-spclient.spotify.com:443", "spclient.wg.spotify.com:443"]);
        assert!(hosts(&v, "dealer").is_empty());
        assert_eq!(base("gew4-spclient.spotify.com:443"), "https://gew4-spclient.spotify.com");
    }
}
