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
//   - The native tiers (ripgrep, fd, parallel grep, plocate/locate, mdfind) change SPEED,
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
  | 'locate' // plocate / locate (opt-in indexed)
  | 'mdfind'; // macOS Spotlight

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
  mdfind?: string;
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
  /** searchPaths are files that a listing just found, without patterns: they go to the tool as they are. */
  fileList?: boolean;
  /** The folder that patterns with a path start at, when searchPaths is a folder below it. */
  patternRoot?: string;
}

export interface FilenameSearchOpts {
  pattern: string;
  searchPaths: string[];
  caseSensitive: boolean;
  /** Raw comma-separated include globs, matched against the found path. */
  filePattern?: string;
  excludePattern: string;
  maxResults: number;
  findType: 'f' | 'd' | 'both';
  /** searchPaths are files that a listing just found. */
  fileList?: boolean;
  /** As for ContentSearchOpts. */
  patternRoot?: string;
}

export interface BuiltSearchCommand {
  command: string;
  tool: SearchTool;
  /**
   * True for rg / fd / xargs-grep / locate / mdfind — commands that may fail at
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
}

function parsePatterns(raw: string, kind: 'include' | 'exclude'): PathPattern[] {
  return splitPatterns(raw).map((pattern) => {
    let p = expandNamedClasses(pattern);
    let anchored = false;
    if (/^\.?\//.test(p)) {
      anchored = true;
      p = p.replace(/^\.?\/+/, '');
    }
    if (p.endsWith('/')) p = p.replace(/\/+$/, '') + (kind === 'include' ? '/**' : '');
    while (p.startsWith('**/')) {
      anchored = false;
      p = p.slice(3);
    }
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
    const simple = p.split('/').every((segment) => segment === '**' || !/[*?[\\]/.test(segment));
    return {
      regexes: variants.map((v) => `${anchored ? '' : '.*'}/${v}`),
      globs: simple ? globs.map((v) => `${anchored ? '' : '*'}/${v}`) : undefined,
    };
  });
}

export interface PathFilter {
  /** Is this file (path relative to the search folder) asked for by the include patterns? */
  includes(relativePath: string): boolean;
  /** Is this file or folder itself excluded? The caller must not look inside an excluded folder. */
  excludes(relativePath: string): boolean;
  /** Would a live search return this file: included, and neither it nor a folder above it excluded? */
  accepts(relativePath: string): boolean;
}

