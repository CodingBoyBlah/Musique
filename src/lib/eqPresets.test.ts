import { describe, expect, it } from "vitest";
import { EQ_PRESETS, bandLabel, matchPreset } from "./eqPresets";

describe("eq presets", () => {
  it("every preset has ten bands within ±12 dB", () => {
    for (const p of EQ_PRESETS) {
      expect(p.gains).toHaveLength(10);
      for (const g of p.gains) expect(Math.abs(g)).toBeLessThanOrEqual(12);
    }
  });

  it("recognises a preset, and hand-set gains as none", () => {
    expect(matchPreset([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBe("flat");
    expect(matchPreset([6, 5, 4, 2, 0, 0, 0, 0, 0, 0])).toBe("bass");
    // what the backend hands back after rounding to thousandths of a dB
    expect(matchPreset([6.0001, 5, 4, 2, 0, 0, 0, 0, 0, 0])).toBe("bass");
    expect(matchPreset([1, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
  });

  it("labels bands short", () => {
    expect([31.25, 62.5, 125, 1000, 2000, 16000].map(bandLabel)).toEqual(["31", "63", "125", "1k", "2k", "16k"]);
  });
});
