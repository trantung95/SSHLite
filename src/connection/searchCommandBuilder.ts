// src/connection/searchCommandBuilder.ts
//
// Pure command builders for remote file search. NO ssh2 / vscode imports — every
// function here is a deterministic string transform so it can be unit-tested
// without a real connection. SSHConnection.searchFiles() consumes these.
//
// Design goals:
//   - Every server and every tool returns the same rows for the same query (LITE: true
//     data, no missing). For file contents, find picks the files and grep or ripgrep only
//     reads them, so include, exclude, links and hidden files behave alike everywhere.
//   - The "legacy" tier (plain find and grep) uses only options that busybox, BSD and GNU
//     share. It is what `forceLegacy` produces and what the runtime fallback re-executes
//     after a native tool fails.
//   - The native tiers (ripgrep, fd, parallel grep, plocate/locate) change SPEED,
//     not results. They are selected from a RemoteSearchTools profile discovered by probing
//     the server once per connection.
//   - Commands are POSIX sh on one line; SSHConnection runs them with shCommand(), because
//     the account's login shell can be fish or csh.

/** ripgrep / fd / xargs flavor classification from `--version` output. */
export type ToolFlavor = 'gnu' | 'other' | 'unknown';

/** Operating-system family of the remote server (from `uname -s`). */
export type ServerOS = 'linux' | 'darwin' | 'bsd' | 'windows' | 'unknown';

/** Which concrete tool a built command invokes — drives parsing + fallback. */
export type SearchTool =
  | 'grep' // find | xargs grep, one process
  | 'rg' // ripgrep
  | 'find' // legacy find (with -prune)
  | 'fd' // fd / fdfind
  | 'xargs-grep' // the same with parallel GNU greps (multi-core)
  | 'locate'; // plocate / locate (opt-in indexed)

/**
 * Capabilities + fingerprint of a remote server's search tooling, discovered by
 * a single probe exec and cached for the connection lifetime. A tool whose path
 * is `undefined` is either absent or was marked degraded after a runtime failure.
 */
export interface RemoteSearchTools {
  os: ServerOS;
  /** CPU count from `nproc`; used to size `xargs -P` and clamp the worker pool. */
  nproc: number;
  grepFlavor: ToolFlavor;
  xargsFlavor: ToolFlavor;
  rg?: string;
  fd?: string;
  plocate?: string;
  locate?: string;
  /** Epoch ms when the probe completed (diagnostics only). */
  detectedAt?: number;
  /** Tool names disabled after a runtime failure (diagnostics only). */
  degraded?: string[];
}

/** Profile used when native tools are off or detection failed: nothing is assumed. */
export const LEGACY_TOOLS: RemoteSearchTools = {
  os: 'unknown',
  nproc: 1,
  grepFlavor: 'unknown',
  xargsFlavor: 'unknown',
};

/**
 * The tools that root may start. They were looked up in the PATH of the user, which can hold a
 * folder that the user can write to: ~/.cargo/bin, or /usr/local/bin with Homebrew. The others go by the PATH of sudo.
 */
export function toolsForRoot(tools: RemoteSearchTools): RemoteSearchTools {
  const own = (tool?: string) => (tool && /^\/(usr\/)?s?bin\/[^/]+$/.test(tool) ? tool : undefined);
  return { ...tools, rg: own(tools.rg), fd: own(tools.fd), plocate: own(tools.plocate), locate: own(tools.locate) };
}

export interface ContentSearchOpts {
  pattern: string;
  searchPaths: string[];
  caseSensitive: boolean;
  regex: boolean;
  wholeWord: boolean;
  /** Raw comma-separated include globs (e.g. "*.ts, *.js"). */
  filePattern: string;
  /** Raw comma-separated exclude globs (e.g. "node_modules, *.log"). */
  excludePattern: string;
  /** Already-validated positive integer, or 0 for unlimited. */
  maxResults: number;
  /** The folder that patterns with a path start at, when searchPaths is a folder below it. */
  patternRoot?: string;
  /**
   * The search is followed while it runs: at most this many processes or threads read files, rows
   * leave the server when they are found, and stderr tells how many files were read (FILES_READ).
   */
  workers?: number;
}

export interface FilenameSearchOpts {
  pattern: string;
  /** The pattern is the whole name, not a part of it. */
  wholeName?: boolean;
  searchPaths: string[];
  caseSensitive: boolean;
  /** Raw comma-separated include globs, matched against the found path. */
  filePattern?: string;
  excludePattern: string;
  maxResults: number;
  findType: 'f' | 'd' | 'both';
  /** As for ContentSearchOpts. */
  patternRoot?: string;
  /** Threads that fd may use. */
  workers?: number;
}

export interface BuiltSearchCommand {
  command: string;
  tool: SearchTool;
  /**
   * True for rg / fd / xargs-grep / locate — commands that may fail at
   * runtime in a way the legacy tier would not (missing flag, broken binary); the
   * caller then re-runs the legacy command once.
   */
  isNative: boolean;
}

// ---------------------------------------------------------------------------
// Escaping + normalization (shared)
// ---------------------------------------------------------------------------

/**
 * Escape a string for embedding inside single quotes in a POSIX shell. Single
 * quotes prevent ALL expansion; the only character needing care is the single
 * quote itself, closed and reopened as '\''. This is the project-wide convention
 * for every remote command (moved verbatim from SSHConnection.searchFiles).
 */
export function escapeForSingleQuotes(str: string): string {
  return str.replace(/'/g, "'\\''");
}

/** Wrap a value in single quotes after escaping. */
function q(str: string): string {
  return `'${escapeForSingleQuotes(str)}'`;
}

/** Validate maxResults: positive integer, or 0 for unlimited. */
export function validateMaxResults(maxResults: number): number {
  return maxResults === 0 ? 0 : Math.max(1, Math.floor(Number(maxResults) || 2000));
}

/**
 * End a search when its input ends: the caller sends one line and leaves the input open. A signal is
 * not enough to cancel a command: OpenSSH refuses it for root, and before 7.9 for everybody. But every
 * server closes the input when the channel or the connection is closed. A server that gives a command
 * no input sends no line, and then nobody watches.
 *
 * Only processes that this script has started are ended. /proc/N/status and not .../stat, where the
 * name of a process can hold a line break and look like another process.
 */
export function endWithInput(script: string): string {
  const parents = `if [ -r /proc/self/status ]; then cat /proc/[0-9]*/status | sed -n 's/^PP*id://p'; else ps -A -o pid= -o ppid=; fi`;
  const endAll = `l=$(${parents}); k=" $$ "; n=; while [ "$n" != "$k" ]; do n=$k; set -- $l; `
    + `while [ $# -gt 1 ]; do case "$k" in *" $1 "*) ;; *" $2 "*) k="$k$1 ";; esac; shift 2; done; done; trap '' TERM; kill $k`;
  return `exec 3<&0 </dev/null; { read -r x && { read -r x || { ${endAll}; }; }; } <&3 >/dev/null 2>&1 & `
    + `trap "kill $! 2>/dev/null" EXIT; ${script}`;
}

// ---------------------------------------------------------------------------
// Include / exclude patterns
//
// One meaning on every server and for any worker count: a pattern without "/" is a
// file or folder name at any depth; a pattern with "/" is a path at any depth below the
// search folder, or directly in it when it starts with "/" or "./". find applies them on
// the server (-name / -regex); createPathFilter() is the same rule for the client.
// ---------------------------------------------------------------------------

/** Split a comma-separated list, but not at the commas inside {a,b}; then expand the braces. */
function splitPatterns(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of raw) {
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    if (ch === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.map((p) => p.trim()).filter(Boolean).flatMap(expandBraces);
}

function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  if (open < 0) return [glob];
  let depth = 0;
  let from = open + 1;
  const parts: string[] = [];
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === '{') depth++;
    else if (glob[i] === '}') depth--;
    if ((glob[i] === ',' && depth === 1) || depth === 0) {
      parts.push(glob.slice(from, i).trim());
      from = i + 1;
      if (depth === 0) {
        const tail = glob.slice(i + 1);
        return parts.flatMap((p) => expandBraces(glob.slice(0, open) + p + tail));
      }
    }
  }
  return [glob]; // no closing brace: a literal name
}

