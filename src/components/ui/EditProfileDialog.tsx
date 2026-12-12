import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useQueryClient } from "@tanstack/react-query";
import { Modal } from "./Modal";
import { useAuthStore } from "../../store/auth.store";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";

/* Edit profile, as in Spotify: your display name and photo. The photo is
   cropped square and sent as a JPEG (Spotify wants at least 300×300). */

const setDisplayName = (name: string): Promise<void> => invoke("set_display_name", { name });
const setProfileImage = (jpeg: number[]): Promise<void> => invoke("set_profile_image", { jpeg });
const removeProfileImage = (): Promise<void> => invoke("remove_profile_image");

async function toSquareJpeg(file: File): Promise<Uint8Array> {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  if (side < 300) throw new Error("Pick a photo at least 300×300");
  const out = Math.min(side, 1000);
  const canvas = document.createElement("canvas");
  canvas.width = out;
  canvas.height = out;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Couldn't read the photo");
  ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
  bmp.close();
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
  if (!blob) throw new Error("Couldn't read the photo");
  return new Uint8Array(await blob.arrayBuffer());
}

export function EditProfileDialog({
  open,
  onClose,
  name,
  imageUrl,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  imageUrl: string | null;
}) {
  const qc = useQueryClient();
  const [value, setValue] = useState(name);
  const [photo, setPhoto] = useState<{ bytes: Uint8Array; preview: string } | null>(null);
  const [removePhoto, setRemovePhoto] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setValue(name);
      setPhoto(null);
      setRemovePhoto(false);
    }
  }, [open, name]);
  useEffect(() => () => {
    if (photo) URL.revokeObjectURL(photo.preview);
  }, [photo]);

  async function pick(file: File | undefined) {
    if (!file) return;
    try {
      const bytes = await toSquareJpeg(file);
      setPhoto({ bytes, preview: URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" })) });
      setRemovePhoto(false);
    } catch (e) {
      toast.error(errMsg(e));
    }
  }

  async function save() {
    const n = value.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      if (n !== name) await setDisplayName(n);
      if (photo) await setProfileImage(Array.from(photo.bytes));
      else if (removePhoto) await removeProfileImage();
      const s = useAuthStore.getState();
      useAuthStore.setState({
        displayName: n,
        imageUrl: photo ? photo.preview : removePhoto ? null : s.imageUrl,
      });
      void qc.invalidateQueries({ queryKey: ["profile"] });
      toast("Profile updated");
      onClose();
    } catch (e) {
      toast.error(`Couldn't save your profile: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const shown = photo?.preview ?? (removePhoto ? null : imageUrl);
  return (
    <Modal
      open={open}
      onClose={onClose}
      labelledBy="edit-profile-title"
      initialFocus={inputRef}
      panelStyle={{ width: "min(460px, calc(100vw - 32px))", padding: "20px 20px 16px" }}
    >
      <h2 id="edit-profile-title" className="t-title" style={{ margin: 0, fontSize: 17, fontWeight: 700, color: "var(--color-text-hi)" }}>
        Profile details
      </h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        style={{ display: "flex", gap: 18, alignItems: "center", marginTop: 16, flexWrap: "wrap" }}
      >
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="focus-ring"
            onClick={() => fileRef.current?.click()}
            aria-label="Choose photo"
            style={{
              width: 128, height: 128, borderRadius: "50%", overflow: "hidden", border: "none", padding: 0, cursor: "pointer",
              background: "var(--color-surface-2)", display: "flex", alignItems: "center", justifyContent: "center",
              fontSize: 44, fontWeight: 800, color: "var(--color-text-dim)", boxShadow: "0 10px 30px rgba(0,0,0,0.45)",
            }}
          >
            {shown ? <img src={shown} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : (value.trim() || name).slice(0, 1).toUpperCase()}
          </button>
          <div style={{ display: "flex", gap: 10 }}>
            <button type="button" className="btn-text t-caption" onClick={() => fileRef.current?.click()} style={{ fontSize: 12.5, fontWeight: 600 }}>
              Choose photo
            </button>
            {(imageUrl || photo) && !removePhoto && (
              <button type="button" className="btn-text t-caption" onClick={() => { setPhoto(null); setRemovePhoto(true); }} style={{ fontSize: 12.5, fontWeight: 600 }}>
                Remove
              </button>
            )}
          </div>
          <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
        <div style={{ flex: "1 1 200px", display: "flex", flexDirection: "column", gap: 6 }}>
          <label htmlFor="profile-name" className="t-caption" style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-dim)" }}>Name</label>
          <input
            id="profile-name"
            ref={inputRef}
            value={value}
            maxLength={32}
            onChange={(e) => setValue(e.target.value)}
            className="focus-ring"
            style={{
              width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 10,
              border: "1px solid rgba(255,255,255,0.14)", background: "rgba(255,255,255,0.06)",
              color: "var(--color-text-hi)", fontSize: 14, outline: "none", fontFamily: "inherit",
            }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
            <button type="button" className="btn-pill" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy || !value.trim()}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
