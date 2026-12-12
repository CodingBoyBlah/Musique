import { usePrefsStore } from "../../store/prefs.store";
import { Switch } from "../../components/ui/Switch";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import { lastfmStatus, lastfmSaveApi, lastfmStartAuth, lastfmFinishAuth, lastfmDisconnect, lastfmClear } from "../../api/lastfm";
import { useIsApple } from "../../hooks/useProvider";
import { inputStyle, Field, PrimaryBtn, GhostBtn, SettingRow, Card, Divider } from "./ui";
import { SpotifyDevAppCard } from "./SpotifyAppCard";

function DiscordCard() {
  const discordPresence = usePrefsStore((s) => s.discordPresence);
  const setDiscordPresence = usePrefsStore((s) => s.setDiscordPresence);
  return (
    <Card title="Discord">
      <SettingRow
        label="Rich Presence"
        hint="Show what you're playing on your Discord profile. Hidden while paused."
        control={<Switch label="Discord Rich Presence" checked={discordPresence} onChange={setDiscordPresence} />}
      />
    </Card>
  );
}

function LastfmCard() {
  const qc = useQueryClient();
  const { data: status } = useQuery({
    queryKey: ["lastfm", "status"],
    queryFn: lastfmStatus,
  });

  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [phase, setPhase] = useState<"idle" | "saving" | "connecting">("idle");
  const [err, setErr] = useState<string | null>(null);
  // forgetting the keys can't be undone (they have to be pasted again), so it
  // asks once, inline, right where the button was
  const [confirmForget, setConfirmForget] = useState(false);

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["lastfm", "status"] });

  async function saveAndConnect() {
    setErr(null);
    if (apiKey.trim() && apiSecret.trim()) {
      setPhase("saving");
      try {
        await lastfmSaveApi(apiKey.trim(), apiSecret.trim());
        await refresh();
      } catch (e) {
        setErr(errMsg(e));
        setPhase("idle");
        return;
      }
    }
    // kick off browser auth, then poll for the session
    setPhase("connecting");
    try {
      const token = await lastfmStartAuth();
      await lastfmFinishAuth(token); // resolves once authorized (or it times out)
      setApiSecret("");
      await refresh();
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setPhase("idle");
    }
  }

  async function disconnect() {
    await lastfmDisconnect().catch(() => {});
    await refresh();
  }
  async function forget() {
    setConfirmForget(false);
    await lastfmClear().catch((e) => toast.error(errMsg(e)));
    setApiKey("");
    setApiSecret("");
    await refresh();
  }

  const busy = phase !== "idle";
  const connected = !!status?.connected;

  return (
    <Card title="Last.fm">
      {connected ? (
        <>
          <SettingRow
            label="Scrobbling"
            hint={
              status?.username
                ? `Connected as ${status.username}.`
                : "Connected."
            }
            control={
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background: "#34d399",
                  }}
                />
                <span
                  className="t-caption"
                  style={{ fontSize: 12.5, color: "var(--color-text-dim)" }}
                >
                  Active
                </span>
              </span>
            }
          />
          <Divider />
          {confirmForget ? (
            <div
              role="alertdialog"
              aria-label="Forget Last.fm API keys"
              onKeyDown={(e) => { if (e.key === "Escape") setConfirmForget(false); }}
              style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}
            >
              <span style={{ flex: "1 1 220px", fontSize: 13, lineHeight: 1.5, color: "var(--color-text)" }}>
                Forget your Last.fm API key and secret? You'll need to paste them again to reconnect.
              </span>
              <GhostBtn autoFocus onClick={() => setConfirmForget(false)}>
                Cancel
              </GhostBtn>
              <GhostBtn danger onClick={forget}>
                Forget keys
              </GhostBtn>
            </div>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
              <GhostBtn subtle onClick={disconnect}>
                Disconnect
              </GhostBtn>
              <div style={{ flex: 1 }} />
              <GhostBtn subtle onClick={() => setConfirmForget(true)}>
                Forget API keys
              </GhostBtn>
            </div>
          )}
        </>
      ) : (
        <>
          <p
            style={{
              margin: 0,
              fontSize: 13,
              lineHeight: 1.6,
              color: "var(--color-text-dim)",
            }}
          >
            Scrobble what you play to Last.fm. Create an API account at{" "}
            <a
              href="https://www.last.fm/api/account/create"
              target="_blank"
              rel="noreferrer"
              style={{
                color: "var(--color-accent)",
                textDecoration: "none",
                fontWeight: 500,
              }}
            >
              last.fm/api
            </a>{" "}
            and paste its API key and shared secret below.
          </p>
          <Field label="API key">
            <input
              value={apiKey}
              onChange={(e) => setApiKey(e.currentTarget.value)}
              placeholder={
                status?.configured ? "•••••••• (saved)" : "Paste your API key"
              }
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              aria-label="Last.fm API key"
              className="settings-input"
              style={inputStyle}
            />
          </Field>
          <Field label="Shared secret">
            <input
              type="password"
              value={apiSecret}
              onChange={(e) => setApiSecret(e.currentTarget.value)}
              placeholder={
                status?.configured
                  ? "•••••••• (saved)"
                  : "Paste your shared secret"
              }
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
              aria-label="Last.fm shared secret"
              className="settings-input"
              style={inputStyle}
            />
          </Field>
          {err && (
            <p
              role="alert"
              style={{
                margin: 0,
                fontSize: 12.5,
                color: "var(--color-danger)",
              }}
            >
              {err}
            </p>
          )}
          {phase === "connecting" && (
            <p
              style={{
                margin: 0,
                fontSize: 12,
                color: "var(--color-text-dim)",
              }}
            >
              Approve Musique in your browser. Waiting for Last.fm…
            </p>
          )}
          <div style={{ display: "flex", gap: 10, paddingTop: 4 }}>
            <PrimaryBtn
              onClick={saveAndConnect}
              disabled={
                busy ||
                (!status?.configured && !(apiKey.trim() && apiSecret.trim()))
              }
            >
              {phase === "saving"
                ? "Saving…"
                : phase === "connecting"
                  ? "Waiting…"
                  : "Connect Last.fm"}
            </PrimaryBtn>
          </div>
        </>
      )}
    </Card>
  );
}

export function IntegrationsSettings() {
  const isAppleAccount = useIsApple();
  return (
    <>
      <DiscordCard />
      <LastfmCard />
      {/* a Spotify developer app means nothing to an Apple Music account */}
      {!isAppleAccount && <SpotifyDevAppCard />}
    </>
  );
}