/** Escape text for a regex that find (GNU, busybox, BSD) and JavaScript read the same way. */
function escapeForSharedRegex(text: string): string {
  return text.replace(/[.*+?$(){}|[]/g, '[$&]').replace(/[\\^]/g, '\\$&');
}

/** Where the [...] that starts at `open` ends, or -1. A "]" in first place and one in [:digit:] do not end it. */
function bracketEnd(glob: string, open: number): number {
  let i = open + (/[!^]/.test(glob[open + 1] ?? '') ? 2 : 1);
  if (glob[i] === ']') i++;
  for (; i < glob.length; i++) {
    const named = /^\[:\w+:\]/.exec(glob.slice(i));
    if (named) i += named[0].length - 1;
    else if (glob[i] === ']') return i;
  }
  return -1;
}

/** ASCII, as in ripgrep. None starts with "!", which would mean "not" in first place, or holds a "/", which no name has. */
const NAMED_CLASSES: Record<string, string> = {
  alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', xdigit: '0-9a-fA-F', space: '\t-\r ', blank: '\t ',
  punct: ':-@!-.[-`{-~', cntrl: '\x01-\x1f\x7f', print: ' -.0-~', graph: '"-.0-~!',
};

/** Write [[:digit:]] as [0-9]: find -name knows these names, but find -regex and JavaScript do not. */
function expandNamedClasses(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const end = glob[i] === '[' ? bracketEnd(glob, i) : -1;
    if (glob[i] === '\\') {
      out += glob.slice(i, i + 2);
      i++;
    } else if (end > 0) {
      out += glob.slice(i, end + 1).replace(/\[:(\w+):\]/g, (m, name: string) => NAMED_CLASSES[name] ?? m);
      i = end;
    } else {
      out += glob[i];
    }
  }
  return out;
}

/** One path segment of a glob as a regex, in the syntax shared by find -regex and JavaScript. */
function globToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i - 1] !== '*') out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '\\' && i + 1 < glob.length) {
      out += escapeForSharedRegex(glob[++i]);
    } else if (ch === '[' && bracketEnd(glob, i) > 0) {
      const end = bracketEnd(glob, i);
      out += '[' + glob.slice(i + 1, end).replace(/^!/, '^') + ']';
      i = end;
    } else {
      out += escapeForSharedRegex(ch);
    }
  }
  return out;
}

/**
 * The same regex for JavaScript. Without the u flag "[^/]" is half of an emoji; with it, a "]"
 * or a backslash that find takes as it is has to be escaped. An impossible range as in "[z-a]"
 * matches nothing, as in find.
 */
function toJsRegex(shared: string, flags: string): RegExp {
  const source = shared.replace(/\[(\^?)(\]?[^\]]*)\]|\\.|\]/gs, (found, not: string, body?: string) => {
    if (body === undefined) return found === ']' ? '\\]' : found;
    return `[${not}${body.replace(/\\(.)|[[\]\\]/gs, (m, escaped?: string) => (
      escaped === undefined || /[[\]\\^-]/.test(escaped) ? `\\${escaped ?? m}` : escaped))}]`;
  });
  try {
    return new RegExp(`^${source}$`, `${flags}u`);
  } catch {
    return /(?!)/;
  }
}

/** A parsed include/exclude pattern: a name at any depth, or regexes for "/path/below/folder". */
interface PathPattern {
  name?: string;
  regexes?: string[];
  /** The regexes as patterns for find -path, when that means the same (its * also matches "/"). */
  globs?: string[];
  /** The one search folder that it is for; without it, for all. */
  root?: string;
  /** Everything below a folder that an include pattern names. */
  below?: boolean;
}

/**
 * The patterns mean the same as in VS Code: an include pattern that names a folder asks for all
 * below it, a "/" at the end says nothing, ".ts" is "*.ts" (a name that starts with a dot is "./.env"
 * or "**\/.env"), and a path that starts with a search folder (`roots`) is taken from there. Any other
 * path that starts with "/" or "./" starts at the search folder.
 */
function parsePatterns(raw: string, kind: 'include' | 'exclude', roots: string[] = []): PathPattern[] {
  return splitPatterns(raw).flatMap((pattern): PathPattern[] => {
    let p = expandNamedClasses(pattern);
    const root = roots.map(stripTrailingSlash)
      .filter((r) => r !== '/' && (p === r || p.startsWith(`${r}/`)))
      .sort((a, b) => b.length - a.length)[0];
    if (root) p = p.slice(root.length).replace(/^\/+/, '/');
    // The search folder itself
    if (/^\.?\/*$/.test(p)) return kind === 'include' ? [{ regexes: ['', '/.*'], globs: ['', '/*'], root }] : [];
    let anchored = false;
    if (/^\.?\//.test(p)) {
      anchored = true;
      p = p.replace(/^\.?\/+/, '');
    } else if (p.startsWith('.')) {
      p = `*${p}`;
    }
    p = p.replace(/\/+$/, '');
    while (p.startsWith('**/')) {
      anchored = false;
      p = p.slice(3);
    }
    if (kind === 'include') p = p.replace(/(^|\/)\*$/, '$1**'); // all in a folder and all below that
    const one = parsePath(p, anchored, root);
    return kind === 'exclude' || /^\*+$/.test(p) || p.endsWith('/**') ? [one]
      : [one, { ...parsePath(`${p}/**`, anchored, root), below: true }];
  });
}

