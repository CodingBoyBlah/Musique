import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePrefsStore } from "../../store/prefs.store";
import { usePlaybackBackend } from "../../hooks/usePlaybackBackend";
import { useIsApple } from "../../hooks/useProvider";
import { Switch } from "../../components/ui/Switch";
import { toast } from "../../store/toast.store";
import { errMsg } from "../../lib/err";
import {
  clearAudioCache,
  clearOldBackups,
  fmtBytes,
  getKeepPlayedTracks,
  getStorageUsage,
  setKeepPlayedTracks,
  type StorageUsage,
} from "../../api/storage";
import { Card, Divider, GhostBtn, RangeControl, SettingRow } from "./ui";

const USAGE_KEY = ["storage-usage"];

function SpaceCard() {
  const qc = useQueryClient();
  const { data: usage } = useQuery({ queryKey: USAGE_KEY, queryFn: getStorageUsage, staleTime: 10_000 });
  const [busy, setBusy] = useState<null | "audio" | "backups">(null);

  const run = async (which: "audio" | "backups", action: () => Promise<StorageUsage>, done: string) => {
    setBusy(which);
    try {
      qc.setQueryData(USAGE_KEY, await action());
      toast(done);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  const size = (n: number | undefined) => (n === undefined ? "…" : fmtBytes(n));
  const total = usage
    ? usage.audio_cache_bytes + usage.database_bytes + usage.old_backups_bytes + usage.web_cache_bytes
    : undefined;

  return (
    <Card title={`Space used${total !== undefined ? ` · ${fmtBytes(total)}` : ""}`}>
      <SettingRow
        label={`Played tracks · ${size(usage?.audio_cache_bytes)}`}
        hint="Spotify songs saved so replays start instantly. Clearing them only means they stream again next time."
        control={
          <GhostBtn
            subtle
            onClick={() => void run("audio", clearAudioCache, "Played tracks cleared")}
            disabled={busy !== null || !usage?.audio_cache_bytes}
          >
            {busy === "audio" ? "Clearing…" : "Clear"}
          </GhostBtn>
        }
      />
      <Divider />
      <SettingRow
        label={`Library · ${size(usage?.database_bytes)}`}
        hint="Your library, listening history, lyrics and settings. Musique needs these, so they can't be cleared."
        control={null}
      />
      {!!usage?.old_backups_bytes && (
        <>
          <Divider />
          <SettingRow
            label={`Old library copies · ${size(usage.old_backups_bytes)}`}
            hint="Library files that couldn't be opened and were set aside at startup. Safe to remove."
            control={
              <GhostBtn
                subtle
                onClick={() => void run("backups", clearOldBackups, "Old copies removed")}
                disabled={busy !== null}
              >
                {busy === "backups" ? "Removing…" : "Remove"}
              </GhostBtn>
            }
          />
        </>
      )}
      <Divider />
      <SettingRow
        label={`Artwork and web cache · ${size(usage?.web_cache_bytes)}`}
        hint="Cover art and images, cached by your system's web view, which manages this space itself."
        control={null}
      />
    </Card>
  );
}

function CacheCard() {
  const qc = useQueryClient();
  const isAppleAccount = useIsApple();
  const { data: backend } = usePlaybackBackend();
  const onSoloist = backend?.active === "soloist";
  const audioCacheLimitMb = usePrefsStore((s) => s.audioCacheLimitMb);
  const setAudioCacheLimitMb = usePrefsStore((s) => s.setAudioCacheLimitMb);
  const { data: keep = true } = useQuery({ queryKey: ["keep-played-tracks"], queryFn: getKeepPlayedTracks });
  const gb = (mb: number) => `${(mb / 1024).toFixed(1)} GB`;

  const changeKeep = (v: boolean) => {
    qc.setQueryData(["keep-played-tracks"], v);
    setKeepPlayedTracks(v).catch((e) => {
      toast.error(errMsg(e));
      qc.invalidateQueries({ queryKey: ["keep-played-tracks"] });
    });
  };

  return (
    <Card title="Song cache">
      <SettingRow
        label="Keep played tracks"
        hint={
          onSoloist
            ? "Soloist keeps its own cache. This applies to the other Spotify players."
            : "Save songs after they play so replays start instantly. The oldest go first once the limit is reached."
        }
        control={<Switch label="Keep played tracks" checked={keep} onChange={changeKeep} />}
      />
      <Divider />
      <SettingRow
        label="Cache limit"
        disabled={!keep && !onSoloist}
        hint={
          onSoloist
            ? "The most space Soloist's cache can use. Takes effect the next time Soloist starts."
            : "The most space saved songs can use."
        }
        control={
          <RangeControl
            label="Cache limit"
            value={audioCacheLimitMb}
            min={512}
            max={8192}
            step={256}
            display={gb(audioCacheLimitMb)}
            defaultValue={2048}
            defaultLabel="2 GB"
            disabled={!keep && !onSoloist}
            onChange={setAudioCacheLimitMb}
          />
        }
      />
      <Divider />
      <SettingRow
        label="Offline playback"
        disabled
        hint={
          isAppleAccount
            ? "Not available. Apple Music songs stream every time they play."
            : "Not available. Saved songs stay encrypted the way Spotify sends them, and Spotify has to approve each play. Your library still opens without a connection."
        }
        control={null}
      />
    </Card>
  );
}

export function StorageSettings() {
  return (
    <>
      <SpaceCard />
      <CacheCard />
    </>
  );
}
