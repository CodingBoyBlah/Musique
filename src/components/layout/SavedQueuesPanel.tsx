import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Play, Pencil, Trash2, Plus, Check, X } from "@/lib/icons";
import { useSavedQueues, type SavedQueue } from "../../store/savedQueues.store";
import { useQueueStore } from "../../store/queue.store";
import { usePlayerStore } from "../../store/player.store";
import { playTrack } from "../../api/playback";
import { toast } from "../../store/toast.store";
import { Tooltip } from "../ui/Tooltip";
import { EASE_OUT } from "../../lib/motion";

/* Saved queues, at the top of the queue panel: "Save queue" keeps what's
   playing and what's next under a name; a saved one plays from its start. */

function playSaved(q: SavedQueue) {
  const start = useQueueStore.getState().playContext(q.tracks, 0, `saved-queue-${q.id}`, null);
  if (!start) return;
  usePlayerStore.getState().setCurrentTrack(start);
  playTrack(start.id).catch(() => {});
  toast(`Playing "${q.name}"`);
}

function Row({ q }: { q: SavedQueue }) {
  const { rename, remove } = useSavedQueues.getState();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(q.name);
  return (
    <div className="q-row saved-queue-row" style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px" }}>
      {editing ? (
        <form
          style={{ flex: 1, display: "flex", gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            rename(q.id, name);
            setEditing(false);
          }}
        >
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Queue name"
            maxLength={80}
            onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
            style={{ flex: 1, minWidth: 0, padding: "4px 8px", borderRadius: 7, border: "1px solid rgba(255,255,255,0.16)", background: "rgba(255,255,255,0.06)", color: "var(--color-text-hi)", fontSize: 12.5, outline: "none", fontFamily: "inherit" }}
          />
          <button type="submit" className="queue-btn btn-icon" aria-label="Save name"><Check size={12} strokeWidth={2.5} /></button>
        </form>
      ) : (
        <>
          <button
            type="button"
            onClick={() => playSaved(q)}
            aria-label={`Play ${q.name}`}
            style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-start", border: "none", background: "none", padding: 0, cursor: "pointer", textAlign: "left", color: "inherit" }}
          >
            <span style={{ fontSize: 12.5, fontWeight: 600, color: "rgba(255,255,255,0.92)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>{q.name}</span>
            <span className="tnum" style={{ fontSize: 11, color: "rgba(255,255,255,0.5)" }}>
              {q.tracks.length} {q.tracks.length === 1 ? "song" : "songs"} · {new Date(q.createdAt).toLocaleDateString()}
            </span>
          </button>
          <Tooltip label="Play" side="top"><button type="button" className="queue-btn btn-icon" aria-label={`Play ${q.name}`} onClick={() => playSaved(q)}><Play size={12} fill="currentColor" strokeWidth={0} /></button></Tooltip>
          <Tooltip label="Rename" side="top"><button type="button" className="queue-btn btn-icon" aria-label={`Rename ${q.name}`} onClick={() => setEditing(true)}><Pencil size={12} strokeWidth={2.2} /></button></Tooltip>
          <Tooltip label="Delete" side="top" align="end">
            <button
              type="button"
              className="queue-btn btn-icon"
              aria-label={`Delete ${q.name}`}
              onClick={() => {
                remove(q.id);
                toast(`Deleted "${q.name}"`, {
                  action: { label: "Undo", onClick: () => useSavedQueues.setState((s) => ({ queues: [q, ...s.queues] })) },
                });
              }}
            >
              <Trash2 size={12} strokeWidth={2.2} />
            </button>
          </Tooltip>
        </>
      )}
    </div>
  );
}

export function SavedQueuesPanel({ onClose }: { onClose: () => void }) {
  const queues = useSavedQueues((s) => s.queues);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");

  function saveCurrent() {
    const current = usePlayerStore.getState().currentTrack;
    const upcoming = useQueueStore.getState().queue;
    const tracks = [...(current ? [current] : []), ...upcoming];
    const saved = useSavedQueues.getState().save(name || `Queue ${queues.length + 1}`, tracks);
    if (!saved) {
      toast.error("Nothing to save: the queue is empty");
      return;
    }
    toast(`Saved "${saved.name}"`);
    setName("");
    setNaming(false);
  }

  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2, ease: EASE_OUT }}
      style={{ overflow: "hidden", margin: "0 4px 6px", borderRadius: 10, background: "var(--color-glass, rgba(255,255,255,0.04))" }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 10px 4px" }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "rgba(255,255,255,0.5)" }}>Saved queues</span>
        <button type="button" className="queue-btn btn-icon" aria-label="Close saved queues" onClick={onClose}><X size={12} strokeWidth={2.4} /></button>
      </div>
      <AnimatePresence initial={false}>
        {naming ? (
          <form
            key="naming"
            onSubmit={(e) => {
              e.preventDefault();
              saveCurrent();
            }}
            style={{ display: "flex", gap: 6, padding: "4px 10px 8px" }}
          >
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`Queue ${queues.length + 1}`}
              aria-label="Name for this queue"
              maxLength={80}
              onKeyDown={(e) => e.key === "Escape" && setNaming(false)}
              style={{ flex: 1, minWidth: 0, padding: "6px 9px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.16)", background: "rgba(255,255,255,0.06)", color: "var(--color-text-hi)", fontSize: 12.5, outline: "none", fontFamily: "inherit" }}
            />
            <button type="submit" className="btn-pill" style={{ fontSize: 12 }}>Save</button>
          </form>
        ) : (
          <div key="button" style={{ padding: "4px 10px 8px" }}>
            <button type="button" className="btn-pill" onClick={() => setNaming(true)} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <Plus size={12} strokeWidth={2.4} /> Save current queue
            </button>
          </div>
        )}
      </AnimatePresence>
      {queues.length === 0 ? (
        <p className="t-caption" style={{ margin: 0, padding: "0 10px 10px", fontSize: 11.5, color: "var(--color-text-dim)" }}>No saved queues yet.</p>
      ) : (
        <div style={{ paddingBottom: 4 }}>
          {queues.map((q) => <Row key={q.id} q={q} />)}
        </div>
      )}
    </motion.div>
  );
}