function parsePath(p: string, anchored: boolean, root?: string): PathPattern {
  if (!anchored && !p.includes('/')) return { name: p.replace(/\*{2,}/g, '*') };

  // "a/**/b" is a/b as well as a/x/b, and find has no optional group that works everywhere.
  const variantsWith = (any: string, translate: (segment: string) => string): string[] => {
    let variants: string[] = [''];
    p.split('/').forEach((segment, i, all) => {
      const add = (v: string, s: string) => (i === 0 ? s : `${v}/${s}`);
      variants = segment === '**'
        ? variants.flatMap((v) => (i < all.length - 1 ? [v, add(v, any)] : [add(v, any)]))
        : variants.map((v) => add(v, translate(segment)));
    });
    return variants;
  };
  const variants = variantsWith('.*', globToRegex);
  const globs = variantsWith('*', (segment) => segment);
  // At any depth, a * at the start of the first name may match folders as well
  const simple = p.split('/').every((segment, i) => segment === '**'
    || !/[*?[\\]/.test(i === 0 && !anchored ? segment.replace(/^\*/, '') : segment));
  return {
    regexes: variants.map((v) => `${anchored ? '' : '.*'}/${v}`),
    globs: simple ? globs.map((v) => `${anchored ? '' : '*'}/${v}`) : undefined,
    root,
  };
}

export interface PathFilter {
  /** Is this file (path relative to the search folder) asked for by the include patterns? */
  includes(relativePath: string): boolean;
  /** Is this file or folder itself excluded? The caller must not look inside an excluded folder. */
  excludes(relativePath: string): boolean;
  /** Would a live search return this file: included, and neither it nor a folder above it excluded? */
  accepts(relativePath: string): boolean;
}

/** `root` is the search folder, for patterns that are written as a whole path. */
export function createPathFilter(includePatterns: string, excludePatterns: string, root = ''): PathFilter {
  const compile = (raw: string, kind: 'include' | 'exclude') => {
    const patterns = parsePatterns(raw, kind, root ? [root] : []);
    const tests = patterns.map((p) => ({
      onName: p.name !== undefined,
      regexes: (p.name !== undefined ? [globToRegex(p.name)] : p.regexes!).map((r) => toJsRegex(r, 's')),
    }));
    return (rel: string) => {
      const name = rel.slice(rel.lastIndexOf('/') + 1);
      return tests.some((t) => t.regexes.some((r) => r.test(t.onName ? name : '/' + rel)));
    };
  };
  const include = compile(includePatterns, 'include');
  const all = splitPatterns(includePatterns).length === 0;
  const includes = (rel: string) => all || include(rel);
  const excludes = compile(excludePatterns, 'exclude');
  return {
    includes,
    excludes,
    accepts: (rel) => includes(rel) && !rel.split('/').some((_, i, parts) => excludes(parts.slice(0, i + 1).join('/'))),
  };
}

/** The live filename search ("*query*", where * and ? are wildcards) as a client-side test. */
export function createNameMatcher(query: string, caseSensitive: boolean, wholeName = false): (name: string) => boolean {
  const regex = toJsRegex(globToRegex(nameGlob(query, wholeName)), caseSensitive ? 's' : 'is');
  return (name) => regex.test(name);
}

function nameGlob(query: string, wholeName = false): string {
  const glob = query.replace(/[\\[\]]/g, '\\$&');
  return wholeName ? glob : `*${glob}*`;
}

function stripTrailingSlash(path: string): string {
  return path.replace(/(.)\/+$/, '$1');
}

function escapeGlob(text: string): string {
  return text.replace(/[*?[\]\\]/g, '\\$&');
}

/** Sets r for a find that knows -regex; the one of OpenBSD does not. */
const KNOWS_REGEX = `r=$(find / -prune -regex '.*' 2>/dev/null); `;

/** OpenBSD's find has no -regex: -path where it can say the same; else find fails, and that is reported. */
function patternExpr(patterns: PathPattern[], bases: string[]): string {
  const roots = bases.map((b) => (b === '/' ? '' : b));
  const tests = patterns.flatMap((p) => (p.name !== undefined
    ? [`-name ${q(p.name)}`]
    : (p.root ? [p.root] : roots).flatMap((b) => (p.globs
      ? p.globs.map((g) => `-path ${q(escapeGlob(b) + g)}`)
      : p.regexes!.map((r) => `-regex ${q(escapeForSharedRegex(b) + r)}`)))));
  return tests.join(' -o ');
}

/** Tells on stderr, by its number, of a start path that is no file and no folder (also a link to nothing, a pipe). */
const NOT_FOUND = 'SSHLITE_NOT_FOUND';
const checkStarts = (searchPaths: string[]) => `set -- ${searchPaths.map((p) => q(stripTrailingSlash(p))).join(' ')}; `
  + `i=0; for p do [ -d "$p" ] || [ -f "$p" ] || echo "${NOT_FOUND} $i" >&2; i=$((i+1)); done; `;

/** What find looks for: 'f' files, 'd' folders. A link counts as what it leads to. */
const FIND_TYPES = {
  f: { type: '-type f', link: '-f' },
  d: { type: '-type d', link: '-d' },
  both: { type: '\\( -type f -o -type d \\)', link: '-e' },
};

/** The sh loop that prints those of its arguments that lead to a file (or folder), with a NUL byte after each. */
function printExisting(test: string, before = ''): string {
  return `sh -c 'for f do [ ${test} "$f" ] && printf "${before}%s\\0" "$f"; done' sh`;
}

/**
 * One name per line for head and for the parser: a line break inside a name changes places
 * with the NUL byte that ends the name. The parser changes it back.
 */
const NAMES_AS_LINES = ` | tr '\\n\\000' '\\000\\n'`;

/**
 * find, tr and head keep names back until they have a full block (4 KB) of them, so a few names in
 * millions of files would only come at the end. stdbuf (GNU) makes them write each name.
 */
const WRITE_AT_ONCE = `each=; line=; if stdbuf -oL true 2>/dev/null; then each='stdbuf -o0'; line='stdbuf -oL'; fi; `;

/** On stderr after every batch of files that a tool has read: this, a space and the number of files. */
export const FILES_READ = 'SSHLITE_FILES_READ';

/**
 * xargs that tells after every batch how many files were read. It ends when a batch was killed (the
 * limit is reached, or no memory) and when nobody listens any more (cancel, lost connection).
 */
function xargsWithProgress(options: string, tool: string, command: string): string {
  const batch = `${command} "$@"; c=$?; [ $c -lt 128 ] || { echo "${tool}: terminated by signal $((c-128))" >&2; exit 255; }; `
    + `echo "${FILES_READ} $#" >&2 || exit 255`;
  return `xargs -0${options} sh -c ${q(batch)} sh`;
}

/** Files per process when several share the work: few enough to spread it and to stop soon after a cancel. */
const PARALLEL_BATCH = 1000;
/**
 * Files with rows per printing process. The filler of parallelBatches() has to be one write:
 * BusyBox writes 1,024 bytes at a time, and a name of another process could come in between.
 */
const PRINT_BATCH = 100;
/** For find: larger than what grep reads first (32 KB or more), from which it tells whether a file is binary. */
const LARGER_THAN_FIRST_READ = '-size +63';
/** Longer texts are not looked for byte by byte: with their other letters they can exceed the 128 KB of one argument. */
const MAX_FOLDED = 5000;

/**
 * Batches that run side by side. Parallel greps write into one pipe and cut each other's longer
 * lines, so they only name the files with a match (--line-buffered: one short write each) and one
 * grep after them prints the rows. It gets its names in groups; the filler at the end of a batch
 * completes the last group, so that no row waits for the next batch, nor small files for larger ones.
 *
 * A file is text when the start of it has no zero byte; a later one (a log after a crash) does not
 * count. So one grep names the text files and `grep` reads those. Small files have no later part:
 * `forSmall`, a grep -I with the query, does both in one read. Larger files come with one more "/"
 * before their name, see buildFind().
 *
 * Programs on Alpine write 1,024 bytes at a time, and a line at a time, so a longer name and one with
 * a line break come out in parts. Such files come with two more "/": each is read alone and its name
 * goes through dd, which writes it at once.
 */
function parallelBatches(processes: number, grep: string, forSmall?: string): string {
  const ended = '[ $c -lt 128 ] || { echo "grep: terminated by signal $((c-128))" >&2; exit 255; }; ';
  // Mostly all files of a batch are small: then they need no loop, which takes the shell some milliseconds
  const sort = `s=; b=; i=0; n=0; m=; ${forSmall ? 'case "$*" in *//*|*/dev/null*) ;; *) s=\\"\\$@\\"; n=$#;; esac; [ $n != 0 ] || ' : ''}for f do i=$((i+1)); case "$f" in /dev/null) continue;; `
    + `///*) f=\${f#//}; { LC_ALL=C grep -qI -- '' "$f" && ${grep} "$f" >/dev/null; }; c=$?; ${ended}[ $c != 0 ] || { printf "%s\\0" "$f" | dd ibs=1024 obs=4096 2>/dev/null; m=1; };; `
    + `//*) b="$b \\"\\\${$i#/}\\"";; `
    + `*) ${forSmall ? 's="$s' : 'b="$b'} \\"\\\${$i}\\"";; esac; n=$((n+1)); done; `;
  const small = !forSmall ? '' : `small() { ${forSmall} "$@"; }; [ -z "$s" ] || { eval "small $s"; c=$?; `
    + `${ended}[ $c = 1 ] || m=1; }; `;
  const large = `large() { ${reportKilled('grep', `LC_ALL=C grep -lIZ --line-buffered -- '' /dev/null "$@"`)} | xargs -0r ${grep}; }; `;
  const readLarge = `[ -z "$b" ] || { eval "large $b"; c=$?; [ $c -lt 124 ] || exit 255; [ $c != 0 ] || m=1; }; `;
  const filler = `printf "/dev/null\\0%.0s" ${Array.from({ length: PRINT_BATCH - 1 }, (_, i) => i).join(' ')}`;
  const complete = `[ -z "$m" ] || ${filler}; `;
  const batch = `${large}${sort}${small && `${small}${complete}m=; `}${readLarge}${complete}echo "${FILES_READ} $n" >&2 || exit 255`;
  return `xargs -0 -P ${processes} -n ${PARALLEL_BATCH} sh -c ${q(batch)} sh`;
}

/** Run a program and say so when it was killed: sh does not everywhere, only xargs does. */
function reportKilled(tool: string, command: string): string {
  return `{ ${command}; c=$?; [ $c -lt 128 ] || echo "${tool}: terminated by signal $((c-128))" >&2; }`;
}

/**
 * find over the search folders ("$@", see checkStarts) with the include and exclude patterns
 * applied. Links are checked in one sh per batch; find writes out what it has before it starts a
 * program, so nothing mixes. A linked FOLDER is never entered (as grep -r and rg do), so link
 * loops cannot happen.
 *
 * `letters`: the patterns look at single letters, so find has to run in the locale of the command.
 * It then matches no name that is not UTF-8; those (and names with a line break, which "." does not
 * match either) are all let through, for the caller to check.
 * Else the bytes of the names are compared.
 *
 * `batch`: the names are for parallelBatches() with that many files each; needs GNU find. A larger
 * file gets one more "/" before its name, one whose name can come out in parts two.
 *
 * `atOnce`: write out every name when it is found; needs WRITE_AT_ONCE.
 */
function buildFind(
  searchPaths: string[],
  include: string,
  exclude: string,
  want: { type: keyof typeof FIND_TYPES; test?: string; letters: boolean; patternRoot?: string; batch?: number; atOnce?: boolean },
): string {
  const bases = searchPaths.map(stripTrailingSlash);
  const roots = want.patternRoot ? [stripTrailingSlash(want.patternRoot)] : bases;
  const excludes = parsePatterns(exclude, 'exclude', roots);
  const named = parsePatterns(include, 'include', roots);
  const includes = named.some((p) => p.name === '*') ? [] : named;
  let command = `${want.letters ? '' : 'LC_ALL=C '}${want.atOnce ? '$each ' : ''}find -H "$@" `;
  if (excludes.length > 0) {
    const filter = createPathFilter('', exclude);
    // The folder the user picked is searched, whatever its own name is.
    const keep = bases
      .filter((b) => filter.excludes(b.slice(b.lastIndexOf('/') + 1)))
      .map((b) => `! -path ${q(escapeGlob(b))} `)
      .join('');
    command += `\\( ${patternExpr(excludes, roots)} \\) ${keep}-prune -o `;
  }
  const notText = want.letters || includes.some((p) => p.regexes && !p.globs && !p.below) ? ` \${r:+-o ! -regex '.*'}` : '';
  let tests = '';
  if (includes.length > 0) {
    // What is only below a named folder must not fail where there is no -regex
    const optional = includes.filter((p) => p.below && !p.globs);
    const needed = includes.filter((p) => !optional.includes(p));
    tests += `\\( ${patternExpr(needed, roots)}${optional.length > 0 ? ` \${r:+-o ${patternExpr(optional, roots)}}` : ''}${notText} \\) `;
  }
  if (want.test) tests += notText ? `\\( ${want.test}${notText} \\) ` : `${want.test} `;
  const { type, link } = FIND_TYPES[want.type];
  // The filler after a big file fills its batch: big files must not wait for each other in one process.
  // Below 16 MB the reading is quicker than the start of a process
  // A letter has up to 4 bytes. "." matches neither a line break nor what is not UTF-8
  const inParts = `\\( -path '${'?'.repeat(want.letters ? 250 : 1000)}*' \${r:+-o ! -regex '.*'} \\)`;
  const print = want.batch
    ? `\\( ${inParts} -printf '//%p\\0' -o -size +32767 -exec sh -c 'printf "/%s\\0" "$1"; i=1; while [ $i -lt ${want.batch} ]; do printf "/dev/null\\0"; i=$((i+1)); done' sh {} \\; `
      + `-o ${LARGER_THAN_FIRST_READ} -printf '/%p\\0' -o -print0 \\)`
    : '-print0';
  // No parentheses around the last action: busybox never runs an -exec ... + inside them.
  const longLinks = want.batch ? ` -o ${tests}-type l ${inParts} -exec ${printExisting(link, '//')} {} +` : '';
  return reportKilled('find', `${want.batch || tests.includes('${r:+') ? KNOWS_REGEX : ''}${command}${tests}${type} ${print}${longLinks} -o ${tests}-type l -exec ${printExisting(link, want.batch ? '/' : '')} {} +`);
}

/** Does an include or exclude pattern ask for single letters, so that bytes are not enough? */
const looksAtLetters = (patterns: string) => /[?[]/.test(patterns);

// ---------------------------------------------------------------------------
// Locale
// ---------------------------------------------------------------------------

/**
 * Decide whether a content grep can safely run under `LC_ALL=C`, which skips
 * UTF-8 decoding and is materially faster on large inputs. ONLY safe when the
 * result set is provably unchanged:
 *   - NOT regex: in C locale, `.`/character classes change meaning on multibyte
 *     text and could MISS matches.
 *   - query is pure ASCII: a multibyte query byte-matches differently per locale.
 *   - case-sensitive OR no alphabetic chars: GNU grep -i Unicode-case-folds in a
 *     UTF-8 locale (e.g. U+212A KELVIN matches 'k'); C locale would silently drop
 *     such lines. Case-sensitive ASCII fixed-string search is byte-identical
 *     because UTF-8 is self-synchronizing.
 */
export function shouldUseCLocale(query: string, caseSensitive: boolean, regex: boolean): boolean {
  if (regex) return false;
  if (!isAscii(query)) return false;
  if (caseSensitive) return true;
  // Case-insensitive: safe only when there are no letters to case-fold.
  return !/[a-zA-Z]/.test(query);
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/** In a UTF-8 locale grep -i takes a few other letters for ASCII ones; under LC_ALL=C they must be written out. */
function withFoldedLetters(regex: string): string {
  return regex.replace(/i/gi, '(i|\u0130|\u0131)').replace(/k/gi, '(k|\u212a)').replace(/s/gi, '(s|\u017f)');
}

/**
 * Locale of a whole command. An SSH command usually runs without one, where grep and find
 * see "é" as two unknown bytes. LANGUAGE keeps the messages English for parseSearchStderr().
 * The locale that the account names may not be installed, and Red Hat 7 and its relatives have no
 * C.UTF-8. A server without the program "locale" (musl, busybox) knows only UTF-8.
 */
function localePrelude(cLocale: boolean): string {
  return 'LANGUAGE=en; export LANGUAGE; ' + (cLocale
    ? 'LC_ALL=C; export LC_ALL; '
    : 'u() { [ "$(locale charmap 2>/dev/null || echo UTF-8)" = UTF-8 ]; }; '
      + 'case "${LC_ALL:-${LC_CTYPE:-$LANG}}" in *[Uu][Tt][Ff]*) u;; *) false;; esac '
      + '|| { LC_ALL=C.UTF-8; export LC_ALL; u; } || { LC_ALL=en_US.UTF-8; u; } '
      + '|| for l in $(locale -a 2>/dev/null | grep -i utf); do LC_ALL=$l; u && break; done; ');
}

// ---------------------------------------------------------------------------
// Regular expressions
// ---------------------------------------------------------------------------

/**
 * "Whole word" as in VS Code: an end of the query that is a letter, digit or "_" must be at the edge
 * of a word; any other end may touch anything, so "foo(" finds foo(bar). `regex` is a regular
 * expression, where the first and last character of its text count.
 */
export function withWordEdges(regex: string): string {
  return regex.replace(/^(?=\w)/gm, '\\b').replace(/(?<=\w)$/gm, '\\b');
}

// A line can end in CR LF. As in VS Code the CR belongs to the line end: $ matches before it, and
// nothing else matches it. ripgrep has --crlf for that; for grep it is written into the expression.
const LINE_END = '\r?$';
/** A byte order mark at the start of a file is no text. In brackets, so that it also means no harm where bytes are compared. */
const BOM = '\ufeff';
/** \s without the line end, as in ripgrep. No range: grep -E of glibc has no order for these. */
const SPACES = ' \t\v\f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000';
/** The classes that hold the CR, without it. ASCII, as in ripgrep. */
const CLASSES_WITHOUT_CR: Record<string, string> = {
  '[:space:]': ' \t\v\f',
  '[:cntrl:]': '\x01-\x09\x0b\x0c\x0e-\x1f\x7f',
};

/** Does the expression have a range of non-ASCII letters, as [à-ỹ]? */
const NON_ASCII_RANGE = /\[[^\]]*(?:[^\0-\x7f]-[^\]]|-[^\0-\x7f])/;

/**
 * Translate a query to what `grep -E` ('ere'), GNU `grep -P` ('pcre') or ripgrep ('rg')
 * understands, so one expression finds the same on every server. Throws, with a text for the
 * user, on syntax that grep would silently take as something else.
 */
export function translateRegex(pattern: string, dialect: 'ere' | 'pcre' | 'rg'): string {
  const ere = dialect !== 'rg';
  let out = '';
  let i = 0;
  // grep -E has no (?: ), so it becomes a group with a number and the later ones move up.
  const groups: number[] = [];
  let groupCount = 0;
  let afterStart = false; // right after ^ the byte order mark is not a character
  while (i < pattern.length) {
    const ch = pattern[i];
    const notCr = `\r${afterStart ? BOM : ''}`;
    afterStart = false;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) throw new Error('it ends with a single \\');
      i += 2;
      if (next === 'd') out += '[0-9]';
      else if (next === 'D') out += ere ? `[^0-9${notCr}]` : '[^0-9]';
      else if (/[wWsS]/.test(next)) {
        const cls = /w/i.test(next) ? '[:alnum:]_' : SPACES;
        out += !ere ? `\\${next}` : /[ws]/.test(next) ? `[${cls}]` : `[^${cls}${notCr}]`;
      } else if (next === 't') out += '\t';
      else if (/[1-9]/.test(next)) {
        const group = groups[Number(next) - 1];
        if (!group) throw new Error(`\\${next} refers to a group that does not exist before it`);
        if (group > 9) throw new Error(`\\${next} is not supported after so many groups`);
        out += `\\${group}`;
      } else if (/[<>]/.test(next) && dialect === 'pcre') out += next === '<' ? '\\b(?=\\w)' : '\\b(?<=\\w)';
      else if (/[bB<>]/.test(next)) out += `\\${next}`;
      else if (/[a-zA-Z0-9]/.test(next)) throw new Error(`\\${next} is not supported`);
      else out += /[.[\](){}*+?^$|\\]/.test(next) ? `\\${next}` : next;
      continue;
    }
    if (ch === '[') {
      const bracket = translateBracket(pattern, i, dialect, notCr);
      out += bracket.text;
      i = bracket.end;
      continue;
    }
    if (ch === '(') {
      const plain = pattern[i + 1] === '?';
      if (plain && pattern[i + 2] !== ':') throw new Error(`${pattern.slice(i, i + 3)} is not supported`);
      if (!plain || ere) groupCount++;
      if (!plain) groups.push(groupCount);
      out += plain && !ere ? '(?:' : '(';
      i += plain ? 3 : 1;
      continue;
    }
    if (ere && /[.^$]/.test(ch)) {
      out += ch === '.' ? `[^${notCr}]` : ch === '$' ? LINE_END : `^[${BOM}]?`;
      afterStart = ch === '^';
      i++;
      continue;
    }
    if (ch === '{') {
      const count = /^\{(\d*)(,?)(\d*)\}/.exec(pattern.slice(i));
      if (!count || (!count[1] && !count[3])) {
        out += '\\{';
        i++;
        continue;
      }
      out += `{${count[1] || '0'}${count[2]}${count[3]}}`;
      i += count[0].length;
    } else {
      out += ch;
      i++;
      if (!/[*+?]/.test(ch)) continue;
    }
    // A lazy quantifier finds the same lines; grep -E would read the ? as "optional".
    if (pattern[i] === '?') {
      if (!ere) out += '?';
      i++;
    }
  }
  return out;
}

