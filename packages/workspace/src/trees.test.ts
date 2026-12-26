import { describe, expect, it } from "vitest";
import { parseTrees } from "./edits.js";

// PLT-048: names and lines are data; anything incomplete is null, never an empty repository.
describe("parseTrees", () => {
  const output = "TREE\0a b.ts\0bin.png\0\0b:a b.ts\0one\nb:a b.ts\0TREE\nTREE\0a b.ts\0\0h:a b.ts\0END\0\nEND\0";

  it("reads both revisions, also when names and contents look like the markers", () => {
    const trees = parseTrees(output)!;
    expect(trees.base.names).toEqual(["a b.ts", "bin.png"]);
    expect([...trees.base.contents]).toEqual([["a b.ts", "one\nTREE"]]);
    expect([...trees.head.contents]).toEqual([["a b.ts", "END\0"]]);
  });

  it("rejects truncated or cut output", () => {
    for (const bad of ["", output.slice(3), output.slice(0, -1), output.slice(0, 40), `${output}x`]) {
      expect(parseTrees(bad)).toBeNull();
    }
  });
});
