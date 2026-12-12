import { invoke } from "@tauri-apps/api/core";

export interface StorageUsage {
  audio_cache_bytes: number;
  database_bytes: number;
  old_backups_bytes: number;
  web_cache_bytes: number;
}

export const getStorageUsage = (): Promise<StorageUsage> => invoke("get_storage_usage");
export const clearAudioCache = (): Promise<StorageUsage> => invoke("clear_audio_cache");
export const clearOldBackups = (): Promise<StorageUsage> => invoke("clear_old_backups");
export const getKeepPlayedTracks = (): Promise<boolean> => invoke("get_keep_played_tracks");
export const setKeepPlayedTracks = (enabled: boolean): Promise<void> =>
  invoke("set_keep_played_tracks", { enabled });

/** 1.4 GB, 320 MB, 12 KB */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}