/** ripgrep's [:name:] classes are ASCII only; grep's know every letter of a UTF-8 locale. */
const RG_CLASSES: Record<string, string> = {
  '[:alpha:]': '\\p{Alphabetic}',
  '[:alnum:]': '\\p{Alphabetic}\\p{N}',
  '[:upper:]': '\\p{Uppercase}',
  '[:lower:]': '\\p{Lowercase}',
  '[:punct:]': '\\p{P}\\p{S}',
  '[:graph:]': '[^\\p{C}\\p{Z}]',
  '[:print:]': '[^\\p{C}]',
};

function translateBracket(pattern: string, start: number, dialect: 'ere' | 'pcre' | 'rg', notCr: string): { text: string; end: number } {
  const ere = dialect !== 'rg';
  let i = start + 1;
  const negated = pattern[i] === '^';
  if (negated) i++;
  let body = '';
  let closing = false; // a literal ] must come first, ^ not first and - last
  let caret = false;
  let dash = false;
  const literal = (c: string) => {
    if (!ere) body += /[[\]\\^&~-]/.test(c) ? `\\${c}` : c;
    else if (c === ']') closing = true;
    else if (c === '^') caret = true;
    else if (c === '-') dash = true;
    else if (c === '\\' && dialect === 'pcre') body += '\\\\';
    else body += c;
  };
  for (let first = true; ; first = false) {
    const c = pattern[i];
    if (c === undefined) throw new Error('a [ has no closing ]');
    if (c === ']' && !first) break;
    if (c === '[' && /^\[:\^?[a-z]+:\]/.test(pattern.slice(i))) {
      const end = pattern.indexOf(':]', i) + 2;
      const cls = pattern.slice(i, end);
      body += (ere ? CLASSES_WITHOUT_CR[cls] : RG_CLASSES[cls]) || cls;
      i = end;
    } else if (c === '\\' && pattern[i + 1] !== undefined) {
      const next = pattern[i + 1];
      i += 2;
      if (next === 'd') body += '0-9';
      else if (next === 'w') body += ere ? '[:alnum:]_' : '\\w';
      else if (next === 's') body += ere ? SPACES : '\\s';
      else if (next === 't') body += '\t';
      else if (/[a-zA-Z0-9]/.test(next)) throw new Error(`\\${next} inside [ ] is not supported`);
      else literal(next);
    } else {
      // A "-" between two characters is a range; everything else stands for itself.
      if (c === '-' && !first && pattern[i + 1] !== ']') body += '-';
      else literal(c);
      i++;
    }
  }
  if (ere) {
    if (caret && !closing && !body && !negated) {
      return { text: dash ? '[-^]' : '\\^', end: i + 1 };
    }
    body = (closing ? ']' : '') + body + (negated ? notCr : '') + (caret ? '^' : '') + (dash ? '-' : '');
  }
  return { text: `[${negated ? '^' : ''}${body}]`, end: i + 1 };
}

