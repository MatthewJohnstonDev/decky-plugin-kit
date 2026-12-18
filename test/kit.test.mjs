import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readZip, writeZip } from "../lib/zip.mjs";
import { loadProject } from "../lib/project.mjs";
import { pack } from "../lib/pack.mjs";
import { checkPython, verifyProject, verifyZip } from "../lib/verify.mjs";
import { assertSudoUsable, deploy, rollback } from "../lib/deploy.mjs";
import { agentsProblems, syncAgents } from "../lib/agents.mjs";

const BUNDLE = `const manifest = {"name":"Fixture Plugin"};\nconst API_VERSION = 3;\nvar index = () => {};\nexport { index as default };\n`;

function fixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-test-"));
  const files = {
    "package.json": JSON.stringify({
      name: "fixture-plugin",
      version: "1.2.3",
      license: "MIT",
      scripts: { typecheck: "true", test: "true", build: "true", package: "decky-kit package", check: "decky-kit check" },
      ...overrides.pkg,
    }),
    "plugin.json": JSON.stringify({
      name: "Fixture Plugin",
      author: "MatthewJohnstonDev",
      flags: [],
      api_version: 1,
      publish: { tags: ["x"], description: "d", image: "" },
      ...overrides.manifest,
    }),
    "main.py": "import decky\nimport json\nfrom helper import util\n\nclass Plugin:\n    async def _main(self):\n        pass\n",
    "py_modules/helper.py": "def util():\n    return 1\n",
    "py_modules/__pycache__/helper.cpython-314.pyc": "junk",
    "dist/index.js": BUNDLE,
    "dist/index.js.map": "{}",
    "src/index.tsx": "export {}",
    "docs/guide.md": "# guide",
    "LICENSE": "MIT",
    "README.md": "# readme",
    ".gitignore": "node_modules/\ndist/\nbuild/\ntest-builds/\n__pycache__/\n",
    ...overrides.files,
  };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  // Sources older than the bundle, as after a real build.
  const old = new Date(Date.now() - 60_000);
  for (const rel of ["src/index.tsx", "plugin.json", "package.json"]) fs.utimesSync(path.join(root, rel), old, old);
  return root;
}

const codes = (findings, level = "error") => findings.filter((f) => f.level === level).map((f) => f.code);

function zipOf(entries) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-zip-")), "p.zip");
  fs.writeFileSync(file, writeZip(entries.map(([name, data]) => ({ name, data: Buffer.from(data ?? "") }))));
  return file;
}

test("ZIP round-trips and is readable by Python and unzip", () => {
  const file = zipOf([["p/", null], ["p/a.txt", "hello ".repeat(100)], ["p/empty", ""], ["p/ünï.txt", "x"]]);
  const entries = readZip(fs.readFileSync(file));
  assert.deepEqual(entries.map((e) => e.name), ["p/", "p/a.txt", "p/empty", "p/ünï.txt"]);
  assert.equal(entries[1].data.toString(), "hello ".repeat(100));
  const names = execFileSync("python3", ["-I", "-c", "import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print('|'.join(z.namelist()))", file]).toString().trim();
  assert.equal(names, "p/|p/a.txt|p/empty|p/ünï.txt");
  execFileSync("unzip", ["-tq", file]);
});

test("package is deterministic, skips caches and maps, and honours include/copy", () => {
  const root = fixture({ pkg: { decky: { include: ["docs/guide.md"], copy: { "README.md": "NOTICE.md" } } } });
  const project = loadProject(root);
  const first = fs.readFileSync(pack(project).zipPath);
  const second = fs.readFileSync(pack(project).zipPath);
  assert.ok(first.equals(second), "two packages of the same tree differ");
  const names = readZip(first).map((e) => e.name);
  for (const want of ["fixture-plugin/plugin.json", "fixture-plugin/main.py", "fixture-plugin/dist/index.js", "fixture-plugin/py_modules/helper.py", "fixture-plugin/docs/guide.md", "fixture-plugin/NOTICE.md", "fixture-plugin/LICENSE"]) {
    assert.ok(names.includes(want), `missing ${want}`);
  }
  assert.ok(!names.some((n) => n.includes("__pycache__") || n.endsWith(".map") || n.includes("/src/")));
});

test("test builds are numbered and labelled", () => {
  const project = loadProject(fixture());
  assert.match(path.basename(pack(project, { test: true, label: "Fix Scroll!" }).zipPath), /^fixture-plugin-v1\.2\.3-01-fix-scroll\.zip$/);
  assert.match(path.basename(pack(project, { test: true }).zipPath), /^fixture-plugin-v1\.2\.3-02\.zip$/);
});

