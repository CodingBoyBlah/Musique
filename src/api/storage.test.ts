import { expect, it } from "vitest";
import { fmtBytes } from "./storage";

it("formats sizes the way a settings page shows them", () => {
  expect(fmtBytes(0)).toBe("0 B");
  expect(fmtBytes(12 * 1024)).toBe("12 KB");
  expect(fmtBytes(136 * 1024 * 1024)).toBe("136 MB");
  expect(fmtBytes(1.44 * 1024 ** 3)).toBe("1.4 GB");
});
