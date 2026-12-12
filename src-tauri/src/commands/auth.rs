use crate::{
    auth::{self, http, pkce, token},
    errors::AppError,
    state::AppState,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::RngCore;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use url::Url;

const SCOPES: &str = "user-read-private user-read-email streaming \
    user-read-playback-state user-modify-playback-state app-remote-control \
    user-library-read user-library-modify \
    playlist-read-private playlist-read-collaborative \
    playlist-modify-public playlist-modify-private \
    user-follow-read user-follow-modify \
    user-top-read user-read-recently-played user-read-playback-position";

fn gen_state() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

#[cfg(target_os = "linux")]
fn scrub_appimage_env(cmd: &mut std::process::Command) {
    let appdir = match std::env::var_os("APPDIR") {
        Some(d) => std::path::PathBuf::from(d),
        None => return,
    };

    for var in [
        "LD_LIBRARY_PATH",
        "LD_PRELOAD",
        "GTK_PATH",
        "GDK_PIXBUF_MODULE_FILE",
        "GIO_MODULE_DIR",
        "GST_PLUGIN_SYSTEM_PATH",
        "GST_PLUGIN_PATH",
        "QT_PLUGIN_PATH",
        "GSETTINGS_SCHEMA_DIR",
        "PYTHONPATH",
        "PERLLIB",
        "PYTHONHOME",
    ] {
        let Ok(val) = std::env::var(var) else {
            continue;
        };
        let kept: Vec<&str> = val
            .split(':')
            .filter(|p| !p.is_empty() && !std::path::Path::new(p).starts_with(&appdir))
            .collect();
        if kept.is_empty() {
            cmd.env_remove(var);
        } else {
            cmd.env(var, kept.join(":"));
        }
    }
}

#[cfg(target_os = "linux")]
fn spawn_clean(program: &str, args: &[&str]) -> std::io::Result<std::process::Child> {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    scrub_appimage_env(&mut cmd);
    cmd.spawn()
}

#[cfg(target_os = "linux")]
pub(crate) fn open_url_linux(url: &str) -> Result<(), String> {
    let launchers: &[(&str, &[&str])] = &[
        ("xdg-open", &[]),
        ("gio", &["open"]),
        ("gvfs-open", &[]),
        ("kde-open5", &[]),
        ("kde-open", &[]),
    ];
    for (prog, pre) in launchers {
        let mut args: Vec<&str> = pre.to_vec();
        args.push(url);
        if let Ok(mut child) = spawn_clean(prog, &args) {
            if let Ok(status) = child.wait() {
                if status.success() {
                    return Ok(());
                }
            }
        }
    }

    for prog in [
        "x-www-browser",
        "sensible-browser",
        "firefox",
        "firefox-esr",
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
        "brave-browser",
        "microsoft-edge",
    ] {
        if spawn_clean(prog, &[url]).is_ok() {
            return Ok(());
        }
    }
    Err("Could not open a browser. Install xdg-utils or a web browser, then try again.".into())
}

fn build_auth_url(
    client_id: &str,
    challenge: &str,
    state: &str,
    redirect: &str,
    scopes: &str,
    show_dialog: bool,
) -> String {
    let mut url = Url::parse("https://accounts.spotify.com/authorize").unwrap();
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", redirect)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", challenge)
        .append_pair("state", state)
        .append_pair("scope", scopes);
    if show_dialog {
        // Without this Spotify silently reuses whichever account the browser is
        // already signed in as. That is exactly what made "log out, log back in
        // as someone else" impossible: the approval screen never appeared, so
        // there was never anywhere to pick a different account.
        url.query_pairs_mut().append_pair("show_dialog", "true");
    }
    url.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_links_encode_the_registered_redirect_and_pkce_parameters() {
        for (client_id, port, expected_redirect) in [
            (auth::SHARED_CLIENT_ID, http::CALLBACK_PORT, "http://127.0.0.1:8989/ncspot_login"),
            ("custom-client", http::CALLBACK_PORT, "http://127.0.0.1:8989/login"),
            (auth::PLAYBACK_CLIENT_ID, http::PLAYBACK_PORT, "http://127.0.0.1:8898/login"),
        ] {
            let redirect = auth::redirect::login_redirect_uri(client_id, port);
            let link = build_auth_url(client_id, "challenge", "state+value", &redirect, SCOPES, true);
            let url = Url::parse(&link).unwrap();
            assert_eq!(url.origin().ascii_serialization(), "https://accounts.spotify.com");
            assert_eq!(url.path(), "/authorize");
            let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
            for (key, expected) in [
                ("client_id", client_id), ("redirect_uri", expected_redirect),
                ("response_type", "code"), ("code_challenge_method", "S256"),
                ("code_challenge", "challenge"), ("state", "state+value"),
                ("scope", SCOPES), ("show_dialog", "true"),
            ] {
                assert_eq!(params.get(key).map(String::as_str), Some(expected), "{key}");
            }
        }
    }
}

