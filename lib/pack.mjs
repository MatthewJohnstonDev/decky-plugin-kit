import fs from "node:fs";
import path from "node:path";
import { writeZip } from "./zip.mjs";
import { KitError } from "./report.mjs";

const REQUIRED = ["plugin.json", "package.json", "main.py", "dist/index.js"];
const OPTIONAL_FILES = ["README.md", "LICENSE", "LICENSE.md"];
// Folders Decky plugins conventionally ship (see the official plugin template).
const DEFAULT_DIRS = ["dist", "py_modules", "defaults", "assets", "bin"];
const SKIP = [/^__pycache__$/, /\.py[co]$/, /\.map$/, /^\.DS_Store$/, /^Thumbs\.db$/];

function walk(project, absDir, files) {
  for (const name of fs.readdirSync(absDir).sort()) {
    if (SKIP.some((re) => re.test(name))) continue;
    const abs = path.join(absDir, name);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) walk(project, abs, files);
    else if (stat.isFile()) files.set(path.relative(project.root, abs).split(path.sep).join("/"), abs);
  }
}

/** Map of path inside the plugin folder -> absolute source path. */
export function collectFiles(project) {
  const files = new Map();
  for (const rel of REQUIRED) {
    const abs = path.join(project.root, rel);
    if (!fs.existsSync(abs)) {
      throw new KitError(`Missing ${rel}.${rel.startsWith("dist/") ? ' Run "npm run build" first.' : ""}`);
    }
    files.set(rel, abs);
  }
  for (const rel of OPTIONAL_FILES) {
    const abs = path.join(project.root, rel);
    if (fs.existsSync(abs)) files.set(rel, abs);
  }
  for (const dir of DEFAULT_DIRS) {
    const abs = path.join(project.root, dir);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) walk(project, abs, files);
  }
  for (const rel of project.include) {
    const abs = path.join(project.root, rel);
    if (!fs.existsSync(abs)) throw new KitError(`package.json decky.include lists "${rel}", which does not exist.`);
    if (fs.statSync(abs).isDirectory()) walk(project, abs, files);
    else files.set(rel.split(path.sep).join("/"), abs);
  }
  for (const [from, to] of Object.entries(project.copy)) {
    const abs = path.join(project.root, from);
    if (!fs.existsSync(abs)) throw new KitError(`package.json decky.copy lists "${from}", which does not exist. Run "npm ci"?`);
    files.set(to, abs);
  }
  return files;
}

function newestFile(dir) {
  let newest = null;
  if (!fs.existsSync(dir)) return newest;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const mtime = fs.statSync(abs).mtimeMs;
    if (!newest || mtime > newest.mtime) newest = { abs, mtime };
  }
  return newest;
}

/** Refuse to package a bundle older than its sources or manifest. */
export function assertFreshBuild(project) {
  const bundle = path.join(project.root, "dist/index.js");
  if (!fs.existsSync(bundle)) return;
  const built = fs.statSync(bundle).mtimeMs;
  const candidates = [newestFile(path.join(project.root, "src"))];
  for (const rel of ["plugin.json", "package.json"]) {
    const abs = path.join(project.root, rel);
    if (fs.existsSync(abs)) candidates.push({ abs, mtime: fs.statSync(abs).mtimeMs });
  }
  const stale = candidates.filter((c) => c && c.mtime > built + 1000).sort((a, b) => b.mtime - a.mtime)[0];
  if (stale) {
    const rel = path.relative(project.root, stale.abs);
    throw new KitError(`dist/index.js is older than ${rel}. Run "npm run build" first.`);
  }
}

function nextTestZip(project, label) {
  const safe = label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const prefix = `${project.slug}-v${project.version}-`;
  let max = 0;
  if (fs.existsSync(project.testBuildsDir)) {
    for (const name of fs.readdirSync(project.testBuildsDir)) {
      const m = name.startsWith(prefix) && name.endsWith(".zip") && name.slice(prefix.length).match(/^(\d+)/);
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  const seq = String(max + 1).padStart(2, "0");
  return path.join(project.testBuildsDir, `${prefix}${seq}${safe ? `-${safe}` : ""}.zip`);
}

/**
 * Build the plugin ZIP. Release builds go to build/<slug>.zip; test builds
 * (--test) get a numbered, optionally labelled name under test-builds/.
 */
export function pack(project, { test = false, label = "", output } = {}) {
  assertFreshBuild(project);
  const files = collectFiles(project);
  const names = new Map();
  for (const [rel, abs] of files) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) names.set(`${project.slug}/${parts.slice(0, i).join("/")}/`, null);
    names.set(`${project.slug}/${rel}`, abs);
  }
  names.set(`${project.slug}/`, null);
  const entries = [...names.keys()].sort().map((name) => {
    const abs = names.get(name);
    if (!abs) return { name };
    const executable = (fs.statSync(abs).mode & 0o111) !== 0;
    return { name, data: fs.readFileSync(abs), mode: executable ? 0o100755 : 0o100644 };
  });
  const zip = writeZip(entries);
  const zipPath = output ? path.resolve(output) : test ? nextTestZip(project, label) : project.releaseZip;
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  fs.writeFileSync(`${zipPath}.tmp`, zip);
  fs.renameSync(`${zipPath}.tmp`, zipPath);
  return { zipPath, files: files.size, bytes: zip.length };
}