test("package refuses a bundle older than its sources", () => {
  const root = fixture();
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(root, "src/index.tsx"), future, future);
  assert.throws(() => pack(loadProject(root)), /older than src\/index\.tsx/);
});

test("a clean plugin verifies with no errors or warnings", () => {
  const project = loadProject(fixture());
  syncAgents(project);
  const findings = [...verifyZip(pack(project).zipPath, project), ...verifyProject(project)];
  assert.deepEqual(findings, []);
});

test("verify catches backend problems Decky would only show at runtime", () => {
  const project = loadProject(
    fixture({
      files: {
        "main.py": "import requests\ntry:\n    import yaml\nexcept ImportError:\n    yaml = None\n\nclass NotPlugin:\n    pass\n",
        "py_modules/new_syntax.py": "type Alias = int\n",
      },
    }),
  );
  const errors = codes(verifyZip(pack(project).zipPath, project));
  assert.ok(errors.includes("PY_NO_PLUGIN_CLASS"));
  assert.ok(errors.includes("PY_SYNTAX"), "3.12 syntax should fail the 3.11 policy");
  assert.equal(errors.filter((c) => c === "PY_IMPORT").length, 1, "only the unguarded import is an error");
});

test("verify catches frontend bundle problems", () => {
  const project = loadProject(
    fixture({
      manifest: { name: "Renamed Plugin" },
      files: {
        "dist/index.js": `import x from "lodash";\nimport d from "http://127.0.0.1:1337/plugins/Fixture%20Plugin/assets/missing.js";\nconst manifest = {"name":"Fixture Plugin"};\nconsole.log(x, d);\n`,
      },
    }),
  );
  const errors = codes(verifyZip(pack(project).zipPath, project));
  for (const code of ["BUNDLE_IMPORT", "BUNDLE_STALE_MANIFEST", "BUNDLE_ASSET_NAME", "BUNDLE_ASSET_MISSING", "BUNDLE_NO_DEFAULT_EXPORT"]) {
    assert.ok(errors.includes(code), `expected ${code}, got ${errors}`);
  }
});

test("verify catches ZIP layout problems and tag mismatches", () => {
  const ok = [["fixture-plugin/plugin.json", JSON.stringify({ name: "F", author: "a", flags: [], api_version: 1 })], ["fixture-plugin/package.json", '{"name":"fixture-plugin","version":"1.0.0"}'], ["fixture-plugin/main.py", "class Plugin: pass\n"], ["fixture-plugin/dist/index.js", BUNDLE.replace("Fixture Plugin", "F")]];
  const zip = zipOf([...ok, ["fixture-plugin/py_modules/__pycache__/x.pyc", "x"], ["stray.txt", "x"], ["fixture-plugin/.env", "TOKEN=1"], ["fixture-plugin/../evil", "x"]]);
  const errors = codes(verifyZip(zip, null, { tag: "v1.0.1" }));
  for (const code of ["ZIP_FORBIDDEN", "ZIP_ROOT", "ZIP_UNSAFE_PATH", "TAG_MISMATCH"]) assert.ok(errors.includes(code), `expected ${code}, got ${errors}`);
  assert.deepEqual(codes(verifyZip(zipOf(ok), null, { tag: "v1.0.0" })), []);
});

test("verify flags a ZIP that no longer matches the working tree", () => {
  const root = fixture();
  const project = loadProject(root);
  const zip = pack(project).zipPath;
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ ...project.pkg, version: "1.2.4" }));
  assert.ok(codes(verifyZip(zip, loadProject(root))).includes("ZIP_STALE"));
});

test("policy drift is a warning, or an error in strict mode", () => {
  const root = fixture({ manifest: { author: "someone", publish: undefined }, pkg: { scripts: { build: "true" } }, files: { ".gitignore": "node_modules/\n" } });
  const project = loadProject(root);
  const warnings = codes(verifyProject(project), "warn");
  for (const code of ["POLICY_AUTHOR", "POLICY_PUBLISH", "POLICY_SCRIPTS", "POLICY_GITIGNORE"]) assert.ok(warnings.includes(code), `expected ${code}`);
  assert.deepEqual(codes(verifyProject(project)), []);
  assert.ok(codes(verifyProject(project, { strict: true })).includes("POLICY_AUTHOR"));
});

test("checkPython accepts standard library, decky and py_modules imports", () => {
  const findings = checkPython({ "main.py": "import os, decky\nfrom py_modules import a\nimport a\nclass Plugin: pass\n", "py_modules/a.py": "" }, "3.11");
  assert.deepEqual(findings, []);
});

