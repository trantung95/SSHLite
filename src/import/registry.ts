/** Read saved sessions from the registry of this computer with reg.exe. Only on a user's click. */
import { execFile } from 'child_process';
import * as path from 'path';
import { RegKey, SESSION_VALUES } from './regFile';

export const PUTTY_KEY = 'HKCU\\Software\\SimonTatham\\PuTTY\\Sessions';
export const WINSCP_KEY = 'HKCU\\Software\\Martin Prikryl\\WinSCP 2\\Sessions';

const CODE_PAGE_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage';

/** Windows code pages by the names TextDecoder knows; the others are windows-NNNN. */
const CODE_PAGES = new Map([[932, 'shift_jis'], [936, 'gb18030'], [949, 'euc-kr'], [950, 'big5'], [65001, 'utf-8']]);

/** The code page PuTTY writes its session names in, or undefined when it is not known. */
export async function windowsCodePage(registry: typeof queryRegistry): Promise<string | undefined> {
  const keys = (await registry(CODE_PAGE_KEY).catch(() => undefined)) ?? [];
  const number = Number(keys.map((key) => key.values.get('ACP')).find((value) => value !== undefined));
  return CODE_PAGES.get(number) ?? (number === 874 || (number >= 1250 && number <= 1258) ? `windows-${number}` : undefined);
}

export function parseRegQuery(output: string): RegKey[] {
  const keys: RegKey[] = [];
  let current: RegKey | undefined;
  let last: string | undefined; // the value a further line would belong to
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('HKEY_')) {
      current = { path: line, values: new Map() };
      keys.push(current);
      last = undefined;
      continue;
    }
    const value = /^ {4}(.+?) {4}(REG_[A-Z_]+)(?: {4}(.*))?$/.exec(line);
    if (value) {
      const [, name, type, data = ''] = value;
      last = undefined;
      if (!current || !SESSION_VALUES.has(name)) {
        continue;
      }
      if (type === 'REG_DWORD') {
        current.values.set(name, Number(data));
      } else if (type === 'REG_SZ' || type === 'REG_EXPAND_SZ') {
        current.values.set(name, data);
        last = name;
      }
    } else if (line && current && last) {
      current.values.set(last, `${current.values.get(last)}\n${line}`);
    }
  }
  return keys;
}

/**
 * The keys below `key`, or undefined when there is no such key. The output is read straight
 * from reg.exe: an export to a file would write saved passwords to disk.
 */
export function queryRegistry(key: string): Promise<RegKey[] | undefined> {
  const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  // Code page 65001 (UTF-8) first, else names outside the console code page become '?'
  const command = `""${path.join(system, 'chcp.com')}" 65001 >nul & "${path.join(system, 'reg.exe')}" query "${key}" /s"`;
  return new Promise((resolve, reject) => {
    execFile(
      path.join(system, 'cmd.exe'),
      ['/d', '/s', '/c', command],
      { windowsVerbatimArguments: true, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (!error) {
          resolve(parseRegQuery(stdout));
        } else if (error.code === 1) {
          resolve(undefined); // reg.exe: the key does not exist
        } else {
          reject(new Error(`The registry could not be read (${error.message.split('\n')[0]}).`));
        }
      }
    );
  });
}
