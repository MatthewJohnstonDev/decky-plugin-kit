const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));

export const red = paint(31);
export const green = paint(32);
export const yellow = paint(33);
export const dim = paint(2);
export const bold = paint(1);

/** An expected failure: printed without a stack trace. */
export class KitError extends Error {}

export function heading(text) {
  console.log(`\n${bold(`▶ ${text}`)}`);
}

/**
 * Print findings from verify and return the number of errors.
 * @param {{level: "error" | "warn", code: string, message: string}[]} findings
 */
export function printFindings(findings) {
  let errors = 0;
  for (const f of findings) {
    if (f.level === "error") {
      errors += 1;
      console.log(`  ${red("✖")} ${f.message} ${dim(`[${f.code}]`)}`);
    } else {
      console.log(`  ${yellow("⚠")} ${f.message} ${dim(`[${f.code}]`)}`);
    }
  }
  const warnings = findings.length - errors;
  if (findings.length === 0) console.log(`  ${green("✔")} no problems found`);
  else console.log(`  ${errors ? red(`${errors} error(s)`) : green("0 errors")}, ${warnings ? yellow(`${warnings} warning(s)`) : "0 warnings"}`);
  return errors;
}
