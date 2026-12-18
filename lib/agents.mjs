// Agent instructions shared by every plugin. Each plugin's AGENTS.md holds a
// managed copy of templates/agents-shared.md between the markers below, plus
// its own notes outside them. Codex, opencode and Antigravity read AGENTS.md
// directly; CLAUDE.md (Claude Code) and GEMINI.md (Gemini CLI) import it with
// "@AGENTS.md". Antigravity also loads GEMINI.md but only understands
// @[label](path) includes, so the line is inert there and nothing loads twice.
import fs from "node:fs";
import path from "node:path";
import { KIT_ROOT } from "./project.mjs";

const BEGIN = "<!-- decky-kit:begin — managed by decky-plugin-kit. Edit templates/agents-shared.md in the kit, then run `npx decky-kit agents`. -->";
const END = "<!-- decky-kit:end -->";
const BLOCK = /<!-- decky-kit:begin[^\n]*-->[\s\S]*?<!-- decky-kit:end -->/;
const IMPORT = "@AGENTS.md";
const IMPORTERS = ["CLAUDE.md", "GEMINI.md"];

function pluginName(project) {
  try {
    return JSON.parse(fs.readFileSync(path.join(project.root, "plugin.json"), "utf8")).name ?? project.slug;
  } catch {
    return project.slug;
  }
}

export function sharedBlock(project) {
  const body = fs
    .readFileSync(path.join(KIT_ROOT, "templates/agents-shared.md"), "utf8")
    .trim()
    .replaceAll("{{slug}}", project.slug)
    .replaceAll("{{name}}", pluginName(project));
  return `${BEGIN}\n${body}\n${END}`;
}

/** Problems with the agent instructions, as messages. Empty when up to date. */
export function agentsProblems(project) {
  const agents = path.join(project.root, "AGENTS.md");
  const problems = [];
  if (!fs.existsSync(agents)) {
    problems.push("AGENTS.md is missing. Run `npx decky-kit agents` to create it");
  } else {
    const block = fs.readFileSync(agents, "utf8").match(BLOCK)?.[0];
    if (!block) problems.push("AGENTS.md has no decky-kit section. Run `npx decky-kit agents` to add it");
    else if (block !== sharedBlock(project)) problems.push("AGENTS.md's decky-kit section is out of date. Run `npx decky-kit agents`");
  }
  for (const name of IMPORTERS) {
    const file = path.join(project.root, name);
    if (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").split(/\r?\n/).includes(IMPORT)) {
      problems.push(`${name} does not import AGENTS.md (a line reading ${IMPORT}). Run \`npx decky-kit agents\``);
    }
  }
  return problems;
}

/** Create or update AGENTS.md, CLAUDE.md and GEMINI.md. Returns the files it changed. */
export function syncAgents(project) {
  const changed = [];
  const agents = path.join(project.root, "AGENTS.md");
  const block = sharedBlock(project);
  let text;
  if (!fs.existsSync(agents)) {
    text = `# Agent instructions: ${pluginName(project)}\n\n${block}\n\n## This plugin\n\n<!-- Layout, rules and what to test on the Deck for this plugin. -->\n`;
  } else {
    const old = fs.readFileSync(agents, "utf8");
    if (BLOCK.test(old)) text = old.replace(BLOCK, () => block);
    else {
      const heading = old.match(/^# .*\n+/);
      text = heading ? `${heading[0]}${block}\n\n${old.slice(heading[0].length)}` : `${block}\n\n${old}`;
    }
    if (text === old) text = undefined;
  }
  if (text !== undefined) {
    fs.writeFileSync(agents, text);
    changed.push("AGENTS.md");
  }

  for (const name of IMPORTERS) {
    const file = path.join(project.root, name);
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    if (existing === undefined) {
      fs.writeFileSync(file, `${IMPORT}\n`);
      changed.push(name);
    } else if (!existing.split(/\r?\n/).includes(IMPORT)) {
      fs.writeFileSync(file, `${existing.replace(/\n*$/, "\n\n")}${IMPORT}\n`);
      changed.push(name);
    }
  }
  return changed;
}
