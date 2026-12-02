import { create } from "zustand";
import type { JamSession } from "../api/social";
import type { ConnectState } from "../api/playback";
import type { TrackItem } from "../types/spotify";

/* the spotify jam this app is in, and the connect state spotify is driving it
with. while `session` is set the queue belongs to the jam (spirc holds it,
everyone edits it) and the app's own queue steps aside - see lib/jam.ts.
hosting on the native engine is the exception: there the app's queue is the
jam's, and its connect device publishes it. */
interface JamStore {
  session: JamSession | null;
  // what this device's connect player last reported: the jam's current
  // track and queue when in a jam
  connect: ConnectState | null;
  // track rows for the uris in `connect`, by app id
  meta: Record<string, TrackItem>;
  // a guest paused just for themselves
  held: boolean;
  // wall clock of the last play/skip this app asked for, so the connect state
  // that was already in flight doesn't flip the now-playing card back
  localActionAt: number;
  // the native engine plays (no spirc)
  native: boolean;

  setSession: (s: JamSession | null) => void;
  setConnect: (c: ConnectState | null) => void;
  addMeta: (tracks: TrackItem[]) => void;
  setHeld: (held: boolean) => void;
  markLocalAction: () => void;
  setNative: (native: boolean) => void;
}

export const useJamStore = create<JamStore>()((set) => ({
  session: null,
  connect: null,
  meta: {},
  held: false,
  localActionAt: 0,
  native: false,

  setSession: (session) => set((s) => (session ? { session } : { session: null, held: false, meta: s.meta })),
  setConnect: (connect) => set({ connect }),
  addMeta: (tracks) =>
    set((s) => {
      if (tracks.length === 0) return s;
      const meta = { ...s.meta };
      for (const t of tracks) meta[t.id] = t;
      // bounded: a long jam shouldn't grow this forever
      const keys = Object.keys(meta);
      if (keys.length > 600) for (const k of keys.slice(0, keys.length - 400)) delete meta[k];
      return { meta };
    }),
  setHeld: (held) => set({ held }),
  markLocalAction: () => set({ localActionAt: Date.now() }),
  setNative: (native) => set({ native }),
}));

export type JamRole = "host" | "guest" | null;

type Slice = Pick<JamStore, "session" | "native">;

// hosting on the native engine: the app's own queue and player are the jam's
const hostsNatively = (s: Slice): boolean => !!s.session?.is_host && s.native;

/* who the transport routes through lib/jam.ts as. a native host routes
   nowhere: its app queue is the jam's, so everything takes the usual path */
const roleOf = (s: Slice): JamRole =>
  !s.session || hostsNatively(s) ? null : s.session.is_host ? "host" : "guest";

export const jamRole = (): JamRole => roleOf(useJamStore.getState());

export const nativeHost = (): boolean => hostsNatively(useJamStore.getState());

export const useJamRole = (): JamRole => useJamStore(roleOf);

export const useNativeHost = (): boolean => useJamStore(hostsNatively);
