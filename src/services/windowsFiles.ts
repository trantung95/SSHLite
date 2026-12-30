/**
 * File operations that a Windows server does itself, where a Unix server gets cp, mv, rm, tar
 * and stat: copy, move to another drive, delete a folder, backups and properties.
 *
 * Paths are taken and returned as SFTP writes them ("/C:/Users/me").
 */
import * as path from 'path';
import type { SSHConnection } from '../connection/SSHConnection';
import { infoLog } from '../utils/diagnosticLog';
import { fromWindowsPath, runPowerShell, ScriptValue, toWindowsPath, windowsPathProblem } from '../utils/windowsServer';

/** Where the backups are, as the user would write it. It is private: only the account's own profile. */
export const WINDOWS_BACKUP_FOLDER = '%LOCALAPPDATA%\\ssh-lite-backups';

const ANY_BACKUP_TIME = '_\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z';
/** The last one in a name: the file itself may have been a copy of a backup. */
const BACKUP_TIME = `${ANY_BACKUP_TIME}(?!.*${ANY_BACKUP_TIME})`;

/**
 * Full: a path without the limit of 260 characters and with every name taken as it is (needs
 * .NET 4.6.2; before that "end." would be "end").
 * Is-Link: a junction or symbolic link. Files of cloud storage have the same attribute (1024),
 * but no link type; PowerShell 4 cannot tell, so there they count as links. A link that may not be
 * read has no link type either: fsutil knows, and what it cannot tell is never taken for a folder.
 */
export const HELPERS = String.raw`
$pre='\\?\';try{[void][IO.Path]::GetFullPath('\\?\C:\')}catch{$pre=''}
function Full($p){if(!$pre -and $p -match '[. ](\\|$)'){throw "This server cannot find $p"};if($pre -and $p.StartsWith('\\')){'\\?\UNC'+$p.Substring(1)}else{$pre+$p}}
function There($p){try{[void][IO.File]::GetAttributes($p);$true}catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{$false}}
function Is-Link($p){
$a=[int][IO.File]::GetAttributes($p)
if(!($a -band 1024)){return $false}
if($PSVersionTable.PSVersion.Major -lt 5){return $true}
$type=(Get-Item -LiteralPath $p -Force).LinkType
if($type -or !($a -band 16)){return $type -match '^(SymbolicLink|Junction)$'}
$tag='';try{$tag=[string](& "$env:SystemRoot\System32\fsutil.exe" reparsepoint query $p 2>&1)}catch{}
if($tag -notmatch '0x[0-9a-f]{8}'){throw "Cannot tell whether $p is a link"}
$tag -match '0xa000000[3c]'}
function Remove-Tree($p){
$a=[int][IO.File]::GetAttributes($p)
if($a -band 16){
if(!(Is-Link $p)){foreach($e in [IO.Directory]::GetFileSystemEntries($p)){Remove-Tree $e}}
if($a -band 1){[IO.File]::SetAttributes($p,16)}
[IO.Directory]::Delete($p,$false)
}else{
if($a -band 1){[IO.File]::SetAttributes($p,128)}
[IO.File]::Delete($p)}}
`;

/**
 * Copy-Tree writes over files that are there, but never through a link inside the target.
 * New-Copy makes a new entry, or nothing at all.
 */
const COPY_HELPERS = String.raw`
function Copy-Tree($s,$t){
$a=[int][IO.File]::GetAttributes($s)
if(Is-Link $s){
$i=Get-Item -LiteralPath $s -Force
if(There $t){if(Is-Link $t){Remove-Tree $t}else{throw "$t is in the way of a link"}}
$to=[string]@($i.Target)[0]
if(!$to){throw "Cannot read where the link $s leads"}
[void](New-Item -Path $t.Replace('\\?\UNC','\').Replace('\\?\','') -ItemType $i.LinkType -Value ([Management.Automation.WildcardPattern]::Escape($to)))
}elseif($a -band 16){
$all=[IO.Directory]::GetFileSystemEntries($s)
[void][IO.Directory]::CreateDirectory($t)
foreach($e in $all){$n=[IO.Path]::Combine($t,[IO.Path]::GetFileName($e))
if((There $n) -and (Is-Link $n) -and !(Is-Link $e)){throw "$n is a link"}
Copy-Tree $e $n}
[IO.Directory]::SetLastWriteTimeUtc($t,[IO.Directory]::GetLastWriteTimeUtc($s))
if($a -band 7){[IO.File]::SetAttributes($t,(($a -band 7) -bor 16))}
}else{
if(There $t){[IO.File]::SetAttributes($t,128)}
[IO.File]::Copy($s,$t,$true)}}
function New-Copy($s,$t){
if(!(There $s)){throw 'No such file'}
if(There $t){throw 'Destination already exists'}
if(![IO.Directory]::Exists([IO.Path]::GetDirectoryName($t))){throw 'Destination folder does not exist'}
try{Copy-Tree $s $t}catch{$e=$_.Exception.GetBaseException();try{if(There $t){Remove-Tree $t}}catch{};throw $e}}
`;

