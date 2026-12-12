import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useQueryClient } from "@tanstack/react-query";
import { Folder, Check } from "@/lib/icons";
import { Modal } from "./Modal";
import { ConfirmDialog } from "./ConfirmDialog";
import { usePlaylistFolders } from "../../hooks/usePlaylistFolders";
import {
  createPlaylistFolder, deletePlaylistFolder, moveToPlaylistFolder, renamePlaylistFolder,
  type RootItem,
} from "../../api/internal";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";

/* Spotify's playlist folders: New folder, Rename, Delete, and Move to folder.
   One set of dialogs for the whole app, opened through `folderUi`. */

type Dialog =
  | { kind: "create"; /** then move this playlist into the new folder */ moveItem?: string }
  | { kind: "rename"; id: string; name: string }
  | { kind: "delete"; id: string; name: string }
  | { kind: "move"; item: string; name: string; currentFolder: string | null };

export const useFolderUi = create<{ dialog: Dialog | null; open: (d: Dialog) => void; close: () => void }>()((set) => ({
  dialog: null,
  open: (dialog) => set({ dialog }),
  close: () => set({ dialog: null }),
}));

export const folderUi = {
  create: (moveItem?: string) => useFolderUi.getState().open({ kind: "create", moveItem }),
  rename: (id: string, name: string) => useFolderUi.getState().open({ kind: "rename", id, name }),
  remove: (id: string, name: string) => useFolderUi.getState().open({ kind: "delete", id, name }),
  move: (item: string, name: string, currentFolder: string | null = null) =>
    useFolderUi.getState().open({ kind: "move", item, name, currentFolder }),
};

/** the folder a playlist sits in, or null at the top level */
export function parentFolderOf(tree: RootItem[] | undefined, playlistId: string, parent: string | null = null): string | null | undefined {
  for (const it of tree ?? []) {
    if (it.kind === "playlist" && it.id === playlistId) return parent;
    if (it.kind === "folder") {
      const hit = parentFolderOf(it.children, playlistId, it.id);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

type FlatFolder = { id: string; name: string; depth: number };
function flatFolders(tree: RootItem[], depth = 0, skip?: string): FlatFolder[] {
  const out: FlatFolder[] = [];
  for (const it of tree) {
    if (it.kind !== "folder" || it.id === skip) continue;
    out.push({ id: it.id, name: it.name, depth });
    out.push(...flatFolders(it.children, depth + 1, skip));
  }
  return out;
}

function useRefreshTree() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["library", "rootlist"] });
  };
}