test("deploy installs, backs up the previous copy, and rollback restores it", async () => {
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-backups-"));
  process.env.DECKY_KIT_BACKUP_DIR = backups;
  const plugins = fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-plugins-"));
  const root = fixture();
  const project = loadProject(root);
  const opts = { pluginsDir: plugins, restart: false };
  const log = console.log;
  console.log = () => {};
  try {
    await deploy(project, { ...opts, zip: pack(project).zipPath });
    const installed = path.join(plugins, "fixture-plugin");
    assert.equal(fs.readFileSync(path.join(installed, "main.py"), "utf8"), fs.readFileSync(path.join(root, "main.py"), "utf8"));
    fs.writeFileSync(path.join(installed, "stale-file"), "left over");

    fs.writeFileSync(path.join(root, "README.md"), "# v2");
    await deploy(project, { ...opts, zip: pack(project).zipPath });
    assert.equal(fs.readFileSync(path.join(installed, "README.md"), "utf8"), "# v2");
    assert.ok(!fs.existsSync(path.join(installed, "stale-file")), "deploy should remove files the new build no longer ships");
    assert.equal(fs.readdirSync(backups).length, 1);

    rollback(project, opts);
    assert.equal(fs.readFileSync(path.join(installed, "README.md"), "utf8"), "# readme");
    assert.ok(fs.existsSync(path.join(installed, "stale-file")));

    fs.mkdirSync(path.join(plugins, "other-folder"));
    fs.copyFileSync(path.join(root, "plugin.json"), path.join(plugins, "other-folder/plugin.json"));
    await assert.rejects(deploy(project, { ...opts, zip: project.releaseZip }), /also installed as/);
  } finally {
    console.log = log;
    delete process.env.DECKY_KIT_BACKUP_DIR;
  }
});

test("agents creates AGENTS.md, CLAUDE.md and GEMINI.md, and is idempotent", () => {
  const root = fixture();
  const project = loadProject(root);
  assert.equal(agentsProblems(project).length, 3);
  assert.deepEqual(syncAgents(project), ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
  const agents = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  assert.match(agents, /^# Agent instructions: Fixture Plugin\n/);
  assert.match(agents, /~\/homebrew\/logs\/fixture-plugin\//, "slug placeholder is filled in");
  assert.ok(!agents.includes("{{"), "no unfilled placeholders");
  assert.equal(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
  assert.equal(fs.readFileSync(path.join(root, "GEMINI.md"), "utf8"), "@AGENTS.md\n");
  assert.deepEqual(agentsProblems(project), []);
  assert.deepEqual(syncAgents(project), []);
});

test("agents refreshes only the managed section and keeps plugin notes", () => {
  const root = fixture({ files: { "CLAUDE.md": "# Notes\nKeep me.\n" } });
  const project = loadProject(root);
  syncAgents(project);
  const file = path.join(root, "AGENTS.md");
  const edited = fs.readFileSync(file, "utf8").replace("## How to work on this plugin", "## Stale heading") + "\nPlugin-specific rule.\n";
  fs.writeFileSync(file, edited);
  assert.ok(codes(verifyProject(project), "warn").includes("POLICY_AGENTS"));
  assert.ok(codes(verifyProject(project, { strict: true })).includes("POLICY_AGENTS"));
  syncAgents(project);
  const refreshed = fs.readFileSync(file, "utf8");
  assert.ok(refreshed.includes("## How to work on this plugin") && !refreshed.includes("Stale heading"));
  assert.ok(refreshed.endsWith("\nPlugin-specific rule.\n"));
  assert.equal(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8"), "# Notes\nKeep me.\n\n@AGENTS.md\n");
});

test("agents adds the managed section to an existing AGENTS.md", () => {
  const root = fixture({ files: { "AGENTS.md": "# Repository Instructions\n\nOld notes.\n" } });
  syncAgents(loadProject(root));
  const text = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
  assert.match(text, /^# Repository Instructions\n\n<!-- decky-kit:begin[\s\S]*<!-- decky-kit:end -->\n\nOld notes\.\n$/);
});

test("deploy fails early when sudo cannot prompt for a password", () => {
  assert.throws(() => assertSudoUsable({ isTTY: false, sudoWithoutPassword: () => false }), /no terminal/);
  assert.doesNotThrow(() => assertSudoUsable({ isTTY: true, sudoWithoutPassword: () => false }));
  assert.doesNotThrow(() => assertSudoUsable({ isTTY: false, sudoWithoutPassword: () => true }));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-pw-")), "pw");
  assert.throws(() => assertSudoUsable({ sudoPasswordFile: file, isTTY: false }), /does not exist/);
  fs.writeFileSync(file, "x\n");
  assert.doesNotThrow(() => assertSudoUsable({ sudoPasswordFile: file, isTTY: false, sudoWithoutPassword: () => false }));
});
