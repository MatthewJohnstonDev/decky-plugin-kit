import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KitError } from "./report.mjs";

export const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new KitError(`Cannot read ${file}: ${error.message}`);
  }
}

/** The shared policy, with any per-plugin overrides from package.json "decky.policy". */
export function loadPolicy(overrides = {}) {
  const base = readJson(path.join(KIT_ROOT, "policy.json"));
  return {
    ...base,
    ...overrides,
    dependencies: { ...base.dependencies, ...(overrides.dependencies ?? {}) },
  };
}

/**
 * Load a plugin project. Configuration lives in package.json under "decky":
 *   slug     ZIP folder and install folder name (default: package name)
 *   include  extra files or folders to ship, e.g. ["docs/setup.md"]
 *   copy     {"source path": "path in ZIP"}, e.g. third-party licence notices
 *   strict   true turns policy warnings into errors
 *   policy   overrides for the shared policy.json
 */
export function loadProject(root = process.cwd()) {
  root = path.resolve(root);
  const pkgPath = path.join(root, "package.json");
  if (!fs.existsSync(pkgPath)) throw new KitError(`No package.json in ${root}. Run decky-kit from a plugin's folder.`);
  const pkg = readJson(pkgPath);
  const cfg = pkg.decky ?? {};
  const slug = cfg.slug ?? pkg.name;
  if (!slug || !/^[A-Za-z0-9._-]+$/.test(slug)) {
    throw new KitError(`Invalid plugin slug "${slug}". Set package.json "name" or "decky.slug" to letters, digits, ".", "_" or "-".`);
  }
  return {
    root,
    pkg,
    slug,
    version: pkg.version,
    include: cfg.include ?? [],
    copy: cfg.copy ?? {},
    strict: cfg.strict === true,
    policy: loadPolicy(cfg.policy),
    releaseZip: path.join(root, "build", `${slug}.zip`),
    testBuildsDir: path.join(root, "test-builds"),
  };
}

export function hasScript(project, name) {
  return typeof project.pkg.scripts?.[name] === "string";
}
