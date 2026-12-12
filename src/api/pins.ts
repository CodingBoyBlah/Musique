import { invoke } from "@tauri-apps/api/core";
import type { PinnedItem } from "../store/pins.store";

/** `owner` is "<provider>:<user id>". */
export const listPins = (owner: string): Promise<PinnedItem[]> =>
  invoke("pins_list", { owner });

export const addPin = (owner: string, pin: PinnedItem): Promise<void> =>
  invoke("pins_add", { owner, pin });

export const removePinRow = (owner: string, id: string): Promise<void> =>
  invoke("pins_remove", { owner, id });
