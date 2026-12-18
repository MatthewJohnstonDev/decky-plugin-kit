# decky-plugin-kit

Shared build, verification and deploy tooling for my Decky Loader plugins. One
copy of the packager and the checks, instead of a drifting copy per repo.

Needs Node 22.2+ and `python3`. No runtime dependencies.

## Install in a plugin

```bash
npm install --save-dev github:MatthewJohnstonDev/decky-plugin-kit#v0.1.0
```

Then use these scripts in the plugin's `package.json`:

```json
"scripts": {
  "build": "rollup -c",
  "typecheck": "tsc --noEmit",
  "test": "<frontend and Python tests>",
  "package": "decky-kit package",
  "check": "decky-kit check",
  "deploy": "decky-kit deploy"
}
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | Typecheck → Python syntax and imports → build → package → verify ZIP → tests. Stops at the first failure. **A change is not done until this passes.** |
| `npm run package` | Writes `build/<slug>.zip`. Refuses if `dist/index.js` is older than `src/`, `plugin.json` or `package.json`. |
| `npx decky-kit package --test --label fix-scroll` | Writes a numbered test build, e.g. `test-builds/<slug>-v1.2.3-04-fix-scroll.zip`. |
| `npx decky-kit verify [zip]` | Verifies a ZIP (default `build/<slug>.zip`) and reports policy drift. |
| `npm run deploy` | Builds, packages and verifies a test build, installs it into `~/homebrew/plugins/<slug>`, restarts `plugin_loader` and shows errors from the plugin's new backend log. Asks for your sudo password. |
| `npm run deploy -- --host deck@steamdeck` | Same, on another Deck over SSH. |
| `npx decky-kit rollback` | Puts back the copy that the last deploy replaced. Add `--host` for a remote Deck. |
| `npx decky-kit agents` | Creates or updates the shared section of `AGENTS.md` and makes `CLAUDE.md` and `GEMINI.md` import it. |

`deploy` saves the installed folder to `~/.cache/decky-kit/backups/` first and keeps the last 5 per plugin. It refuses to install if
the same plugin name is already installed under another folder, since Decky would load both. Plugin settings and data in
`~/homebrew/settings` and `~/homebrew/data` are never touched. Use `--dry-run` to see the commands, or `--no-restart` to skip the
restart.

Deploy needs sudo. With no terminal to type a password into, for example when an AI agent runs it, deploy stops before
building and says so. An agent with a private secret prompt can pass the password file:
`npm run deploy -- --sudo-password-file <file>`.

## Agent instructions

Every plugin has one set of instructions in `AGENTS.md`. Each tool finds it like this:

| Tool | How it gets the instructions |
| --- | --- |
| Codex, opencode, Antigravity (`agy`) | Read `AGENTS.md` directly |
| Claude Code | `CLAUDE.md` contains `@AGENTS.md`, which imports it |
| Gemini CLI | `GEMINI.md` contains `@AGENTS.md`, which imports it |

Antigravity also reads `GEMINI.md`, but its include syntax is `@[label](path)`. The `@AGENTS.md` line is plain text
to it, so the instructions aren't loaded twice. `AGENTS.md` has two parts:

- **A shared section** between `<!-- decky-kit:begin -->` and `<!-- decky-kit:end -->`. It is generated from
  [`templates/agents-shared.md`](templates/agents-shared.md) with the plugin's name and slug filled in, and covers the
  change loop (implement → `npm run check` → `npm run deploy` → hand-over report with a Deck test checklist),
  deploying with sudo, guardrails, releases and debugging.
- **The plugin's own section** below it: layout, plugin-specific rules and what to test on the Deck.

To change the shared rules, edit the template, tag a new kit version, bump it in each plugin and run
`npx decky-kit agents` there. Until then, `check` reports `POLICY_AGENTS` (an error in strict plugins), so a plugin's
instructions can't silently fall behind.

## What verify checks

**Errors** (block `check` and `deploy`):

- The ZIP reads cleanly, every entry is inside one `<slug>/` folder, and no path is absolute or contains `..`.
- `plugin.json`, `package.json`, `main.py` and `dist/index.js` exist and are not empty. `plugin.json` has a valid name, author,
  flags and `api_version`, and a `publish` block if present.
- Nothing that must not ship is included: `__pycache__`/`.pyc`, `node_modules`, `.git`, `.env`, `.npmrc`, keys, nested ZIPs,
  test builds, databases.
- The ZIP matches the working tree: its `plugin.json` and `package.json` are identical to the ones on disk.
- `package.json` version is semver. With `--tag`, or on a GitHub tag build, the tag must equal `v<version>`.
- **Frontend bundle:** has a default export, and the manifest name embedded by `@decky/rollup` matches `plugin.json` (catches a
  stale build after a rename). There are no bare `import`s Decky can't resolve, and any `http://127.0.0.1:1337/plugins/<name>/…`
  asset exists in the ZIP and names this plugin.
- **Python backend:** every shipped `.py` parses with the policy's minimum grammar (Python 3.11, the oldest your users may run),
  `main.py` defines `class Plugin`, and every unguarded import is stdlib, `decky`, or shipped in `py_modules/`.

**Warnings:** a ZIP missing a LICENSE, a ZIP over the size limit, shipping `src/`/`tests/`/source maps, unknown flags, and **policy
drift**.

## Policy

`policy.json` describes the target environment: Decky Loader v4.0.0 (`@decky/api ^1.2.0`, `@decky/ui ^5.0.4`, React 19.1), the
expected `plugin.json` author, the standard npm scripts, `.gitignore` entries, strict TypeScript, no `--legacy-peer-deps`, and up-to-date agent instructions. Drift
is a warning. Once a plugin is clean, set `"decky": { "strict": true }` in its `package.json` so drift fails `check` from then on.

When Decky Loader updates, change `policy.json` once, tag a new kit version, and bump the kit in each plugin. Every plugin's
`check` will then point out what needs updating.

## Plugin configuration

Optional, in the plugin's `package.json`:

```json
"decky": {
  "slug": "decky-sync",
  "include": ["docs/setup.md"],
  "copy": { "node_modules/dashjs/LICENSE.md": "dashjs-LICENSE.md" },
  "strict": true,
  "policy": { "python": "3.12" }
}
```

- `slug`: the ZIP and install folder name. Defaults to the package name.
- `include`: extra files or folders to ship.
- `copy`: `source → path in ZIP`, e.g. third-party notices.
- `policy`: overrides `policy.json` for this plugin.

Always shipped when present: `plugin.json`, `package.json`, `main.py`, `README.md`, `LICENSE`, and the `dist/`, `py_modules/`,
`defaults/`, `assets/` and `bin/` folders, without source maps or bytecode.

## Developing the kit

```bash
npm test
```
