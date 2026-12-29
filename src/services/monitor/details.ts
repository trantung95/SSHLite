import * as path from 'path';
import type { SSHConnection } from '../../connection/SSHConnection';
import { infoLog } from '../../utils/diagnosticLog';
import { quoteForAnyShell, shCommand } from '../../utils/remoteShell';
import { fromWindowsPath, isWindowsServer, runPowerShell, toWindowsPath } from '../../utils/windowsServer';
import { CommandGuard } from '../CommandGuard';
import { linesOf, makeNonce, readSections, WAITING, WATCHDOG, withSections, type Sections } from './script';
import type { FolderScan, OpenPort } from './types';
import { disksInside } from './unixCollector';
import { WINDOWS_DEADLINE_MS, withDeadline } from './windowsCollector';

export const SCAN_DEADLINE_MS = 60_000;
const DETAIL_DEADLINE_MS = 20_000;
const LOG_LINES = 200;

export type FolderSizes = Pick<FolderScan, 'total' | 'children' | 'files' | 'denied' | 'partial' | 'otherDisks' | 'subvolumes'>;

/**
 * du writes each folder as soon as it knows its size, so a scan that is cut off still shows
 * something. It stays on this disk (-x) and gives way to everything else on the server. The
 * trap ends it when the user stops the scan; the watchdog when that signal does not arrive.
 * Also with -x it looks at the disks inside the folder, and one that never answers holds it for
 * ever. So a folder with two that wait is not measured again.
 */
const SCAN = `${WATCHDOG} ${WAITING}
  if [ -r /proc/mounts ]; then E MOUNTS; cat /proc/mounts; else E MOUNTED; mount; fi;
  case "$D" in *"du -xk "*" -- $1 ]"*"du -xk "*" -- $1 ]"*) E STUCK; E END; exit;; esac;
  O="-d 1"; du -d 0 /dev/null >/dev/null 2>&1 || O=--max-depth=1;
  N=nice; ionice -c 3 true 2>/dev/null && N="ionice -c 3 nice";
  E SIZES; $N du -xk $O -- "$1" & p=$!;
  W ${SCAN_DEADLINE_MS / 1000} $p; trap "kill -9 $p; kill $w; exit 1" TERM HUP; wait $p; kill $w 2>/dev/null; E END;`;

const SCAN_WINDOWS = `
$clock=[Diagnostics.Stopwatch]::StartNew();$denied=0;$late=$false
function Read-Size($start){
$sum=0;$todo=New-Object Collections.Generic.Stack[string];$todo.Push($start)
while($todo.Count){
if($clock.Elapsed.TotalSeconds -gt $limit){$script:late=$true;break}
try{foreach($f in ([IO.DirectoryInfo]$todo.Pop()).EnumerateFileSystemInfos()){
if($f -is [IO.FileInfo]){$sum+=$f.Length}elseif(!(Test-Link $f)){$todo.Push($f.FullName)}}}catch{$script:denied++}}
$sum}
function Test-Link($f){
if(!($f.Attributes -band 1024)){return $false}
if("$($f.Target)" -match '^(\\\\\\\\\\?\\\\)?Volume\\{'){[void]$disks.Add($f.FullName)}
$true}
$files=0;$folders=@();$disks=New-Object Collections.ArrayList
foreach($f in ([IO.DirectoryInfo]$path).EnumerateFileSystemInfos()){
if($f -is [IO.FileInfo]){$files+=$f.Length}elseif(!(Test-Link $f)){$folders+=$f}}
$list=@(foreach($f in $folders){$n=Read-Size $f.FullName;if($late){break};@{path=$f.FullName;size=$n}})
$out.Write((ConvertTo-Json -Compress -Depth 3 @{files=$files;children=$list;denied=$denied;late=$late;disks=@($disks)}))`;

export function parseScan(folder: string, stdout: string, stderr: string, nonce: string): FolderSizes {
  const s = readSections(stdout, nonce);
  if (s.has('STUCK')) { throw new Error('Not measured again: two earlier scans of this folder still wait for a disk that does not answer'); }
  const { disks, subvolumes } = disksInside(folder, s);
  const finished = s.has('END');
  const sizes = s.get('SIZES') ?? '';
  return { ...parseDu(folder, finished ? sizes : sizes.replace(/\n$/, ''), stderr, finished), otherDisks: disks, subvolumes };
}

