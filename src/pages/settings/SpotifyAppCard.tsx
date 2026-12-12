import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, ChevronDown } from "@/lib/icons";
import { getCredentials, saveCredentials, validateCredentials, clearCredentials } from "../../api/credentials";
import { useCredentialsStore } from "../../store/credentials.store";
import { EASE_OUT } from "../../lib/motion";
import { useSearchParams } from "react-router-dom";
import { REFLOW, StatusBadge, inputStyle, Field, PrimaryBtn, GhostBtn } from "./ui";

/* Musique's built-in Spotify access is shared and rate-limited; a developer
   app of the listener's own avoids that. Opens expanded when linked to with
   `?open=spotify-app` (the "Set up" tip does that). */
export function SpotifyDevAppCard() {
  const qc = useQueryClient();
  const { status, setStatus, setFromCredentials, clear, isCustom } =
    useCredentialsStore();

  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [params] = useSearchParams();
  const [collapsed, setCollapsed] = useState(params.get("open") !== "spotify-app");

  function autoValidate() {
    setStatus("validating");
    validateCredentials()
      .then((r) => {
        setStatus(r.valid ? "valid" : "invalid");
        setValidationError(r.valid ? null : (r.error ?? "Invalid credentials"));
      })
      .catch(() => setStatus("invalid"));
  }

  const { isLoading } = useQuery({
    queryKey: ["credentials"],
    queryFn: async () => {
      const creds = await getCredentials();
      setFromCredentials(creds);
      if (creds && creds.is_custom) {
        setClientId(creds.client_id);
        if (creds.has_secret) autoValidate();
      } else {
        setClientId("");
      }
      return creds;
    },
  });

  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: () => saveCredentials(clientId, clientSecret || undefined),
    onSuccess: () => {
      setClientSecret("");
      setValidationError(null);
      qc.invalidateQueries({ queryKey: ["credentials"] });
      autoValidate();
    },
  });

  const { mutate: resetToDefault, isPending: resetting } = useMutation({
    mutationFn: clearCredentials,
    onSuccess: () => {
      setClientId("");
      setClientSecret("");
      setValidationError(null);
      clear();
      qc.invalidateQueries({ queryKey: ["credentials"] });
    },
  });

  const busy = saving || resetting || isLoading;
  const canSave = clientId.trim().length > 0 && !busy;
  const canReset = isCustom && !busy;

  return (
      <motion.section
        layout="position"
        transition={{ layout: REFLOW }}
        style={{
          borderRadius: 16,
          background: "var(--color-surface)",
          border: "1px solid var(--color-border)",
          padding: "clamp(16px, 2.5vw, 24px)",
          display: "flex",
          flexDirection: "column",
          gap: 0,
          width: "100%",
          boxSizing: "border-box",
        }}
      >
        <button
          type="button"
          className="disclosure"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          aria-controls="spotify-dev-app-panel"
          style={{
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12,
            padding: 6,
            margin: -6,
            width: "calc(100% + 12px)",
            userSelect: "none",
          }}
        >
          <span style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 240px", minWidth: 0 }}>
            <span
              role="heading"
              aria-level={2}
              style={{
                margin: 0,
                fontSize: "1.143rem",
                fontWeight: 600,
                letterSpacing: "-0.014em",
                color: "var(--color-text-hi)",
              }}
            >
              Spotify developer app
              {!isCustom && (
                <span
                  style={{
                    marginLeft: 8,
                    padding: "2px 7px",
                    borderRadius: 6,
                    fontSize: 11,
                    fontWeight: 600,
                    letterSpacing: 0,
                    verticalAlign: "middle",
                    color: "var(--color-text-dim)",
                    background: "rgba(255,255,255,0.06)",
                  }}
                >
                  Recommended
                </span>
              )}
            </span>
            <span className="t-caption" style={{ fontSize: 12, color: "var(--color-text-dim)" }}>
              {isCustom
                ? "Musique is using your own developer app."
                : "Musique is using its shared access. Your own app makes search and sync more reliable."}
            </span>
          </span>

          <span style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
            <StatusBadge status={status} />
            <motion.span
              animate={{ rotate: collapsed ? 0 : 180 }}
              transition={{ duration: 0.2, ease: EASE_OUT }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 28,
                height: 28,
                borderRadius: 8,
                background: "rgba(255,255,255,0.05)",
                color: "var(--color-text-dim)",
              }}
            >
              <ChevronDown size={16} strokeWidth={2.2} />
            </motion.span>
          </span>
        </button>

        <AnimatePresence initial={false}>
          {!collapsed && (
            <motion.div
              id="spotify-dev-app-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0, transition: { duration: 0.18, ease: EASE_OUT } }}
              transition={{ duration: 0.26, ease: EASE_OUT }}
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 20,
                overflow: "hidden",
                paddingTop: 20,
              }}
            >
              <p
                style={{
                  margin: 0,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color: "var(--color-text-dim)",
                }}
              >
                Musique's built-in access is shared by everyone and rate-limited by Spotify, so
                search, sync and some playlists can be slow or fail. Your own developer app avoids
                that and takes about a minute: create one in Spotify's developer dashboard, set its
                redirect URI to{" "}
                <code
                  style={{
                    fontFamily: "ui-monospace, monospace",
                    fontSize: 12,
                    color: "var(--color-text)",
                    background: "rgba(0,0,0,0.25)",
                    padding: "2px 6px",
                    borderRadius: 5,
                    wordBreak: "break-all",
                  }}
                >
                  http://127.0.0.1:8989/login
                </code>
                , then paste its client ID below.
              </p>

              <Field label="Client ID">
                <input
                  value={clientId}
                  onChange={(e) => setClientId(e.currentTarget.value)}
                  placeholder={
                    isLoading
                      ? "Loading…"
                      : isCustom
                        ? clientId
                        : "Paste your client ID"
                  }
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Spotify client ID"
                  className="settings-input"
                  style={inputStyle}
                />
              </Field>

              <Field label="Client secret (optional)">
                <input
                  type={showSecret ? "text" : "password"}
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.currentTarget.value)}
                  placeholder={
                    isLoading
                      ? "Loading…"
                      : isCustom && status === "configured"
                        ? "•••••••••••••••• (saved)"
                        : "Not needed for most setups"
                  }
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Spotify client secret"
                  className="settings-input"
                  style={inputStyle}
                />
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  aria-label={showSecret ? "Hide client secret" : "Show client secret"}
                  aria-pressed={showSecret}
                  title={showSecret ? "Hide" : "Show"}
                  className="btn-pill"
                  style={{
                    width: 42,
                    height: 42,
                    padding: 0,
                    borderRadius: 10,
                    color: "var(--color-text)",
                  }}
                >
                  {showSecret ? (
                    <EyeOff size={16} strokeWidth={2} />
                  ) : (
                    <Eye size={16} strokeWidth={2} />
                  )}
                </button>
              </Field>

              {validationError && (
                <p
                  role="alert"
                  style={{ margin: 0, fontSize: 12.5, color: "var(--color-danger)" }}
                >
                  {validationError}
                </p>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, paddingTop: 4 }}>
                <PrimaryBtn onClick={() => save()} disabled={!canSave}>
                  {saving ? "Saving…" : "Save client ID"}
                </PrimaryBtn>
                <div style={{ flex: 1 }} />
                <GhostBtn
                  subtle
                  onClick={() => resetToDefault()}
                  disabled={!canReset}
                >
                  {resetting ? "Switching…" : "Use built-in access"}
                </GhostBtn>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.section>
  );
}
