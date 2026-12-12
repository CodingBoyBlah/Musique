import { create } from "zustand";
import { persist } from "zustand/middleware";
import { dedupedStorage } from "../lib/persistStorage";
import { addPin, listPins, removePinRow } from "../api/pins";
import { appleLibraryPins, appleSetPin } from "../api/apple";
import { mergeApplePins, samePins, type PendingPin } from "../lib/applePins";
import { errMsg } from "../lib/err";
import { useAuthStore } from "./auth.store";
import { toast } from "./toast.store";

export interface PinnedItem {
  id:        string;
  name:      string;
  image_url: string | null;
  type:      "playlist" | "album";
}

/* Where pins live: one SQLite table in the backend, a row per pin per account
   ("<provider>:<user id>"). The account flows wipe and swap this store's
   localStorage freely (sign-in, provider switch, a dropped session), which is
   what used to lose pins; none of them touch the table.

   This store is the copy on screen and a localStorage cache of it, so the
   sidebar draws straight away on launch. Each pin and unpin is written through
   as that one row, never as "here is the whole list", so a cache that came back
   empty can never wipe the stored pins. When an account is shown, `attach`
   reads its stored pins and merges in anything this copy has that the table
   lacks (pins from before this table existed, a write that failed).

   Apple Music accounts also sync with Apple's own pins, both ways: a pin or
   unpin made here is written to Apple as it happens, and `syncApple` reads
   Apple's list back (see lib/applePins for the merge). */

interface PinsStore {
  pins:       PinnedItem[];
  /** Whose pins these are; null for a cache that predates owners (or was just
      emptied), which the next account shown adopts. */
  owner:      string | null;
  /** Apple Music only: pins last seen on, or written to, the Apple account.
      A pin Apple stops listing is dropped here only if it is in this set, so
      a pin that never reached Apple (its list was full, the write failed) or a
      set lost with localStorage can never cost a pin. */
  appleKnown: string[];
  isPinned:   (id: string) => boolean;
  togglePin:  (item: PinnedItem) => void;
  removePin:  (id: string) => void;
  clear:      () => void;
  attach:     (owner: string) => Promise<void>;
  /** Reads the Apple Music account's pins into this list. A no-op otherwise. */
  syncApple:  () => Promise<void>;
}

/** Most pins Apple Music holds (the web player's own limit). */
export const APPLE_PIN_LIMIT = 6;

// one backend call at a time, in order, so an unpin can't overtake the pin before it
let chain: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.catch(() => {});
  return run;
}

/* Unpins the table hasn't confirmed yet, with the owner they were made for
   (null: made before any account was attached). A load that lands in between
   must not bring them back, and the next attach retries the ones still here. */
const pendingRemovals = new Map<string, string | null>();
let attachSeq = 0;
let attachedOwner: string | null = null;
let attachingFor: string | null = null;

/* Apple Music: pins and unpins sent to Apple that it may not list yet (its
   writes are eventually consistent), and pins this session already tried to
   send up and Apple refused, so a read doesn't retry them every time. */
const appleWrites = new Map<string, PendingPin>();
const appleRefused = new Set<string>();
let appleSyncing: Promise<void> | null = null;

const isAppleOwner = (owner: string | null): owner is string => !!owner?.startsWith("apple:");

function writeRemoval(owner: string, id: string) {
  return enqueue(() => removePinRow(owner, id))
    .then(() => { if (pendingRemovals.get(id) === owner) pendingRemovals.delete(id); })
    .catch((err) => console.error("[pins] could not unpin", id, err));
}

function writePin(owner: string, item: PinnedItem) {
  return enqueue(() => addPin(owner, item))
    .catch((err) => console.error("[pins] could not pin", item.id, err));
}

