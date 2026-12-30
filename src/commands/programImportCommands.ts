/**
 * "Import from PuTTY, WinSCP or FileZilla...". The readers are in src/import; this file finds
 * the sources, shows the review and saves what the user chose. Passwords are never imported.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { decodeText, Findings, MAX_IMPORT_BYTES, titleOf } from '../import/common';
import { addFilezillaSites } from '../import/filezilla';
import { checkKeys } from '../import/keys';
import { addPuttySessions, parseUnixSession, PuttySession, puttySessionsFromRegistry } from '../import/putty';
import { isRegFile, parseRegFile } from '../import/regFile';
import { PUTTY_KEY, queryRegistry, windowsCodePage, WINSCP_KEY } from '../import/registry';
import { addWinscpSessions, winscpSessionsFromIni, winscpSessionsFromRegistry } from '../import/winscp';
import { ConnectionPortabilityService } from '../services/ConnectionPortabilityService';
import { groupKey } from '../services/hostGroups';
import { HostService } from '../services/HostService';
import { buildHostId } from '../utils/hostId';
import { infoLog } from '../utils/diagnosticLog';
import { ConnectionImportPanel, ImportDiffRow } from '../webviews/ConnectionImportPanel';
import { addressOf, existingSides, routeSides } from './connectionSyncCommands';
import { useKey } from './hostAccounts';
import { unlinked } from '../utils/notificationText';

/** Where to look on this computer; tests give their own. */
export interface ProgramPlaces {
  platform: NodeJS.Platform;
  home: string;
  appData: string;
  registry: typeof queryRegistry;
}

const thisComputer = (): ProgramPlaces => ({
  platform: process.platform,
  home: os.homedir(),
  appData: process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  registry: queryRegistry,
});

interface Source {
  label: string;
  description?: string;
  read(findings: Findings): Promise<void>;
}

/** What a file from this kind of computer is written in, when it does not say so itself. */
const codePageOf = async (places: ProgramPlaces): Promise<string | undefined> =>
  places.platform === 'win32' ? windowsCodePage(places.registry) : undefined;

interface Program {
  label: 'PuTTY' | 'WinSCP' | 'FileZilla';
  description: string;
  find(places: ProgramPlaces): Promise<Source[]>;
  filters: Record<string, string[]>;
  many?: boolean;
  readFile(uri: vscode.Uri, findings: Findings, codePage?: string): Promise<void>;
}

async function readText(uri: vscode.Uri, codePage?: string): Promise<string> {
  if ((await vscode.workspace.fs.stat(uri)).size > MAX_IMPORT_BYTES) {
    throw new Error('This file is too large to be a list of connections (more than 20 MB).');
  }
  return decodeText(await vscode.workspace.fs.readFile(uri), codePage);
}

async function existing(files: string[]): Promise<string[]> {
  const found = await Promise.all(files.map((file) => fs.promises.stat(file).then((s) => (s.isFile() ? file : ''), () => '')));
  return found.filter(Boolean);
}

/** The sessions of a registry key as a source, when there are any. */
async function registrySource(
  places: ProgramPlaces,
  key: string,
  label: string,
  sessions: typeof puttySessionsFromRegistry,
  add: (found: PuttySession[], findings: Findings) => void
): Promise<Source[]> {
  if (places.platform !== 'win32') {
    return [];
  }
  try {
    const keys = (await places.registry(key)) ?? [];
    const found = keys.length ? sessions(keys, await codePageOf(places)).filter((s) => s.name !== 'Default Settings') : [];
    return found.length
      ? [{ label, description: `${found.length} saved`, read: async (findings) => add(found, findings) }]
      : [];
  } catch (error) {
    infoLog('program-import', 'registry-failed', { error: (error as Error).message });
    void vscode.window.showWarningMessage(unlinked(`SSH Lite: ${(error as Error).message} You can choose a file instead.`));
    return [];
  }
}