/** `text` is what du wrote, without its last line break */
export function parseDu(folder: string, text: string, stderr: string, finished: boolean): Omit<FolderSizes, 'otherDisks' | 'subvolumes'> {
  // A name can hold line breaks and numbers, but no slash: only a new entry has the folder in front.
  const start = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (folder.endsWith('/') ? '' : '(?=/|\\n|$)');
  const parts = text.split(new RegExp(`(?:^|\\n)(\\d+)\\t(?=${start})`));
  const entries: Array<{ path: string; size: number }> = [];
  for (let i = 1; i < parts.length; i += 2) { entries.push({ size: Number(parts[i]) * 1024, path: parts[i + 1] }); }
  const own = entries.findIndex((e) => e.path === folder);
  const total = own < 0 ? null : entries.splice(own, 1)[0].size;
  const children = entries.map((e) => ({ ...e, name: path.posix.basename(e.path) })).sort((a, b) => b.size - a.size);
  return {
    total, children, files: total === null ? null : Math.max(0, total - children.reduce((n, c) => n + c.size, 0)),
    denied: stderr.split('\n').filter((line) => /Permission denied|Operation not permitted/i.test(line)).length,
    partial: !finished || total === null,
  };
}

/** How much every folder directly in this one holds, the largest first. */
export async function scanFolder(connection: SSHConnection, folder: string, signal?: AbortSignal): Promise<FolderSizes> {
  if (isWindowsServer(connection)) {
    const json = await runPowerShell(withDeadline(connection, SCAN_DEADLINE_MS + WINDOWS_DEADLINE_MS, signal), SCAN_WINDOWS, {
      path: toWindowsPath(folder), limit: SCAN_DEADLINE_MS / 1000,
    });
    const found = JSON.parse(json) as { files: number; children: Array<{ path: string; size: number }>; denied: number; late: boolean; disks: string[] };
    const children = found.children.map((c) => ({ path: fromWindowsPath(c.path), name: path.win32.basename(c.path), size: c.size })).sort((a, b) => b.size - a.size);
    return {
      children, files: found.files, denied: found.denied, partial: found.late, otherDisks: found.disks.map(fromWindowsPath).sort(), subvolumes: false,
      total: found.late ? null : children.reduce((n, c) => n + c.size, found.files),
    };
  }
  const nonce = makeNonce();
  // A little longer than the limit on the server, so that its last lines arrive.
  const { stdout, stderr } = await CommandGuard.getInstance().execWithDeadline(
    connection, `${shCommand(withSections(nonce, SCAN))} sh ${quoteForAnyShell(folder)}`, SCAN_DEADLINE_MS + 5000, signal, `===END:${nonce}===`);
  const sizes = parseScan(folder, stdout, stderr, nonce);
  if (sizes.total === null && !sizes.children.length && !sizes.denied && stderr.trim()) {
    throw new Error(stderr.trim().split('\n').pop());
  }
  return sizes;
}

// Only the netstat of Linux: on macOS and BSD the same letters mean something else. Its -p is
// missing in some busybox builds.
const PORTS = `if ss -tuln >/dev/null 2>&1; then E SS; ss -tulnp 2>/dev/null;
  elif [ "$(uname -s)" = Linux ] && netstat -tuln >/dev/null 2>&1; then E NETSTAT; netstat -tulnp 2>/dev/null || netstat -tuln 2>/dev/null;
  elif [ -r /proc/net/tcp ]; then for f in tcp tcp6 udp udp6; do E PROC; echo "$f"; cat /proc/net/$f 2>/dev/null; done;
  else E LSOF; lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null; lsof -nP -iUDP 2>/dev/null; E BSD; netstat -an 2>/dev/null; fi; E END;`;