fn open_browser(app: &AppHandle, auth_url: &str) -> Result<(), AppError> {
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        open_url_linux(auth_url).map_err(AppError::Auth)
    }

    #[cfg(not(target_os = "linux"))]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_url(auth_url, None::<&str>)
            .map_err(|e| AppError::Auth(format!("Cannot open browser: {e}")))
    }
}

#[derive(Clone, serde::Serialize)]
pub struct LoginLinks {
    ncspot: String,
    desktop: String,
}

/// What the native sign-in asks for: everything the app does, in one grant.
const NATIVE_SCOPES: &str = "user-read-private user-read-email streaming user-read-playback-state user-modify-playback-state user-read-currently-playing app-remote-control user-library-read user-library-modify playlist-read-private playlist-read-collaborative playlist-modify-public playlist-modify-private user-follow-read user-follow-modify user-top-read user-read-recently-played user-read-playback-position";

/// The native sign-in's one tab: Spotify's desktop client, everything the app
/// does in one grant, the approval screen always shown (to pick the account).
pub(crate) struct NativeTab {
    pub url:      String,
    pub verifier: String,
    pub state:    String,
    pub redirect: String,
}

pub(crate) fn native_tab() -> NativeTab {
    let client_id = auth::PLAYBACK_CLIENT_ID;
    let verifier = pkce::generate_verifier();
    let challenge = pkce::derive_challenge(&verifier);
    let state = gen_state();
    let redirect = auth::redirect::login_redirect_uri(client_id, http::CALLBACK_PORT);
    let url = build_auth_url(client_id, &challenge, &state, &redirect, NATIVE_SCOPES, true);
    NativeTab { url, verifier, state, redirect }
}

#[tauri::command]
pub async fn start_login(
    app: AppHandle,
    on_links: tauri::ipc::Channel<LoginLinks>,
    open_browser: bool,
) -> Result<auth::AuthStatus, AppError> {
    let (db, auth) = {
        let s = app.state::<AppState>();
        (s.db.clone(), s.auth.clone())
    };
    if crate::native::chosen(&db).await {
        return start_native_login(app, on_links, open_browser).await;
    }

    let epoch = auth::auth_epoch();
    let client_id = auth::get_active_client_id(&db).await;
    let port = http::CALLBACK_PORT;

    // Whose data is currently cached, so we can tell a re-login from a switch.
    let previous_user = auth::get_setting_value(&db, "spotify_user_id")
        .await
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());

    let verifier = pkce::generate_verifier();
    let challenge = pkce::derive_challenge(&verifier);
    let state_token = gen_state();
    let redirect = auth::redirect::login_redirect_uri(&client_id, port);

    // Bind the redirect port BEFORE opening the browser: if the port is taken
    // (another copy of the app, an abandoned sign-in) the user finds out now
    // instead of after filling in their password.
    let (listener, playback_listener) = http::open_login_redirects().await?;
    let playback_verifier = pkce::generate_verifier();
    let playback_state = gen_state();
    let playback_redirect = auth::redirect::login_redirect_uri(auth::PLAYBACK_CLIENT_ID, http::PLAYBACK_PORT);
    let playback_url = build_auth_url(
        auth::PLAYBACK_CLIENT_ID,
        &pkce::derive_challenge(&playback_verifier),
        &playback_state,
        &playback_redirect,
        auth::PLAYBACK_SCOPES,
        true,
    );

    let auth_url = build_auth_url(&client_id, &challenge, &state_token, &redirect, SCOPES, true);
    eprintln!("[auth] starting login with client_id={client_id} port={port}");
    on_links.send(LoginLinks { ncspot: auth_url.clone(), desktop: playback_url.clone() })
        .map_err(|e| AppError::Auth(format!("Could not show sign-in links: {e}")))?;
    if open_browser {
        // Keep the callbacks alive if a browser launcher fails. The user can
        // still copy these exact links or open each tab from the app.
        if let Err(e) = self::open_browser(&app, &auth_url) {
            eprintln!("[auth] browser launch failed; manual links remain available: {e}");
        }
    }

    let (code, playback_code) = http::wait_login_redirects(
        listener, playback_listener, &state_token, &playback_state, || {
            if open_browser {
                if let Err(e) = self::open_browser(&app, &playback_url) {
                    eprintln!("[auth] playback browser launch failed; manual link remains available: {e}");
                }
            }
        },
    ).await?;
    let _cleanup = auth::account_cleanup().await;
    auth::require_epoch(epoch)?;
    let mut status = auth::complete_login(&client_id, &code, &verifier, &redirect, &db, &auth, epoch).await?;
    let mut signed_in_epoch = epoch.wrapping_add(1);

    // Signed in from Apple Music: Apple stays signed in, its library is set aside, and the app
    // shows Spotify. The switch moves the epoch on again.
    if crate::apple::is_active() {
        crate::accounts::switch(&app, crate::accounts::Provider::Spotify).await?;
        signed_in_epoch = auth::auth_epoch();
        status.provider = "spotify".into();
    }

    // A different account (or one we could not identify) signed in: everything
    // cached for the previous one has to go, even if the last logout only got
    // half way - or never happened at all.
    let switched = previous_user != status.user_id || status.user_id.is_none();
    if switched {
        eprintln!("[auth] account changed ({previous_user:?} -> {:?}); clearing previous account data", status.user_id);
        purge_account_data(&app, Purge::PreviousAccount).await;
    }
    complete_playback_grant(&db, signed_in_epoch, &playback_code, &playback_verifier, &playback_redirect).await?;

    // A rate-limited Web API must not leave a fresh login without an identity
    // until the user happens to play something. Complete the playback grant
    // as part of this login, then recover details through its live session.
    if status.user_id.is_none() || status.product.is_none() {
        if let Err(e) = crate::commands::playback::warm_session(&app).await {
            eprintln!("[auth] account recovery session: {e}");
        } else {
            if let Err(e) = get_profile(app.clone()).await {
                eprintln!("[auth] account recovery profile: {e}");
            }
            status = get_auth_status(app.clone()).await?;
        }
    }
    auth::require_epoch(signed_in_epoch)?;

    Ok(status)
}

