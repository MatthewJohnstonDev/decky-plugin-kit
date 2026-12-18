import { spawnSync } from "node:child_process";
import path from "node:path";
import { hasScript } from "./project.mjs";
import { pack } from "./pack.mjs";
import { checkPython, readSourcePython, verifyProject, verifyZip } from "./verify.mjs";
import { KitError, bold, dim, green, heading, printFindings, red, yellow } from "./report.mjs";

export function runScript(project, script) {
  const result = spawnSync("npm", ["run", script], { cwd: project.root, stdio: "inherit" });
  if (result.error) throw new KitError(`Cannot run npm: ${result.error.message}`);
  if (result.status !== 0) throw new KitError(`"npm run ${script}" failed (exit ${result.status}).`);
}

/** Verify a ZIP plus project policy, print the results and return the error count. */
export function verifyAndPrint(project, zipPath, { strict, tag } = {}) {
  console.log(dim(`  ${path.relative(process.cwd(), zipPath) || zipPath}`));
  const findings = [...verifyZip(zipPath, project, { tag }), ...(project ? verifyProject(project, { strict }) : [])];
  return printFindings(findings);
}

/**
 * The one command that must pass before a change is done:
 * typecheck → Python check → build → package → verify ZIP → tests.
 * Fails fast and names the step to re-run.
 */
export function check(project, { strict, tag } = {}) {
  const results = [];
  const step = (name, fn) => {
    heading(name);
    const started = Date.now();
    try {
      const outcome = fn() ?? "ok";
      results.push({ name, outcome, ms: Date.now() - started });
    } catch (error) {
      results.push({ name, outcome: "failed", ms: Date.now() - started });
      summary(results);
      throw error;
    }
  };

  step("Typecheck", () => (hasScript(project, "typecheck") ? runScript(project, "typecheck") : "skipped (no typecheck script)"));
  step("Python syntax and imports", () => {
    const files = readSourcePython(project.root);
    if (!Object.keys(files).length) return "skipped (no Python files)";
    if (printFindings(checkPython(files, project.policy.python))) throw new KitError("Python check failed.");
  });
  step("Build", () => runScript(project, "build"));
  let zipPath;
  step("Package", () => {
    const out = pack(project);
    zipPath = out.zipPath;
    console.log(`  ${out.files} files, ${(out.bytes / 1024).toFixed(0)} KiB → ${path.relative(project.root, zipPath)}`);
  });
  step("Verify ZIP and policy", () => {
    if (verifyAndPrint(project, zipPath, { strict, tag })) throw new KitError("Verification failed.");
  });
  step("Tests", () => (hasScript(project, "test") ? runScript(project, "test") : "skipped (no test script)"));
  summary(results);
  return zipPath;
}

function summary(results) {
  console.log(`\n${bold("Summary")}`);
  for (const r of results) {
    const mark = r.outcome === "failed" ? red("✖") : r.outcome === "ok" ? green("✔") : yellow("–");
    const note = r.outcome === "ok" || r.outcome === "failed" ? "" : ` ${dim(r.outcome)}`;
    console.log(`  ${mark} ${r.name}${note} ${dim(`${(r.ms / 1000).toFixed(1)}s`)}`);
  }
}
