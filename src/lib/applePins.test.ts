import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key), clear: () => storage.clear(),
  } });
});

// the backend's pins table, and the Apple account's pins
const table = new Map<string, PinnedItem[]>();
let apple: PinnedItem[] = [];
let appleFails: ((id: string, pinned: boolean) => unknown) | null = null;

vi.mock("../api/pins", () => ({
  listPins: vi.fn(async (owner: string) => [...(table.get(owner) ?? [])]),
  addPin: vi.fn(async (owner: string, pin: PinnedItem) => {
    const rows = table.get(owner) ?? [];
    if (!rows.some((p) => p.id === pin.id)) table.set(owner, [...rows, pin]);
  }),
  removePinRow: vi.fn(async (owner: string, id: string) => {
    table.set(owner, (table.get(owner) ?? []).filter((p) => p.id !== id));
  }),
}));
vi.mock("../api/apple", () => ({
  appleLibraryPins: vi.fn(async () => [...apple]),
  appleSetPin: vi.fn(async (id: string, kind: PinnedItem["type"], pinned: boolean) => {
    const err = appleFails?.(id, pinned);
    if (err) throw err;
    apple = pinned
      ? apple.some((p) => p.id === id) ? apple : [{ id, name: id.toUpperCase(), image_url: null, type: kind }, ...apple]
      : apple.filter((p) => p.id !== id);
  }),
}));

import { mergeApplePins, PENDING_TTL_MS } from "./applePins";
import { usePinsStore, resetPinsSyncForTests, type PinnedItem } from "../store/pins.store";
import { appleSetPin } from "../api/apple";

const pin = (id: string, type: PinnedItem["type"] = "playlist"): PinnedItem =>
  ({ id, name: id.toUpperCase(), image_url: `https://img/${id}`, type });
const ids = () => usePinsStore.getState().pins.map((p) => p.id);
const rows = (owner = OWNER) => (table.get(owner) ?? []).map((p) => p.id);
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const OWNER = "apple:v";

describe("mergeApplePins", () => {
  const now = 1_000_000;

  it("takes Apple's pins in Apple's order and drops known ones unpinned there", () => {
    const merged = mergeApplePins([pin("a"), pin("b"), pin("c")], [pin("c"), pin("a")], new Set(["a", "b", "c"]), new Map(), now);
    expect(merged.map((p) => p.id)).toEqual(["c", "a"]);
  });

  it("never drops a pin Apple has not been known to hold", () => {
    const merged = mergeApplePins([pin("x"), pin("gone")], [pin("a")], new Set(["gone"]), new Map(), now);
    expect(merged.map((p) => p.id)).toEqual(["a", "x"]);
  });

  it("keeps a fresh local pin Apple has not listed yet", () => {
    const pending = new Map([["new", { pinned: true, at: now - 1000 }]]);
    expect(mergeApplePins([pin("new")], [], new Set(["new"]), pending, now).map((p) => p.id)).toEqual(["new"]);
  });

  it("hides a fresh local unpin that Apple still lists, until it goes stale", () => {
    const pending = new Map([["a", { pinned: false, at: now - 1000 }]]);
    expect(mergeApplePins([], [pin("a")], new Set(), pending, now)).toEqual([]);
    expect(mergeApplePins([], [pin("a")], new Set(), pending, now + PENDING_TTL_MS).map((p) => p.id)).toEqual(["a"]);
  });

  it("keeps a local cover when Apple's pin comes back without one", () => {
    const merged = mergeApplePins([pin("a")], [{ ...pin("a"), image_url: null }], new Set(), new Map(), now);
    expect(merged[0].image_url).toBe("https://img/a");
  });
});

describe("pins store on an Apple Music account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    table.clear();
    apple = [];
    appleFails = null;
    resetPinsSyncForTests();
    usePinsStore.setState({ pins: [], owner: null, appleKnown: [] });
  });

  it("brings in pins made in Apple Music when the account's pins load", async () => {
    apple = [pin("a1", "album"), pin("p1")];
    await usePinsStore.getState().attach(OWNER);
    await flush();
    expect(ids()).toEqual(["a1", "p1"]);
    expect(rows().sort()).toEqual(["a1", "p1"]);
  });

  it("drops a pin unpinned in Apple Music, from the screen and the table", async () => {
    apple = [pin("a"), pin("b")];
    await usePinsStore.getState().attach(OWNER);
    await flush();
    apple = [pin("b")];
    await usePinsStore.getState().syncApple();
    await flush();
    expect(ids()).toEqual(["b"]);
    expect(rows()).toEqual(["b"]);
  });

  it("writes a pin and an unpin made here through to Apple", async () => {
    await usePinsStore.getState().attach(OWNER);
    await flush();
    usePinsStore.getState().togglePin(pin("a", "album"));
    await flush();
    expect(appleSetPin).toHaveBeenCalledWith("a", "album", true);
    expect(apple.map((p) => p.id)).toEqual(["a"]);
    usePinsStore.getState().removePin("a");
    await flush();
    expect(appleSetPin).toHaveBeenCalledWith("a", "album", false);
    expect(apple).toEqual([]);
    expect(ids()).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("puts a pin back where it was when Apple refuses the unpin", async () => {
    apple = [pin("a"), pin("b"), pin("c")];
    await usePinsStore.getState().attach(OWNER);
    await flush();
    appleFails = () => ({ kind: "Network", message: "Apple Music 500" });
    usePinsStore.getState().removePin("b");
    expect(ids()).toEqual(["a", "c"]);
    await flush();
    expect(ids()).toEqual(["a", "b", "c"]);
    expect(rows().sort()).toEqual(["a", "b", "c"]);
  });

  it("keeps a pin Apple has no room for, and later reads leave it", async () => {
    await usePinsStore.getState().attach(OWNER);
    await flush();
    appleFails = (_id, pinned) => pinned && { kind: "InvalidInput", message: "pin-limit: Apple Music keeps at most 6 pins" };
    usePinsStore.getState().togglePin(pin("seventh"));
    await flush();
    expect(ids()).toEqual(["seventh"]);

    apple = [pin("a")];
    await usePinsStore.getState().syncApple();
    await flush();
    expect(ids()).toEqual(["a", "seventh"]);
    expect(rows().sort()).toEqual(["a", "seventh"]);
  });

  it("sends pins Apple never had up to it, once", async () => {
    table.set(OWNER, [pin("old")]);
    apple = [pin("remote")];
    await usePinsStore.getState().attach(OWNER);
    await flush();
    expect(appleSetPin).toHaveBeenCalledWith("old", "playlist", true);
    expect(apple.map((p) => p.id).sort()).toEqual(["old", "remote"]);
    expect(ids().sort()).toEqual(["old", "remote"]);
  });

  it("an empty Apple read after localStorage was lost takes nothing away", async () => {
    table.set(OWNER, [pin("p1"), pin("p2")]);
    appleFails = () => ({ kind: "Network", message: "offline" });
    await usePinsStore.getState().attach(OWNER);
    await flush();
    expect(ids()).toEqual(["p1", "p2"]);
    expect(rows()).toEqual(["p1", "p2"]);
  });

  it("leaves Spotify accounts alone", async () => {
    await usePinsStore.getState().attach("spotify:u");
    await flush();
    usePinsStore.getState().togglePin(pin("a"));
    await usePinsStore.getState().syncApple();
    await flush();
    expect(appleSetPin).not.toHaveBeenCalled();
    expect(ids()).toEqual(["a"]);
  });
});