/// The native engine's sign-in: ONE browser tab for
/// Spotify's desktop client ("Spotify for Desktop"), PKCE, nothing to paste.
/// That one grant is the app's only token: Spotify's own APIs answer the
/// library and pages (`native::webapi`), the access point hands over audio
/// keys, and librespot can still use it should the listener switch back.
async fn start_native_login(
    app: AppHandle,
    on_links: tauri::ipc::Channel<LoginLinks>,
    open_browser: bool,
) -> Result<auth::AuthStatus, AppError> {
    let (db, auth) = {
        let s = app.state::<AppState>();
        (s.db.clone(), s.auth.clone())
    };
    let epoch = auth::auth_epoch();
    let previous_user = auth::get_setting_value(&db, "spotify_user_id")
        .await
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());

    let client_id = auth::PLAYBACK_CLIENT_ID;
    let NativeTab { url: auth_url, verifier, state: state_token, redirect } = native_tab();
    let listener = http::open_redirect(http::CALLBACK_PORT).await?;
    eprintln!("[auth] starting native sign-in (one tab, desktop client)");
    // the same link twice: the sign-in screen shows one tab when both match
    on_links
        .send(LoginLinks { ncspot: auth_url.clone(), desktop: auth_url.clone() })
        .map_err(|e| AppError::Auth(format!("Could not show the sign-in link: {e}")))?;
    if open_browser {
        if let Err(e) = self::open_browser(&app, &auth_url) {
            eprintln!("[auth] browser launch failed; the link stays available: {e}");
        }
    }

    let code = listener.wait(&state_token).await?;
    let _cleanup = auth::account_cleanup().await;
    auth::require_epoch(epoch)?;
    let mut status = auth::complete_login(client_id, &code, &verifier, &redirect, &db, &auth, epoch).await?;
    let mut signed_in_epoch = epoch.wrapping_add(1);

    if crate::apple::is_active() {
        crate::accounts::switch(&app, crate::accounts::Provider::Spotify).await?;
        signed_in_epoch = auth::auth_epoch();
        status.provider = "spotify".into();
    }
    let switched = previous_user != status.user_id || status.user_id.is_none();
    if switched {
        eprintln!("[auth] account changed ({previous_user:?} -> {:?}); clearing previous account data", status.user_id);
        purge_account_data(&app, Purge::PreviousAccount).await;
    }
    // The same token is a desktop-client grant, which is all librespot needs
    // too: switching the player back to librespot asks for nothing more.
    {
        let _commit = auth::session_commit().await;
        auth::require_epoch(signed_in_epoch)?;
        if let Some(token) = auth.read().await.access_token.clone() {
            auth::upsert_setting(&db, "spotify_playback_token", &token).await?;
        }
    }
    // the previous account's access point and Connect device go, and this
    // account's device comes up if it is wanted
    crate::native::reset().await;
    auth::require_epoch(signed_in_epoch)?;
    crate::native::connect::apply(&app).await;
    Ok(status)
}

