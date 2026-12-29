import { randomBytes } from 'crypto';

/**
 * Sections of one command's output. Each starts with a line that holds a random word, so that
 * nothing the server prints (a process name, a login banner) can pass for the start of one.
 * The word is also how the monitor recognises its own processes.
 */
export function makeNonce(): string {
  return randomBytes(12).toString('hex');
}

/**
 * The script with "E NAME" to start a section. Numbers and words come out the same in every
 * language; $L is the language of the account, for text that is shown to the user.
 * Lines are joined because csh accepts no line break in quotes: every line must end a command.
 */
export function withSections(nonce: string, script: string): string {
  return `M=:${nonce}; L=$LC_ALL; LC_ALL=C; export LC_ALL; E() { echo "===$1$M==="; }; `
    + script.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
}

/**
 * "W SECONDS PID..." ends those processes when the time is up; "kill $w" calls it off. The trap
 * takes the sleep along, which would otherwise stay on the server until its time is over.
 */
export const WATCHDOG =
  "W() { (trap 'kill $s; exit' TERM; sleep $1 & s=$!; shift; wait $s; kill -9 $*) >/dev/null 2>&1 & w=$!; };";

export type Sections = Map<string, string>;

export function readSections(output: string, nonce: string): Sections {
  const sections: Sections = new Map();
  const mark = new RegExp(`(?:^|\\n)===([A-Z]+\\d?):${nonce}===(?:\\r?\\n|$)`, 'g');
  let name: string | undefined;
  let start = 0;
  for (let match = mark.exec(output); match; match = mark.exec(output)) {
    if (name) { sections.set(name, output.slice(start, match.index)); }
    name = match[1];
    start = mark.lastIndex;
    // The line break before the next mark belongs to it, also when this section is empty.
    if (match[0].endsWith('\n')) { mark.lastIndex--; }
  }
  if (name) { sections.set(name, output.slice(start)); }
  return sections;
}

export function linesOf(sections: Sections, name: string): string[] {
  return (sections.get(name) ?? '').split('\n').filter((line) => line.trim());
}