/** The environment variable first: it is what the account's own programs use. */
const BACKUP_FOLDER = String.raw`
$l=$env:LOCALAPPDATA;if(!$l){$l=[Environment]::GetFolderPath('LocalApplicationData')}
if(!$l){throw 'This account has no local application data folder'}
$d=[IO.Path]::Combine($l,'ssh-lite-backups');$sources=[IO.Path]::Combine($d,'.sources')
function Own-Backups{if([IO.Directory]::Exists($d)){foreach($e in [IO.Directory]::GetFileSystemEntries((Full $d))){if([IO.Path]::GetFileName($e) -match $time){$e}}}}
function Remove-Backup($e){Remove-Tree $e;$r=[IO.Path]::Combine((Full $sources),[IO.Path]::GetFileName($e));if(There $r){Remove-Tree $r}}
`;

async function run(connection: SSHConnection, script: string, values: Record<string, ScriptValue> = {}): Promise<string> {
  try {
    return await runPowerShell(connection, script, values);
  } catch (error) {
    throw new Error((error as Error).message.replace(/\\\\\?\\UNC\\/g, '\\\\').replace(/\\\\\?\\/g, ''));
  }
}

/** "/C:": a whole drive looks like a folder in the tree. "/" holds the drives. */
export function isWindowsDrive(remotePath: string): boolean {
  return /^\/*([A-Za-z]:)?\/*$/.test(remotePath);
}

/** The path for a script that removes or writes: never a drive or a path relative to some folder. */
export function ownPath(remotePath: string): string {
  if (isWindowsDrive(remotePath)) { throw new Error(`${remotePath} is a drive, not a folder`); }
  const windowsPath = toWindowsPath(remotePath.replace(/(?<=.)\/+$/, ''));
  if (!/^([A-Za-z]:\\|\\\\[^\\]+\\)/.test(windowsPath) || /(^|\\)\.\.?(\\|$)/.test(windowsPath)) {
    throw new Error(`${remotePath} is not a full path`);
  }
  return windowsPath;
}

/** The same for a path to write to. SFTP would find the new entry under another name, or not at all. */
export function newPath(remotePath: string): string {
  const windowsPath = ownPath(remotePath);
  const problem = windowsPathProblem(remotePath);
  if (problem) { throw new Error(problem); }
  return windowsPath;
}

function isInside(folder: string, remotePath: string): boolean {
  return `${remotePath}/`.toLowerCase().startsWith(`${folder}/`.toLowerCase());
}

/** Delete a file or a folder with everything in it. Links in it are removed, not what they point to. */
export async function deleteOnWindows(connection: SSHConnection, remotePath: string): Promise<void> {
  const done = await run(connection, `${HELPERS}Remove-Tree (Full $p);$out.Write('DELETED')`, { p: ownPath(remotePath) });
  if (done !== 'DELETED') { throw new Error('the server did not confirm that everything was deleted'); }
}

/** Copy a file or folder to a path that does not exist yet. A copy that fails leaves nothing behind. */
export async function copyOnWindows(connection: SSHConnection, srcPath: string, destPath: string): Promise<void> {
  if (isInside(srcPath, destPath)) { throw new Error('Cannot copy a folder into itself.'); }
  const done = await run(connection, `${HELPERS}${COPY_HELPERS}New-Copy (Full $s) (Full $t);$out.Write('COPIED')`,
    { s: ownPath(srcPath), t: newPath(destPath) });
  if (done !== 'COPIED') { throw new Error('the server did not confirm that everything was copied'); }
}

/**
 * Move what SFTP could not rename, mostly because the destination is on another drive.
 * Returns why the source is still (partly) there when only its removal failed.
 */
export async function moveOnWindows(connection: SSHConnection, srcPath: string, destPath: string): Promise<string | undefined> {
  if (isInside(srcPath, destPath)) { throw new Error('Cannot move a folder into itself.'); }
  const script = `${HELPERS}${COPY_HELPERS}$s=Full $s;$t=Full $t
if([IO.Path]::GetPathRoot($s) -eq [IO.Path]::GetPathRoot($t)){
if(!(There $s)){throw 'No such file'}
if(There $t){throw 'Destination already exists'}
[IO.Directory]::Move($s,$t);$out.Write('MOVED');return}
New-Copy $s $t
try{Remove-Tree $s}catch{$out.Write('KEPT '+$_.Exception.GetBaseException().Message);return}
$out.Write('MOVED')`;
  const result = await run(connection, script, { s: ownPath(srcPath), t: newPath(destPath) });
  if (result === 'MOVED') { return undefined; }
  return result.replace(/^KEPT /, '').replace(/\\\\\?\\/g, '') || 'connection lost during the move';
}

export interface WindowsBackup {
  name: string;
  path: string;
  timestamp: Date;
  size: number;
  isDirectory: boolean;
  originalPath?: string;
}

/** Copy a file or folder into the backup folder; returns the path of the backup. */
export async function backUpOnWindows(connection: SSHConnection, remotePath: string, backupName: string): Promise<string> {
  const script = `${HELPERS}${COPY_HELPERS}${BACKUP_FOLDER}
[void][IO.Directory]::CreateDirectory($sources)
$b=[IO.Path]::Combine((Full $d),$name);$f=Full $s
if([IO.File]::Exists($f) -and (Is-Link $f)){[IO.File]::Copy($f,$b)}else{New-Copy $f $b}
function Size($p){if([IO.File]::Exists($p)){(New-Object IO.FileInfo $p).Length}elseif(!(Is-Link $p)){$n=0L;foreach($e in [IO.Directory]::GetFileSystemEntries($p)){$n+=(Size $e)};$n}else{0}}
[IO.File]::WriteAllText([IO.Path]::Combine((Full $sources),$name),"$(Size $b)|$s")
$out.Write('BACKUP '+[IO.Path]::Combine($d,$name))`;
  const result = await run(connection, script, { s: ownPath(remotePath), name: backupName });
  if (!result.startsWith('BACKUP ')) { throw new Error('the server did not confirm the backup'); }
  return fromWindowsPath(result.slice('BACKUP '.length));
}

/** The account's backups, newest first. */
export async function listWindowsBackups(connection: SSHConnection): Promise<WindowsBackup[]> {
  const script = `${HELPERS}${BACKUP_FOLDER}$out.WriteLine($d)
foreach($e in Own-Backups){
$n=[IO.Path]::GetFileName($e);$dir=[IO.Directory]::Exists($e);$r='|';try{$r=[IO.File]::ReadAllText([IO.Path]::Combine((Full $sources),$n))}catch{}
if($dir){$size=$r.Split('|')[0]}else{$size=(New-Object IO.FileInfo $e).Length}
$out.WriteLine("$(if($dir){'D'}else{'F'})|$size|$n|$($r.Substring($r.IndexOf('|')+1))")}`;
  const [folder, ...lines] = (await run(connection, script, { time: BACKUP_TIME })).split('\n');
  const backups: WindowsBackup[] = [];
  for (const line of lines) {
    // No name or path on Windows can hold a "|"
    const [kind, size, name, source] = line.split('|');
    const time = name && new RegExp(BACKUP_TIME).exec(name);
    if (!time) { continue; }
    backups.push({
      name,
      path: `${fromWindowsPath(folder)}/${name}`,
      timestamp: new Date(time[0].slice(1).replace(/T(\d\d)-(\d\d)-(\d\d)-/, 'T$1:$2:$3.')),
      size: parseInt(size, 10) || 0,
      isDirectory: kind === 'D',
      ...(source ? { originalPath: fromWindowsPath(source) } : {}),
    });
  }
  return backups.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
}

/** Write a backup over its target. Files in a target folder that are not in the backup stay. */
export async function restoreOnWindows(connection: SSHConnection, backupPath: string, targetPath: string): Promise<void> {
  const script = `${HELPERS}${COPY_HELPERS}$t=Full $t
[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($t))
Copy-Tree (Full $s) $t
if([IO.File]::Exists($t)){$a=[int][IO.File]::GetAttributes($t);[IO.File]::SetAttributes($t,128);[IO.File]::SetLastWriteTimeUtc($t,[DateTime]::UtcNow);[IO.File]::SetAttributes($t,$a)}
$out.Write('RESTORED')`;
  const done = await run(connection, script, { s: ownPath(backupPath), t: newPath(targetPath) });
  if (done !== 'RESTORED') { throw new Error(`the backup was not completely restored to ${targetPath}`); }
}

/** The SHA-256 of the first bytes of a file, in hexadecimal; empty when the file is shorter. */
export async function hashStartOnWindows(connection: SSHConnection, remotePath: string, bytes: number): Promise<string> {
  const script = `${HELPERS}$f=New-Object IO.FileStream((Full $p),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]'ReadWrite,Delete')
try{$h=[Security.Cryptography.SHA256]::Create();$b=New-Object byte[] 1048576
while($left -gt 0){$r=$f.Read($b,0,[Math]::Min($b.Length,$left));if(!$r){return};[void]$h.TransformBlock($b,0,$r,$b,0);$left-=$r}
[void]$h.TransformFinalBlock($b,0,0)
$out.Write([BitConverter]::ToString($h.Hash).Replace('-','').ToLowerInvariant())}finally{$f.Dispose()}`;
  return run(connection, script, { p: ownPath(remotePath), left: bytes });
}

export async function deleteWindowsBackup(connection: SSHConnection, name: string): Promise<void> {
  if (path.win32.basename(name) !== name) { throw new Error(`${name} is not the name of a backup`); }
  await run(connection, `${HELPERS}${BACKUP_FOLDER}$e=[IO.Path]::Combine((Full $d),$name);if(There $e){Remove-Backup $e}`, { name });
}

/**
 * Delete the backups made before a time, or all of them. The time is the one in the name: a
 * backup keeps the modification time of the file it was made from.
 */
export async function clearWindowsBackups(connection: SSHConnection, before?: Date): Promise<{ deleted: number; left: number }> {
  const script = `${HELPERS}${BACKUP_FOLDER}$n=0;$left=0
foreach($e in Own-Backups){
[void]([IO.Path]::GetFileName($e) -match $time)
if($before -and [string]::CompareOrdinal($Matches[0],$before) -ge 0){continue}
try{Remove-Backup $e;$n++}catch{$left++}}
$out.Write("CLEARED $n $left")`;
  const limit = before ? `_${before.toISOString().replace(/[:.]/g, '-')}` : '';
  const result = /^CLEARED (\d+) (\d+)$/.exec(await run(connection, script, { time: BACKUP_TIME, before: limit }));
  if (!result) { throw new Error('the server did not confirm that the backups are deleted'); }
  infoLog('windows-files', 'clear-backups', { connectionId: connection.id, deleted: result[1], left: result[2] });
  return { deleted: Number(result[1]), left: Number(result[2]) };
}

/** Lines for the Properties view. */
export async function windowsProperties(connection: SSHConnection, remotePath: string, formatSize: (bytes: number) => string): Promise<string> {
  const script = `${HELPERS}$f=Full $p
$i=Get-Item -LiteralPath $p -Force
$dir=[IO.Directory]::Exists($f)
$owner='';try{$c=if($dir){[IO.Directory]::GetAccessControl($p)}else{[IO.File]::GetAccessControl($p)};$o=$c.GetOwner([Security.Principal.SecurityIdentifier]);$owner=$o.Value;$owner=$o.Translate([Security.Principal.NTAccount]).Value}catch{}
$size='';if(!$dir){$size=$i.Length}
$link='';if(Is-Link $f){$link="$($i.LinkType)|$(@($i.Target)[0])"}else{$link='|'}
$t='yyyy-MM-dd HH:mm:ss zzz'
$out.Write("$dir|$size|$($i.Attributes)|$owner|$($i.CreationTime.ToString($t))|$($i.LastWriteTime.ToString($t))|$($i.LastAccessTime.ToString($t))|$link")`;
  const [dir, size, attributes, owner, created, modified, accessed, linkType, target] =
    (await run(connection, script, { p: toWindowsPath(remotePath) })).split('|');
  return [
    `Type:        ${linkType ? `${linkType} to ${target}` : dir === 'True' ? 'directory' : 'regular file'}`,
    ...(size ? [`Size:        ${size} bytes (${formatSize(Number(size))})`] : []),
    `Attributes:  ${attributes}`,
    `Owner:       ${owner || 'unknown'}`,
    `Created:     ${created}`,
    `Modified:    ${modified}`,
    `Accessed:    ${accessed}`,
    `Name:        ${toWindowsPath(remotePath)}`,
  ].join('\n');
}