pub async fn authorize_playback_token(app: &AppHandle) -> Result<String, AppError> {
    let commit = auth::session_commit().await;
    let epoch = auth::auth_epoch();
    let db = {
        let s = app.state::<AppState>();
        s.db.clone()
    };
    if app.state::<AppState>().auth.read().await.access_token.is_none() {
        return Err(AppError::Auth("Sign in before authorizing playback".into()));
    }
    drop(commit);
    let port = http::PLAYBACK_PORT;
    let client_id = auth::PLAYBACK_CLIENT_ID;

    let verifier = pkce::generate_verifier();
    let challenge = pkce::derive_challenge(&verifier);
    let state_token = gen_state();
    let redirect = auth::redirect::login_redirect_uri(client_id, port);

    let listener = http::open_redirect(port).await?;

    // No approval dialog here: this grant has to land on the same account the
    // Web API login just picked, and by now that is the browser's session.
    let auth_url = build_auth_url(
        client_id,
        &challenge,
        &state_token,
        &redirect,
        auth::PLAYBACK_SCOPES,
        false,
    );

    eprintln!("[playback auth] starting playback authorization on port {port}");
    open_browser(app, &auth_url)?;

    let code = listener.wait(&state_token).await?;
    complete_playback_grant(&db, epoch, &code, &verifier, &redirect).await
}

async fn complete_playback_grant(
    db: &sqlx::SqlitePool,
    epoch: u64,
    code: &str,
    verifier: &str,
    redirect: &str,
) -> Result<String, AppError> {
    let resp = auth::call_token_endpoint(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", redirect),
        ("client_id", auth::PLAYBACK_CLIENT_ID),
        ("code_verifier", verifier),
    ])
    .await?;

    let playback_profile = auth::profile::fetch_profile(&resp.access_token).await.ok();
    let _commit = auth::session_commit().await;
    auth::require_epoch(epoch)?;
    if let Some(profile) = playback_profile {
        let expected = auth::get_setting_value(db, "spotify_user_id").await?;
        if expected.as_deref().is_some_and(|id| !id.is_empty() && id != profile.id) {
            return Err(AppError::Auth("Playback was authorized for a different Spotify account. Use the account signed in to Musique.".into()));
        }
        auth::profile::cache_profile(db, &profile).await?;
    }
    auth::upsert_setting(db, "spotify_playback_token", &resp.access_token).await?;
    eprintln!("[playback auth] playback token acquired successfully");
    Ok(resp.access_token)
}

#[tauri::command]
pub async fn authorize_playback(app: AppHandle) -> Result<(), AppError> {
    let _ = authorize_playback_token(&app).await?;
    // Drop the old session so the next play rebuilds it against the new grant.
    // A plain `*guard = None` left the spirc task running and the old Connect
    // device registered.
    tear_down_playback(&app).await;
    Ok(())
}

// ─── signing out / switching accounts ────────────────────────────────────────

/// How much account state to clear.
#[derive(Clone, Copy, PartialEq)]
enum Purge {
    /// Signing out: nothing about the account survives.
    Everything,
    /// A different account just signed in: clear the old one's data, but keep
    /// the session rows the new login has already written.
    PreviousAccount,
}

/// Stop every audio backend and tear the librespot session down for real.
///
/// Both halves matter. The YouTube backend (used for free accounts) was never
/// touched by logout at all, so the music simply kept playing; and the librespot
/// session was only dropped, which detaches its tasks instead of ending them.
pub(crate) async fn tear_down_playback(app: &AppHandle) {
    // Any browser authorization still waiting for a redirect belongs to the
    // account we are getting rid of.
    http::cancel_pending_flows();

    let (playback, yt, media_tx) = {
        let s = app.state::<AppState>();
        (s.playback.clone(), s.yt.clone(), s.media_tx.clone())
    };

    // Bounded, because `create_inner` can be holding this lock while it waits
    // on an interactive playback grant. `cancel_pending_flows` above unblocks
    // that, but a sign-out must not be able to hang on it either way.
    let inner = match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        playback.lock(),
    )
    .await
    {
        Ok(mut guard) => guard.take(),
        Err(_) => {
            eprintln!("[logout] playback session busy; leaving it to rebuild itself");
            None
        }
    };
    if let Some(inner) = inner {
        let _ = inner.pause();
        inner.shutdown().await;
    }

    let yt_inner = match tokio::time::timeout(std::time::Duration::from_secs(5), yt.lock()).await {
        Ok(mut guard) => guard.take(),
        Err(_) => {
            eprintln!("[logout] youtube backend busy; could not stop it");
            None
        }
    };
    if let Some(yt) = yt_inner {
        yt.stop();
    }

    // the native engine's Connect device and access point go with it
    crate::native::reset().await;

    let _ = media_tx.try_send(crate::media_controls::MediaMsg::Stopped);
}

