import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readZip } from "./zip.mjs";
import { pack } from "./pack.mjs";
import { runScript, verifyAndPrint } from "./check.mjs";
import { KitError, dim, green, heading, red, yellow } from "./report.mjs";

export const DEFAULT_PLUGINS_DIR = path.join(os.homedir(), "homebrew/plugins");
const DEFAULT_LOGS_DIR = path.join(os.homedir(), "homebrew/logs");
const backupDir = () => process.env.DECKY_KIT_BACKUP_DIR ?? path.join(os.homedir(), ".cache/decky-kit/backups");
const KEEP_BACKUPS = 5;

// Runs as root (via sudo) when the plugins folder is root-owned, as it is on a Deck.
// Arguments: plugins dir, slug, staged folder, backup file ("" for none), backup owner, restart (1/0).
const INSTALL_SH = `set -eu
plugins=$1; slug=$2; stage=$3; backup=$4; owner=$5; restart=$6
if [ -e "$plugins/$slug" ] && [ -n "$backup" ]; then
  tar -C "$plugins" -czf "$backup" "$slug"
  if [ -n "$owner" ]; then chown "$owner" "$backup"; fi
fi
if command -v rsync >/dev/null 2>&1; then
  mkdir -p "$plugins/$slug"
  rsync -a --delete "$stage/$slug/" "$plugins/$slug/"
else
  rm -rf "$plugins/$slug"
  cp -a "$stage/$slug" "$plugins/$slug"
fi
if [ "$(id -u)" = 0 ]; then chown -R root:root "$plugins/$slug"; fi
if [ "$restart" = 1 ]; then systemctl restart plugin_loader; fi
`;

// Arguments: plugins dir, slug, backup file, restart (1/0).
const ROLLBACK_SH = `set -eu
plugins=$1; slug=$2; backup=$3; restart=$4
rm -rf "$plugins/$slug"
tar -C "$plugins" -xzf "$backup"
if [ "$restart" = 1 ]; then systemctl restart plugin_loader; fi
`;

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function canWrite(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function run(cmd, args, opts = {}) {
  if (opts.dryRun) {
    console.log(dim(`  would run: ${[cmd, ...args].map((a) => (/^[\w./:@=-]+$/.test(a) ? a : q(a))).join(" ")}`));
    return;
  }
  const stdin = opts.stdinFile ? fs.openSync(opts.stdinFile, "r") : "inherit";
  try {
    const result = spawnSync(cmd, args, { stdio: [stdin, "inherit", "inherit"] });
    if (result.error) throw new KitError(`Cannot run ${cmd}: ${result.error.message}`);
    if (result.status !== 0) throw new KitError(`${cmd} failed (exit ${result.status}).`);
  } finally {
    if (typeof stdin === "number") fs.closeSync(stdin);
  }
}

/** Run a root shell script via sudo, reading the password from a file when given. */
function runSudo(args, opts) {
  if (opts.sudoPasswordFile) run("sudo", ["-S", "-p", "", "sh", ...args], { ...opts, stdinFile: opts.sudoPasswordFile });
  else run("sudo", ["sh", ...args], opts);
}

/**
 * Fail before building if sudo will be needed but cannot ask for a password,
 * e.g. when an AI agent runs deploy without a terminal.
 */
export function assertSudoUsable({
  sudoPasswordFile,
  isTTY = process.stdin.isTTY,
  sudoWithoutPassword = () => spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0,
} = {}) {
  if (sudoPasswordFile) {
    if (!fs.existsSync(sudoPasswordFile)) throw new KitError(`--sudo-password-file ${sudoPasswordFile} does not exist.`);
    return;
  }
  if (isTTY || sudoWithoutPassword()) return;
  throw new KitError(
    "Deploying needs sudo, because the plugins folder belongs to root and Decky must restart. " +
      "There is no terminal to type a password into. Run `npm run deploy` yourself in a terminal, or pass " +
      "--sudo-password-file <file> with the password from a private secret prompt.",
  );
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function backupsFor(slug) {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.startsWith(`${slug}-`) && n.endsWith(".tar.gz") && /^\d{8}-\d{6}\.tar\.gz$/.test(n.slice(slug.length + 1)))
    .sort()
    .reverse()
    .map((n) => path.join(dir, n));
}

/** Other folders in the plugins dir that hold a plugin with the same display name. */
function duplicates(pluginsDir, slug, name) {
  const found = [];
  for (const dir of fs.readdirSync(pluginsDir)) {
    if (dir === slug) continue;
    try {
      if (JSON.parse(fs.readFileSync(path.join(pluginsDir, dir, "plugin.json"), "utf8")).name === name) found.push(dir);
    } catch {}
  }
  return found;
}

function extract(entries, stage) {
  for (const e of entries) {
    const dest = path.join(stage, e.name);
    if (!dest.startsWith(stage + path.sep)) throw new KitError(`Unsafe path in ZIP: ${e.name}`);
    if (e.isDir) fs.mkdirSync(dest, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data, { mode: e.mode & 0o777 || 0o644 });
    }
  }
}

