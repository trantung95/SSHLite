import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import SSHConfig, { glob, type Directive, type Line, type Match, type Section } from 'ssh-config';
import { expandPath } from '../utils/helpers';
import { infoLog } from '../utils/diagnosticLog';
import { fillHostName } from '../utils/sshTokens';

/** Files may include files this deep, as in OpenSSH. */
const MAX_DEPTH = 16;
/** Stops files that include each other in many ways; no real configuration comes near it. */
const MAX_INCLUDES = 2000;

export type SSHSettings = Record<string, string | string[]>;

/** The modification time of a file or folder that was read, undefined when it did not exist. */
type Stamp = Map<string, number | undefined>;

export interface SSHConfigTree {
  /** Every host with a name of its own, the file its `Host` line is in, and what `ssh <name>` would use. */
  hosts: Array<{ name: string; file: string; settings: SSHSettings }>;
  /** The settings for any name, from the blocks with a pattern. Never starts a program. */
  settingsFor(name: string): SSHSettings;
  /** False when a file that was read, or a folder that was searched, has changed since. */
  isCurrent(): boolean;
}

export interface SSHConfigReader {
  parse(content: string, file: string): SSHConfig;
  /** An included file exists but cannot be read. */
  onUnreadable(file: string, error: Error): void;
}

/** The names on a `Host` line of an SSH config file, one or several. */
export function hostNames(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v : v.val)) : [value as string];
}

function modifiedAt(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/** The values of an `Include` line; undefined when a quote is not closed. */
function splitValues(text: string): string[] | undefined {
  const values: string[] = [];
  let rest = text.trim();
  while (rest && !rest.startsWith('#')) {
    const match = /^(?:"([^"]*)"|([^\s"]+))\s*/.exec(rest);
    if (!match) {
      return undefined;
    }
    values.push(match[1] ?? match[2]);
    rest = rest.slice(match[0].length);
  }
  return values;
}

/**
 * The ssh-config library loses the quotes of an `Include` line and rewrites a `ProxyCommand`.
 * Both values are therefore hidden from it, and read back with {@link includedPaths} and
 * {@link proxyCommandText}.
 */
export function protectRawValues(content: string): string {
  return content.replace(
    /^([ \t]*)(Include|ProxyCommand)(?:[ \t]*=[ \t]*|[ \t]+)(\S.*?)[ \t]*(\r?)$/gim,
    (line, before: string, keyword: string, value: string, end: string) => {
      if (keyword.toLowerCase() === 'proxycommand') {
        return `${before}ProxyCommand ${encodeURIComponent(value)}${end}`;
      }
      const values = splitValues(value);
      return values ? `${before}Include ${encodeURIComponent(JSON.stringify(values))}${end}` : line;
    }
  );
}

function includedPaths(line: Directive): string[] {
  try {
    return JSON.parse(decodeURIComponent(line.value as string));
  } catch {
    return [];
  }
}

export function proxyCommandText(value: string): string {
  return decodeURIComponent(value);
}