const PORTS_WINDOWS = `
$names=@{};foreach($p in Get-Process){$names[[int]$p.Id]=$p.ProcessName}
$list=@()
try{
foreach($c in Get-NetTCPConnection -State Listen){$list+=@{protocol='tcp';address=$c.LocalAddress;port=[int]$c.LocalPort;process=$names[[int]$c.OwningProcess]}}
foreach($c in Get-NetUDPEndpoint){$list+=@{protocol='udp';address=$c.LocalAddress;port=[int]$c.LocalPort;process=$names[[int]$c.OwningProcess]}}
}catch{
$list=@();$g=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
foreach($e in $g.GetActiveTcpListeners()){$list+=@{protocol='tcp';address="$($e.Address)";port=$e.Port;process=$null}}
foreach($e in $g.GetActiveUdpListeners()){$list+=@{protocol='udp';address="$($e.Address)";port=$e.Port;process=$null}}}
$out.Write((ConvertTo-Json -Compress -Depth 3 @($list)))`;

export interface Listener { protocol: 'tcp' | 'udp'; address: string; port: number; process: string | null }

/** "0.0.0.0:22", "[::]:22", "*:22", ":::22", "*.22" or "fe80::1%eth0:546" */
function endpoint(text: string, separator = ':'): { address: string; port: number } | undefined {
  const at = text.lastIndexOf(separator);
  const port = Number(text.slice(at + 1));
  if (at < 0 || !Number.isInteger(port) || port <= 0 || port > 65535) { return undefined; }
  const address = text.slice(0, at).replace(/^\[(.*)\](%.*)?$/, '$1$2').replace(/%\*$/, '');
  return { address: address === '*' || address === '' ? '*' : address, port };
}

/** The addresses in /proc/net/tcp are words of four bytes, each written backwards. */
function fromHex(hex: string): string {
  const bytes = hex.match(/.{8}/g)!.flatMap((word) => word.match(/../g)!.reverse().map((b) => parseInt(b, 16)));
  if (bytes.length === 4) { return bytes.join('.'); }
  if (bytes.every((b) => b === 0)) { return '::'; }
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) { return '::1'; }
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255) { return bytes.slice(12).join('.'); }
  return Array.from({ length: 8 }, (_, i) => (bytes[i * 2] * 256 + bytes[i * 2 + 1]).toString(16)).join(':');
}