// ---------------------------------------------------------------------------
// Content search (file contents)
// ---------------------------------------------------------------------------

/**
 * A grep that cannot put a NUL byte after the file name writes "path:line:text". Where a name
 * itself holds ":" and a digit, nobody can tell which number is the line: such files are read one
 * by one, and sh writes the name and the NUL byte.
 */
function withColonNames(grep: string): string {
  const alone = `${grep.replace(' -nHI ', ' -nI ')} "$f" | while IFS= read -r l; do printf "%s\\0%s\\n" "$f" "$l"; done`;
  const script = `case "$*" in *:[0-9]*) n=$#; for f do case "$f" in *:[0-9]*) ${alone};; *) set -- "$@" "$f";; esac; done; shift $n;; esac; `
    + `[ $# = 0 ] || ${grep} /dev/null "$@"`;
  return `sh -c ${q(script)} sh`;
}

/**
 * find always picks the files and the matching tool only reads them, so every server and
 * every tool searches the same files. `/dev/null` keeps a tool that got no files from
 * reading its input; stderr stays visible, see parseSearchStderr().
 */
export function buildContentSearchCommand(
  opts: ContentSearchOpts,
  tools: RemoteSearchTools,
  forceLegacy = false,
): BuiltSearchCommand {
  const max = validateMaxResults(opts.maxResults);
  const headLimit = max > 0 ? ` | head -${max}` : '';
  const perFile = max > 0 ? [`-m ${max}`] : [];
  const letters = looksAtLetters(opts.filePattern + opts.excludePattern);
  const cLocale = shouldUseCLocale(opts.pattern, opts.caseSensitive, opts.regex || opts.wholeWord) && !letters;
  const prelude = localePrelude(cLocale) + checkStarts(opts.searchPaths);
  const source = (batch?: number) => `${buildFind(opts.searchPaths, opts.filePattern, opts.excludePattern, { type: 'f', letters, patternRoot: opts.patternRoot, batch })} | `;
  const live = opts.workers !== undefined;
  /** Give the files to a command that reads them: its operands end the line, so the files can follow. */
  const readFiles = (tool: string, command: string, options = '') => (live
    ? xargsWithProgress(options, tool, command)
    : `xargs -0${options} ${command}`);

  const literal = opts.pattern.replace(/[.[\](){}*+?^$|\\]/g, '\\$&');
  const expression = opts.regex ? opts.pattern : literal;
  const regex = opts.wholeWord ? withWordEdges(expression) : expression;
  const asRegex = opts.regex || regex !== literal;

  // --- Native tier: ripgrep -------------------------------------------------
  if (!forceLegacy && tools.rg) {
    const flags = ['-n', '--with-filename', '--no-heading', '--null', '--no-config', '--no-ignore', '--hidden', '--crlf'];
    if (!asRegex) flags.push('-F');
    if (!opts.caseSensitive) flags.push('-i');
    if (live) flags.push(`-j ${opts.workers}`, '--line-buffered');
    const pattern = opts.regex ? translateRegex(regex, 'rg') : asRegex ? regex : opts.pattern;
    // Of a binary file ripgrep only says that it matches: no row, so it must not count for the limit.
    // head would keep the rows until it has a full block of them.
    const limit = live ? `--line-buffered -m ${max} ` : '';
    const dropNotes = headLimit && ` | ${q(tools.rg)} --no-config -a -v ${limit}-- '(?-u)^[^\\x00]*: binary file matches \\(found '`;
    const command = `${prelude}${source()}${readFiles('rg', `${q(tools.rg)} ${[...flags, ...perFile].join(' ')} -- ${q(pattern)} /dev/null`)}${dropNotes}${live ? '' : headLimit}`;
    return { command, tool: 'rg', isNative: true };
  }

  // --- grep -----------------------------------------------------------------
  const processes = Math.min(tools.nproc, opts.workers ?? 8);
  const multiCore = !forceLegacy && tools.grepFlavor === 'gnu' && tools.xargsFlavor === 'gnu' && processes >= 2;
  const matcher = (gnu: boolean) => {
    // busybox and BSD -F ignore the case of ASCII letters only; their regex engine knows "é".
    const extended = asRegex || (!gnu && !opts.caseSensitive && !isAscii(opts.pattern));
    // grep -E of glibc has no order for non-ASCII letters; -P compares their numbers, as ripgrep does.
    const perl = gnu && opts.regex && NON_ASCII_RANGE.test(opts.pattern);
    const pattern = perl ? `(*UCP)${translateRegex(regex, 'pcre')}`
      : opts.regex ? translateRegex(regex, 'ere')
      : extended ? regex : opts.pattern;
    const flags = [perl ? '-P' : extended ? '-E' : '-F'];
    if (!opts.caseSensitive) flags.push('-i');
    return { flags, operands: q(pattern) };
  };
  const print = (gnu: boolean, options: string, xargs?: string) => {
    const { flags, operands } = matcher(gnu);
    const followed = live && gnu;
    const grep = `grep ${[options, ...(followed ? ['--line-buffered'] : []), ...flags, ...perFile].join(' ')} -- ${operands}`;
    const limit = followed && headLimit ? ` | LC_ALL=C grep -a --line-buffered -m ${max} ''` : headLimit;
    const command = gnu || nul ? `${grep} /dev/null` : withColonNames(grep);
    return `${xargs ? `${xargs} ${command}` : readFiles('grep', command)}${limit}`;
  };

  // Binary files go first: a run of zero bytes would be one line of any length in memory. In a
  // UTF-8 locale -I also skips text in another encoding (Latin-1). Only a NUL byte makes a file
  // binary, as for ripgrep; that is what -I means under LC_ALL=C.
  const gnuStages = () => {
    if (multiCore) {
      // The greps that name the files may name too many, so they can compare bytes, which is much faster
      const bytes = !opts.regex && isAscii(opts.pattern) && opts.pattern.length <= MAX_FOLDED;
      const folded = opts.caseSensitive ? literal : withFoldedLetters(literal);
      const { flags, operands } = !bytes ? matcher(true) : {
        flags: [folded === literal ? '-F' : '-E', ...(opts.caseSensitive ? [] : ['-i'])],
        operands: q(folded === literal ? opts.pattern : folded),
      };
      const grep = (options: string) => `grep ${options} --line-buffered ${flags.join(' ')} -- ${operands} /dev/null`;
      const names = bytes ? parallelBatches(processes, `env LC_ALL=C ${grep('-lZ')}`, `LC_ALL=C ${grep('-lIZ')}`) : parallelBatches(processes, grep('-lZ'));
      return `${names} | ${print(true, '-nHaZ', `xargs -0r -n ${PRINT_BATCH}`)}`;
    }
    return `LC_ALL=C xargs -0 grep -lIZ --line-buffered -- '' /dev/null | ${print(true, '-nHaZ')}`;
  };
  const nul = tools.grepFlavor === 'other' && (tools.os === 'darwin' || tools.os === 'bsd') ? ' --null' : '';
  const plain = () => {
    const search = print(false, `-nHI${nul}`);
    // Without back-references \1 is the digit 1, which finds other lines.
    return !opts.regex || !/^(?:[^\\]|\\[^1-9])*\\[1-9]/s.test(opts.pattern) ? search
      : `if echo aa | grep -E '(a)\\1' >/dev/null 2>&1; then ${search}; `
        + `else echo 'grep: back-references are not supported by grep on this server' >&2; fi`;
  };

  const reader = tools.grepFlavor === 'gnu' ? gnuStages()
    : tools.grepFlavor === 'other' ? plain()
    : `if grep --version 2>&1 | grep 'GNU grep' >/dev/null; then ${gnuStages()}; else ${plain()}; fi`;
  return {
    command: `${prelude}${source(multiCore ? PARALLEL_BATCH : undefined)}${reader}`,
    tool: multiCore ? 'xargs-grep' : 'grep',
    isNative: multiCore,
  };
}

