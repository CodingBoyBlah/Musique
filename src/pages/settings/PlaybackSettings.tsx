import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { motion, AnimatePresence } from "framer-motion";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, Info } from "@/lib/icons";
import { Tooltip } from "../../components/ui/Tooltip";
import { usePrefsStore } from "../../store/prefs.store";
import { usePlayerStore } from "../../store/player.store";
import { type AudioQuality, type ConnectDeviceState, type PlaybackBackend, getConnectDevice, setConnectDevice, setPlaybackBackend, resumeOrPlay } from "../../api/playback";
import { playheadMs } from "../../lib/playClock";
import { jamRole, nativeHost } from "../../store/jam.store";
import { usePlaybackBackend } from "../../hooks/usePlaybackBackend";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import { soloistStatus, soloistEnable, soloistForget, soloistSetQuality, describeFormat, type SoloistFormat, type SoloistQuality, type SoloistState, type SoloistStatus } from "../../api/soloist";
import { EASE_OUT } from "../../lib/motion";
import { Switch } from "../../components/ui/Switch";
import { useIsApple } from "../../hooks/useProvider";
import type { Accounts, Provider } from "../../types/ipc";
import { widevineStatus, widevineUninstall } from "../../api/widevine";
import { WIDEVINE_STATUS_KEY } from "../../components/ui/WidevineSetup";
import { useWidevineStore } from "../../store/widevine.store";
import { useAccounts, useAuth } from "../../hooks/useAuth";
import { useAuthStore } from "../../store/auth.store";
import { REFLOW, inputStyle, Field, GhostBtn, PrimaryBtn, SettingRow, Segmented, Card, Divider } from "./ui";

const QUALITY_OPTIONS: { value: AudioQuality; label: string }[] = [
  { value: "96", label: "Normal · 96 kbps" },
  { value: "160", label: "High · 160 kbps" },
  { value: "320", label: "Very high · 320 kbps" },
];

/* Apple Music serves two encodes; the stored setting keeps Spotify's values,
   and "96" is the one that asks for the smaller encode. */
const APPLE_QUALITY_OPTIONS: { value: AudioQuality; label: string }[] = [
  { value: "96", label: "Normal · 64 kbps" },
  { value: "320", label: "High · 256 kbps" },
];

/* Soloist streams what its own preferences ask for. Measured against the real
   player: anything below "very high" is 160 kbps, so there is no 96 here, and
   lossless falls back to 320 kbps on a plan without it. */
const SOLOIST_QUALITY_OPTIONS: { value: SoloistQuality; label: string }[] = [
  { value: "high", label: "High · 160 kbps" },
  { value: "very_high", label: "Very high · 320 kbps" },
  { value: "lossless", label: "Lossless" },
];

const SOLOIST_KEY_URL = "https://developer.spotify.com/dashboard/soloist";

/* An (i) after a source's name, with what it needs or can't do. */
function infoIcon(label: string) {
  return (
    <Tooltip label={label}>
      <span style={{ display: "inline-flex", alignItems: "center", cursor: "help" }}>
        <Info size={12} strokeWidth={2.2} />
      </span>
    </Tooltip>
  );
}

const SOLOIST_INFO = infoIcon("Spotify's official player. Needs Premium and a personal key");
const LIBRESPOT_INFO = infoIcon("Musique's built-in player. Needs Premium");
const NATIVE_INFO = infoIcon("Streams through Spotify's own APIs instead of librespot. Needs Premium. In beta");

/* "Show as a Spotify Connect device": why the switch can't be used under the
   current player, or what it does. */
function connectHint(state: ConnectDeviceState | undefined): string {
  switch (state?.locked) {
    case "soloist":
      return "Soloist already appears in Spotify Connect as this computer.";
    case "librespot":
      return "Always on with librespot. Switch to Native to turn it off.";
    case "unavailable":
      return "Needs Spotify Premium.";
    default:
      return "Let your phone and other Spotify apps find Musique and play on it.";
  }
}

/* The service the app shows. Both can be signed in at once; picking one that
   isn't signed in yet opens its sign-in. */
