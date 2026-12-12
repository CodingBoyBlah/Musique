import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link2, Check } from "@/lib/icons";
import { Modal } from "./Modal";
import { CoverArt } from "./CoverArt";
import { createPlaylistInvite, getPlaylistCollaborators } from "../../api/library";
import { copyText } from "../../lib/share";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";

/* "Invite collaborators", as in Spotify: who can already edit the playlist,
   and a link that lets anyone who opens it within a week join them in
   adding, removing and reordering songs. */
export function CollaboratorsDialog({
  open,
  onClose,
  playlistId,
  playlistName,
  canInvite,
}: {
  open: boolean;
  onClose: () => void;
  playlistId: string;
  playlistName: string;
  canInvite: boolean;
}) {
  const { data: members = [], isLoading } = useQuery({
    queryKey: ["playlist-collaborators", playlistId],
    queryFn: () => getPlaylistCollaborators(playlistId),
    enabled: open,
    staleTime: 60_000,
  });
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  async function invite() {
    if (busy) return;
    setBusy(true);
    try {
      const link = await createPlaylistInvite(playlistId);
      const ok = await copyText(link);
      if (!ok) throw new Error("Couldn't copy the link");
      setCopied(true);
      toast("Invite link copied");
      setTimeout(() => setCopied(false), 2500);
    } catch (e) {
      toast.error(`Couldn't create an invite: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      labelledBy="collab-title"
      panelStyle={{ width: "min(420px, calc(100vw - 32px))", padding: "20px 18px 16px" }}
    >
      <h2 id="collab-title" className="t-title" style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--color-text-hi)" }}>
        Collaborators
      </h2>
      {canInvite && (
        <p className="t-caption" style={{ margin: "8px 0 0", fontSize: 13, lineHeight: 1.5, color: "var(--color-text)" }}>
          Anyone with the invite link can add, remove and reorder songs in <b>{playlistName}</b>. The link works for 7 days.
        </p>
      )}
      <div className="scroll-y" style={{ marginTop: 14, maxHeight: "min(44vh, 360px)", display: "flex", flexDirection: "column", gap: 2 }}>
        {isLoading && <p className="t-caption" style={{ color: "var(--color-text-dim)" }}>Loading…</p>}
        {members.map((m) => (
          <div key={m.username} style={{ display: "flex", alignItems: "center", gap: 12, padding: "6px 4px" }}>
            <span style={{ width: 36, height: 36, borderRadius: "50%", overflow: "hidden", flexShrink: 0, background: "var(--color-surface-2)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 700 }}>
              {m.image_url ? <CoverArt url={m.image_url} alt="" size={36} /> : (m.name ?? m.username).slice(0, 1).toUpperCase()}
            </span>
            <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: "var(--color-text-hi)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.name ?? m.username}</span>
              <span className="t-caption" style={{ fontSize: 12, color: "var(--color-text-dim)" }}>{m.is_owner ? "Owner" : "Collaborator"}</span>
            </span>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
        <button type="button" className="btn-pill" onClick={onClose}>Done</button>
        {canInvite && (
          <button type="button" className="btn-primary" onClick={invite} disabled={busy} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {copied ? <Check size={14} strokeWidth={2.4} /> : <Link2 size={14} strokeWidth={2.2} />}
            {busy ? "Creating link…" : copied ? "Link copied" : "Copy invite link"}
          </button>
        )}
      </div>
    </Modal>
  );
}