// ---------------------------------------------------------------------------
// Filename search (find / fd / locate). Not Spotlight of macOS: it does not know every file, and
// finds nothing, without a word, where it is off.
// ---------------------------------------------------------------------------

export function buildFilenameSearchCommand(
  opts: FilenameSearchOpts,
  tools: RemoteSearchTools,
  forceLegacy = false,
): BuiltSearchCommand {
  const max = validateMaxResults(opts.maxResults);
  const headLimit = max > 0 ? ` | head -${max}` : '';
  const include = opts.filePattern ?? '';
  // A name never holds a "/": find then finds nothing, but fd would read a path into it.
  const plain = !forceLegacy && opts.searchPaths.length === 1 && !opts.pattern.includes('/')
    && parsePatterns(include, 'include').every((p) => p.name === '*');

  // Byte-wise matching is right for every name, unless a pattern looks at single characters.
  const byBytes = !looksAtLetters(include + opts.excludePattern) && !opts.pattern.includes('?')
    && (opts.caseSensitive || isAscii(opts.pattern));
  // Not for a list of all files (the filename index), which this makes slower
  const atOnce = tools.grepFlavor === 'gnu' && opts.pattern !== '';
  const prelude = localePrelude(byBytes) + checkStarts(opts.searchPaths) + (atOnce ? WRITE_AT_ONCE : '');
  const nameTest = `${opts.caseSensitive ? '-name' : '-iname'} ${q(nameGlob(opts.pattern, opts.wholeName))}`;
  const find = buildFind(opts.searchPaths, include, opts.excludePattern, { type: opts.findType, test: nameTest, letters: !byBytes, patternRoot: opts.patternRoot, atOnce });
  const asLines = atOnce ? `${NAMES_AS_LINES.replace('tr', '$line tr')}${headLimit.replace('head', '$line head')}` : `${NAMES_AS_LINES}${headLimit}`;

  // --- Native tier: fd ------------------------------------------------------
  // fd takes one search root, matches byte-wise, and has gitignore-style excludes, which mean
  // the same for plain names only.
  const excludes = parsePatterns(opts.excludePattern, 'exclude', opts.searchPaths).map((p) => p.name);
  const root = stripTrailingSlash(opts.searchPaths[0]);
  const fdCan = plain && byBytes && excludes.every((e) => e !== undefined && /^[^!\\]+$/.test(e))
    && !createPathFilter('', opts.excludePattern).excludes(root.slice(root.lastIndexOf('/') + 1));
  if (fdCan && tools.fd) {
    const flags = ['--glob', '--hidden', '--no-ignore', '--show-errors', '--color never',
      opts.caseSensitive ? '--case-sensitive' : '--ignore-case',
      ...(opts.workers === undefined ? [] : [`--threads ${opts.workers}`]),
      ...excludes.map((e) => `--exclude=${q(e!)}`)];
    const what = `-- ${q(nameGlob(opts.pattern, opts.wholeName).replace(/[{}]/g, '\\$&'))} ${q(root)}`;
    const fdTypes = opts.findType === 'f' ? '--type f' : opts.findType === 'd' ? '--type d' : '--type f --type d';
    const fd = `${q(tools.fd)} ${flags.join(' ')}`;
    // One walk for files and links; the loop leaves out links that lead to something else.
    const walk = `${reportKilled('fd', `${fd} ${fdTypes} --type l --print0 ${what}`)} | xargs -0 ${printExisting(FIND_TYPES[opts.findType].link)}`;
    // fd refuses a start "folder" that is a file.
    const command = `${prelude}{ if [ -d ${q(root)} ]; then ${walk}; else ${find}; fi; }${asLines}`;
    return { command, tool: 'fd', isNative: true };
  }

  // --- Legacy tier: find ----------------------------------------------------
  return { command: `${prelude}${find}${asLines}`, tool: 'find', isNative: false };
}

