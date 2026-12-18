#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { loadProject } from "../lib/project.mjs";
import { pack } from "../lib/pack.mjs";
import { check, verifyAndPrint } from "../lib/check.mjs";
import { deploy, rollback } from "../lib/deploy.mjs";
import { syncAgents } from "../lib/agents.mjs";
import { KitError, red } from "../lib/report.mjs";

const HELP = `decky-kit — build, verify and deploy Decky Loader plugins

Usage: decky-kit <command> [options]   (run from a plugin's folder)

  check                  Typecheck, Python check, build, package, verify the ZIP, run tests.
                         This must pass before a change is done.
    --strict             Treat policy warnings as errors.
    --tag <vX.Y.Z>       Also require package.json version to match this tag.

  package                Write build/<slug>.zip from the current build.
    --test               Write a numbered test build to test-builds/ instead.
    --label <name>       Label for a test build, e.g. --label fix-scroll.

  verify [zip]           Verify a plugin ZIP (default build/<slug>.zip) and policy drift.
    --strict, --tag      As for check.

  deploy                 Build, package and verify a test build, install it into
                         ~/homebrew/plugins and restart Decky. Backs up the installed copy.
    --zip <file>         Deploy an existing ZIP instead of building.
    --host <user@host>   Deploy to another Deck over SSH.
    --label <name>       Label for the test build (default "deploy").
    --plugins-dir <dir>  Install somewhere else (default ~/homebrew/plugins).
    --no-restart         Do not restart plugin_loader.
    --force              Install even if the same plugin exists under another folder.
    --sudo-password-file <file>
                         Read the sudo password from a file (for agents without a terminal).
    --dry-run            Print what would run.

  rollback               Restore the copy deploy replaced most recently.
    --backup <file>      Restore this backup instead.
    --host, --plugins-dir, --no-restart, --dry-run, --sudo-password-file   As for deploy.

  agents                 Create or update AGENTS.md's shared section (from the kit's template)
                         and make CLAUDE.md and GEMINI.md import AGENTS.md.
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    strict: { type: "boolean" },
    tag: { type: "string" },
    test: { type: "boolean" },
    label: { type: "string" },
    zip: { type: "string" },
    host: { type: "string" },
    "plugins-dir": { type: "string" },
    "no-restart": { type: "boolean" },
    force: { type: "boolean" },
    "dry-run": { type: "boolean" },
    backup: { type: "string" },
    "sudo-password-file": { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

// On GitHub Actions, a tag push sets these, so "check" enforces tag == version automatically.
const tag = values.tag ?? (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : undefined);
const deployOpts = {
  zip: values.zip,
  host: values.host,
  label: values.label,
  pluginsDir: values["plugins-dir"],
  restart: !values["no-restart"],
  force: values.force,
  dryRun: values["dry-run"],
  backup: values.backup,
  sudoPasswordFile: values["sudo-password-file"],
};

async function main() {
  const [command, arg] = positionals;
  if (!command || values.help) {
    console.log(HELP);
    return;
  }
  switch (command) {
    case "check":
      check(loadProject(), { strict: values.strict, tag });
      break;
    case "package": {
      const project = loadProject();
      const out = pack(project, { test: values.test, label: values.label });
      console.log(`Packaged ${out.files} files (${(out.bytes / 1024).toFixed(0)} KiB) to ${path.relative(process.cwd(), out.zipPath)}`);
      break;
    }
    case "verify": {
      const project = loadProject();
      const zip = arg ? path.resolve(arg) : project.releaseZip;
      if (verifyAndPrint(project, zip, { strict: values.strict, tag })) process.exitCode = 1;
      break;
    }
    case "deploy":
      await deploy(loadProject(), deployOpts);
      break;
    case "rollback":
      rollback(loadProject(), deployOpts);
      break;
    case "agents": {
      const changed = syncAgents(loadProject());
      console.log(changed.length ? `Updated ${changed.join(" and ")}.` : "AGENTS.md and CLAUDE.md are up to date.");
      break;
    }
    default:
      throw new KitError(`Unknown command "${command}". Run decky-kit --help.`);
  }
}

main().catch((error) => {
  if (error instanceof KitError) {
    console.error(`\n${red("✖")} ${error.message}`);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