export function serviceOptions(accounts: Accounts | undefined): { value: Provider; label: string; info?: React.ReactNode }[] {
  const signedOut = (p: Provider) => accounts !== undefined && !accounts[p].logged_in;
  return [
    {
      value: "spotify",
      label: "Spotify",
      info: signedOut("spotify") ? infoIcon("Not signed in. Choose it to sign in in your browser") : undefined,
    },
    {
      value: "apple",
      label: "Apple Music",
      info: signedOut("apple") ? infoIcon("Not signed in. Choose it to sign in") : undefined,
    },
  ];
}

/* Which player streams Spotify. YouTube Music stays a backend for free
   accounts, but isn't offered here for now. */
function spotifyPlayerOptions(
  spotifyAvailable: boolean,
  soloistSupported: boolean,
): { value: PlaybackBackend; label: string; disabled?: boolean; info?: React.ReactNode }[] {
  return [
    // Spotify only streams audio to Premium, so a free account can't pick either.
    { value: "spotify", label: "librespot", disabled: !spotifyAvailable, info: LIBRESPOT_INFO },
    { value: "native", label: "Native", disabled: !spotifyAvailable, info: NATIVE_INFO },
    ...(soloistSupported
      ? [{ value: "soloist" as const, label: "Soloist", disabled: !spotifyAvailable, info: SOLOIST_INFO }]
      : []),
  ];
}

/* Soloist's state, kept current by the pushes it makes while it downloads,
   starts, signs in and opens tracks. */
function useSoloist() {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["soloist"], queryFn: soloistStatus });
  useEffect(() => {
    const offStatus = listen<SoloistStatus>("soloist:status", (e) => {
      qc.setQueryData<SoloistState>(["soloist"], (old) => (old ? { ...old, status: e.payload } : old));
      if (e.payload.state === "ready" || e.payload.state === "off") qc.invalidateQueries({ queryKey: ["soloist"] });
    });
    const offFormat = listen<SoloistFormat>("soloist:format", (e) => {
      qc.setQueryData<SoloistState>(["soloist"], (old) => (old ? { ...old, format: e.payload } : old));
    });
    return () => {
      offStatus.then((f) => f());
      offFormat.then((f) => f());
    };
  }, [qc]);
  return query;
}

/* Carry the track on through the backend just switched to, from where it was:
   switching while music plays should only change where the sound comes from. */
function carryOn(wasPlaying: boolean, id: string | undefined) {
  if (!wasPlaying || !id || jamRole()) return;
  resumeOrPlay(id, Math.round(playheadMs())).catch(() => {});
}

function playingLocally() {
  const st = usePlayerStore.getState();
  return { wasPlaying: st.isPlaying && !st.isRemotePlayback, id: st.currentTrack?.id };
}

export const PANEL_STYLE: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 14,
  padding: "14px 16px",
  borderRadius: 12,
  background: "rgba(255,255,255,0.03)",
  border: "1px solid var(--color-border)",
};
export const CAPTION: React.CSSProperties = { fontSize: 12, lineHeight: 1.5, color: "var(--color-text-dim)" };
export const LINK: React.CSSProperties = { color: "var(--color-accent)", textDecoration: "none", fontWeight: 500 };

export function Dot({ color, pulse }: { color: string; pulse?: boolean }) {
  return (
    <span
      className={pulse ? "status-pulse" : undefined}
      style={{ width: 8, height: 8, borderRadius: "50%", background: color, flexShrink: 0 }}
    />
  );
}

/* One line saying what Soloist is doing, with what can be done about it. */
export function SoloistLine({
  dot,
  pulse,
  title,
  detail,
  actions,
}: {
  dot: string;
  pulse?: boolean;
  title: string;
  detail?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px 16px" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "baseline", flex: "1 1 220px", minWidth: 0 }}>
        <span style={{ alignSelf: "center", display: "flex" }}>
          <Dot color={dot} pulse={pulse} />
        </span>
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <span role="status" style={{ fontSize: 13.5, fontWeight: 600, color: "var(--color-text-hi)" }}>
            {title}
          </span>
          {detail && (
            <span className="t-caption" style={CAPTION}>
              {detail}
            </span>
          )}
        </div>
      </div>
      {actions && <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>{actions}</div>}
    </div>
  );
}