// ---------------------------------------------------------------------------
// Indexed filename search (opt-in: plocate / locate)
// ---------------------------------------------------------------------------

/**
 * Build an indexed filename lookup: files whose NAME matches, that still exist, under
 * basePath. The index holds real paths, so a basePath that is a link is resolved for the
 * lookup and put back in the output. The limit is not applied here: the caller still has
 * to apply the include/exclude patterns. Returns null if no locate tool is present.
 */
export function buildLocateCommand(
  basePath: string,
  pattern: string,
  caseSensitive: boolean,
  tools: RemoteSearchTools,
): BuiltSearchCommand | null {
  const tool = tools.plocate || tools.locate;
  if (!tool) return null;
  const base = stripTrailingSlash(basePath);
  const prefix = base === '/' ? '/' : base + '/';
  const each = 'r=$1; b=$2; shift 2; for f do case "$f" in "$r"*) [ -f "$f" ] && printf "%s\\0" "$b${f#"$r"}";; esac; done';
  const glob = q(nameGlob(pattern));
  const locate = q(tool);
  // updatedb leaves out folders by path, by name and by kind of mount. A start folder inside one
  // has no entry in the index. The ones below it do have an entry, but nothing under them: those
  // are searched here. (Only a search of / has /proc, /sys and /dev below it, and leaves them out.)
  const has = `has() { [ -n "$(${locate} -l 1 -- "$(printf %s "$1" | sed 's/[][*?\\]/\\&/g')*" 2>/dev/null)" ]; }; `
    + `has "$r" || { echo "$r is not in the index" >&2; exit 1; }; `;
  const conf = `conf() { sed -n "s/^ *$1 *= *//p" /etc/updatedb.conf 2>/dev/null | tr -d '"'; }; `;
  const leftOut = `for d in $(conf PRUNEPATHS); do printf '%s\\0' "$d"; done; `
    + `cut -d ' ' -f 5 /proc/self/mountinfo 2>/dev/null | while read -r d; do d=$(printf %b "$d"); case "$d" in `
    + `/proc|/proc/*|/sys|/sys/*|/dev|/dev/*) ;; "$r"?*) has "$d/" || printf '%s\\0' "$d";; esac; done; `
    + `for n in $(conf PRUNENAMES); do ${locate} -0 -b -- "\\\\$n"; done`;
  const lookInto = `r=$1; shift; for d do case "$d" in "$r"?*) [ -e "$d" ] && `
    + `find "$d" ${caseSensitive ? '-name' : '-iname'} ${glob} \\( -type f -o -type l \\) -print0 2>/dev/null;; esac; done`;
  const command = `${localePrelude(false)}r=$(cd ${q(base)} && pwd -P) || exit 1; r="\${r%/}/"; ${has}${conf}`
    + `{ ${locate} ${caseSensitive ? '' : '-i '}-b -0 -- ${glob}; { ${leftOut}; } | xargs -0 sh -c ${q(lookInto)} sh "$r"; } `
    + `| xargs -0 sh -c '${each}' sh "$r" ${q(prefix)}${NAMES_AS_LINES}`;
  return { command, tool: 'locate', isNative: true };
}

/**
 * Best-effort command to read the locate database mtime (ISO-ish), so the UI can
 * show how stale the index is. Tries plocate's DB then mlocate's. Empty output
 * when neither exists — caller treats that as "unknown age".
 */
export function buildIndexStalenessCommand(): string {
  // %Y = mtime as integer epoch SECONDS — locale-independent and trivial to
  // parse (unlike %y, whose nanosecond+timezone format Date.parse mishandles).
  return "stat -c %Y /var/lib/plocate/plocate.db 2>/dev/null || stat -c %Y /var/lib/mlocate/mlocate.db 2>/dev/null || true";
}

// ---------------------------------------------------------------------------
// Server fingerprint probe
// ---------------------------------------------------------------------------

/**
 * One POSIX/busybox-safe command that fingerprints the server's search tooling:
 * tool paths, grep/xargs flavor, OS, and CPU count. Tolerant of missing tools.
 */
export function buildToolProbeCommand(): string {
  return [
    'for t in rg fd fdfind plocate locate; do printf \'%s=\' "$t"; command -v "$t" 2>/dev/null || echo none; done',
    'printf \'grepv=\'; grep --version 2>/dev/null | head -1; echo',
    'printf \'xargsv=\'; xargs --version 2>/dev/null | head -1; echo',
    'printf \'os=\'; uname -s 2>/dev/null; echo',
    'printf \'nproc=\'; { nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1; }',
  ].join('; ');
}