const PROGRAMS: Program[] = [
  {
    label: 'PuTTY',
    description: 'saved sessions, or a .reg export',
    filters: { 'Registry export': ['reg'], 'All files': ['*'] },
    many: true, // session files of PuTTY on Linux: one per session
    async find(places) {
      const registry = await registrySource(places, PUTTY_KEY, 'PuTTY sessions of this computer', puttySessionsFromRegistry, addPuttySessions);
      if (places.platform === 'win32') {
        return registry;
      }
      const folder = path.join(places.home, '.putty', 'sessions');
      const names = await fs.promises.readdir(folder).catch(() => [] as string[]);
      const files = await existing(names.map((name) => path.join(folder, name)));
      return files.length
        ? [{
            label: 'PuTTY sessions of this computer',
            description: folder,
            read: async (findings) => {
              const sessions: PuttySession[] = [];
              for (const file of files) {
                sessions.push(parseUnixSession(path.basename(file), await readText(vscode.Uri.file(file))));
              }
              addPuttySessions(sessions, findings);
            },
          }]
        : [];
    },
    async readFile(uri, findings, codePage) {
      const content = await readText(uri, codePage);
      let sessions: PuttySession[] = [];
      if (isRegFile(content)) {
        sessions = puttySessionsFromRegistry(parseRegFile(content), codePage);
      } else if (/^HostName=/m.test(content)) {
        sessions = [parseUnixSession(path.basename(uri.fsPath), content)];
      }
      if (sessions.length === 0) {
        throw new Error('This file is not a PuTTY session or a registry export with PuTTY sessions.');
      }
      addPuttySessions(sessions, findings);
    },
  },
  {
    label: 'WinSCP',
    description: 'saved sites, WinSCP.ini, or a .reg export',
    filters: { 'WinSCP settings': ['ini', 'reg'], 'All files': ['*'] },
    async find(places) {
      const registry = await registrySource(places, WINSCP_KEY, 'WinSCP sites of this computer', winscpSessionsFromRegistry, addWinscpSessions);
      const files = await existing([path.join(places.appData, 'WinSCP.ini')]);
      return [
        ...registry,
        ...files.map((file) => ({
          label: path.basename(file),
          description: file,
          read: async (findings: Findings) => this.readFile(vscode.Uri.file(file), findings, await codePageOf(places)),
        })),
      ];
    },
    async readFile(uri, findings, codePage) {
      const content = await readText(uri, codePage);
      const sessions = isRegFile(content)
        ? winscpSessionsFromRegistry(parseRegFile(content), codePage)
        : winscpSessionsFromIni(content, codePage);
      if (sessions.length === 0) {
        throw new Error('This file holds no WinSCP sites.');
      }
      addWinscpSessions(sessions, findings);
    },
  },
  {
    label: 'FileZilla',
    description: 'Site Manager, or an exported .xml file',
    filters: { 'FileZilla sites': ['xml'], 'All files': ['*'] },
    async find(places) {
      const folders =
        places.platform === 'win32'
          ? [path.join(places.appData, 'FileZilla')]
          : [path.join(places.home, '.config', 'filezilla'), path.join(places.home, '.filezilla')];
      const files = await existing(folders.map((folder) => path.join(folder, 'sitemanager.xml')));
      return files.map((file) => ({
        label: path.basename(file),
        description: file,
        read: (findings: Findings) => this.readFile(vscode.Uri.file(file), findings),
      }));
    },
    async readFile(uri, findings) {
      addFilezillaSites(await readText(uri), findings);
    },
  },
];

const CHOOSE_FILE = 'Choose a file...';

