/* Equalizer presets for the ten bands (31 Hz ... 16 kHz), in dB. */

export const EQ_PRESETS = [
  { id: "flat", label: "Flat", gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { id: "bass", label: "Bass boost", gains: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0] },
  { id: "bass-cut", label: "Less bass", gains: [-6, -5, -4, -2, 0, 0, 0, 0, 0, 0] },
  { id: "vocal", label: "Vocal", gains: [-2, -2, -1, 1, 3, 4, 4, 3, 1, 0] },
  { id: "treble", label: "Treble boost", gains: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6] },
  { id: "loudness", label: "Loudness", gains: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5] },
  { id: "acoustic", label: "Acoustic", gains: [3, 3, 2, 1, 1, 1, 2, 3, 2, 1] },
  { id: "electronic", label: "Electronic", gains: [4, 4, 1, 0, -2, 1, 0, 1, 4, 5] },
] as const;

export type EqPresetId = (typeof EQ_PRESETS)[number]["id"];

/** The preset these gains are, or null when they've been set by hand. */
export function matchPreset(gains: readonly number[]): EqPresetId | null {
  const hit = EQ_PRESETS.find((p) => p.gains.every((g, i) => Math.abs((gains[i] ?? 0) - g) < 0.05));
  return hit ? hit.id : null;
}

/** "31", "1k", "16k": a band's centre as a short label. */
export function bandLabel(hz: number): string {
  if (hz >= 1000) return `${+(hz / 1000).toFixed(hz % 1000 ? 1 : 0)}k`;
  return `${Math.round(hz)}`;
}