/**
 * Parse buildToolProbeCommand() output into a RemoteSearchTools profile. Never
 * throws — unrecognized / partial / garbage output yields conservative defaults.
 */
export function parseToolProbeOutput(stdout: string): RemoteSearchTools {
  const tools: RemoteSearchTools = {
    os: 'unknown',
    nproc: 1,
    grepFlavor: 'unknown',
    xargsFlavor: 'unknown',
  };
  const lines = (stdout || '').split('\n');
  const get = (key: string): string | undefined => {
    for (const line of lines) {
      if (line.startsWith(key + '=')) return line.slice(key.length + 1).trim();
    }
    return undefined;
  };

  const path = (raw: string | undefined): string | undefined => {
    if (!raw || raw === 'none' || raw === '') return undefined;
    // `command -v` may print a shell builtin name; require an absolute path.
    return raw.startsWith('/') ? raw : undefined;
  };

  tools.rg = path(get('rg'));
  tools.fd = path(get('fd')) || path(get('fdfind'));
  tools.plocate = path(get('plocate'));
  tools.locate = path(get('locate'));

  const grepv = get('grepv') || '';
  tools.grepFlavor = /GNU grep/i.test(grepv) ? 'gnu' : grepv ? 'other' : 'unknown';
  const xargsv = get('xargsv') || '';
  tools.xargsFlavor = /GNU findutils|GNU xargs/i.test(xargsv) ? 'gnu' : xargsv ? 'other' : 'unknown';

  const os = (get('os') || '').toLowerCase();
  if (os === 'linux') tools.os = 'linux';
  else if (os === 'darwin') tools.os = 'darwin';
  else if (os.includes('bsd')) tools.os = 'bsd';
  else if (os.includes('mingw') || os.includes('cygwin') || os.includes('msys')) tools.os = 'windows';

  const n = parseInt((get('nproc') || '1').trim(), 10);
  tools.nproc = Number.isFinite(n) && n >= 1 ? n : 1;

  return tools;
}

/** What the tools said on stderr, sorted by what the user has to know. */
export interface SearchProblems {
  /** Search folders that do not exist. */
  missing: string[];
  /** Files and folders this account may not read. */
  unreadable: string[];
  /** The first real failure of a tool (unknown option, invalid regex, not installed), or ''. */
  toolError: string;
}

export function parseSearchStderr(stderr: string, searchPaths: string[]): SearchProblems {
  const out: SearchProblems = { missing: [], unreadable: [], toolError: '' };
  const bases = searchPaths.map(stripTrailingSlash);
  const starts = new Set(bases);
  const missing = new Set<string>();
  const lines = stderr.split('\n');
  const program = /^\[?(?:\S*\/)?(find|stdbuf|grep|egrep|rg|fd|fdfind|xargs|head|sh|ash|dash|bash|ksh|zsh)(?: error\])?: (.*)$/;
  const aboutFile = /^(?:cannot open |can't open )?(['‘"`]?)(\/.*?)['’"]?: ([^:]*)$/s;
  /** Does a message of ripgrep start here? It ends on a later line when the name of the file has line breaks. */
  const isFromRipgrep = (i: number) => {
    const next = lines.slice(i, i + 10);
    const end = next.findIndex((l, n) => n > 0 && (l.startsWith('/') || program.test(l)));
    return lines[i].startsWith('/') && next.slice(0, end < 0 ? next.length : end).some((l) => / \(os error \d+\)$/.test(l));
  };
  // The usual message, of which there can be hundreds of thousands
  const usual = /^(?:(?:find|grep|rg): '?|(?=.* \(os error 13\)$))(\/[^:'’"`\\]*)'?: Permission denied(?: \(os error 13\))?$/;
  for (let i = 0; i < lines.length; i++) {
    const unreadable = usual.exec(lines[i]);
    if (unreadable) {
      out.unreadable.push(unreadable[1]);
      continue;
    }
    const notFound = /^SSHLITE_NOT_FOUND (\d+)$/.exec(lines[i]);
    if (notFound && bases[Number(notFound[1])] !== undefined) missing.add(bases[Number(notFound[1])]);
    // Only the tools of our own command; anything else is noise from the login shell.
    // ripgrep 14.0 does not put its name in front.
    const line = /^regex parse error:/.test(lines[i]) || isFromRipgrep(i) ? `rg: ${lines[i]}` : lines[i];
    const said = program.exec(line);
    // The last two mean that the result limit ended the tool; why a batch ended was said before 255.
    if (!said || /^(line \d+: )?warning:|file system loop|initial working directory|exited with status 255|terminated by signal (13|(SIG)?PIPE)$|broken pipe/i.test(said[2])) continue;
    const reader = /^(find|e?grep|rg|fd|fdfind)$/.test(said[1]);
    let file = reader ? aboutFile.exec(said[2]) : null;
    if (reader && !file && /^['‘"`]?\//.test(said[2])) {
      // A line break in the name of the file: the reason is on one of the next lines
      let text = said[2];
      for (let next = i + 1; next < lines.length && next < i + 10 && !program.test(lines[next]) && !file; next++) {
        text += `\n${lines[next]}`;
        file = aboutFile.exec(text);
        if (file) i = next;
      }
    }
    // An expression that needs too long stops grep -P, not only for this file
    if (file && !/PCRE/.test(file[3])) {
      const path = said[1] === 'find' && file[1] ? unescapeName(file[2]) : file[2];
      const denied = /permission denied|operation not permitted/i.test(file[3]);
      if (starts.has(stripTrailingSlash(path)) && !denied && !/input\/output|stale/i.test(file[3])) missing.add(path);
      else if (!/no such file|not a directory|is a directory/i.test(file[3])) out.unreadable.push(path);
    } else if (!out.toolError) {
      // ripgrep explains an invalid regex on the lines that follow.
      const detail = said[1] === 'rg' && /parse error/.test(said[2])
        ? lines.slice(i + 1).find((l) => l.startsWith('error: ')) : undefined;
      out.toolError = detail ? detail.slice('error: '.length) : said[2];
    }
  }
  out.missing = [...missing].filter((path) => !out.unreadable.includes(path));
  return out;
}

/** GNU find writes a name in quotes, with \n for a line break and \303 for a byte that its locale cannot show. */
function unescapeName(name: string): string {
  return name.replace(/((?:\\[0-7]{3})+)|\\(.)/gs, (_, bytes: string | undefined, c: string) => (bytes
    ? Buffer.from(bytes.slice(1).split('\\').map((octal) => parseInt(octal, 8))).toString('utf8')
    : ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' } as Record<string, string>)[c] ?? c));
}

/**
 * Pure decision: should a failed native command fall back to the legacy command?
 *   - exec/spawn error → yes.
 *   - 0 results AND stderr present → yes (the "silent exit 2" class, e.g. busybox
 *     grep choking on --include).
 *   - 0 results AND clean stderr → NO (genuinely no matches; re-running would
 *     double server load for nothing — LITE).
 *   - user aborted → NO.
 */
export function shouldFallbackToLegacy(input: {
  resultCount: number;
  stderrText: string;
  aborted: boolean;
  execError: boolean;
}): boolean {
  if (input.aborted) return false;
  if (input.execError) return true;
  if (input.resultCount === 0 && input.stderrText.trim().length > 0) return true;
  return false;
}

/** Build a short, human label for the strategy chosen — for diagnostic logs. */
export function describeStrategy(tool: SearchTool, tools: RemoteSearchTools): string {
  switch (tool) {
    case 'rg': return 'rg-detected';
    case 'fd': return 'fd-detected';
    case 'xargs-grep': return tools.grepFlavor === 'gnu' ? 'multi-core-xargs' : 'busybox-pipeline';
    case 'locate': return 'indexed-locate';
    case 'grep': return 'legacy-grep';
    case 'find': return 'legacy-find';
    default: return tool;
  }
}