function NameDialog({ title, initial, confirm, onSubmit, onClose }: {
  title: string;
  initial: string;
  confirm: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.select();
  }, []);
  const submit = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      await onSubmit(n);
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      onClose={onClose}
      labelledBy="folder-name-title"
      initialFocus={inputRef}
      panelStyle={{ width: "min(380px, calc(100vw - 32px))", padding: "18px 18px 16px" }}
    >
      <h2 id="folder-name-title" className="t-title" style={{ margin: 0, fontSize: 16, fontWeight: 700, color: "var(--color-text-hi)" }}>
        {title}
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input
          ref={inputRef}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
          aria-label="Folder name"
          className="input focus-ring"
          style={{
            width: "100%",
            boxSizing: "border-box",
            marginTop: 14,
            padding: "10px 12px",
            borderRadius: 10,
            border: "1px solid rgba(255,255,255,0.14)",
            background: "rgba(255,255,255,0.06)",
            color: "var(--color-text-hi)",
            fontSize: 14,
            outline: "none",
          }}
        />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
          <button type="button" className="btn-pill" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={busy || !name.trim()}>
            {busy ? "Saving…" : confirm}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function MoveDialog({ item, name, currentFolder, onClose }: { item: string; name: string; currentFolder: string | null; onClose: () => void }) {
  const { data: tree } = usePlaylistFolders();
  const refresh = useRefreshTree();
  const [busy, setBusy] = useState<string | null>(null);
  // a folder can't be moved into itself or anything under it
  const skip = item.startsWith("folder:") ? item.slice(7) : undefined;
  const folders = flatFolders(tree ?? [], 0, skip);
  const move = async (folderId: string | null) => {
    if (busy) return;
    setBusy(folderId ?? "root");
    try {
      await moveToPlaylistFolder(item, folderId);
      refresh();
      toast(folderId ? "Moved to folder" : "Moved to Your Library");
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
      setBusy(null);
    }
  };
  const row = (id: string | null, label: string, depth: number) => {
    const current = id === currentFolder;
    return (
      <button
        key={id ?? "root"}
        type="button"
        className="row-btn"
        disabled={Boolean(busy) || current}
        onClick={() => move(id)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 10,
          padding: `8px 10px 8px ${10 + depth * 16}px`,
          borderRadius: 8,
          border: "none",
          background: current ? "rgba(255,255,255,0.06)" : "transparent",
          color: "var(--color-text)",
          fontSize: 13.5,
          textAlign: "left",
          cursor: current ? "default" : "pointer",
        }}
      >
        <Folder size={15} strokeWidth={1.9} style={{ color: "var(--color-text-dim)", flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
        {current && <Check size={13} strokeWidth={2.6} style={{ color: "var(--color-accent)" }} />}
        {busy === (id ?? "root") && <span className="t-caption">Moving…</span>}
      </button>
    );
  };
  return (
    <Modal
      open
      onClose={onClose}
      labelledBy="folder-move-title"
      panelStyle={{ width: "min(400px, calc(100vw - 32px))", padding: "18px 12px 12px" }}
    >
      <h2 id="folder-move-title" className="t-title" style={{ margin: "0 6px", fontSize: 16, fontWeight: 700, color: "var(--color-text-hi)" }}>
        Move “{name}”
      </h2>
      <div className="scroll-y" style={{ marginTop: 12, maxHeight: "min(52vh, 420px)", display: "flex", flexDirection: "column", gap: 1 }}>
        {row(null, "Your Library (no folder)", 0)}
        {folders.map((f) => row(f.id, f.name, f.depth))}
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginTop: 12, padding: "0 6px" }}>
        <button
          type="button"
          className="btn-pill"
          onClick={() => useFolderUi.getState().open({ kind: "create", moveItem: item })}
        >
          New folder
        </button>
        <button type="button" className="btn-pill" onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

export function FolderDialogs() {
  const dialog = useFolderUi((s) => s.dialog);
  const close = useFolderUi((s) => s.close);
  const refresh = useRefreshTree();
  const [busy, setBusy] = useState(false);
  if (!dialog) return null;

  if (dialog.kind === "create") {
    return (
      <NameDialog
        title="New folder"
        initial="New Folder"
        confirm="Create"
        onClose={close}
        onSubmit={async (name) => {
          const id = await createPlaylistFolder(name);
          if (dialog.moveItem) await moveToPlaylistFolder(dialog.moveItem, id);
          refresh();
          toast(dialog.moveItem ? `Moved to ${name}` : `Created ${name}`);
        }}
      />
    );
  }
  if (dialog.kind === "rename") {
    return (
      <NameDialog
        title="Rename folder"
        initial={dialog.name}
        confirm="Save"
        onClose={close}
        onSubmit={async (name) => {
          await renamePlaylistFolder(dialog.id, name);
          refresh();
        }}
      />
    );
  }
  if (dialog.kind === "delete") {
    return (
      <ConfirmDialog
        open
        title="Delete folder?"
        body={<>The folder <b>{dialog.name}</b> will be deleted. The playlists in it stay in your library.</>}
        confirmLabel="Delete"
        danger
        busy={busy}
        onClose={close}
        onConfirm={async () => {
          setBusy(true);
          try {
            await deletePlaylistFolder(dialog.id);
            refresh();
            toast(`Deleted ${dialog.name}`);
            close();
          } catch (e) {
            toast.error(errMsg(e));
          } finally {
            setBusy(false);
          }
        }}
      />
    );
  }
  return <MoveDialog item={dialog.item} name={dialog.name} currentFolder={dialog.currentFolder} onClose={close} />;
}