/// Delete a cache directory, retrying while something still holds a file open.
/// On Windows a handle released moments ago can still fail the first attempt.
async fn wipe_dir(path: PathBuf) {
    for attempt in 1..=5 {
        if !path.exists() {
            return;
        }
        match std::fs::remove_dir_all(&path) {
            Ok(()) => return,
            Err(e) => {
                eprintln!("[logout] could not remove {} (attempt {attempt}): {e}", path.display());
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    }
}

/// Empty every table except `settings` and the migration bookkeeping.
///
/// Reads the table list out of the schema rather than hard-coding it: the old
/// hard-coded list silently missed every table added since it was written, and
/// one `DELETE` against a table that did not exist yet aborted the whole logout
/// with the account still on screen.
///
/// `pins` only goes on a full sign-out. Its rows are keyed by account, and this
/// purge also runs whenever a sign-in cannot match the previous user (a session
/// that dropped and was signed back into, say), which used to empty the sidebar.
async fn purge_tables(db: &sqlx::SqlitePool, scope: Purge) {
    let keep_pins = scope == Purge::PreviousAccount;
    let tables: Vec<(String,)> = sqlx::query_as(
        "SELECT name FROM sqlite_master
          WHERE type = 'table'
            AND name NOT LIKE 'sqlite_%'
            AND name NOT IN ('settings', '_sqlx_migrations')
            AND NOT (? AND name = 'pins')",
    )
    .bind(keep_pins)
    .fetch_all(db)
    .await
    .unwrap_or_else(|e| {
        eprintln!("[logout] could not list tables: {e}");
        Vec::new()
    });

    // Foreign keys are enforced on this pool, so delete order would otherwise
    // matter. Deferring them until commit lets the tables be emptied in any
    // order - and means a table added by a future migration needs no thought.
    match db.begin().await {
        Ok(mut tx) => {
            let _ = sqlx::query("PRAGMA defer_foreign_keys = ON").execute(&mut *tx).await;
            clear_tables(&mut tx, &tables).await;
            if let Err(e) = tx.commit().await {
                eprintln!("[logout] purge transaction failed ({e}); clearing table by table");
                if let Ok(mut conn) = db.acquire().await {
                    clear_tables(&mut conn, &tables).await;
                }
            }
        }
        Err(e) => {
            eprintln!("[logout] could not open purge transaction: {e}");
            if let Ok(mut conn) = db.acquire().await {
                clear_tables(&mut conn, &tables).await;
            }
        }
    }
}

/// `DELETE FROM` each table, logging and carrying on past any that fails.
async fn clear_tables(conn: &mut sqlx::SqliteConnection, tables: &[(String,)]) {
    for (table,) in tables {
        // the names come from sqlite_master, never from user input
        if let Err(e) = sqlx::query(&format!("DELETE FROM \"{table}\""))
            .execute(&mut *conn)
            .await
        {
            eprintln!("[logout] could not clear {table}: {e}");
        }
    }
}

/// Clear everything tied to the signed-in account. Best-effort throughout: a
/// step that fails is logged and the rest still runs, because a half-finished
/// logout that reports an error is what left stale playlists on screen.
async fn purge_account_data(app: &AppHandle, scope: Purge) {
    let (db, sync_gate) = {
        let s = app.state::<AppState>();
        (s.db.clone(), s.sync_gate.clone())
    };

    // 1. stop anything that is still playing - or still writing
    tear_down_playback(app).await;

    // 2. let an in-flight library sync unwind before emptying the tables. The
    //    auth epoch has already moved by the time we get here, so the sync's
    //    remaining steps are no-ops and this returns as soon as the step it is
    //    on finishes. The timeout is a backstop: a stuck sync must not be able
    //    to block signing out.
    let _sync_barrier = match tokio::time::timeout(
        std::time::Duration::from_secs(15),
        sync_gate.write(),
    )
    .await
    {
        Ok(guard) => Some(guard),
        Err(_) => {
            eprintln!("[logout] library sync did not finish in time; clearing anyway");
            None
        }
    };

    // 3. in-memory caches
    crate::commands::spotify::clear_spotify_memory_caches();
    crate::library::clear_known_artists_cache();

    // 4. on-disk caches, after the teardown above so librespot cannot write its
    //    credentials back out from under us
    if let Ok(app_data) = app.path().app_data_dir() {
        wipe_dir(app_data.join("credentials")).await;
        wipe_dir(app_data.join("audio_cache")).await;
    }

    // 5. cached catalogue, library and history rows
    purge_tables(&db, scope).await;

    // 6. account-scoped settings
    for key in auth::ACCOUNT_SETTING_KEYS {
        if scope == Purge::PreviousAccount && auth::SESSION_SETTING_KEYS.contains(key) {
            continue;
        }
        if let Err(e) = sqlx::query("DELETE FROM settings WHERE key = ?")
            .bind(key)
            .execute(&db)
            .await
        {
            eprintln!("[logout] could not clear setting {key}: {e}");
        }
    }

    if scope == Purge::Everything {
        let _ = sqlx::query("VACUUM").execute(&db).await;
    }
}

/// Signs out of one service, or the one shown when `provider` is left out. When the other
/// service is signed in too, the app switches to it and stays signed in; only signing out of
/// the last one leaves the app signed out. Answers the auth status that follows.
#[tauri::command]
pub async fn logout(app: AppHandle, provider: Option<String>) -> Result<auth::AuthStatus, AppError> {
    use crate::accounts::{self, Provider};
    let active = Provider::active();
    let target = provider.as_deref().and_then(Provider::parse).unwrap_or(active);
    if target != active || accounts::signed_in(&app, target.other()).await {
        if target == active {
            // show the other service first, which sets this one's library aside
            accounts::switch(&app, target.other()).await?;
        }
        sign_out_hidden(&app, target).await;
        return get_auth_status(app).await;
    }
    sign_out_everything(&app).await?;
    accounts::delete_stash(&app, Provider::Spotify);
    accounts::delete_stash(&app, Provider::Apple);
    auth::build_auth_status(&app.state::<AppState>().db.clone(), false).await
}

/// Signs out of a service the app is not showing. Its library is only the copy set aside for
/// it, and the shown service plays on undisturbed.
async fn sign_out_hidden(app: &AppHandle, provider: crate::accounts::Provider) {
    use crate::accounts::Provider;
    let db = app.state::<AppState>().db.clone();
    match provider {
        Provider::Apple => crate::commands::apple::sign_out(&db).await,
        Provider::Spotify => {
            {
                // a token refresh still in flight must not write the tokens back
                let _commit = auth::session_commit().await;
                auth::bump_auth_epoch();
            }
            http::cancel_pending_flows();
            let _cleanup = auth::account_cleanup().await;
            if let Err(e) = auth::upsert_setting(&db, "spotify_signed_out", "1").await {
                eprintln!("[logout] could not record the Spotify sign-out: {e}");
            }
            let auth_state = app.state::<AppState>().auth.clone();
            *auth_state.write().await = crate::state::AuthState::default();
            crate::native::webapi::set_active(false);
            if let Err(e) = token::clear_tokens() {
                eprintln!("[logout] could not clear stored tokens: {e}");
            }
            crate::commands::soloist::forget(app).await;
            // Soloist goes with the account, so the next Spotify sign-in starts on the built-in player
            if auth::get_setting_value(&db, "playback_backend").await.ok().flatten().as_deref() == Some("soloist") {
                let _ = auth::upsert_setting(&db, "playback_backend", "spotify").await;
            }
            crate::commands::receivers::LAN.clear();
            for key in auth::ACCOUNT_SETTING_KEYS {
                // the shown service's library owns these
                if crate::accounts::LIBRARY_SETTING_KEYS.contains(key) {
                    continue;
                }
                let _ = sqlx::query("DELETE FROM settings WHERE key = ?").bind(key).execute(&db).await;
            }
            // librespot only runs while Spotify is shown, so nothing holds these files
            if let Ok(app_data) = app.path().app_data_dir() {
                wipe_dir(app_data.join("credentials")).await;
                wipe_dir(app_data.join("audio_cache")).await;
            }
        }
    }
    crate::accounts::delete_stash(app, provider);
    eprintln!("[logout] signed out of {}; {} stays", provider.as_str(), provider.other().as_str());
}

/// Signs out of the last signed-in service: nothing about either account survives.
async fn sign_out_everything(app: &AppHandle) -> Result<(), AppError> {
    let app = app.clone();
    // Invalidate the identity FIRST. Everything else in the app checks either
    // the auth epoch or the (now empty) auth state, so background work - a
    // library sync in particular - stops before the purge instead of writing
    // the old account's playlists back in behind it.
    let _commit = auth::session_commit().await;
    auth::bump_auth_epoch();
    http::cancel_pending_flows();
    let db = app.state::<AppState>().db.clone();
    if crate::apple::is_active() {
        crate::commands::apple::sign_out(&db).await;
    }
    // Persist before slow cleanup, even when the OS credential store fails.
    let signed_out = auth::upsert_setting(&db, "spotify_signed_out", "1").await;
    {
        let auth_state = {
            let s = app.state::<AppState>();
            s.auth.clone()
        };
        *auth_state.write().await = crate::state::AuthState::default();
    }
    crate::native::webapi::set_active(false);

    if let Err(e) = token::clear_tokens() {
        // A keyring that refuses to delete must not abort the sign-out; the
        // tokens are already unusable because the in-memory state is gone.
        eprintln!("[logout] could not clear stored tokens: {e}");
    }

    // Playback creation can be waiting to commit a grant while holding its
    // own mutex. Release this lock before waiting for playback to stop.
    drop(_commit);
    let _cleanup = auth::account_cleanup().await;

    // Soloist is signed in as the account that is leaving: stop it and take
    // its key and pairing with it
    crate::commands::soloist::forget(&app).await;
    crate::commands::receivers::LAN.clear();

    purge_account_data(&app, Purge::Everything).await;

    // The session had a moment to shut down while the tables were cleared, so
    // make sure it did not flush a credentials file on its way out - that file
    // is what used to sign the previous account straight back in.
    if let Ok(app_data) = app.path().app_data_dir() {
        wipe_dir(app_data.join("credentials")).await;
    }

    eprintln!("[logout] signed out and cleared local account data");
    signed_out
}

#[tauri::command]
pub async fn get_auth_status(app: AppHandle) -> Result<auth::AuthStatus, AppError> {
    {
        // The shown service lost its sign-in (Spotify revoked the session, say) while the
        // other is still signed in: show that one rather than a sign-in screen.
        use crate::accounts::{self, Provider};
        let active = Provider::active();
        if !accounts::signed_in(&app, active).await && accounts::signed_in(&app, active.other()).await {
            if let Err(e) = accounts::switch(&app, active.other()).await {
                eprintln!("[auth] could not switch to {}: {e}", active.other().as_str());
            }
        }
    }
    let _commit = auth::session_commit().await;
    let db = app.state::<AppState>().db.clone();
    if crate::apple::is_active() {
        return Ok(crate::commands::apple::auth_status(&db).await);
    }
    let auth = app.state::<AppState>().auth.clone();
    let logged_in = auth.read().await.access_token.is_some();
    auth::build_auth_status(&db, logged_in).await
}

pub use auth::profile::Profile;

#[tauri::command]
pub async fn get_profile(app: AppHandle) -> Result<Profile, AppError> {
    if crate::apple::is_active() {
        let account = crate::apple::api::profile().await?;
        return Ok(Profile {
            id:                      Some(account.handle.clone().unwrap_or_else(|| format!("apple-{}", account.storefront))),
            display_name:            account.display_name.or(account.handle).or(Some("Apple Music".into())),
            email:                   None,
            country:                 Some(account.storefront.to_uppercase()),
            product:                 Some("apple".into()),
            followers:               0,
            image_url:               account.image_url,
            spotify_url:             Some("https://music.apple.com/".into()),
            explicit_filter_enabled: false,
            explicit_filter_locked:  false,
        });
    }
    let db = app.state::<AppState>().db.clone();
    let auth_state = app.state::<AppState>().auth.clone();
    let epoch = auth::auth_epoch();
    let token = auth::get_valid_token(&db, &auth_state).await?;
    let mut result = auth::profile::fetch_profile(&token).await;

    // The playback grant already includes user-read-private. Its first-party
    // profile can fill fields omitted for a custom/development Web API client.
    // Never start another browser flow just to read a profile.
    let needs_fallback = result.as_ref().map(|p| p.needs_details()).unwrap_or(true);
    if needs_fallback {
        // A live session refreshes its first-party token through login5. The
        // stored playback grant is only a fallback because it can expire.
        let playback = app.state::<AppState>().playback.clone();
        let session = playback.try_lock().ok().and_then(|guard| guard.as_ref()
            .filter(|inner| !inner.session_invalid()).map(|inner| inner.session()));
        let fresh_token = if let Some(session) = session.as_ref() {
            tokio::time::timeout(std::time::Duration::from_secs(8), session.login5().auth_token())
                .await.ok().and_then(Result::ok).map(|t| t.access_token)
        } else { None };
        let playback_token = fresh_token.or(auth::get_setting_value(&db, "spotify_playback_token").await?);
        if let Some(token) = playback_token.filter(|t| !t.is_empty()) {
            if let Ok(extra) = auth::profile::fetch_profile(&token).await {
                let expected = result.as_ref().ok().map(|p| p.id.clone())
                    .or(auth::get_setting_value(&db, "spotify_user_id").await?)
                    .or_else(|| session.as_ref().map(|s| s.username()));
                if expected.as_deref() == Some(extra.id.as_str()) {
                    match &mut result {
                        Ok(p) => p.fill_missing(extra),
                        Err(_) => result = Ok(extra),
                    }
                }
            }
        }
        if let (Ok(p), Some(session)) = (&mut result, session.as_ref()) {
            p.fill_session_plan(&session.username(), session.get_user_attribute("type").as_deref());
        }
        if let Some(session) = session.as_ref() {
            let username = session.username();
            let expected = result.as_ref().ok().map(|p| p.id.clone())
                .or(auth::get_setting_value(&db, "spotify_user_id").await?);
            let matching = expected.as_deref().map(|id| id == username).unwrap_or(true);
            if matching && result.as_ref().map(|p| p.images.is_none()).unwrap_or(true) {
                let endpoint = format!("/user-profile-view/v3/profile/{username}?playlist_limit=0&artist_limit=0");
                let view = tokio::time::timeout(std::time::Duration::from_secs(8),
                    session.spclient().request_as_json(&reqwest::Method::GET, &endpoint, None, None))
                    .await.ok().and_then(Result::ok)
                    .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
                if let Some(view) = view.filter(|v| v.is_object()) {
                    let mut extra = auth::profile::SpotifyProfile::from_session_view(&username, &view);
                    extra.fill_session_plan(&username, session.get_user_attribute("type").as_deref());
                    match &mut result {
                        Ok(p) => p.fill_missing(extra),
                        Err(_) => result = Ok(extra),
                    }
                }
            }
        }
    }
    let profile = result?;
    let _commit = auth::session_commit().await;
    auth::require_epoch(epoch)?;
    if auth_state.read().await.access_token.is_none() {
        return Err(AppError::Auth("Not logged in".into()));
    }
    auth::profile::cache_profile(&db, &profile).await?;
    auth::profile::cached_profile(&db).await
}

/// Both services' sign-ins, and which one the app is showing.
#[derive(serde::Serialize)]
pub struct Accounts {
    pub active:  String,
    pub spotify: auth::AuthStatus,
    pub apple:   auth::AuthStatus,
}

#[tauri::command]
pub async fn get_accounts(app: AppHandle) -> Result<Accounts, AppError> {
    let db = app.state::<AppState>().db.clone();
    let spotify_in = crate::accounts::spotify_signed_in(&app).await;
    Ok(Accounts {
        active:  crate::accounts::Provider::active().as_str().into(),
        spotify: auth::build_auth_status(&db, spotify_in).await?,
        apple:   crate::commands::apple::auth_status(&db).await,
    })
}

/// Shows the other signed-in service: its library, recommendations and player. Both stay
/// signed in. Answers the auth status of the service now shown.
#[tauri::command]
pub async fn switch_provider(app: AppHandle, provider: String) -> Result<auth::AuthStatus, AppError> {
    let target = crate::accounts::Provider::parse(&provider)
        .ok_or_else(|| AppError::InvalidInput(format!("unknown service {provider:?}")))?;
    crate::accounts::switch(&app, target).await?;
    get_auth_status(app).await
}

#[cfg(test)]
mod purge_tests {
    use super::*;

    async fn count(pool: &sqlx::SqlitePool, table: &str) -> i64 {
        let (n,): (i64,) = sqlx::query_as(&format!("SELECT COUNT(*) FROM {table}")).fetch_one(pool).await.unwrap();
        n
    }

    #[sqlx::test]
    async fn a_re_sign_in_keeps_pins_and_a_sign_out_clears_them(pool: sqlx::SqlitePool) {
        let pin = crate::db::repos::pins::Pin {
            id: "spotify:playlist:p1".into(),
            kind: "playlist".into(),
            name: "p1".into(),
            image_url: None,
        };
        crate::db::repos::pins::upsert(&pool, "spotify:u", &pin).await.unwrap();
        sqlx::query("INSERT INTO settings (key, value, updated_at) VALUES ('k', 'v', 0)").execute(&pool).await.unwrap();

        purge_tables(&pool, Purge::PreviousAccount).await;
        assert_eq!(count(&pool, "pins").await, 1, "a sign-in that can't match the previous user keeps pins");
        assert_eq!(count(&pool, "settings").await, 1);

        purge_tables(&pool, Purge::Everything).await;
        assert_eq!(count(&pool, "pins").await, 0, "signing out of the last account clears them");
        assert_eq!(count(&pool, "settings").await, 1);
    }
}
