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
 * `node -e READ_SCRIPT <root>` with `{resources, maxFiles, maxFileBytes, maxTotalBytes}` on stdin.
 * Prints `{files, omitted}`. No segment may be a symlink; git metadata and node_modules are skipped.
 */
export const READ_SCRIPT = `
const fs = require("fs");
const root = process.argv[1];
const { resources, maxFiles, maxFileBytes, maxTotalBytes } = JSON.parse(fs.readFileSync(0, "utf8"));
const files = [], omitted = [], seen = new Set();
let total = 0;
const omit = (path, reason) => { if (omitted.length < 100) omitted.push({ path, reason }); };
const stat = (path) => {
  try { return fs.lstatSync(root + "/" + path); }
  catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; }
};
const visit = (path) => {
  const found = stat(path);
  if (!found || seen.has(path)) return;
  seen.add(path);
  if (found.isSymbolicLink()) return omit(path, "symlink");
  if (found.isDirectory()) {
    for (const name of fs.readdirSync(root + "/" + path).sort()) {
      if (name !== ".git" && name !== "node_modules") visit(path + "/" + name);
    }
    return;
  }
  if (!found.isFile()) return;
  if (files.length >= maxFiles) return omit(path, "file_limit");
  if (found.size > maxFileBytes) return omit(path, "too_large");
  if (total + found.size > maxTotalBytes) return omit(path, "total_limit");
  const bytes = fs.readFileSync(root + "/" + path);
  const content = bytes.toString("utf8");
  if (bytes.includes(0) || !Buffer.from(content).equals(bytes)) return omit(path, "binary");
  total += bytes.length;
  files.push({ path, content });
};
for (const resource of resources) {
  const parts = resource.split("/");
  if (parts.includes("..") || parts.includes(".git")) continue;
  const linked = parts.slice(0, -1).some((_, i) => {
    const found = stat(parts.slice(0, i + 1).join("/"));
    return found !== null && found.isSymbolicLink();
  });
  if (linked) omit(resource, "symlink");
  else visit(resource);
}
process.stdout.write(JSON.stringify({ files, omitted }));
`;

/**
 * `sh -c DIFF_SCRIPT sh <baseSha>` over a read-only volume. Uses a fresh index and object directory in
 * /tmp, so the repository index (which install scripts could have altered) is not trusted.
 */
export const DIFF_SCRIPT = [
  "set -eu",
  "export GIT_INDEX_FILE=/tmp/index GIT_OBJECT_DIRECTORY=/tmp/objects GIT_NO_REPLACE_OBJECTS=1",
  "export GIT_ALTERNATE_OBJECT_DIRECTORIES=/workspace/.git/objects",
  "mkdir /tmp/objects",
  'g() { git --no-pager -c safe.directory=/workspace -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.quotePath=false "$@"; }',
  'g read-tree "$1"',
  "g add -A",
  'g diff --cached --no-renames --name-status -z "$1"',
  "printf '\\0'",
  'g diff --cached --no-renames --no-ext-diff --no-textconv --text "$1"'
].join("\n");

/** `status NUL path NUL ... NUL diff`. Anything else (e.g. truncated output) yields no changes and fails the comparison. */
export function parseDiffOutput(stdout: string): { changed: string[]; diff: string } {
  const fields = stdout.split("\0");
  const changed: string[] = [];
  let i = 0;
  for (; /^[A-Z]$/.test(fields[i] ?? "") && fields[i + 1]; i += 2) changed.push(`${fields[i]} ${fields[i + 1]}`);
  return fields[i] === "" && i + 1 < fields.length ? { changed, diff: fields.slice(i + 1).join("\0") } : { changed: [], diff: "" };
}