export function createPathFilter(includePatterns: string, excludePatterns: string): PathFilter {
  const compile = (raw: string, kind: 'include' | 'exclude') => {
    const patterns = parsePatterns(raw, kind);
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
export function createNameMatcher(query: string, caseSensitive: boolean): (name: string) => boolean {
  const regex = toJsRegex(globToRegex(nameGlob(query)), caseSensitive ? 's' : 'is');
  return (name) => regex.test(name);
}

function nameGlob(query: string): string {
  return `*${query.replace(/[\\[\]]/g, '\\$&')}*`;
}

function stripTrailingSlash(path: string): string {
  return path.replace(/(.)\/+$/, '$1');
}

function escapeGlob(text: string): string {
  return text.replace(/[*?[\]\\]/g, '\\$&');
}

/** OpenBSD's find has no -regex: -path where it can say the same; else find fails, and that is reported. */
function patternExpr(patterns: PathPattern[], bases: string[]): string {
  const roots = bases.map((b) => (b === '/' ? '' : b));
  const tests = patterns.flatMap((p) => (p.name !== undefined
    ? [`-name ${q(p.name)}`]
    : roots.flatMap((b) => (p.globs
      ? p.globs.map((g) => `-path ${q(escapeGlob(b) + g)}`)
      : p.regexes!.map((r) => `-regex ${q(escapeForSharedRegex(b) + r)}`)))));
  return `\\( ${tests.join(' -o ')} \\)`;
}

/** What find looks for: 'f' files, 'd' folders. A link counts as what it leads to. */
const FIND_TYPES = {
  f: { type: '-type f', link: '-f' },
  d: { type: '-type d', link: '-d' },
  both: { type: '\\( -type f -o -type d \\)', link: '-e' },
};

/** The sh loop that prints those of its arguments that lead to a file (or folder), with a NUL byte after each. */
function printExisting(test: string): string {
  return `sh -c 'for f do [ ${test} "$f" ] && printf "%s\\0" "$f"; done' sh`;
}

/**
 * One name per line for head and for the parser: a line break inside a name changes places
 * with the NUL byte that ends the name. The parser changes it back.
 */
const NAMES_AS_LINES = ` | tr '\\n\\000' '\\000\\n'`;

/** Run a program and say so when it was killed: sh does not everywhere, only xargs does. */
function reportKilled(tool: string, command: string): string {
  return `{ ${command}; c=$?; [ $c -lt 128 ] || echo "${tool}: terminated by signal $((c-128))" >&2; }`;
}

/**
 * find over the search folders with the include and exclude patterns applied. Links are
 * checked in one sh per batch; find writes out what it has before it starts a program, so
 * nothing mixes. A linked FOLDER is never entered (as grep -r and rg do), so link loops
 * cannot happen.
 */
function buildFind(
  searchPaths: string[],
  include: string,
  exclude: string,
  want: { type: keyof typeof FIND_TYPES; test?: string; options?: string; patternRoot?: string },
): string {
  const bases = searchPaths.map(stripTrailingSlash);
  const roots = want.patternRoot ? [stripTrailingSlash(want.patternRoot)] : bases;
  const excludes = parsePatterns(exclude, 'exclude');
  const named = parsePatterns(include, 'include');
  const includes = named.some((p) => p.name === '*') ? [] : named;
  let command = `find -H ${bases.map(q).join(' ')}${want.options ?? ''} `;
  if (excludes.length > 0) {
    const filter = createPathFilter('', exclude);
    // The folder the user picked is searched, whatever its own name is.
    const keep = bases
      .filter((b) => filter.excludes(b.slice(b.lastIndexOf('/') + 1)))
      .map((b) => `! -path ${q(escapeGlob(b))} `)
      .join('');
    command += `${patternExpr(excludes, roots)} ${keep}-prune -o `;
  }
  const tests = (includes.length > 0 ? `${patternExpr(includes, roots)} ` : '') + (want.test ? `${want.test} ` : '');
  const { type, link } = FIND_TYPES[want.type];
  // No parentheses around the actions: busybox never runs an -exec ... + inside them.
  return reportKilled('find', `${command}${tests}${type} -print0 -o ${tests}-type l -exec ${printExisting(link)} {} +`);
}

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

/**
 * Locale of a whole command. An SSH command usually runs without one, where grep and find
 * see "é" as two unknown bytes. LANGUAGE keeps the messages English for parseSearchStderr().
 * Red Hat 7 and its relatives have no C.UTF-8; their sh is bash, which then counts two characters.
 */
function localePrelude(cLocale: boolean): string {
  return 'LANGUAGE=en; export LANGUAGE; ' + (cLocale
    ? 'LC_ALL=C; export LC_ALL; '
    : 'case "${LC_ALL:-${LC_CTYPE:-$LANG}}" in *[Uu][Tt][Ff]*) ;; *) LC_ALL=C.UTF-8; export LC_ALL; '
      + 'x=\u00e9; [ "${BASH_VERSION:+${#x}}" != 2 ] || LC_ALL=en_US.UTF-8;; esac; ');
}

// ---------------------------------------------------------------------------
// Regular expressions
// ---------------------------------------------------------------------------

/**
 * Translate a query to what `grep -E` ('ere') or ripgrep ('rg') understands, so one
 * expression finds the same on every server. Throws, with a text for the user, on syntax
 * that grep -E would silently take as something else.
 */
export function translateRegex(pattern: string, dialect: 'ere' | 'rg'): string {
  const ere = dialect === 'ere';
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) throw new Error('it ends with a single \\');
      i += 2;
      if (next === 'd') out += '[0-9]';
      else if (next === 'D') out += '[^0-9]';
      else if (/[wWsS]/.test(next)) {
        const cls = /w/i.test(next) ? '[:alnum:]_' : '[:space:]';
        out += ere ? `[${/[WS]/.test(next) ? '^' : ''}${cls}]` : `\\${next}`;
      } else if (next === 't') out += '\t';
      else if (/[bB<>1-9]/.test(next)) out += `\\${next}`;
      else if (/[a-zA-Z0-9]/.test(next)) throw new Error(`\\${next} is not supported`);
      else out += /[.[\](){}*+?^$|\\]/.test(next) ? `\\${next}` : next;
      continue;
    }
    if (ch === '[') {
      const bracket = translateBracket(pattern, i, ere);
      out += bracket.text;
      i = bracket.end;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      if (pattern[i + 2] !== ':') throw new Error(`${pattern.slice(i, i + 3)} is not supported`);
      out += ere ? '(' : '(?:';
      i += 3;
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

function translateBracket(pattern: string, start: number, ere: boolean): { text: string; end: number } {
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
    else body += c;
  };
  for (let first = true; ; first = false) {
    const c = pattern[i];
    if (c === undefined) throw new Error('a [ has no closing ]');
    if (c === ']' && !first) break;
    if (c === '[' && /^\[:\^?[a-z]+:\]/.test(pattern.slice(i))) {
      const end = pattern.indexOf(':]', i) + 2;
      const cls = pattern.slice(i, end);
      body += (!ere && RG_CLASSES[cls]) || cls;
      i = end;
    } else if (c === '\\' && pattern[i + 1] !== undefined) {
      const next = pattern[i + 1];
      i += 2;
      if (next === 'd') body += '0-9';
      else if (next === 'w') body += ere ? '[:alnum:]_' : '\\w';
      else if (next === 's') body += '[:space:]';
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
    body = (closing ? ']' : '') + body + (caret ? '^' : '') + (dash ? '-' : '');
  }
  return { text: `[${negated ? '^' : ''}${body}]`, end: i + 1 };
}

// ---------------------------------------------------------------------------
// Content search (file contents)
// ---------------------------------------------------------------------------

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
  // find runs in the same locale: "?" in a file filter is a letter, not a byte.
  const cLocale = shouldUseCLocale(opts.pattern, opts.caseSensitive, opts.regex || opts.wholeWord)
    && !/[?[]/.test(opts.filePattern + opts.excludePattern);
  // The files are in the command once, however often the shell can choose a tool for them.
  const listed = opts.fileList ? ' "$@"' : '';
  const prelude = localePrelude(cLocale) + (listed ? `set -- ${opts.searchPaths.map(q).join(' ')}; ` : '');
  const source = listed ? '' : `${buildFind(opts.searchPaths, opts.filePattern, opts.excludePattern, { type: 'f', patternRoot: opts.patternRoot })} | `;
  /** The command that reads the files; its operands end the line, so the files can follow. */
  const readFiles = (tool: string, command: string, parallel = '', env = '') => (listed
    ? reportKilled(tool, `${env}${command}${listed}`)
    : `${env}xargs -0${parallel} ${command}`);

  // --- Native tier: ripgrep -------------------------------------------------
  if (!forceLegacy && tools.rg) {
    const flags = ['-n', '--with-filename', '--no-heading', '--null', '--no-config', '--no-ignore', '--hidden'];
    if (!opts.regex) flags.push('-F');
    if (opts.wholeWord) flags.push('-w');
    if (!opts.caseSensitive) flags.push('-i');
    const pattern = opts.regex ? translateRegex(opts.pattern, 'rg') : opts.pattern;
    // Of a binary file ripgrep only says that it matches: no row, so it must not count for the limit.
    const dropNotes = headLimit && ` | ${q(tools.rg)} --no-config -a -v -- '(?-u)^[^\\x00]*: binary file matches \\(found '`;
    const command = `${prelude}${source}${readFiles('rg', `${q(tools.rg)} ${[...flags, ...perFile].join(' ')} -- ${q(pattern)} /dev/null`)}${dropNotes}${headLimit}`;
    return { command, tool: 'rg', isNative: true };
  }

  // --- grep -----------------------------------------------------------------
  const multiCore = !forceLegacy && tools.grepFlavor === 'gnu' && tools.xargsFlavor === 'gnu' && tools.nproc >= 2 && !listed;
  const matcher = (gnu: boolean) => {
    // busybox and BSD -F ignore the case of ASCII letters only; their regex engine knows "é".
    const asRegex = opts.regex || (!gnu && !opts.caseSensitive && !isAscii(opts.pattern));
    const pattern = opts.regex
      ? translateRegex(opts.pattern, 'ere')
      : asRegex ? opts.pattern.replace(/[.[\](){}*+?^$|\\]/g, '\\$&') : opts.pattern;
    const flags = [asRegex ? '-E' : '-F'];
    if (opts.wholeWord) flags.push('-w');
    if (!opts.caseSensitive) flags.push('-i');
    return { flags, operands: `-- ${q(pattern)} /dev/null` };
  };
  const print = (options: string, gnu: boolean, first = true) => {
    const { flags, operands } = matcher(gnu);
    const grep = `grep ${[options, ...flags, ...perFile].join(' ')} ${operands}`;
    return `${first ? readFiles('grep', grep) : `xargs -0r ${grep}`}${headLimit}`;
  };

  const gnuStages = () => {
    const stages: string[] = [];
    const parallel = multiCore ? ` -P ${Math.min(tools.nproc, 8)}` : '';
    // Binary files go first: a run of zero bytes would be one line of any length in memory. In a
    // UTF-8 locale -I also skips text in another encoding (Latin-1). Only a NUL byte makes a file
    // binary, as for ripgrep; that is what -I means under LC_ALL=C.
    if (!cLocale) stages.push(readFiles('grep', `grep -lIZ --line-buffered -- '' /dev/null`, parallel, 'LC_ALL=C '));
    // Parallel greps write into one pipe and cut each other's longer lines, so they only
    // name files (--line-buffered: one short write each); a single grep prints the rows.
    if (multiCore) {
      const { flags, operands } = matcher(true);
      const grep = `grep -l${cLocale ? 'I' : ''}Z --line-buffered ${flags.join(' ')} ${operands}`;
      stages.push(cLocale ? readFiles('grep', grep, parallel) : `xargs -0r${parallel} ${grep}`);
    }
    stages.push(print(cLocale ? '-nHIZ' : '-nHaZ', true, stages.length === 0));
    return stages.join(' | ');
  };
  const nul = tools.grepFlavor === 'other' && (tools.os === 'darwin' || tools.os === 'bsd') ? ' --null' : '';
  const plain = () => {
    const search = print(`-nHI${nul}`, false);
    // Without back-references \1 is the digit 1, which finds other lines.
    return !opts.regex || !/^(?:[^\\]|\\[^1-9])*\\[1-9]/s.test(opts.pattern) ? search
      : `if echo aa | grep -E '(a)\\1' >/dev/null 2>&1; then ${search}; `
        + `else echo 'grep: back-references are not supported by grep on this server' >&2; fi`;
  };

  const reader = tools.grepFlavor === 'gnu' ? gnuStages()
    : tools.grepFlavor === 'other' ? plain()
    : `if grep --version 2>&1 | grep 'GNU grep' >/dev/null; then ${gnuStages()}; else ${plain()}; fi`;
  return {
    command: `${prelude}${source}${reader}`,
    tool: multiCore ? 'xargs-grep' : 'grep',
    isNative: multiCore,
  };
}

// ---------------------------------------------------------------------------
// Filename search (find / fd / locate / mdfind)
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

  // --- Native tier: mdfind (macOS Spotlight) --------------------------------
  // Spotlight has no excludes, always ignores case, takes a folder only, and does not know every
  // file: a list of files or of everything (the filename index) must not come from it.
  if (plain && !opts.fileList && opts.pattern && tools.os === 'darwin' && tools.mdfind && !tools.fd && !opts.caseSensitive && !splitPatterns(opts.excludePattern).length) {
    const command = `${q(tools.mdfind)} -onlyin ${q(opts.searchPaths[0])} -name ${q(`*${opts.pattern}*`)}${headLimit}`;
    return { command, tool: 'mdfind', isNative: true };
  }

  // Byte-wise matching is right for every name, unless a pattern looks at single characters.
  const byBytes = !/[?[]/.test(include + opts.excludePattern) && !opts.pattern.includes('?')
    && (opts.caseSensitive || isAscii(opts.pattern));
  const prelude = localePrelude(byBytes);
  const nameTest = `${opts.caseSensitive ? '-name' : '-iname'} ${q(nameGlob(opts.pattern))}`;
  const find = buildFind(opts.searchPaths, include, opts.excludePattern, { type: opts.findType, test: nameTest, patternRoot: opts.patternRoot });

  // --- Native tier: fd ------------------------------------------------------
  // fd takes one search root, matches byte-wise, and has gitignore-style excludes, which mean
  // the same for plain names only.
  const excludes = splitPatterns(opts.excludePattern);
  const root = stripTrailingSlash(opts.searchPaths[0]);
  const fdCan = plain && byBytes && excludes.every((e) => /^[^/!\\]+$/.test(e) && !e.includes('**'))
    && !createPathFilter('', opts.excludePattern).excludes(root.slice(root.lastIndexOf('/') + 1));
  if (fdCan && tools.fd) {
    const flags = ['--glob', '--hidden', '--no-ignore', '--show-errors', '--color never',
      opts.caseSensitive ? '--case-sensitive' : '--ignore-case',
      ...excludes.map((e) => `--exclude ${q(e)}`)];
    const what = `-- ${q(nameGlob(opts.pattern).replace(/[{}]/g, '\\$&'))} ${q(root)}`;
    const fdTypes = opts.findType === 'f' ? '--type f' : opts.findType === 'd' ? '--type d' : '--type f --type d';
    const fd = `${q(tools.fd)} ${flags.join(' ')}`;
    // One walk for files and links; the loop leaves out links that lead to something else.
    const walk = `${reportKilled('fd', `${fd} ${fdTypes} --type l --print0 ${what}`)} | xargs -0 ${printExisting(FIND_TYPES[opts.findType].link)}`;
    // fd refuses a start "folder" that is a file.
    const command = `${prelude}{ if [ -d ${q(root)} ]; then ${walk}; else ${find}; fi; }${NAMES_AS_LINES}${headLimit}`;
    return { command, tool: 'fd', isNative: true };
  }

  // --- Legacy tier: find ----------------------------------------------------
  return { command: `${prelude}${find}${NAMES_AS_LINES}${headLimit}`, tool: 'find', isNative: false };
}

/**
 * One level of a folder, for the search worker pool: files (links to files included), then
 * real subfolders, each with a NUL byte after it. A marker ends both lists, so one that was
 * cut off is noticed; what cannot be read is on stderr, see parseSearchStderr().
 */
export function buildListEntriesCommand(dirPath: string, filePattern = ''): string {
  const oneLevel = ' -mindepth 1 -maxdepth 1';
  const dir = q(stripTrailingSlash(dirPath));
  const files = buildFind([dirPath], filePattern, '', { type: 'f', options: oneLevel });
  const dirs = reportKilled('find', `find -H ${dir}${oneLevel} -type d -print0`);
  return `${localePrelude(false)}${files}; echo '${LIST_MARKER}'; ${dirs}; echo '${LIST_MARKER}'`;
}

/** Ends each list in the output of buildListEntriesCommand(). */
export const LIST_MARKER = '<<DIR_MARKER>>';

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
    'for t in rg fd fdfind plocate locate mdfind; do printf \'%s=\' "$t"; command -v "$t" 2>/dev/null || echo none; done',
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
  tools.mdfind = path(get('mdfind'));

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
  const starts = new Set(searchPaths.map(stripTrailingSlash));
  const lines = stderr.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Only the tools of our own command; anything else is noise from the login shell.
    // ripgrep 14.0 does not put its name in front.
    const line = /^regex parse error:|^\/.* \(os error \d+\)$/.test(lines[i]) ? `rg: ${lines[i]}` : lines[i];
    const said = /^\[?(?:\S*\/)?(find|grep|egrep|rg|fd|fdfind|xargs|head|sh|ash|dash|bash|ksh|zsh)(?: error\])?: (.*)$/.exec(line);
    // The last two mean that the result limit ended the tool.
    if (!said || /^(line \d+: )?warning:|file system loop|initial working directory|terminated by signal (13|(SIG)?PIPE)$|broken pipe/i.test(said[2])) continue;
    const file = /^(find|e?grep|rg|fd|fdfind)$/.test(said[1]) && /^(?:cannot open |can't open )?['‘"`]?(\/.*?)['’"]?: ([^:]*)$/.exec(said[2]);
    if (file && /permission denied|operation not permitted|input\/output error/i.test(file[2])) {
      out.unreadable.push(file[1]);
    } else if (file && /no such file/i.test(file[2])) {
      if (starts.has(stripTrailingSlash(file[1])) && !out.missing.includes(file[1])) out.missing.push(file[1]);
    } else if (!file && !out.toolError) {
      // ripgrep explains an invalid regex on the lines that follow.
      const detail = said[1] === 'rg' && /parse error/.test(said[2])
        ? lines.slice(i + 1).find((l) => l.startsWith('error: ')) : undefined;
      out.toolError = detail ? detail.slice('error: '.length) : said[2];
    }
  }
  return out;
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
    case 'mdfind': return 'darwin-mdfind';
    case 'locate': return 'indexed-locate';
    case 'grep': return 'legacy-grep';
    case 'find': return 'legacy-find';
    default: return tool;
  }
}
