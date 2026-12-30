/** Permissions over FTP: read from the listing, changed with SITE CHMOD where the server has it. */
import * as path from 'path';
import type { Client } from 'basic-ftp';
import { FTPError } from '../types';
import { modeFromText, octalText } from '../utils/fileMode';

export interface FtpEntry {
  name: string;
  kind: 'file' | 'folder' | 'link';
  /** Undefined when the listing does not show permissions, as on many Windows servers. */
  mode: number | undefined;
}

/** The listing with set user, set group and sticky, which basic-ftp leaves out. */
export async function listFtpModes(client: Client, folder: string): Promise<FtpEntry[]> {
  const parse = client.parseList;
  let raw = '';
  client.parseList = (text) => {
    raw = text;
    return parse(text);
  };
  try {
    await client.list(folder);
  } finally {
    client.parseList = parse;
  }
  return raw.split(/\r?\n/).flatMap((line): FtpEntry[] => {
    let info;
    try {
      [info] = parse(line);
    } catch { /* a line such as "total 12" */ }
    if (!info || info.name === '.' || info.name === '..') { return []; }
    const text = /^[-dl]([-rwxsStT]{9})/.exec(line)?.[1];
    const fact = /(?:^|;)unix\.mode=([0-7]+);/i.exec(line)?.[1]; // MLSD
    return [{
      name: info.name,
      kind: info.isSymbolicLink ? 'link' : info.isDirectory ? 'folder' : 'file',
      mode: text ? modeFromText(text) : fact ? parseInt(fact, 8) & 0o7777 : undefined,
    }];
  });
}

export async function getFtpMode(client: Client, target: string): Promise<number> {
  const name = path.posix.basename(target);
  const entry = (await listFtpModes(client, path.posix.dirname(target))).find((e) => e.name === name);
  if (!entry) { throw new FTPError('No such file or folder'); }
  if (entry.kind === 'link') { throw new FTPError('It is a link, and FTP does not show the permissions of its target'); }
  if (entry.mode === undefined) { throw new FTPError('This FTP server does not show permissions'); }
  return entry.mode;
}

export async function setFtpMode(client: Client, target: string, mode: number): Promise<void> {
  try {
    await client.send(`SITE CHMOD ${octalText(mode)} ${target}`);
  } catch (error) {
    const code = (error as { code?: number }).code ?? 0;
    if (code >= 500 && code <= 504) { throw new FTPError('This FTP server cannot change permissions', error as Error); }
    throw error;
  }
}