/** Read what the user points at. Undefined when they stop. */
async function collect(program: Program, places: ProgramPlaces): Promise<{ source: string; findings: Findings } | undefined> {
  const found = await program.find(places);
  const findings = new Findings();
  if (found.length > 0) {
    const pick = await vscode.window.showQuickPick<vscode.QuickPickItem & { found?: Source }>(
      [...found.map((source) => ({ label: source.label, description: source.description, found: source })), { label: CHOOSE_FILE }],
      { placeHolder: `Where are the ${program.label} connections?` }
    );
    if (!pick) {
      return undefined;
    }
    if (pick.found) {
      await pick.found.read(findings);
      return { source: pick.found.label, findings };
    }
  }
  const files = await vscode.window.showOpenDialog({
    title: found.length ? `${program.label} file` : `No ${program.label} connections found here: choose a file`,
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: !!program.many,
    filters: program.filters,
    openLabel: 'Import',
  });
  if (!files?.length) {
    return undefined;
  }
  const codePage = await codePageOf(places);
  for (const file of files) {
    await program.readFile(file, findings, codePage);
  }
  return { source: files.length === 1 ? path.basename(files[0].fsPath) : `${files.length} files`, findings };
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

async function review(program: string, source: string, findings: Findings): Promise<void> {
  findings.finish();
  const listed = HostService.getInstance().getAllHosts();
  const servers = new Set(listed.map(groupKey));
  findings.connections = findings.connections.filter((c) => {
    const known = c.isEndpoint && servers.has(groupKey(c));
    if (known) {
      findings.leave(titleOf(c), 'the server is already in the Hosts panel');
    }
    return !known;
  });
  await checkKeys(findings);

  const leftOut = findings.leftOut.map((entry) => `${entry.name}: ${entry.reason}`);
  infoLog('program-import', 'read', { program, found: findings.connections.length, leftOut: leftOut.length });
  if (findings.connections.length === 0) {
    const more = leftOut.length > 10 ? `; and ${leftOut.length - 10} more` : '';
    const why = leftOut.length ? ` Left out: ${leftOut.slice(0, 10).join('; ')}${more}.` : '';
    vscode.window.showErrorMessage(unlinked(`SSH Lite: no connection could be imported from ${source}.${why}`));
    return;
  }

  // Saving replaces the whole record: keep what the other program does not know about
  const byId = new Map(listed.map((host) => [host.id, host]));
  const records = findings.connections.map((c) => {
    const old = byId.get(buildHostId(c));
    return old ? { ...c, tabLabel: old.tabLabel, privateKeyPath: c.privateKeyPath ?? old.privateKeyPath, group: c.group ?? old.group } : c;
  });
  const newKeys = new Map(findings.connections.flatMap((c): Array<[string, string]> => {
    const old = byId.get(buildHostId(c));
    return old && c.privateKeyPath && c.privateKeyPath !== old.privateKeyPath ? [[old.id, c.privateKeyPath]] : [];
  }));
  warnMixedGroups(records, findings);
  if (records.some((c) => c.proxyCommand)) {
    findings.warn('Proxy commands are imported as they are, also with a password typed in them. Look at them before you import.');
  }

  const sides = existingSides();
  const rows: ImportDiffRow[] = records.map((c) => {
    const id = buildHostId(c);
    const current = sides.get(id);
    return {
      id,
      current,
      incoming: {
        name: c.name,
        detail: addressOf(c),
        keyPath: c.privateKeyPath,
        ...routeSides(c),
        // Saved logins and pinned folders stay with the connection
        credentialCount: current?.credentialCount ?? 0,
        pinnedCount: current?.pinnedCount ?? 0,
      },
    };
  });
  const selected = await ConnectionImportPanel.pick(rows, {
    title: `Import from ${program}`,
    sourceLabel: source,
    columnTitle: `From ${source}`,
    preferCurrent: true,
    note: [
      'Passwords are not imported. SSH Lite asks for them when you connect.',
      ...(leftOut.length ? [`${count(leftOut.length, 'entry is', 'entries are')} left out:`, ...leftOut] : []),
      ...findings.warnings,
    ],
  });
  const chosen = new Set(selected ?? []);
  const hosts = records.filter((c) => chosen.has(buildHostId(c)));
  if (hosts.length === 0) {
    return;
  }
  const result = await ConnectionPortabilityService.getInstance().applyImport(
    {
      schema: ConnectionPortabilityService.SCHEMA,
      version: ConnectionPortabilityService.VERSION,
      exportedAt: '',
      extensionVersion: '',
      hosts,
      credentials: {},
    },
    'merge'
  );
  for (const [id, key] of newKeys) {
    if (chosen.has(id)) {
      await useKey(id, key);
    }
  }
  await vscode.commands.executeCommand('sshLite.refreshHosts');
  infoLog('program-import', 'done', { program, added: result.hosts.added, updated: result.hosts.updated });
  vscode.window.showInformationMessage(
    unlinked(`SSH Lite: imported ${count(hosts.length, 'connection')} from ${program} ` +
      `(${result.hosts.added} added, ${result.hosts.updated} updated). Passwords were not imported.`)
  );
}

/** A group holds a whole server: say so when its accounts come from different folders. */
function warnMixedGroups(records: ReadonlyArray<{ name: string; group?: string } & Parameters<typeof groupKey>[0]>, findings: Findings): void {
  const first = new Map<string, { name: string; group: string }>();
  for (const { group, name: plainName, ...server } of records) {
    if (!group) {
      continue;
    }
    const key = groupKey(server);
    const name = titleOf({ name: plainName, group });
    const other = first.get(key);
    if (other && other.group !== group) {
      findings.warn(`"${other.name}" and "${name}" are on one server but in different folders; the server can be in one group only.`);
    } else {
      first.set(key, { name, group });
    }
  }
}

export function registerProgramImportCommands(places: ProgramPlaces = thisComputer()): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('sshLite.importFromProgram', async () => {
      const program = await vscode.window.showQuickPick(PROGRAMS, { placeHolder: 'Import from which program?' });
      if (!program) {
        return;
      }
      try {
        const read = await collect(program, places);
        if (read) {
          await review(program.label, read.source, read.findings);
        }
      } catch (error) {
        const message = (error as Error).message;
        infoLog('program-import', 'failed', { program: program.label, error: message });
        vscode.window.showErrorMessage(unlinked(`SSH Lite import from ${program.label} failed: ${message}`));
      }
    }),
  ];
}
