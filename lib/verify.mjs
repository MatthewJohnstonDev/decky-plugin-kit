import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readZip } from "./zip.mjs";
import { KitError } from "./report.mjs";
import { loadPolicy } from "./project.mjs";
import { agentsProblems } from "./agents.mjs";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Paths (relative to the plugin folder) that must never ship.
const FORBIDDEN = [
  [/(^|\/)__pycache__\//, "Python bytecode cache"],
  [/\.py[co]$/, "compiled Python file"],
  [/(^|\/)node_modules\//, "node_modules"],
  [/(^|\/)\.git\//, "git metadata"],
  [/(^|\/)\.env(\.[^/]*)?$/, "environment file (may hold secrets)"],
  [/(^|\/)\.npmrc$/, ".npmrc (may hold tokens)"],
  [/\.(pem|key|p12|pfx)$/, "private key or certificate"],
  [/(^|\/)id_(rsa|ecdsa|ed25519)$/, "SSH private key"],
  [/\.zip$/, "nested ZIP (old build?)"],
  [/(^|\/)test[-_]builds?\//, "test build output"],
  [/\.(db|sqlite3?)(-wal|-shm)?$/, "database file (user data?)"],
];
// Paths that are probably mistakes but harmless at runtime.
const SUSPICIOUS = [
  [/^src\//, "TypeScript sources (only dist/ is loaded)"],
  [/^tests?\//, "tests"],
  [/\.map$/, "source map"],
  [/(^|\/)(\.DS_Store|Thumbs\.db)$/, "OS metadata file"],
  [/^settings\.json$/, "settings.json (user data?)"],
];

const PY_CHECK = String.raw`
import ast, json, sys
req = json.load(sys.stdin)
feature = tuple(req["feature"])
local = set(req["local"])
known = set(sys.stdlib_module_names) | {"decky", "decky_plugin", "__future__"}
out = []
def add(level, code, rel, line, message):
    out.append({"level": level, "code": code, "message": f"{rel}:{line}: {message}" if line else f"{rel}: {message}"})
for rel, src in req["files"].items():
    try:
        tree = ast.parse(src, filename=rel, feature_version=feature)
    except SyntaxError as e:
        add("error", "PY_SYNTAX", rel, e.lineno, f"{e.msg} (checked against Python {feature[0]}.{feature[1]})")
        continue
    if rel == "main.py" and not any(isinstance(n, ast.ClassDef) and n.name == "Plugin" for n in tree.body):
        add("error", "PY_NO_PLUGIN_CLASS", rel, 0, "no top-level 'class Plugin' — Decky will not load the backend")
    guarded = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            for stmt in node.body:
                guarded.update(id(n) for n in ast.walk(stmt))
    for node in ast.walk(tree):
        if id(node) in guarded:
            continue
        if isinstance(node, ast.Import):
            names = [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names = [node.module.split(".")[0]]
        else:
            continue
        for name in names:
            if name not in known and name not in local:
                add("error", "PY_IMPORT", rel, node.lineno,
                    f"imports '{name}', which is neither standard library nor shipped in py_modules/. "
                    "Vendor it into py_modules/ or guard the import with try/except.")
print(json.dumps(out))
`;

/**
 * Parse Python sources with the policy's minimum grammar, check main.py
 * defines Plugin, and flag imports that will not resolve on a Deck.
 * @param {Record<string, string>} files plugin-relative path -> source
 */
export function checkPython(files, featureVersion) {
  const local = new Set();
  for (const rel of Object.keys(files)) {
    const parts = rel.split("/");
    if (parts.length === 1) local.add(parts[0].replace(/\.py$/, ""));
    if (parts[0] === "py_modules" && parts.length >= 2) {
      local.add("py_modules");
      local.add(parts[1].replace(/\.py$/, ""));
    } else if (parts.length > 1) local.add(parts[0]);
  }
  const feature = featureVersion.split(".").map(Number);
  const result = spawnSync("python3", ["-I", "-c", PY_CHECK], {
    input: JSON.stringify({ files, feature, local: [...local] }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new KitError(`Cannot run python3: ${result.error.message}`);
  if (result.status !== 0) throw new KitError(`Python check crashed:\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

/** Python files the plugin ships, read from the working tree. */
export function readSourcePython(root) {
  const files = {};
  const add = (abs) => (files[path.relative(root, abs).split(path.sep).join("/")] = fs.readFileSync(abs, "utf8"));
  if (fs.existsSync(path.join(root, "main.py"))) add(path.join(root, "main.py"));
  const mods = path.join(root, "py_modules");
  if (fs.existsSync(mods)) {
    for (const e of fs.readdirSync(mods, { withFileTypes: true, recursive: true })) {
      if (e.isFile() && e.name.endsWith(".py") && !e.parentPath.includes("__pycache__")) add(path.join(e.parentPath, e.name));
    }
  }
  return files;
}

function checkPluginJson(manifest, policy, add) {
  if (typeof manifest.name !== "string" || !manifest.name.trim()) add("error", "MANIFEST_NAME", 'plugin.json "name" must be a non-empty string');
  if (typeof manifest.author !== "string" || !manifest.author.trim()) add("error", "MANIFEST_AUTHOR", 'plugin.json "author" must be a non-empty string');
  if (!Array.isArray(manifest.flags) || manifest.flags.some((f) => typeof f !== "string")) {
    add("error", "MANIFEST_FLAGS", 'plugin.json "flags" must be an array of strings');
  } else {
    for (const flag of manifest.flags) {
      if (!policy.knownFlags.includes(flag)) add("warn", "MANIFEST_FLAG_UNKNOWN", `plugin.json flag "${flag}" is not one Decky recognises (${policy.knownFlags.join(", ")})`);
    }
  }
  if (!Number.isInteger(manifest.api_version)) add("error", "MANIFEST_API_VERSION", 'plugin.json "api_version" must be an integer (1 for the decky Python module)');
  if (manifest.publish !== undefined) {
    const p = manifest.publish;
    if (!Array.isArray(p.tags) || typeof p.description !== "string" || typeof p.image !== "string") {
      add("error", "MANIFEST_PUBLISH", 'plugin.json "publish" needs "tags" (array), "description" and "image" (strings)');
    }
  }
}

function checkBundle(js, manifest, names, slug, add) {
  if (!/export\s*\{[^}]*\bas default\b[^}]*\}|export\s+default\b/.test(js)) {
    add("error", "BUNDLE_NO_DEFAULT_EXPORT", "dist/index.js has no default export — Decky cannot load the frontend");
  }
  const embedded = js.match(/const manifest = (\{[^\n]*?\});/);
  if (!embedded) {
    add("warn", "BUNDLE_NO_MANIFEST", "dist/index.js does not embed the manifest; was it built with @decky/rollup?");
  } else {
    let bundledName;
    try {
      bundledName = JSON.parse(embedded[1]).name;
    } catch {}
    if (bundledName !== undefined && bundledName !== manifest.name) {
      add("error", "BUNDLE_STALE_MANIFEST", `dist/index.js was built for "${bundledName}" but plugin.json says "${manifest.name}". Rebuild.`);
    }
  }
  for (const [, spec] of js.matchAll(/^import\s(?:.*?\sfrom\s)?\s*["']([^"']+)["'];?\s*$/gm)) {
    const local = spec.match(/^http:\/\/(?:127\.0\.0\.1|localhost):1337\/plugins\/([^/]+)\/(.+)$/);
    if (!local) {
      add("error", "BUNDLE_IMPORT", `dist/index.js imports "${spec}", which Decky cannot resolve at runtime. Bundle it, or mark it as a local plugin asset.`);
      continue;
    }
    if (decodeURIComponent(local[1]) !== manifest.name) {
      add("error", "BUNDLE_ASSET_NAME", `dist/index.js loads an asset from plugin "${decodeURIComponent(local[1])}", but this plugin is "${manifest.name}"`);
    }
    if (!names.has(`${slug}/${local[2]}`) && !names.has(`${slug}/dist/${local[2]}`)) {
      add("error", "BUNDLE_ASSET_MISSING", `dist/index.js loads "${local[2]}", which is not in the ZIP`);
    }
  }
}

/**
 * Check a built plugin ZIP. When project is given, also check the ZIP matches
 * the working tree (catches stale builds) and its version matches the tag.
 */
export function verifyZip(zipPath, project, { tag } = {}) {
  const findings = [];
  const add = (level, code, message) => findings.push({ level, code, message });
  let entries;
  try {
    entries = readZip(fs.readFileSync(zipPath));
  } catch (error) {
    add("error", "ZIP_UNREADABLE", `${zipPath}: ${error.message}`);
    return findings;
  }
  const slug = project?.slug ?? entries[0]?.name.split("/")[0];
  const prefix = `${slug}/`;
  const names = new Set(entries.map((e) => e.name));
  const file = (rel) => entries.find((e) => e.name === prefix + rel && !e.isDir);

  for (const { name } of entries) {
    if (name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
      add("error", "ZIP_UNSAFE_PATH", `unsafe path in ZIP: "${name}"`);
    } else if (!name.startsWith(prefix)) {
      add("error", "ZIP_ROOT", `"${name}" is outside the "${prefix}" folder; Decky installs the ZIP's top folder as the plugin`);
    }
  }
  for (const { name, isDir } of entries) {
    if (isDir || !name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    const bad = FORBIDDEN.find(([re]) => re.test(rel));
    if (bad) add("error", "ZIP_FORBIDDEN", `${rel} must not ship: ${bad[1]}`);
    const odd = !bad && SUSPICIOUS.find(([re]) => re.test(rel));
    if (odd) add("warn", "ZIP_SUSPICIOUS", `${rel} probably should not ship: ${odd[1]}`);
  }
  for (const rel of ["plugin.json", "package.json", "main.py", "dist/index.js"]) {
    const entry = file(rel);
    if (!entry) add("error", "ZIP_MISSING", `ZIP is missing ${prefix}${rel}`);
    else if (entry.data.length === 0) add("error", "ZIP_EMPTY", `${prefix}${rel} is empty`);
  }
  if (!file("LICENSE") && !file("LICENSE.md")) add("warn", "ZIP_NO_LICENSE", "ZIP has no LICENSE; the Decky store requires one");

  const policy = project?.policy ?? loadPolicy();
  let manifest;
  try {
    manifest = file("plugin.json") && JSON.parse(file("plugin.json").data.toString("utf8"));
  } catch (error) {
    add("error", "MANIFEST_JSON", `plugin.json is not valid JSON: ${error.message}`);
  }
  if (manifest) checkPluginJson(manifest, policy, add);

  let pkg;
  try {
    pkg = file("package.json") && JSON.parse(file("package.json").data.toString("utf8"));
  } catch (error) {
    add("error", "PACKAGE_JSON", `package.json is not valid JSON: ${error.message}`);
  }
  if (pkg) {
    if (!SEMVER.test(pkg.version ?? "")) add("error", "VERSION_FORMAT", `package.json version "${pkg.version}" is not semver`);
    if (pkg.name !== slug) add("warn", "PACKAGE_NAME", `package.json name "${pkg.name}" differs from the ZIP folder "${slug}"`);
    if (tag && tag !== `v${pkg.version}`) add("error", "TAG_MISMATCH", `tag ${tag} does not match package.json version v${pkg.version}`);
  }

  if (project) {
    for (const rel of ["plugin.json", "package.json"]) {
      const disk = path.join(project.root, rel);
      if (file(rel) && fs.existsSync(disk) && !file(rel).data.equals(fs.readFileSync(disk))) {
        add("error", "ZIP_STALE", `${rel} in the ZIP differs from the working tree. Re-run "npm run package".`);
      }
    }
  }

  const bundle = file("dist/index.js");
  if (bundle && manifest) checkBundle(bundle.data.toString("utf8"), manifest, names, slug, add);

  const py = {};
  for (const e of entries) {
    const rel = e.name.slice(prefix.length);
    if (!e.isDir && e.name.startsWith(prefix) && rel.endsWith(".py")) py[rel] = e.data.toString("utf8");
  }
  if (Object.keys(py).length) findings.push(...checkPython(py, policy.python));

  const mb = fs.statSync(zipPath).size / 1024 / 1024;
  if (mb > policy.maxZipMB) add("warn", "ZIP_SIZE", `ZIP is ${mb.toFixed(1)} MB (policy limit ${policy.maxZipMB} MB)`);
  return findings;
}

function satisfies(version, range) {
  const v = version.split(/[.+-]/).map(Number);
  const r = range.replace(/^[\^~]/, "").split(".");
  if (range.endsWith(".x") || range.endsWith(".*")) {
    return r.slice(0, -1).every((part, i) => Number(part) === v[i]);
  }
  const [maj, min, pat] = r.map(Number);
  const cmp = v[0] - maj || v[1] - min || v[2] - pat;
  if (range.startsWith("^")) return v[0] === maj && cmp >= 0;
  if (range.startsWith("~")) return v[0] === maj && v[1] === min && cmp >= 0;
  return cmp === 0;
}

function installedVersion(root, name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "node_modules", name, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/**
 * Drift from the shared policy. Warnings by default; errors with strict.
 */
export function verifyProject(project, { strict = project.strict } = {}) {
  const level = strict ? "error" : "warn";
  const findings = [];
  const add = (code, message) => findings.push({ level, code, message });
  const { root, policy } = project;

  if (!fs.existsSync(path.join(root, "LICENSE")) && !fs.existsSync(path.join(root, "LICENSE.md"))) {
    findings.push({ level: "error", code: "NO_LICENSE", message: "no LICENSE file" });
  }
  let manifest = {};
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
  } catch {}
  if (manifest.author !== undefined && manifest.author !== policy.author) {
    add("POLICY_AUTHOR", `plugin.json author is "${manifest.author}"; policy expects "${policy.author}"`);
  }
  if (manifest.name !== undefined && manifest.publish === undefined) {
    add("POLICY_PUBLISH", 'plugin.json has no "publish" block (tags, description, image) for the Decky store');
  }
  for (const [name, range] of Object.entries(policy.dependencies)) {
    const version = installedVersion(root, name);
    if (version && !satisfies(version, range)) {
      add("POLICY_DEPENDENCY", `${name} ${version} is installed; Decky Loader ${policy.deckyLoader} uses ${range}`);
    }
  }
  const missing = policy.requiredScripts.filter((s) => typeof project.pkg.scripts?.[s] !== "string");
  if (missing.length) add("POLICY_SCRIPTS", `package.json is missing the standard script(s): ${missing.join(", ")}`);

  const npmrc = path.join(root, ".npmrc");
  const workflows = path.join(root, ".github/workflows");
  const legacy =
    (fs.existsSync(npmrc) && /legacy-peer-deps\s*=\s*true/.test(fs.readFileSync(npmrc, "utf8"))) ||
    (fs.existsSync(workflows) && fs.readdirSync(workflows).some((f) => fs.readFileSync(path.join(workflows, f), "utf8").includes("--legacy-peer-deps")));
  if (legacy) add("POLICY_LEGACY_PEER_DEPS", "installs need --legacy-peer-deps; peer dependency versions conflict");

  try {
    const ts = JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8"));
    if (ts.compilerOptions?.strict !== true) add("POLICY_TS_STRICT", 'tsconfig.json does not enable "strict"');
  } catch {}

  const gitignore = fs.existsSync(path.join(root, ".gitignore")) ? fs.readFileSync(path.join(root, ".gitignore"), "utf8") : "";
  const lines = gitignore.split(/\r?\n/).map((l) => l.trim().replace(/^\/|\/$/g, ""));
  const unignored = policy.gitignore.filter((p) => !lines.includes(p));
  if (unignored.length) add("POLICY_GITIGNORE", `.gitignore does not list: ${unignored.join(", ")}`);
  for (const problem of agentsProblems(project)) add("POLICY_AGENTS", problem);
  return findings;
}
