/* The lyric column's camera: when it moves.

   On a dense track - a lead line, backing vocals and a duet partner sung over
   each other - several lines are active at once and they start and stop out
   of step. Following them (the newest, or the box around all of them) moved
   the target every time a voice came or went, and the column twitched up and
   down through the verse. The camera now follows one anchor that only moves
   forward: the lead voice of the newest line (hooks/useLyricFollow). These
   are the two timing rules on top of that:

   - LEAD_MS: it sets off this long before a line starts, so with the spring's
     glide the line arrives on the reading line as it is sung, not after.
   - a tiny dead zone and a short minimum gap: sub-pixel corrections are
     ignored, and a burst of very fast lines is taken as one move to wherever
     the singing has got to. */

export const LEAD_MS = 180;
export const DEAD_ZONE_PX = 4;
export const MIN_MOVE_GAP_MS = 120;

export type CameraStep =
  | { kind: "stay" }
  | { kind: "move" }
  | { kind: "wait"; ms: number };

/** What to do with a new target, given where the column is headed and when it
 * was last moved. */
export function planMove(
  target: number,
  heading: number,
  now: number,
  lastMoveAt: number,
  deadZone = DEAD_ZONE_PX,
  minGap = MIN_MOVE_GAP_MS,
): CameraStep {
  if (Math.abs(target - heading) <= deadZone) return { kind: "stay" };
  const since = now - lastMoveAt;
  if (since < minGap) return { kind: "wait", ms: minGap - since };
  return { kind: "move" };
}