const SMALL_BTN: React.CSSProperties = { height: 32, padding: "0 12px", borderRadius: 99, fontSize: 12.5, fontWeight: 600 };

export function SmallBtn({ children, onClick, disabled }: { children: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="btn-text ghost-subtle" style={SMALL_BTN}>
      {children}
    </button>
  );
}

/* Sign-in is normally done by Musique within a few seconds; only when it
   drags on is the listener asked to help. */
function usePairingSlow(pairing: boolean) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pairing) {
      setSlow(false);
      return;
    }
    const t = setTimeout(() => setSlow(true), 15_000);
    return () => clearTimeout(t);
  }, [pairing]);
  return slow;
}

function SoloistKeyForm({
  hasKey,
  busy,
  onSubmit,
  onCancel,
  first,
}: {
  hasKey: boolean;
  busy: boolean;
  onSubmit: (key: string) => void;
  onCancel: () => void;
  first: boolean;
}) {
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) onSubmit(key.trim());
      }}
      style={{ display: "flex", flexDirection: "column", gap: 12 }}
    >
      <span className="t-caption" style={CAPTION}>
        {first
          ? "Soloist is Spotify's official player. Musique downloads it, runs it in the background and signs it in for you. It needs a personal key from your Spotify account."
          : "Paste your new key. Soloist restarts with it."}{" "}
        <a href={SOLOIST_KEY_URL} target="_blank" rel="noreferrer" style={LINK}>
          Get your key
        </a>
      </span>
      <Field label="Personal key">
        <input
          type={show ? "text" : "password"}
          value={key}
          onChange={(e) => setKey(e.currentTarget.value)}
          placeholder={hasKey && !first ? "Paste a new key" : "Paste your Soloist key"}
          disabled={busy}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-label="Soloist personal key"
          className="settings-input"
          style={inputStyle}
        />
        <button
          type="button"
          className="btn-icon"
          onClick={() => setShow((v) => !v)}
          aria-label={show ? "Hide key" : "Show key"}
          style={{ width: 42, height: 42, borderRadius: 10, flexShrink: 0 }}
        >
          {show ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </Field>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button type="submit" className="btn-primary" disabled={busy || !key.trim()} style={{ height: 40, padding: "0 22px", fontSize: 13.5 }}>
          {busy ? "Starting…" : first ? "Use Soloist" : "Save key"}
        </button>
        <GhostBtn subtle onClick={onCancel} disabled={busy}>
          Cancel
        </GhostBtn>
      </div>
    </form>
  );
}

function daysUntil(unixSeconds: number) {
  return Math.floor((unixSeconds * 1000 - Date.now()) / 86_400_000);
}