export const usePinsStore = create<PinsStore>()(
  persist(
    (set, get) => {
      /* The local half of a pin: on screen and in the table. */
      function pinLocal(pin: PinnedItem, at?: number) {
        const { owner } = get();
        pendingRemovals.delete(pin.id);
        set((s) => {
          const pins = [...s.pins];
          pins.splice(at ?? pins.length, 0, pin);
          return { pins };
        });
        if (owner) void writePin(owner, pin);
      }

      function unpinLocal(id: string) {
        const { owner } = get();
        set((s) => ({ pins: s.pins.filter((p) => p.id !== id) }));
        pendingRemovals.set(id, owner);
        if (owner) void writeRemoval(owner, id);
      }

      const know = (id: string) =>
        set((s) => (s.appleKnown.includes(id) ? {} : { appleKnown: [...s.appleKnown, id] }));
      const forget = (id: string) =>
        set((s) => ({ appleKnown: s.appleKnown.filter((x) => x !== id) }));

      /* The Apple half. The local list already shows the change; a failure
         undoes it, except a full Apple list, where the pin stays a Musique pin. */
      async function pushApple(owner: string, item: PinnedItem, pinned: boolean, index: number) {
        const write: PendingPin = { pinned, at: Date.now() };
        appleWrites.set(item.id, write);
        try {
          await appleSetPin(item.id, item.type, pinned);
          if (pinned) know(item.id); else forget(item.id);
        } catch (e) {
          if (appleWrites.get(item.id) === write) appleWrites.delete(item.id);
          if (get().owner !== owner) return; // the account changed under the write
          if (pinned && errMsg(e).startsWith("pin-limit")) {
            appleRefused.add(item.id);
            toast(`Apple Music holds ${APPLE_PIN_LIMIT} pins, so this one is pinned in Musique only`);
            return;
          }
          console.error("[pins] apple write failed:", e);
          const has = get().pins.some((p) => p.id === item.id);
          if (pinned && has) unpinLocal(item.id);
          else if (!pinned && !has) pinLocal(item, Math.min(index, get().pins.length));
          toast.error(pinned ? "Couldn't pin on Apple Music" : "Couldn't unpin on Apple Music");
        }
      }

      async function readApple(owner: string) {
        const remote = await appleLibraryPins();
        if (!Array.isArray(remote)) throw new Error("apple_library_pins answered no list");
        if (get().owner !== owner) return; // switched away while the read was out

        /* pins here that Apple has never had (made before sync existed, or
           after a refused write) go up once a session; the ones it has no
           room for stay Musique pins */
        const onApple = new Set(remote.map((p) => p.id));
        for (const p of get().pins) {
          if (onApple.has(p.id) || get().appleKnown.includes(p.id) || appleRefused.has(p.id)) continue;
          try {
            await appleSetPin(p.id, p.type, true);
            appleWrites.set(p.id, { pinned: true, at: Date.now() });
            know(p.id);
          } catch (e) {
            appleRefused.add(p.id);
            console.warn("[pins] could not send a pin to Apple Music:", p.id, errMsg(e));
          }
          if (get().owner !== owner) return;
        }

        const { pins, appleKnown } = get();
        const known = new Set(appleKnown);
        const merged = mergeApplePins(pins, remote, known, appleWrites, Date.now());
        const mergedIds = new Set(merged.map((p) => p.id));
        // known = on Apple now, plus fresh writes it hasn't listed yet
        const nextKnown = merged.filter((p) => onApple.has(p.id) || known.has(p.id)).map((p) => p.id);

        if (!samePins(pins, merged)) {
          const before = new Set(pins.map((p) => p.id));
          set({ pins: merged });
          // the table follows row by row, like any other pin and unpin
          for (const p of pins) if (!mergedIds.has(p.id)) {
            pendingRemovals.set(p.id, owner);
            void writeRemoval(owner, p.id);
          }
          for (const p of merged) if (!before.has(p.id)) void writePin(owner, p);
        }
        if (nextKnown.length !== appleKnown.length || nextKnown.some((id) => !known.has(id))) {
          set({ appleKnown: nextKnown });
        }
      }

      return {
        pins:       [],
        owner:      null,
        appleKnown: [],

        isPinned: (id) => get().pins.some((p) => p.id === id),

        togglePin: (item) => {
          if (get().pins.some((p) => p.id === item.id)) {
            get().removePin(item.id);
            return;
          }
          const pin: PinnedItem = { id: item.id, name: item.name, image_url: item.image_url, type: item.type };
          pinLocal(pin);
          const { owner } = get();
          if (isAppleOwner(owner)) void pushApple(owner, pin, true, -1);
        },

        removePin: (id) => {
          const index = get().pins.findIndex((p) => p.id === id);
          const item = get().pins[index];
          unpinLocal(id);
          const { owner } = get();
          if (item && isAppleOwner(owner)) void pushApple(owner, item, false, index);
        },

        /* Empties what is on screen only; the stored pins stay. */
        clear: () => {
          attachSeq++;
          attachedOwner = null;
          attachingFor = null;
          for (const [id, owner] of pendingRemovals) if (owner === null) pendingRemovals.delete(id);
          appleWrites.clear();
          appleRefused.clear();
          set({ pins: [], owner: null, appleKnown: [] });
        },

        attach: (owner) => {
          const seq = ++attachSeq;
          attachingFor = owner;
          return enqueue(async () => {
            const stored = await listPins(owner);
            if (!Array.isArray(stored)) throw new Error("pins_list answered no list");
            if (seq !== attachSeq) return;
            const s = get();
            const removed = new Set(
              [...pendingRemovals].filter(([, o]) => o === null || o === owner).map(([id]) => id),
            );
            const merged = stored.filter((p) => !removed.has(p.id));
            const seen = new Set(merged.map((p) => p.id));
            // another account's copy is not ours to merge; an ownerless one is
            const local = s.owner === owner || s.owner === null ? s.pins : [];
            const missing = local.filter((p) => !seen.has(p.id) && !removed.has(p.id));
            set({
              pins: [...merged, ...missing],
              owner,
              appleKnown: s.owner === owner ? s.appleKnown : [],
            });
            attachedOwner = owner;
            for (const p of missing) {
              await addPin(owner, p).catch((err) => console.error("[pins] could not store pin", p.id, err));
            }
            for (const id of removed) {
              pendingRemovals.set(id, owner);
              await removePinRow(owner, id)
                .then(() => { if (pendingRemovals.get(id) === owner) pendingRemovals.delete(id); })
                .catch((err) => console.error("[pins] could not unpin", id, err));
            }
          })
            .catch((err) => console.error("[pins] could not load pins for", owner, err))
            .finally(() => {
              if (attachingFor === owner && seq === attachSeq) attachingFor = null;
              // an Apple account's stored pins are on screen: bring in Apple's
              if (seq === attachSeq && attachedOwner === owner && isAppleOwner(owner)) void get().syncApple();
            });
        },

        syncApple: () => {
          const { owner } = get();
          if (!isAppleOwner(owner) || attachedOwner !== owner) return Promise.resolve();
          appleSyncing ??= readApple(owner)
            .catch((e) => console.warn("[pins] could not read Apple Music pins:", errMsg(e)))
            .finally(() => { appleSyncing = null; });
          return appleSyncing;
        },
      };
    },
    {
      name: "spotify-pins",
      storage: dedupedStorage<Pick<PinsStore, "pins" | "owner" | "appleKnown">>(),
      partialize: (s) => ({ pins: s.pins, owner: s.owner, appleKnown: s.appleKnown }),
    },
  ),
);

/** The account whose pins should be on screen, once one is settled. */
function shownOwner(): string | null {
  const a = useAuthStore.getState();
  return a.loggedIn && a.userId && a.phase === "idle" ? `${a.provider}:${a.userId}` : null;
}

function reconcile() {
  const owner = shownOwner();
  if (!owner || attachingFor === owner) return;
  if (attachedOwner === owner && usePinsStore.getState().owner === owner) return;
  void usePinsStore.getState().attach(owner);
}

/** Keeps the pins on screen those of the account shown. Call once at startup. */
export function startPinsSync(): () => void {
  const offAuth = useAuthStore.subscribe(reconcile);
  // a provider switch empties and rehydrates this store: attach again after it
  const offPins = usePinsStore.subscribe(reconcile);
  reconcile();
  return () => { offAuth(); offPins(); };
}

/** Test hook: forget module state between cases. */
export function resetPinsSyncForTests() {
  attachSeq++;
  attachedOwner = null;
  attachingFor = null;
  pendingRemovals.clear();
  appleWrites.clear();
  appleRefused.clear();
  appleSyncing = null;
  chain = Promise.resolve();
}
