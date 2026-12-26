import { describe, expect, it } from "vitest";
import { parseCommitDiff, parseTrees } from "./edits.js";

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

// PLT-028: binary records are part of the diff's identity; a malformed one voids the whole diff.
describe("parseCommitDiff binaries", () => {
  const output = (record: string) => `BEGIN\0:000000 100644 0000000 1111111 A\0a.png\0${record}PATCH\0diff\n\0END`;

  it("attaches them to their entry and rejects anything else", () => {
    expect(parseCommitDiff(output(`BINARY\0a.png\0${"a".repeat(64)}\x007\0`))!.entries[0]!.binary).toEqual({ sha256: "a".repeat(64), size: 7 });
    expect(parseCommitDiff(output("BINARY\0a.png\0-\x000\0"))!.entries[0]!.binary).toEqual({ sha256: null, size: 0 });
    for (const bad of ["BINARY\0b.png\0-\x000\0", "BINARY\0a.png\0zz\x000\0", "BINARY\0a.png\0-\0x\0"]) {
      expect(parseCommitDiff(output(bad))).toBeNull();
    }
  });
});
