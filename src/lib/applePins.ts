import type { PinnedItem } from "../store/pins.store";

/** A pin or unpin made in Musique that Apple may not show yet: its writes are
 *  eventually consistent, so a read right after one can still be the old list. */
export interface PendingPin {
  pinned: boolean;
  at:     number;
}

/** How long a local write outranks what Apple reads back. */
export const PENDING_TTL_MS = 60_000;

/**
 * The pin list after reading Apple's.
 *
 * Apple is the source of truth for every pin it holds, in its order: a pin made
 * or dropped in Apple Music shows here. A pin Apple does not list goes only if
 * it is in `appleKnown` (Apple had it, so it was unpinned there) and no fresh
 * local pin of it is in flight. Everything else stays: pins Apple never had
 * (its list was full, a write failed, the set was lost with localStorage) are
 * never taken away by a read.
 */
export function mergeApplePins(
  local:     PinnedItem[],
  remote:    PinnedItem[],
  appleKnown: ReadonlySet<string>,
  pending:   ReadonlyMap<string, PendingPin>,
  now:       number,
): PinnedItem[] {
  const fresh = (id: string) => {
    const p = pending.get(id);
    return p && now - p.at < PENDING_TTL_MS ? p : undefined;
  };
  const localById = new Map(local.map((p) => [p.id, p]));
  const out: PinnedItem[] = [];
  const seen = new Set<string>();

  for (const r of remote) {
    if (seen.has(r.id) || fresh(r.id)?.pinned === false) continue;
    const had = localById.get(r.id);
    out.push({
      ...r,
      name:      r.name || had?.name || "",
      image_url: r.image_url ?? had?.image_url ?? null,
    });
    seen.add(r.id);
  }
  for (const l of local) {
    if (seen.has(l.id)) continue;
    if (!appleKnown.has(l.id) || fresh(l.id)?.pinned === true) {
      out.push(l);
      seen.add(l.id);
    }
  }
  return out;
}

/** Whether two pin lists show the same thing, so an unchanged read writes nothing. */
export function samePins(a: PinnedItem[], b: PinnedItem[]): boolean {
  return a.length === b.length && a.every((p, i) =>
    p.id === b[i].id && p.name === b[i].name && p.image_url === b[i].image_url && p.type === b[i].type);
}
