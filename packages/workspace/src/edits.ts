/** Fixed programs that run inside the helper containers. Plan data reaches them only through stdin. */

export const MAX_DIFF_BYTES = 1_000_000;

/**
 * `node -e APPLY_SCRIPT <root>` with `{edits}` on stdin. Checks every edit before writing any:
 * no symlink in any segment, no case collision with the repository, create/replace/delete match what exists.
 * On refusal prints a reason code and exits 3.
 */
export const APPLY_SCRIPT = `
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
const fail = (reason) => { process.stdout.write(reason); process.exit(3); };
process.on("uncaughtException", () => fail("io_error"));
const stat = (target) => {
  try { return fs.lstatSync(target); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
};
const planned = JSON.parse(fs.readFileSync(0, "utf8")).edits.map((edit) => {
  let target = root;
  let found = stat(root);
  for (const part of edit.path.split("/")) {
    if (found && !found.isDirectory()) fail("not_a_directory");
    const lower = part.toLowerCase();
    if (found && fs.readdirSync(target).some((name) => name !== part && name.toLowerCase() === lower)) fail("case_collision");
    target += "/" + part;
    found = found && stat(target);
    if (found && found.isSymbolicLink()) fail("symlink");
  }
  if (edit.op === "create" ? found : !(found && found.isFile())) fail(edit.op === "create" ? "already_exists" : "not_a_file");
  return { edit, target, mode: found ? found.mode & 0o777 : 0o644 };
});
for (const { edit, target, mode } of planned) {
  // Unlink first: a hard link must not carry the new content to another path.
  if (edit.op !== "create") fs.unlinkSync(target);
  if (edit.op !== "delete") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, edit.content, { flag: "wx", mode });
    fs.chmodSync(target, mode);
  }
}
`;

/**
 * `sh -c DIFF_SCRIPT sh <baseSha>` with the NUL-separated created paths on stdin, over the workspace
 * volume (read-only) and the base volume: the objects copied right after the clone, before any repository
 * code, and never mounted in the task container. Install scripts own /workspace/.git, so nothing in it is
 * used: fresh git dir, no system or global config, attributes and ignore rules of the base commit.
 */
export const DIFF_SCRIPT = [
  "set -euo pipefail",
  "cat > /tmp/creates",
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1",
  "git init -q --template= /tmp/repo",
  "export GIT_DIR=/tmp/repo/.git GIT_WORK_TREE=/workspace GIT_ALTERNATE_OBJECT_DIRECTORIES=/base/objects",
  'export GIT_ATTR_SOURCE="$1"',
  'g() { git --no-pager -c core.attributesFile=/dev/null -c core.excludesFile=/dev/null -c core.quotePath=false "$@"; }',
  'g read-tree "$1"',
  // Git would run inside a submodule directory, under a config the repository code can write.
  "if g ls-files -s | grep '^160000' >/dev/null; then echo 'submodules are not supported' >&2; exit 1; fi",
  // Only the .gitignore files of the base commit, away from the modified tree.
  "mkdir /tmp/rules",
  "g ls-files -z -- ':(glob)**/.gitignore' | g checkout-index -z --stdin --prefix=/tmp/rules/",
  "g update-index --add -z --stdin < /tmp/creates",
  "g add -u",
  'g diff --cached --no-renames --name-status -z "$1"',
  "printf '\\0'",
  // Every other untracked entry (no exclude rules at all), then the created paths, judged by the base rules.
  "g ls-files --others --directory --no-empty-directory -z > /tmp/others",
  // A rule ending in "/" only matches what exists as a directory.
  "(cd /tmp/rules && { grep -z '/$' /tmp/others || true; } | xargs -0 -r mkdir -p --)",
  "cat /tmp/creates >> /tmp/others",
  // check-ignore exits 1 when nothing is ignored.
  "g -C /tmp/rules --work-tree=/tmp/rules check-ignore --no-index -v -n -z --stdin < /tmp/others || [ $? -eq 1 ]",
  "printf 'END\\0'",
  'g diff --cached --no-renames --no-ext-diff --no-textconv --text "$1"'
].join("\n");

/**
 * `(status NUL path NUL)* NUL (source NUL line NUL pattern NUL path NUL)* END NUL diff`.
 * `unignored` are the checked paths that no base rule ignores. Anything else (e.g. truncated output)
 * yields no changes and fails the comparison.
 */
export function parseDiffOutput(stdout: string): { changed: string[]; unignored: string[]; diff: string } {
  const fields = stdout.split("\0");
  const changed: string[] = [];
  const unignored: string[] = [];
  let i = 0;
  for (; /^[A-Z]$/.test(fields[i] ?? "") && fields[i + 1]; i += 2) changed.push(`${fields[i]} ${fields[i + 1]}`);
  if (fields[i++] !== "") return { changed: [], unignored: [], diff: "" };
  for (; i + 3 < fields.length && fields[i] !== "END"; i += 4) {
    if (fields[i + 2] === "" || fields[i + 2]!.startsWith("!")) unignored.push(fields[i + 3]!);
  }
  return fields[i] === "END" && i + 1 < fields.length
    ? { changed, unignored, diff: fields.slice(i + 1).join("\0") }
    : { changed: [], unignored: [], diff: "" };
}
