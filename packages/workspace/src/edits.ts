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

/**
 * PLT-015. `sh -c COMMIT_DIFF_SCRIPT sh <base> <head>` over the objects copied right after the clone:
 * no working tree, no config and no attribute of the repository takes part.
 * PLT-028: binary files (and images by name) are never printed; they are listed with the SHA-256 and size
 * of their head blob, so the verifier can match them against accepted assets.
 */
export const COMMIT_DIFF_SCRIPT = [
  "set -euo pipefail",
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1",
  "git init -q --bare --template= /tmp/repo",
  "export GIT_DIR=/tmp/repo GIT_ALTERNATE_OBJECT_DIRECTORIES=/base/objects",
  "printf '*.[pP][nN][gG] binary\\n*.[jJ][pP][gG] binary\\n*.[jJ][pP][eE][gG] binary\\n*.[wW][eE][bB][pP] binary\\n' > /tmp/attributes",
  'g() { git --no-pager -c core.attributesFile=/tmp/attributes -c core.quotePath=false "$@"; }',
  "printf 'BEGIN\\0'",
  'g diff-tree -r --raw -z --no-renames "$1" "$2"',
  'g diff --no-renames --numstat -z "$1" "$2" > /tmp/numstat',
  // A binary file has "-<TAB>-<TAB>" instead of its line counts.
  `xargs -0 -r sh -c 'head=$1; shift; for record; do case $record in -*) path=\${record#-?-?}; ` +
    `if oid=$(git rev-parse -q --verify "$head:$path"); then sum=$(git cat-file blob "$oid" | sha256sum); ` +
    `printf "BINARY\\0%s\\0%s\\0%s\\0" "$path" "\${sum%% *}" "$(git cat-file -s "$oid")"; ` +
    `else printf "BINARY\\0%s\\0-\\0%s\\0" "$path" 0; fi;; esac; done' sh "$2" < /tmp/numstat`,
  "printf 'PATCH\\0'",
  'g diff --no-renames --no-ext-diff --no-textconv "$1" "$2"',
  "printf '\\0END'"
].join("\n");

export interface DiffEntry {
  path: string; status: string; oldMode: string; newMode: string;
  /** Only for binary files; `sha256` is null when the head no longer has the file. */
  binary?: { sha256: string | null; size: number };
}

/**
 * `BEGIN NUL (:modes shas status NUL path NUL)* (BINARY NUL path NUL sha256 NUL size NUL)* PATCH NUL patch NUL END`;
 * null for anything else (e.g. truncated).
 */
export function parseCommitDiff(stdout: string): { entries: DiffEntry[]; patch: string } | null {
  if (!stdout.startsWith("BEGIN\0") || !stdout.endsWith("\0END")) return null;
  const fields = stdout.slice(6, -4).split("\0");
  const entries: DiffEntry[] = [];
  let i = 0;
  for (; fields[i]?.startsWith(":"); i += 2) {
    const match = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])/.exec(fields[i]!);
    if (!match || !fields[i + 1]) return null;
    entries.push({ path: fields[i + 1]!, status: match[3]!, oldMode: match[1]!, newMode: match[2]! });
  }
  for (; fields[i] === "BINARY"; i += 4) {
    const entry = entries.find((item) => item.path === fields[i + 1]);
    const [sha256, size] = [fields[i + 2] ?? "", fields[i + 3] ?? ""];
    if (!entry || !/^([0-9a-f]{64}|-)$/.test(sha256) || !/^\d+$/.test(size)) return null;
    entry.binary = { sha256: sha256 === "-" ? null : sha256, size: Number(size) };
  }
  return fields[i] === "PATCH" ? { entries, patch: fields.slice(i + 1).join("\0") } : null;
}

export const MAX_TREE_OUTPUT_CHARS = 48 * 1024 * 1024;

/** Lockfiles, vendored and built files are neither reuse candidates nor references. */
const TREE_PATHS = [
  "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.py", "*.php", "*.vue", "*.svelte", "*.json", "*.yaml", "*.yml",
  "*.toml", "*.html", "*.css", "*.scss", "*.sh", "*.xml", "*Dockerfile", "*Procfile"
].map((pattern) => `'${pattern}'`).concat([
  "package-lock.json", "npm-shrinkwrap.json", "composer.lock", "*.min.js", "*.min.css", "node_modules/**", "vendor/**", "dist/**", "build/**"
].map((pattern) => `':(exclude,glob)**/${pattern}'`)).join(" ");

/**
 * PLT-048. `sh -c TREE_SCRIPT sh <base> <head>` over the objects copied right after the clone. For each
 * revision: every file name, then every line of the text files among TREE_PATHS.
 */
export const TREE_SCRIPT = [
  "set -euo pipefail",
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1",
  "git init -q --bare --template= /tmp/repo",
  "export GIT_DIR=/tmp/repo GIT_ALTERNATE_OBJECT_DIRECTORIES=/base/objects",
  'g() { git --no-pager -c core.attributesFile=/dev/null -c core.quotePath=false "$@"; }',
  // Short names: git prefixes every line with the revision it was given.
  'g update-ref refs/tags/b "$(g rev-parse "$1^{tree}")"',
  'g update-ref refs/tags/h "$(g rev-parse "$2^{tree}")"',
  "for rev in b h; do",
  "  printf 'TREE\\0'",
  '  g ls-tree -r -z --name-only "$rev"',
  "  printf '\\0'",
  // git grep exits 1 when no file matches.
  `  g grep -I -z --no-color -e "" "$rev" -- ${TREE_PATHS} || [ $? -eq 1 ]`,
  "done",
  "printf 'END\\0'"
].join("\n");

export interface RepositoryTree { names: string[]; contents: Map<string, string> }

/** `(TREE NUL (name NUL)* NUL (b|h:path NUL text LF)*){2} END NUL`; null for anything else (e.g. truncated). */
export function parseTrees(stdout: string): { base: RepositoryTree; head: RepositoryTree } | null {
  let at = 0;
  const until = (mark: string): string | null => {
    const end = stdout.indexOf(mark, at);
    if (end < 0) return null;
    const field = stdout.slice(at, end);
    at = end + 1;
    return field;
  };
  const trees: RepositoryTree[] = [];
  while (trees.length < 2) {
    if (until("\0") !== "TREE") return null;
    const tree: RepositoryTree = { names: [], contents: new Map() };
    for (let name = until("\0"); name !== ""; name = until("\0")) {
      if (name === null) return null;
      tree.names.push(name);
    }
    const lines = new Map<string, string[]>();
    while (!stdout.startsWith("TREE\0", at) && !stdout.startsWith("END\0", at)) {
      const file = until("\0");
      const text = until("\n");
      if (file === null || text === null) return null;
      // "b:<path>" or "h:<path>"
      const path = file.slice(2);
      let found = lines.get(path);
      if (!found) lines.set(path, found = []);
      found.push(text);
    }
    for (const [path, found] of lines) tree.contents.set(path, found.join("\n"));
    trees.push(tree);
  }
  return stdout.slice(at) === "END\0" ? { base: trees[0]!, head: trees[1]! } : null;
}
