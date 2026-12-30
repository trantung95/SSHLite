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
 * The empty line keeps the mark on a line of its own: lxcfs can cut the last line break off a file.
 */
export function withSections(nonce: string, script: string): string {
  return `M=:${nonce}; L=$LC_ALL; LC_ALL=C; export LC_ALL; E() { echo; echo "===$1$M==="; }; `
    + script.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
}

/**
 * "W SECONDS PID..." ends those processes when the time is up; "kill $w" calls it off. The trap
 * takes the sleep along, which would otherwise stay on the server until its time is over. Often
 * that sleep has only just been started: "s=$!" would not have run yet, and until it is a sleep
 * it is a copy of the shell, which loses every signal that has a trap. Hence $! and -9.
 * A process that waits for a stuck disk outlives even kill -9; the signal ends the "wait" for it.
 * Bash can lose that signal, above all when the process that sent it ends at the same moment.
 * So it stays, and sends the signal every second until it is called off.
 */
export const WATCHDOG =
  "trap : USR1; W() { (trap 'kill -9 $!; exit' TERM; sleep $1 & shift; wait $!; kill -9 $*; while kill -USR1 $$; do sleep 1 & wait $!; done) >/dev/null 2>&1 & w=$!; };";

/**
 * Sets $D to every df, du and zfs of this account that waits for a disk (state D), as
 * "[df -kP /mnt/a ][du ... ]". Other accounts could give a process any name and arguments.
 * Not from ps, which some servers do not have and which hides letters that are not ASCII. What
 * comes before the name can differ: "[/usr/bin/coreutils ... /usr/bin/df -kP /mnt/a ]".
 */
export const WAITING =
  "D=; set +f; for f in /proc/[0-9]*; do x=; read -r x < $f/stat; y=${x#* (}; case \"${y%) *}/${x##*) }\" in df/D*|du/D*|zfs/D*) [ -O $f ] && D=\"$D[$(tr '\\0' ' ' < $f/cmdline)]\";; esac; done 2>/dev/null; set -f;";

export type Sections = Map<string, string>;

export function readSections(output: string, nonce: string): Sections {
  const sections: Sections = new Map();
  const mark = new RegExp(`(?:^|\\n{1,2})===([A-Z]+\\d?):${nonce}===(?:\\r?\\n|$)`, 'g');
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
