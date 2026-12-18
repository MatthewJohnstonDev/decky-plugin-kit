## How to work on this plugin

{{name}} is a [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader) plugin. It has a React frontend
(`src/` → `dist/index.js`, built with `@decky/rollup`) and a Python backend (`main.py` and `py_modules/`) that runs
inside Decky on a Steam Deck. Shared tooling comes from `decky-plugin-kit` (`npx decky-kit --help`).

### The loop for every change

1. **Read first.** Read the plugin-specific section below and the code you are about to change. Follow the existing
   patterns. If the request is ambiguous or needs a product decision, ask before building.
2. **Implement** the smallest change that does the job, with tests: frontend tests in `tests/*.test.mjs` or
   `tests/*.mjs`, backend tests in `tests/`. For a bug fix, add a test that fails without the fix where practical.
3. **Run `npm run check` and fix until it passes.** It typechecks, checks the Python, builds, packages
   `build/{{slug}}.zip`, verifies the ZIP and runs every test. It stops at the first failing step. Fix the cause, then
   re-run the whole command. **The change is not done until `npm run check` passes.**
4. **Deploy to the Deck** with `npm run deploy` (see *Deploying* below). It installs a verified test build, restarts
   Decky and prints errors from the backend's new log. If it reports errors, fix them and go back to step 3.
5. **Hand over** with the report below. The user then tests by hand in Gaming Mode. When they report a problem, start
   again at step 1.

### Deploying

`~/homebrew/plugins` belongs to root, so deploy needs the user's sudo password.

- If you have a private secret prompt that saves the value to a file, ask for the sudo password that way and run
  `npm run deploy -- --sudo-password-file <file>`. Never ask for the password in chat, print it, or save it in the repo.
- Otherwise don't try to get around sudo. Run `npx decky-kit package --test --label <short-change-name>`, then ask the
  user to run `npm run deploy` themselves, or to install that ZIP from Decky → Settings → Developer → Install Plugin from
  ZIP File.
- If the user says the new build is broken, `npx decky-kit rollback` puts back the copy deploy replaced.

### Report at the end of every change

- **Changed:** what you changed and why, with the main files.
- **Check:** whether `npm run check` passed, or exactly which step fails and why you stopped.
- **Build:** whether it is deployed, or the path of the test ZIP.
- **Test on the Deck:** a short numbered checklist for *this* change. Say what to do in Gaming Mode, what "working"
  looks like, and which edge cases to try, including anything you could not check automatically.

### Guardrails

- **Don't weaken the checks to get a pass.** Don't delete, skip or loosen tests, and don't hide real type errors with
  `@ts-ignore` or `any`. Don't change `decky.strict`, `decky.policy` or the kit's `policy.json` unless asked. If a check
  looks wrong, stop and explain why.
- Don't edit or commit build output: `dist/`, `build/`, `test-builds/`.
- Change dependencies only with npm, never by editing `package-lock.json`, and say why you added one. Frontend
  dependencies are bundled into `dist/index.js`, so keep it small. React and `@decky/ui` come from Steam at runtime and
  must stay external.
- **Backend:** there is no pip on the Deck. Code may use only the standard library, `decky`, and modules shipped in
  `py_modules/`. It must parse as Python 3.11, and `main.py` must keep `class Plugin`. Log with `decky.logger`. Never log
  tokens, API keys or personal data.
- **User data:** settings live in `~/homebrew/settings/{{slug}}/` and data in `~/homebrew/data/{{slug}}/`. Never lose
  them. When a stored format changes, migrate the old one.
- Leave other plugins in `~/homebrew/plugins` alone. Restart Decky only through `npm run deploy` or `rollback`.
- **Git:** commit only when asked, following the style of `git log`. Never push, tag, release or bump the version
  unless asked.
- **Releases (only when asked):**
  1. Run `npm version <x.y.z> --no-git-tag-version` and update the CHANGELOG if there is one.
  2. Run `npm run check`.
  3. Commit as `vX.Y.Z: <summary>`.
  4. Create an annotated tag `vX.Y.Z` whose message is the user-facing release notes. CI publishes them as the GitHub
     release and rejects a tag that doesn't match `package.json`.

### Debugging

- Backend log: the newest file in `~/homebrew/logs/{{slug}}/`.
- Frontend: turn on Decky → Settings → Developer → Allow Remote CEF Debugging, then open `chrome://inspect` against the
  Deck on port 8081.
- `npx decky-kit verify` explains packaging problems.
