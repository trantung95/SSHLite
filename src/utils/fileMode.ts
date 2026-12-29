/** Unix permission bits: as text, as octal number, and the change for everything in a folder. */

export const SPECIAL_BITS = 0o7000;
const CLASSES = [
  { who: 'u', shift: 6, special: 0o4000, letter: 's' },
  { who: 'g', shift: 3, special: 0o2000, letter: 's' },
  { who: 'o', shift: 0, special: 0o1000, letter: 't' },
] as const;

/** Like `ls -l` without the type: "rwsr-xr-t". */
export function modeText(mode: number): string {
  return CLASSES.map(({ shift, special, letter }) => {
    const bits = mode >> shift;
    const run = mode & special ? (bits & 1 ? letter : letter.toUpperCase()) : (bits & 1 ? 'x' : '-');
    return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${run}`;
  }).join('');
}

/** The opposite of modeText(). */
export function modeFromText(text: string): number | undefined {
  if (!/^(?:[-r][-w][-xsS]){2}[-r][-w][-xtT]$/.test(text)) { return undefined; }
  return CLASSES.reduce((mode, { shift, special }, i) => {
    const [read, write, run] = text.slice(i * 3);
    const bits = (read === 'r' ? 4 : 0) | (write === 'w' ? 2 : 0) | (/[xst]/.test(run) ? 1 : 0);
    return mode | (bits << shift) | (/[st]/i.test(run) ? special : 0);
  }, 0);
}

/** "644", or "4755" with a special bit. */
export const octalText = (mode: number): string => (mode & 0o7777).toString(8).padStart(3, '0');

/** A folder was changed from one mode to another, and everything in it follows. */
export interface FolderChange {
  from: number;
  to: number;
}

/**
 * The mode of something inside that folder. A file can be run afterwards only if it could before.
 * Set user, set group and sticky stay as they are, except where the user changed them for the folder:
 * then they change for the folders in it, never for files, where they mean something else.
 */
export function modeInside(current: number, { from, to }: FolderChange, isFolder: boolean): number {
  const canRun = isFolder || (current & 0o111) !== 0;
  const plain = to & (canRun ? 0o777 : 0o666);
  const changed = isFolder ? (from ^ to) & SPECIAL_BITS : 0;
  return plain | (current & SPECIAL_BITS & ~changed) | (to & changed);
}

/** The same as modeInside(), as an argument for chmod. "=" is not used because it clears set user and set group. */
export function chmodInside({ from, to }: FolderChange, isFolder: boolean): string {
  const run = isFolder ? 'x' : 'X';
  const add: string[] = [];
  const remove: string[] = [];
  for (const { who, shift } of CLASSES) {
    const bits = (to >> shift) & 7;
    const letters = (wanted: number, runLetter: string): string =>
      `${wanted & 4 ? 'r' : ''}${wanted & 2 ? 'w' : ''}${wanted & 1 ? runLetter : ''}`;
    if (bits) { add.push(`${who}+${letters(bits, run)}`); }
    if (bits !== 7) { remove.push(`${who}-${letters(~bits & 7, 'x')}`); }
  }
  const special = isFolder
    ? CLASSES.filter((c) => (from ^ to) & c.special).map((c) => `${c.letter === 't' ? 'a' : c.who}${to & c.special ? '+' : '-'}${c.letter}`)
    : [];
  // Adding first: "X" asks whether anyone can run the file, before that is taken away
  return [...add, ...remove, ...special].join(',');
}
