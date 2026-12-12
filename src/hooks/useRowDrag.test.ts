import { expect, it } from "vitest";
import { moveItem } from "./useRowDrag";

it("moves an item to an insertion point counted before the move", () => {
  const l = ["a", "b", "c", "d"];
  expect(moveItem(l, 0, 2)).toEqual(["b", "a", "c", "d"]);
  expect(moveItem(l, 0, 4)).toEqual(["b", "c", "d", "a"]);
  expect(moveItem(l, 3, 0)).toEqual(["d", "a", "b", "c"]);
  expect(moveItem(l, 2, 1)).toEqual(["a", "c", "b", "d"]);
  expect(l).toEqual(["a", "b", "c", "d"]);
});