async function showLogs(slug, since, logsDir) {
  const dir = path.join(logsDir, slug);
  heading("Plugin log after restart");
  const deadline = Date.now() + 20_000;
  let log;
  while (Date.now() < deadline) {
    if (fs.existsSync(dir)) {
      log = fs
        .readdirSync(dir)
        .map((n) => path.join(dir, n))
        .filter((p) => fs.statSync(p).mtimeMs >= since)
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (log) break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!log) {
    console.log(yellow(`  No new log in ${dir} after 20s. Open Gaming Mode and check that the plugin loaded.`));
    return;
  }
  await new Promise((r) => setTimeout(r, 3000)); // let the backend finish starting
  const lines = fs.readFileSync(log, "utf8").split("\n");
  const bad = lines.filter((l) => /\b(ERROR|CRITICAL)\b|Traceback|Exception/.test(l));
  console.log(dim(`  ${log}`));
  if (bad.length) {
    console.log(red(`  ${bad.length} error line(s) in the backend log:`));
    for (const l of bad.slice(-15)) console.log(`    ${l}`);
  } else {
    console.log(green("  Backend started with no errors logged."));
  }
}

/**
 * Build, package, verify and install a plugin into Decky, then restart the
 * loader. The installed copy is backed up first so `rollback` can restore it.
 */
export async function deploy(project, opts = {}) {
  const pluginsDir = path.resolve(opts.pluginsDir ?? DEFAULT_PLUGINS_DIR);
  const restart = opts.restart ?? true;
  if (opts.host && opts.sudoPasswordFile) throw new KitError("--sudo-password-file does not work with --host; sudo asks on the remote Deck.");
  if (!opts.host && !opts.dryRun && (restart || (fs.existsSync(pluginsDir) && !canWrite(pluginsDir)))) assertSudoUsable(opts);
  let zipPath = opts.zip && path.resolve(opts.zip);
  if (!zipPath) {
    heading("Build");
    runScript(project, "build");
    heading("Package");
    zipPath = pack(project, { test: true, label: opts.label ?? "deploy" }).zipPath;
    console.log(`  ${path.relative(project.root, zipPath)}`);
  }
  heading("Verify");
  if (verifyAndPrint(opts.zip ? null : project, zipPath)) throw new KitError("Not deploying a ZIP that fails verification.");

  const entries = readZip(fs.readFileSync(zipPath));
  const slug = entries[0].name.split("/")[0];
  const name = JSON.parse(entries.find((e) => e.name === `${slug}/plugin.json`).data.toString("utf8")).name;

  if (opts.host) return deployRemote(zipPath, slug, opts);

  heading(`Install "${name}" into ${pluginsDir}/${slug}`);
  if (!fs.existsSync(pluginsDir)) throw new KitError(`${pluginsDir} does not exist. Is Decky Loader installed?`);
  const dupes = duplicates(pluginsDir, slug, name);
  if (dupes.length && !opts.force) {
    throw new KitError(
      `"${name}" is also installed as ${dupes.map((d) => `${pluginsDir}/${d}`).join(", ")}. ` +
        "Decky would load both. Uninstall that copy first, or pass --force.",
    );
  }

  const target = path.join(pluginsDir, slug);
  let backup = "";
  if (fs.existsSync(target)) {
    fs.mkdirSync(backupDir(), { recursive: true });
    backup = path.join(backupDir(), `${slug}-${timestamp()}.tar.gz`);
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "decky-kit-"));
  try {
    extract(entries, stage);
    const user = os.userInfo();
    const args = ["-c", INSTALL_SH, "decky-kit", pluginsDir, slug, stage, backup, `${user.uid}:${user.gid}`, restart ? "1" : "0"];
    const sudo = restart || !canWrite(pluginsDir) || (fs.existsSync(target) && !canWrite(target));
    if (sudo && !opts.dryRun) console.log(dim("  sudo is needed to write to the plugins folder and restart Decky."));
    const started = Date.now();
    if (sudo) runSudo(args, opts);
    else run("sh", args, opts);
    if (opts.dryRun) return;
    console.log(green(`  Installed ${slug}${restart ? " and restarted plugin_loader" : ""}.`));
    if (backup) console.log(dim(`  Previous version saved to ${backup}`));
    for (const old of backupsFor(slug).slice(KEEP_BACKUPS)) fs.rmSync(old, { force: true });
    if (restart) await showLogs(slug, started, opts.logsDir ?? DEFAULT_LOGS_DIR);
    if (backup) console.log(dim(`\n  Undo with: npx decky-kit rollback`));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function deployRemote(zipPath, slug, opts) {
  heading(`Install on ${opts.host}`);
  const remoteZip = `/tmp/decky-kit-${slug}.zip`;
  run("scp", ["-q", zipPath, `${opts.host}:${remoteZip}`], opts);
  const script = [
    "set -eu",
    `plugins="$HOME/homebrew/plugins"; slug=${q(slug)}; zip=${q(remoteZip)}`,
    'stage=$(mktemp -d); trap \'rm -rf "$stage" "$zip"\' EXIT',
    'if command -v unzip >/dev/null; then unzip -q "$zip" -d "$stage"; else python3 -m zipfile -e "$zip" "$stage"; fi',
    'backup=""; if [ -e "$plugins/$slug" ]; then mkdir -p "$HOME/.cache/decky-kit/backups"; backup="$HOME/.cache/decky-kit/backups/$slug-$(date +%Y%m%d-%H%M%S).tar.gz"; fi',
    `sudo sh -c ${q(INSTALL_SH)} decky-kit "$plugins" "$slug" "$stage" "$backup" "$(id -u):$(id -g)" ${opts.restart === false ? 0 : 1}`,
    'echo "Installed $slug on $(hostname)."; if [ -n "$backup" ]; then echo "Previous version saved to $backup"; fi',
  ].join("\n");
  run("ssh", ["-t", opts.host, `sh -c ${q(script)}`], opts);
}

/** Restore the most recent backup taken by deploy (or a given one). */
export function rollback(project, opts = {}) {
  const pluginsDir = path.resolve(opts.pluginsDir ?? DEFAULT_PLUGINS_DIR);
  const restart = opts.restart ?? true;
  const slug = project.slug;
  if (!opts.host && !opts.dryRun && (restart || !canWrite(pluginsDir))) assertSudoUsable(opts);
  if (opts.host) {
    const script = [
      "set -eu",
      `slug=${q(slug)}; backup=$(ls -1 "$HOME/.cache/decky-kit/backups/$slug"-*.tar.gz 2>/dev/null | sort | tail -n 1)`,
      'if [ -z "$backup" ]; then echo "No decky-kit backup for $slug on this device." >&2; exit 1; fi',
      'echo "Restoring $backup"',
      `sudo sh -c ${q(ROLLBACK_SH)} decky-kit "$HOME/homebrew/plugins" "$slug" "$backup" ${restart ? 1 : 0}`,
    ].join("\n");
    run("ssh", ["-t", opts.host, `sh -c ${q(script)}`], opts);
    return;
  }
  const backup = opts.backup ? path.resolve(opts.backup) : backupsFor(slug)[0];
  if (!backup || !fs.existsSync(backup)) throw new KitError(`No decky-kit backup found for ${slug} in ${backupDir()}.`);
  heading(`Restore ${path.basename(backup)} into ${pluginsDir}/${slug}`);
  const args = ["-c", ROLLBACK_SH, "decky-kit", pluginsDir, slug, backup, restart ? "1" : "0"];
  if (restart || !canWrite(pluginsDir)) runSudo(args, opts);
  else run("sh", args, opts);
  if (!opts.dryRun) console.log(green(`  Restored ${slug}${restart ? " and restarted plugin_loader" : ""}.`));
}
