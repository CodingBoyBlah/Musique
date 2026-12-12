import { beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key), clear: () => storage.clear(),
  } });
});

// the backend's table, as a map of owner -> pins in order
const table = new Map<string, PinnedItem[]>();
let gate: Promise<void> | null = null;
vi.mock("../api/pins", () => ({
  listPins: vi.fn(async (owner: string) => {
    const rows = [...(table.get(owner) ?? [])];
    if (gate) await gate;
    return rows;
  }),
  addPin: vi.fn(async (owner: string, pin: PinnedItem) => {
    const rows = table.get(owner) ?? [];
    if (!rows.some((p) => p.id === pin.id)) table.set(owner, [...rows, pin]);
  }),
  removePinRow: vi.fn(async (owner: string, id: string) => {
    table.set(owner, (table.get(owner) ?? []).filter((p) => p.id !== id));
  }),
}));

import { usePinsStore, startPinsSync, resetPinsSyncForTests, type PinnedItem } from "./pins.store";
import { useAuthStore } from "./auth.store";
import { addPin } from "../api/pins";

const pin = (id: string, type: PinnedItem["type"] = "playlist"): PinnedItem =>
  ({ id, name: `name ${id}`, image_url: null, type });
const ids = () => usePinsStore.getState().pins.map((p) => p.id);
const flush = () => new Promise((r) => setTimeout(r, 0));
const signIn = (userId: string, provider: "spotify" | "apple" = "spotify") =>
  useAuthStore.setState({ loggedIn: true, userId, provider, phase: "idle" });

let stop: () => void = () => {};
beforeEach(() => {
  stop();
  vi.clearAllMocks();
  localStorage.clear();
  table.clear();
  gate = null;
  resetPinsSyncForTests();
  useAuthStore.setState({ loggedIn: false, userId: null, provider: "spotify", phase: "idle" });
  usePinsStore.setState({ pins: [], owner: null });
});

it("keeps local pins when the stored list comes back empty, and stores them", async () => {
  usePinsStore.setState({ pins: [pin("p1"), pin("a1", "album")], owner: null });
  await usePinsStore.getState().attach("spotify:u");
  expect(ids()).toEqual(["p1", "a1"]);
  expect(usePinsStore.getState().owner).toBe("spotify:u");
  expect(table.get("spotify:u")?.map((p) => p.id)).toEqual(["p1", "a1"]);
});

it("brings pins back after an account flow empties the store", async () => {
  table.set("spotify:u", [pin("p1"), pin("p2")]);
  usePinsStore.getState().clear();
  localStorage.removeItem("spotify-pins");
  await usePinsStore.getState().attach("spotify:u");
  expect(ids()).toEqual(["p1", "p2"]);
});

it("writes each pin and unpin through as its own row", async () => {
  await usePinsStore.getState().attach("spotify:u");
  usePinsStore.getState().togglePin(pin("p1"));
  usePinsStore.getState().togglePin(pin("p2"));
  usePinsStore.getState().togglePin(pin("p1"));
  usePinsStore.getState().togglePin(pin("p1"));
  await flush(); await flush();
  expect(ids()).toEqual(["p2", "p1"]);
  expect(table.get("spotify:u")?.map((p) => p.id).sort()).toEqual(["p1", "p2"]);
});

it("does not bring back a pin unpinned while the stored list was loading", async () => {
  table.set("spotify:u", [pin("p1"), pin("p2")]);
  usePinsStore.setState({ pins: [pin("p1"), pin("p2")], owner: "spotify:u" });
  let open!: () => void;
  gate = new Promise((r) => { open = r; });
  const loading = usePinsStore.getState().attach("spotify:u");
  await flush();
  usePinsStore.getState().removePin("p1");
  open();
  await loading;
  await flush();
  expect(ids()).toEqual(["p2"]);
  expect(table.get("spotify:u")?.map((p) => p.id)).toEqual(["p2"]);
});

it("an unpin made before any account was known is applied once one is", async () => {
  table.set("spotify:u", [pin("p1"), pin("p2")]);
  usePinsStore.setState({ pins: [pin("p1"), pin("p2")], owner: null });
  usePinsStore.getState().removePin("p1");
  await usePinsStore.getState().attach("spotify:u");
  expect(ids()).toEqual(["p2"]);
  expect(table.get("spotify:u")?.map((p) => p.id)).toEqual(["p2"]);
});

it("never merges another account's pins", async () => {
  table.set("apple:v", [pin("a9", "album")]);
  usePinsStore.setState({ pins: [pin("p1")], owner: "spotify:u" });
  await usePinsStore.getState().attach("apple:v");
  expect(ids()).toEqual(["a9"]);
  expect(addPin).not.toHaveBeenCalled();
  expect(table.get("spotify:u")).toBeUndefined();
});

it("follows the shown account across sign-in and provider switches", async () => {
  table.set("spotify:u", [pin("p1")]);
  table.set("apple:v", [pin("a1", "album")]);
  stop = startPinsSync();
  expect(ids()).toEqual([]);

  signIn("u");
  await flush(); await flush();
  expect(ids()).toEqual(["p1"]);

  // a switch: the store is emptied while the switch is under way, then the other service shows
  useAuthStore.setState({ phase: "login" });
  usePinsStore.getState().clear();
  signIn("v", "apple");
  await flush(); await flush();
  expect(ids()).toEqual(["a1"]);

  useAuthStore.setState({ phase: "login" });
  usePinsStore.getState().clear();
  signIn("u");
  await flush(); await flush();
  expect(ids()).toEqual(["p1"]);
});
