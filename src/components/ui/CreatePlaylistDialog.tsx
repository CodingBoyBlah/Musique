import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Modal } from "./Modal";
import { Switch } from "./Switch";
import { createPlaylist, addTrackToPlaylist } from "../../api/library";
import { moveToPlaylistFolder } from "../../api/internal";
import { LIBRARY_KEYS, useMyPlaylists } from "../../hooks/useLibrary";
import { useIsApple } from "../../hooks/useProvider";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";

/* Create playlist, as in Spotify: a name ready to go ("My Playlist #N"),
   an optional description, public or private, then straight to the new
   playlist to fill it. `trackIds` seeds it (e.g. "New playlist" from a
   song's menu); `folderId` creates it inside a folder. */

type Request = { trackIds?: string[]; folderId?: string | null };

export const useCreatePlaylistUi = create<{ request: Request | null; open: (r?: Request) => void; close: () => void }>()((set) => ({
  request: null,
  open: (r = {}) => set({ request: r }),
  close: () => set({ request: null }),
}));

export const openCreatePlaylist = (r?: Request) => useCreatePlaylistUi.getState().open(r);

export function CreatePlaylistDialog() {
  const request = useCreatePlaylistUi((s) => s.request);
  const close = useCreatePlaylistUi((s) => s.close);
  // Ctrl+N / Cmd+N, Spotify's shortcut for a new playlist
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n") {
        const el = e.target as HTMLElement | null;
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
        e.preventDefault();
        openCreatePlaylist();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!request) return null;
  return <Dialog request={request} onClose={close} />;
}

function Dialog({ request, onClose }: { request: Request; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const isApple = useIsApple();
  const { data: mine = [] } = useMyPlaylists();
  const [name, setName] = useState(() => `My Playlist #${mine.length + 1}`);
  const [description, setDescription] = useState("");
  const [isPublic, setIsPublic] = useState(!isApple);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.select();
  }, []);

  async function submit() {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      const id = await createPlaylist(n, description.trim() || null, isPublic);
      for (const t of request.trackIds ?? []) await addTrackToPlaylist(id, t);
      if (request.folderId) await moveToPlaylistFolder(`spotify:playlist:${id}`, request.folderId).catch(() => {});
      void qc.invalidateQueries({ queryKey: LIBRARY_KEYS.playlists });
      void qc.invalidateQueries({ queryKey: ["library", "rootlist"] });
      toast(request.trackIds?.length ? `Created “${n}” with your song` : `Created “${n}”`);
      onClose();
      navigate(`/playlist/${id}`);
    } catch (e) {
      toast.error(`Couldn't create the playlist: ${errMsg(e)}`);
      setBusy(false);
    }
  }

  const field: React.CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    padding: "10px 12px",
    borderRadius: 10,
    border: "1px solid rgba(255,255,255,0.14)",
    background: "rgba(255,255,255,0.06)",
    color: "var(--color-text-hi)",
    fontSize: 14,
    outline: "none",
    fontFamily: "inherit",
  };

  return (
    <Modal
      open
      onClose={onClose}
      labelledBy="create-playlist-title"
      initialFocus={inputRef}
      panelStyle={{ width: "min(420px, calc(100vw - 32px))", padding: "20px 20px 16px" }}
    >
      <h2 id="create-playlist-title" className="t-title" style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--color-text-hi)" }}>
        Create playlist
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 16 }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="t-caption" style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-dim)" }}>Name</span>
          <input ref={inputRef} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} className="focus-ring" style={field} />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="t-caption" style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-dim)" }}>Description (optional)</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={300}
            rows={3}
            className="focus-ring"
            style={{ ...field, resize: "none" }}
          />
        </label>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--color-text-hi)" }}>{isPublic ? "Public" : "Private"}</span>
            <span className="t-caption" style={{ fontSize: 12, color: "var(--color-text-dim)" }}>
              {isPublic ? "Anyone can see this playlist on your profile" : "Only you can see this playlist"}
            </span>
          </div>
          <Switch label="Public playlist" checked={isPublic} onChange={setIsPublic} />
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
          <button type="button" className="btn-pill" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
