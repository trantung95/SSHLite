/** Which files are archives that "Extract Here" can open. */
export type ArchiveKind = 'tar' | 'tar.gz' | 'tar.bz2' | 'tar.xz' | 'zip' | 'gz';

const ENDINGS: ReadonlyArray<[RegExp, ArchiveKind]> = [
  [/\.(tar\.gz|tgz)$/i, 'tar.gz'],
  [/\.tar\.bz2$/i, 'tar.bz2'],
  [/\.tar\.xz$/i, 'tar.xz'],
  [/\.tar$/i, 'tar'],
  [/\.zip$/i, 'zip'],
  [/\.gz$/i, 'gz'],
];

/** `base` is the name without the ending: the name of the new folder. */
export function archiveOf(name: string): { kind: ArchiveKind; base: string } | undefined {
  for (const [ending, kind] of ENDINGS) {
    if (ending.test(name)) {
      const base = name.replace(ending, '');
      return { kind, base: /^\.{0,2}$/.test(base) ? 'archive' : base };
    }
  }
  return undefined;
}