/* What only Soloist has: its key, and what it is doing right now. */
function SoloistPanel({
  data,
  keyForm,
  busy,
  err,
  onKey,
  onCancelKey,
  onChangeKey,
  onRetry,
  onForget,
}: {
  data: SoloistState;
  keyForm: "setup" | "change" | null;
  busy: boolean;
  err: string | null;
  onKey: (key: string) => void;
  onCancelKey: () => void;
  onChangeKey: () => void;
  onRetry: () => void;
  onForget: () => void;
}) {
  const status = data.status;
  const slow = usePairingSlow(status.state === "pairing");
  let body: React.ReactNode;

  if (keyForm || status.state === "needs_key") {
    body = (
      <>
        {status.state === "needs_key" && !keyForm && (
          <span className="t-caption" style={{ ...CAPTION, color: "var(--color-warning)" }}>
            Your saved key is missing. Paste it again to keep using Soloist.
          </span>
        )}
        <SoloistKeyForm
          hasKey={data.has_key}
          busy={busy}
          first={keyForm !== "change"}
          onSubmit={onKey}
          onCancel={onCancelKey}
        />
      </>
    );
  } else if (status.state === "downloading") {
    const mb = (n: number) => (n / 1048576).toFixed(1);
    const pct = status.total ? Math.min(100, (status.received / status.total) * 100) : 0;
    body = (
      <>
        <SoloistLine
          dot="var(--color-warning)"
          pulse
          title="Downloading Soloist"
          detail={
            <span className="tnum">
              {status.total ? `${mb(status.received)} of ${mb(status.total)} MB` : `${mb(status.received)} MB`}
            </span>
          }
        />
        <div
          role="progressbar"
          aria-valuenow={Math.round(pct)}
          aria-valuemin={0}
          aria-valuemax={100}
          style={{ height: 4, borderRadius: 99, background: "var(--color-divider)", overflow: "hidden" }}
        >
          <div style={{ width: `${pct}%`, height: "100%", background: "var(--color-accent)", transition: "width 200ms ease-out" }} />
        </div>
      </>
    );
  } else if (status.state === "ready") {
    const days = daysUntil(status.expires);
    body = (
      <SoloistLine
        dot="#34d399"
        title="Ready"
        detail={
          <>
            Soloist {status.version}, signed in with your account.
            {days <= 14 && ` This version expires in ${Math.max(0, days)} days; Musique downloads the next one automatically.`}
          </>
        }
        actions={
          <>
            <SmallBtn onClick={onChangeKey} disabled={busy}>Change key</SmallBtn>
            <SmallBtn onClick={onForget} disabled={busy}>Forget</SmallBtn>
          </>
        }
      />
    );
  } else if (status.state === "pairing") {
    body = (
      <SoloistLine
        dot="var(--color-warning)"
        pulse
        title="Signing in…"
        detail={
          slow ? (
            <>
              This is taking a while. Open Spotify on a phone or computer on this network and pick{" "}
              <strong style={{ color: "var(--color-text-hi)", fontWeight: 600 }}>{status.name}</strong> from its devices once.
            </>
          ) : (
            "Signing Soloist in with your account."
          )
        }
      />
    );
  } else if (status.state === "failed") {
    body = (
      <SoloistLine
        dot="var(--color-danger)"
        title="Soloist didn't start"
        detail={status.message}
        actions={
          <>
            <SmallBtn onClick={onRetry} disabled={busy}>Try again</SmallBtn>
            <SmallBtn onClick={onChangeKey} disabled={busy}>Change key</SmallBtn>
          </>
        }
      />
    );
  } else if (status.state === "unsupported") {
    body = <SoloistLine dot="var(--color-danger)" title="Not available on this computer" detail="Spotify doesn't make Soloist for this system." />;
  } else {
    body = <SoloistLine dot="var(--color-warning)" pulse title="Starting Soloist…" detail="Checking your key and opening the player." />;
  }

  return (
    <div style={PANEL_STYLE}>
      {body}
      {err && (
        <span role="alert" className="t-caption" style={{ ...CAPTION, color: "var(--color-danger)" }}>
          {err}
        </span>
      )}
    </div>
  );
}

function soloistQualityHint(data: SoloistState | undefined, appliesNext: boolean): string {
  if (!data) return "";
  if (appliesNext) return "Takes effect from the next song.";
  const f = data.format;
  const ready = data.status.state === "ready";
  if (f && ready) {
    const now = `Now streaming ${describeFormat(f)}.`;
    if (data.quality === "lossless" && f.codec !== "flac") {
      return `${now} Lossless isn't available for this song or your plan, so Spotify sends the next best.`;
    }
    return now;
  }
  return data.quality === "lossless"
    ? "FLAC when your plan includes it, otherwise 320 kbps. The format shows here once a song plays."
    : "The format shows here once a song plays.";
}

/* Where music comes from and how it streams: the service, the player that
   streams Spotify, quality, and how others can reach this computer. */