export function parseListeners(s: Sections): Listener[] {
  const found: Listener[] = [];
  const add = (protocol: string, at: ReturnType<typeof endpoint>, process: string | null) => {
    if (at) { found.push({ protocol: protocol.startsWith('udp') ? 'udp' : 'tcp', ...at, process }); }
  };
  for (const line of linesOf(s, 'SS')) {
    const m = /^(tcp|udp)\s+\S+\s+\d+\s+\d+\s+(\S+)\s+\S+\s*(?:users:\(\("([^"]*)")?/.exec(line);
    if (m) { add(m[1], endpoint(m[2]), m[3] ?? null); }
  }
  for (const line of linesOf(s, 'NETSTAT')) {
    const m = /^(tcp6?|udp6?)\s+\d+\s+\d+\s+(\S+)\s+\S+(?:\s+LISTEN)?(?:\s+(?:\d+\/(.*?)|-))?\s*$/.exec(line);
    if (m) { add(m[1], endpoint(m[2]), m[3] ? m[3].replace(/:(\s.*)?$/, '') : null); }
  }
  for (const line of linesOf(s, 'LSOF')) {
    const m = /^(\S+)\s+\d+\s.*\s(TCP|UDP)\s+([^\s>]+?)(?:\s+\(LISTEN\))?$/.exec(line);
    if (m && !m[3].includes('->')) { add(m[2].toLowerCase(), endpoint(m[3]), m[1].replace(/\\x20/g, ' ')); }
  }
  for (const line of linesOf(s, 'BSD')) {
    const m = /^(tcp|udp)\S*\s+\d+\s+\d+\s+(\S+)\s+\*\.\*\s*(\S*)/.exec(line);
    if (m && (m[1] === 'udp' || m[3] === 'LISTEN')) { add(m[1], endpoint(m[2], '.'), null); }
  }
  return found;
}

/** /proc/net lists every connection; state 0A is a listener and 07 an unconnected UDP socket. */
export function parseProcNet(output: string, nonce: string): Listener[] {
  return output.split(`===PROC:${nonce}===\n`).slice(1).flatMap((part) => {
    const [name, ...lines] = part.split('\n');
    const protocol = name.startsWith('udp') ? 'udp' as const : 'tcp' as const;
    return lines.flatMap((line) => {
      const m = /^\s*\d+: ([0-9A-F]+):([0-9A-F]{4}) \S+ ([0-9A-F]{2}) /.exec(line);
      return m && m[3] === (protocol === 'udp' ? '07' : '0A') && m[1].length % 8 === 0
        ? [{ protocol, address: fromHex(m[1]), port: parseInt(m[2], 16), process: null }] : [];
    });
  });
}

/** One line per port, also when a program listens on several addresses. */
export function groupPorts(listeners: Listener[]): OpenPort[] {
  const ports = new Map<string, OpenPort>();
  for (const l of listeners) {
    const key = `${l.protocol} ${l.port}`;
    const port = ports.get(key) ?? { port: l.port, protocol: l.protocol, process: null, addresses: [], reach: 'server' };
    port.process ??= l.process;
    if (!port.addresses.includes(l.address)) { port.addresses.push(l.address); }
    ports.set(key, port);
  }
  const everywhere = (a: string) => ['*', '0.0.0.0', '::'].includes(a);
  const local = (a: string) => /^(127\.|::1$|::ffff:127\.)/.test(a);
  for (const port of ports.values()) {
    port.reach = port.addresses.some(everywhere) ? 'everywhere' : port.addresses.every(local) ? 'server' : 'address';
  }
  return [...ports.values()].sort((a, b) => a.protocol.localeCompare(b.protocol) || a.port - b.port);
}

/** The address on the server that reaches this port. */
export function forwardTarget(port: OpenPort): string {
  if (port.reach === 'everywhere' || port.addresses.includes('127.0.0.1')) { return 'localhost'; }
  const [address] = port.addresses;
  // Only an IPv6 address needs its interface; an IPv4 one (127.0.0.53%lo) is not an address with it.
  return address.includes(':') ? address : address.replace(/%.*$/, '');
}

export async function listPorts(connection: SSHConnection, signal?: AbortSignal): Promise<OpenPort[]> {
  if (isWindowsServer(connection)) {
    return groupPorts(JSON.parse(await runPowerShell(withDeadline(connection, WINDOWS_DEADLINE_MS, signal), PORTS_WINDOWS)) as Listener[]);
  }
  const nonce = makeNonce();
  const { stdout, finished } = await CommandGuard.getInstance().execWithDeadline(connection, shCommand(withSections(nonce, PORTS)), DETAIL_DEADLINE_MS, signal);
  if (!finished) { throw new Error(`No answer in ${DETAIL_DEADLINE_MS / 1000} seconds`); }
  if (!stdout.includes(`===END:${nonce}===`)) { throw new Error('This server did not list its ports'); }
  return groupPorts([...parseListeners(readSections(stdout, nonce)), ...parseProcNet(stdout, nonce)]);
}

/** The name becomes an argument of journalctl, so it must not look like an option. */
export function isServiceName(name: string): boolean {
  return /^[\w@.:\\][\w@.:\\-]*$/.test(name) && name.length < 256;
}

export async function serviceLog(connection: SSHConnection, name: string, signal?: AbortSignal): Promise<string> {
  if (!isServiceName(name)) { throw new Error(`${name} is not the name of a service`); }
  const { stdout, stderr, finished } = await CommandGuard.getInstance().execWithDeadline(
    connection, `${shCommand(`journalctl --no-pager -n ${LOG_LINES} -u "$1"`)} sh ${quoteForAnyShell(name)}`, DETAIL_DEADLINE_MS, signal);
  infoLog('monitor-details', 'service-log', { connectionId: connection.id, finished, bytes: stdout.length });
  const text = [stderr.trim(), stdout.trimEnd()].filter(Boolean).join('\n\n');
  if (!finished && !text) { throw new Error(`No answer in ${DETAIL_DEADLINE_MS / 1000} seconds`); }
  if (!finished) { return `${text}\n\n[Incomplete: the server did not finish in ${DETAIL_DEADLINE_MS / 1000} seconds.]`; }
  const more = stdout.trimEnd().split('\n').length >= LOG_LINES;
  return more ? `[The last ${LOG_LINES} lines]\n\n${text}` : text || 'The log is empty.';
}