const ANY = /[*?[]/;

/** One part of a path with `*`, `?` or `[...]` as a regular expression. */
function globPart(part: string): RegExp {
  let source = '';
  for (let i = 0; i < part.length; i++) {
    const close = part[i] === '[' ? part.indexOf(']', i + 2) : -1;
    if (close > 0) {
      const set = part.slice(i + 1, close).replace(/[\\[\]]/g, '\\$&');
      source += `[${set.replace(/^[!^]/, '^')}]`;
      i = close;
    } else {
      source += part[i] === '*' ? '.*' : part[i] === '?' ? '.' : part[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`, process.platform === 'win32' ? 'i' : '');
}

/** The files an `Include` value stands for, in name order. Everything looked at is added to `seen`. */
function findFiles(value: string, seen: Stamp): string[] {
  const full = path.resolve(os.homedir(), '.ssh', expandPath(value));
  const { root } = path.parse(full);
  let found = [root];
  for (const part of full.slice(root.length).split(path.sep).filter(Boolean)) {
    if (!ANY.test(part)) {
      found = found.map((folder) => path.join(folder, part));
      continue;
    }
    const pattern = globPart(part);
    found = found.flatMap((folder) => {
      seen.set(folder, modifiedAt(folder));
      try {
        return fs.readdirSync(folder)
          .filter((name) => pattern.test(name) && (part.startsWith('.') || !name.startsWith('.')))
          .sort()
          .map((name) => path.join(folder, name));
      } catch {
        return []; // no such folder: nothing to include
      }
    });
  }
  return found;
}

/** True for `Match exec`: the ssh-config library runs its command each time the settings are looked up. */
function runsCommand(line: Line): boolean {
  return Object.keys((line as Match).criteria ?? {}).some((key) => key.toLowerCase() === 'exec');
}

/** The lines that can be looked up without starting a program (`Match exec`, and `nslookup` for host names). */
function withoutPrograms(lines: SSHConfig): SSHConfig {
  const result = SSHConfig.parse('');
  for (const line of lines) {
    if (/^CanonicalizeHostName$/i.test((line as Directive).param) || runsCommand(line)) {
      continue;
    }
    const { config } = line as Section;
    result.push(config ? { ...line, config: withoutPrograms(config) } as Section : line);
  }
  return result;
}

function withoutIncludes(lines: SSHConfig): SSHConfig {
  const result = SSHConfig.parse('');
  result.push(...lines.filter((line) => (line as Directive).param !== 'Include'));
  return result;
}

/** The lines with `%h` in a `HostName` filled in, before `Match host` looks at the result. */
function withHostNames(lines: SSHConfig, name: string): SSHConfig {
  const result = SSHConfig.parse('');
  for (const line of lines) {
    const { param, value, config } = line as Section;
    if (param === 'HostName' && typeof value === 'string') {
      result.push({ ...line, value: fillHostName(value, name) } as Directive);
    } else {
      result.push(config ? { ...line, config: withHostNames(config, name) } as Section : line);
    }
  }
  return result;
}

/**
 * An SSH config file with everything it includes, read as OpenSSH does: an `Include` inside a
 * `Host` or `Match` block counts only for the servers of that block, and the block goes on
 * after it. One exception: an `Include` inside a `Match exec` block is not followed.
 */
export function readSSHConfigTree(configPath: string, reader: SSHConfigReader): SSHConfigTree {
  const seen: Stamp = new Map([[configPath, modifiedAt(configPath)]]);
  const parsedFiles = new Map<string, SSHConfig>();
  let hasTokens = false;
  const parse = (file: string, content: string): SSHConfig => {
    hasTokens ||= /^[ \t]*HostName[ \t=].*%/im.test(content);
    const lines = reader.parse(protectRawValues(content), file);
    parsedFiles.set(file, lines);
    return lines;
  };
  const main = parse(configPath, fs.readFileSync(configPath, 'utf-8'));

  const included = (file: string): SSHConfig => {
    const known = parsedFiles.get(file);
    if (known) {
      return known;
    }
    seen.set(file, modifiedAt(file));
    try {
      return parse(file, fs.readFileSync(file, 'utf-8'));
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        reader.onUnreadable(file, error as Error);
      }
      const nothing = SSHConfig.parse('');
      parsedFiles.set(file, nothing);
      return nothing;
    }
  };

  const filesOf = new Map<string, string[]>();
  const filesFor = (value: string): string[] => {
    const files = filesOf.get(value) ?? findFiles(value, seen);
    filesOf.set(value, files);
    return files;
  };

  // Every file that can be reached, and every name in them
  const names = new Set<string>();
  let hasIncludes = false;
  const visited = new Set([configPath]);
  for (const file of visited) { // grows while it is read
    const visit = (lines: Iterable<Line>): void => {
      for (const line of lines) {
        const { param, value, config } = line as Section;
        if (param === 'Host') {
          hostNames(value).filter((name) => !/[*?]/.test(name) && !name.startsWith('!')).forEach((name) => names.add(name));
        } else if (param === 'Include') {
          hasIncludes = true;
          includedPaths(line as Directive).flatMap(filesFor).forEach((next) => visited.add(next));
        }
        if (!runsCommand(line)) {
          visit(config ?? []);
        }
      }
    };
    visit(included(file));
  }

  const compute = (lines: SSHConfig, name: string): SSHSettings =>
    (hasTokens ? withHostNames(lines, name) : lines).compute(name) as SSHSettings;

  /** The lines that count for one server, with the included files in place of their `Include` lines. */
  const linesFor = (name: string): { lines: SSHConfig; file?: string } => {
    const result = hasIncludes ? SSHConfig.parse('') : main;
    let definedIn: string | undefined;
    let includes = 0;

    const add = (lines: SSHConfig, block: Section | undefined, files: string[]): void => {
      let target: SSHConfig = result;
      const continueBlock = (): void => {
        if (block) {
          target = SSHConfig.parse('');
          result.push({ ...block, config: target } as Section);
        }
      };
      continueBlock();

      for (const line of lines) {
        const { param } = line as Directive;
        if (param === 'Host' || param === 'Match') {
          const section = line as Section;
          if (param === 'Host' && hostNames(section.value).includes(name)) {
            definedIn ??= files[files.length - 1];
          }
          if (!section.config.some((l) => (l as Directive).param === 'Include')) {
            result.push(section);
          } else if (runsCommand(section)) {
            // Its own settings count as before. Its files do not: to know, the command would run once more.
            infoLog('host-service', 'ssh-config-include-skipped', { file: files[files.length - 1], reason: 'match-exec' });
            result.push({ ...section, config: withoutIncludes(section.config) } as Section);
          } else if (applies(section)) {
            // Its conditions are not looked at again: the block may have changed the host name they test
            add(section.config, param === 'Host' ? section : (SSHConfig.parse('Match all\n')[0] as Section), files);
          }
        } else if (param === 'Include') {
          for (const next of includedPaths(line as Directive).flatMap(filesFor)) {
            if (files.length > MAX_DEPTH || files.includes(next) || ++includes > MAX_INCLUDES) {
              infoLog('host-service', 'ssh-config-include-skipped', { file: next, depth: files.length, loop: files.includes(next) });
              continue;
            }
            add(included(next), block, [...files, next]);
          }
          continueBlock();
        } else {
          target.push(line);
        }
      }
    };

    const applies = (section: Section): boolean => {
      if (section.param === 'Host') {
        return glob(hostNames(section.value), name);
      }
      const test = { ...section, config: SSHConfig.parse('Applies yes\n') } as Section;
      const soFar = withoutPrograms(result);
      soFar.push(test);
      return compute(soFar, name).Applies !== undefined;
    };

    if (hasIncludes) {
      add(main, undefined, [configPath]);
    } else {
      definedIn = configPath;
    }
    return { lines: result, file: definedIn };
  };

  const hosts: SSHConfigTree['hosts'] = [];
  for (const name of names) {
    const { lines, file } = linesFor(name);
    // No file: its Host line is in a file that a block includes for other servers only
    if (file) {
      hosts.push({ name, file, settings: compute(lines, name) });
    }
  }
  return {
    hosts,
    settingsFor: (name) => compute(withoutPrograms(linesFor(name).lines), name),
    isCurrent: () => [...seen].every(([file, time]) => modifiedAt(file) === time),
  };
}