function StreamingCard() {
  const isAppleAccount = useIsApple();
  const audioQuality = usePrefsStore((s) => s.audioQuality);
  const setAudioQuality = usePrefsStore((s) => s.setAudioQuality);

  const qc = useQueryClient();
  const { data: backend } = usePlaybackBackend();
  const { data: soloist } = useSoloist();
  /* Optimistic: the pill moves the moment it's chosen, not after the IPC
     round trip and a refetch - otherwise a drag-release snaps back to the old
     value and then jumps forward. Rolled back if the switch fails. */
  const [pendingBackend, setPendingBackend] = useState<PlaybackBackend | null>(null);
  // only the latest pick may settle the pill: an older request finishing
  // after a newer pick would otherwise snap it back to a stale value
  const backendReq = useRef(0);
  // the key form: choosing Soloist for the first time, or replacing the key
  const [keyForm, setKeyForm] = useState<"setup" | "change" | null>(null);
  const [busy, setBusy] = useState(false);
  const [soloistErr, setSoloistErr] = useState<string | null>(null);
  // a quality picked while a song plays is read when the next one starts
  const [qualityNext, setQualityNext] = useState(false);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["playback-backend"] });
    qc.invalidateQueries({ queryKey: ["soloist"] });
    qc.invalidateQueries({ queryKey: ["connect-device"] });
  };

  const { data: connectDevice } = useQuery({ queryKey: ["connect-device"], queryFn: getConnectDevice });
  const changeConnectDevice = (enabled: boolean) => {
    qc.setQueryData<ConnectDeviceState>(["connect-device"], (old) => (old ? { ...old, enabled, shown: enabled } : old));
    setConnectDevice(enabled)
      .then((next) => qc.setQueryData(["connect-device"], next))
      .catch((e) => {
        toast.error(errMsg(e));
        qc.invalidateQueries({ queryKey: ["connect-device"] });
      });
  };

  const switchTo = (mode: PlaybackBackend) => {
    const seq = ++backendReq.current;
    const { wasPlaying, id } = playingLocally();
    setKeyForm(null);
    setSoloistErr(null);
    setPendingBackend(mode);
    setPlaybackBackend(mode)
      .then(() => {
        refresh();
        if (mode === "native" && backend && !backend.native_ready) {
          toast.error("Sign out and back in once to use the Native player.");
        }
        if (seq === backendReq.current) carryOn(wasPlaying, id);
      })
      .catch((e) => {
        if (seq === backendReq.current) toast.error(errMsg(e));
      })
      .finally(() => {
        if (seq === backendReq.current) setPendingBackend(null);
      });
  };

  const changeBackend = (mode: PlaybackBackend) => {
    // a jam hosted on the native engine lives in its queue and its device;
    // another player can't carry it on
    if (nativeHost() && mode !== backend?.active) {
      toast("End your Jam before switching players");
      return;
    }
    if (mode === "soloist" && soloist && !soloist.has_key) {
      // nothing to start it with yet: ask for the key first, and only switch
      // once it is in
      ++backendReq.current;
      setPendingBackend("soloist");
      setSoloistErr(null);
      setKeyForm("setup");
      return;
    }
    if (mode === (backend?.active ?? null) && !pendingBackend) {
      setKeyForm(null);
      return;
    }
    switchTo(mode);
  };

  const soloistRun = async (action: () => Promise<SoloistState>, opts: { carry?: boolean } = {}) => {
    const { wasPlaying, id } = playingLocally();
    const usedSoloist = backend?.active === "soloist";
    setSoloistErr(null);
    setBusy(true);
    try {
      qc.setQueryData(["soloist"], await action());
      setKeyForm(null);
      setPendingBackend(null);
      refresh();
      // moving onto Soloist carries the song across; a key change while it
      // already played restarts it, and the song with it
      if (opts.carry && (!usedSoloist || wasPlaying)) carryOn(wasPlaying, id);
    } catch (e) {
      setSoloistErr(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const changeSoloistQuality = (q: SoloistQuality) => {
    const prev = soloist?.quality;
    qc.setQueryData<SoloistState>(["soloist"], (old) => (old ? { ...old, quality: q } : old));
    const playing = usePlayerStore.getState().isPlaying;
    soloistSetQuality(q)
      .then((next) => {
        qc.setQueryData(["soloist"], next);
        setQualityNext(playing && next.status.state === "ready");
      })
      .catch((e) => {
        if (prev) qc.setQueryData<SoloistState>(["soloist"], (old) => (old ? { ...old, quality: prev } : old));
        toast.error(errMsg(e));
      });
  };
  // a new track opened: what it streams is the setting's answer now
  const formatKey = soloist?.format ? JSON.stringify(soloist.format) : null;
  useEffect(() => setQualityNext(false), [formatKey]);

  const active = pendingBackend ?? backend?.active ?? "youtube";
  const onSoloist = active === "soloist";
  const showPanel = !!soloist && (onSoloist || keyForm !== null);


  const showConnect = !isAppleAccount;

  return (
    <Card title="Streaming">
      <MusicServiceRow />
      <AnimatePresence initial={false}>
        {!isAppleAccount && (
          <motion.div
            key="spotify-player"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ height: REFLOW, opacity: { duration: 0.18, ease: EASE_OUT } }}
            style={{ overflow: "hidden", margin: "-9px 0" }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 18, padding: "9px 0" }}>
              <Divider />
              <SettingRow
                label="Spotify player"
                hint={playerHint(backend, active)}
                control={
                  <Segmented
                    value={active}
                    options={spotifyPlayerOptions(backend?.spotify_available ?? false, backend?.soloist_supported ?? false)}
                    onChange={changeBackend}
                    layoutId="settings-playback-backend"
                  />
                }
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence initial={false}>
        {showPanel && soloist && !isAppleAccount && (
          <motion.div
            key="soloist-panel"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ height: REFLOW, opacity: { duration: 0.18, ease: EASE_OUT } }}
            style={{ overflow: "hidden", margin: "-4px 0" }}
          >
            <div style={{ padding: "4px 0" }}>
              <SoloistPanel
                data={soloist}
                keyForm={keyForm}
                busy={busy}
                err={soloistErr}
                onKey={(key) => soloistRun(() => soloistEnable(key), { carry: true })}
                onCancelKey={() => {
                  setKeyForm(null);
                  setSoloistErr(null);
                  if (pendingBackend === "soloist") setPendingBackend(null);
                }}
                onChangeKey={() => {
                  setSoloistErr(null);
                  setKeyForm("change");
                }}
                onRetry={() => soloistRun(() => soloistEnable(), { carry: true })}
                onForget={() => soloistRun(soloistForget)}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <Divider />
      {onSoloist && soloist && !isAppleAccount ? (
        <SettingRow
          label="Audio quality"
          hint={soloistQualityHint(soloist, qualityNext)}
          control={
            <Segmented
              value={soloist.quality}
              options={SOLOIST_QUALITY_OPTIONS}
              onChange={changeSoloistQuality}
              layoutId="settings-soloist-quality"
            />
          }
        />
      ) : (
        <SettingRow
          label="Audio quality"
          hint="Higher quality uses more data. Takes effect from the next song."
          control={
            <Segmented
              value={isAppleAccount ? (audioQuality === "96" ? "96" : "320") : audioQuality}
              options={isAppleAccount ? APPLE_QUALITY_OPTIONS : QUALITY_OPTIONS}
              onChange={setAudioQuality}
              layoutId="settings-audio-quality"
            />
          }
        />
      )}
      <Divider />
      {showConnect ? (
        <SettingRow
          label="Show in Spotify Connect"
          hint={connectHint(connectDevice)}
          control={
            <Switch
              label="Show in Spotify Connect"
              checked={
                connectDevice
                  ? connectDevice.locked === "soloist" || connectDevice.locked === "unavailable"
                    ? false
                    : connectDevice.locked === "librespot"
                    ? true
                    : connectDevice.enabled
                  : false
              }
              disabled={!connectDevice || connectDevice.locked !== null}
              onChange={changeConnectDevice}
            />
          }
        />
      ) : (
        <WidevineRow />
      )}
    </Card>
  );
}

/* What the "Spotify player" choice means right now, or why it can't be made. */
function playerHint(
  backend: ReturnType<typeof usePlaybackBackend>["data"],
  active: PlaybackBackend,
): string {
  if (backend && !backend.spotify_available)
    return "Spotify only streams to Premium accounts, so music plays through YouTube Music. Your library, artwork and lyrics still come from Spotify.";
  if (backend && !backend.product) return "Waiting for Spotify to confirm your plan. Every player needs Premium.";
  if (active === "youtube") return "Playing through YouTube Music. Pick a player to stream from Spotify.";
  if (active === "soloist") return "Spotify's official player, run in the background by Musique.";
  if (active === "native") return "Streams through Spotify's own APIs instead of librespot. In beta.";
  if (backend?.native_grant) return "Musique's built-in player. Works with your one-tab sign-in too.";
  return "librespot is Musique's built-in player. Native uses Spotify's own APIs. Soloist runs Spotify's official player.";
}

/* Which service the app shows, and signing in to the other one. Both stay
   signed in; switching swaps the library in place. */
function MusicServiceRow() {
  const provider = useAuthStore((s) => s.provider);
  const { data: accounts } = useAccounts();
  const { switchTo: switchService, login, loginApple, cancelAppleLogin, loggingIn } = useAuth();
  // the service just picked: the pill moves to it while the switch or sign-in runs
  const [pickedService, setPickedService] = useState<Provider | null>(null);
  const shownService = loggingIn && pickedService ? pickedService : provider;
  const signingInTo =
    loggingIn && pickedService && pickedService !== provider && accounts && !accounts[pickedService].logged_in
      ? pickedService
      : null;

  const changeService = (next: Provider) => {
    if (next === provider || loggingIn) return;
    setPickedService(next);
    if (accounts?.[next].logged_in) switchService(next);
    else if (next === "apple") loginApple();
    else login();
  };

  return (
    <>
      <SettingRow
        label="Music service"
        hint={
          accounts?.spotify.logged_in && accounts?.apple.logged_in
            ? "Both stay signed in. Switching swaps your library, home and queue."
            : "Where your library and music come from. Sign in to both to switch between them anytime."
        }
        control={
          <Segmented
            value={shownService}
            options={serviceOptions(accounts)}
            onChange={changeService}
            layoutId="settings-music-service"
          />
        }
      />
      <AnimatePresence initial={false}>
        {signingInTo && (
          <motion.div
            key="service-sign-in"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ height: REFLOW, opacity: { duration: 0.18, ease: EASE_OUT } }}
            style={{ overflow: "hidden", margin: "-4px 0" }}
          >
            <div style={{ padding: "4px 0" }}>
              <div style={PANEL_STYLE}>
                <SoloistLine
                  dot="var(--color-warning)"
                  pulse
                  title={signingInTo === "apple" ? "Signing in to Apple Music…" : "Signing in to Spotify…"}
                  detail={
                    signingInTo === "apple"
                      ? "Finish in the window that opened. Needs an Apple Music subscription. Spotify stays signed in."
                      : "Finish in your browser: approve ncspot, then Spotify desktop. Apple Music stays signed in."
                  }
                  actions={signingInTo === "apple" ? <SmallBtn onClick={cancelAppleLogin}>Cancel</SmallBtn> : undefined}
                />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

/* Apple Music's tracks are protected: they play through Google's Widevine
   module, installed once. */
function WidevineRow() {
  const qc = useQueryClient();
  const showSetup = useWidevineStore((s) => s.show);
  const [removing, setRemoving] = useState(false);
  const { data: status } = useQuery({ queryKey: WIDEVINE_STATUS_KEY, queryFn: widevineStatus, staleTime: 60_000 });

  const remove = async () => {
    setRemoving(true);
    try {
      await widevineUninstall();
      await qc.invalidateQueries({ queryKey: WIDEVINE_STATUS_KEY });
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setRemoving(false);
    }
  };

  const hint = !status
    ? "Checking…"
    : !status.supported
    ? "Apple Music plays through Google's Widevine module, which isn't available for this system."
    : status.installed
    ? `Installed${status.version ? `, version ${status.version}` : ""}. Apple Music plays its protected tracks through it.`
    : "Apple Music plays its protected tracks through Google's Widevine module. Install it once to play here.";

  return (
    <SettingRow
      label="Widevine"
      hint={hint}
      control={
        status?.supported ? (
          status.installed ? (
            <GhostBtn subtle onClick={() => void remove()} disabled={removing}>
              {removing ? "Removing…" : "Remove"}
            </GhostBtn>
          ) : (
            <PrimaryBtn onClick={showSetup}>Install</PrimaryBtn>
          )
        ) : null
      }
    />
  );
}

export function PlaybackSettings() {
  return <StreamingCard />;
}
