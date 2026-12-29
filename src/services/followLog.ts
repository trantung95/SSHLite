/** "Follow Log": a terminal that shows the end of a file and every line added to it. */
import * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import { ensureCapability } from '../utils/capabilityGuard';
import { infoLog } from '../utils/diagnosticLog';
import { quoteForAnyShell } from '../utils/remoteShell';
import { encodedPowerShell, isWindowsServer, powerShellLiteral, toWindowsPath } from '../utils/windowsServer';
import { ChannelTimeoutError } from './ChannelSemaphore';
import { CommandGuard } from './CommandGuard';
import { TerminalService } from './TerminalService';

const LINES = 200;

/**
 * What "tail -F" does, for Windows: "Get-Content -Wait" ends when the log is rotated.
 * The file stays open for reading, and everyone else may still write, rename or delete it. Twice a second it is
 * opened once more by its name: a length that the open one never had means that another file has the name now.
 */
const WINDOWS_TAIL = String.raw`
Clear-Host
$f=$null;$note='';$tail=$true;$b=New-Object byte[] 65536
function Note($m){$Host.UI.WriteLine("[SSH Lite] $m")}
Note "$path - Ctrl+C ends it"
$read={while($r=$f.Read($b,0,$b.Length)){
if(!$d){$e=[Text.Encoding]::UTF8
if($r -gt 1){if($b[0] -eq 255 -and $b[1] -eq 254){$e=[Text.Encoding]::Unicode}elseif($b[0] -eq 254 -and $b[1] -eq 255){$e=[Text.Encoding]::BigEndianUnicode}}
$d=$e.GetDecoder();$c=New-Object char[] ($e.GetMaxCharCount($b.Length));$wide=$e -ne [Text.Encoding]::UTF8
if($tail){
$at=$f.Length;if($wide){$at-=$at%2};$end=$at;$n=0;$from=0L
while($at -gt 0 -and $n -le $lines){
$k=[int][Math]::Min($b.Length,$at);$at-=$k;$f.Position=$at;$r=0
while($r -lt $k){$q=$f.Read($b,$r,$k-$r);if(!$q){break};$r+=$q}
if(!$r){break}
for($k=[Array]::LastIndexOf($b,[byte]10,$r-1);$k -ge 0;$k=if($k){[Array]::LastIndexOf($b,[byte]10,$k-1)}else{-1}){
$next=$at+$k+1
if($wide){if($e -eq [Text.Encoding]::Unicode){if($k%2 -or $b[$k+1]){continue};$next++}elseif(!($k%2) -or $b[$k-1]){continue}}
if($next -ge $end){continue}
if(++$n -eq $lines){$from=$next;$n++;break}}}
$f.Position=$from;$tail=$false;continue}}
$n=$d.GetChars($b,0,$r,$c,0)
$Host.UI.Write((New-Object string $c,0,$n).Replace([string][char]65279,''))}}
while($true){
$g=$null;$gone=$false
try{$g=[IO.File]::Open($path,'Open','Read','ReadWrite,Delete')}
catch{$why=$_.Exception.GetBaseException();$gone=$why -is [IO.FileNotFoundException] -or $why -is [IO.DirectoryNotFoundException]
if($note -ne $why.Message){$note=$why.Message;Note "$note Waiting for it."}}
if($gone){$tail=$false;if($f){. $read;$f.Dispose();$f=$null}}
if($g){
$note=''
if(!$f){$f=$g;$d=$null}
else{
$x=$f.Length;$y=$g.Length;$z=$f.Length
if($y -lt $x -or $y -gt $z){. $read;$f.Dispose();$f=$g;$d=$null;Note 'This is a new file, or it was emptied.'}
else{$g.Dispose()}}}
if($f){
if($f.Length -lt $f.Position){Note 'The file was emptied.';$f.Position=0;$d=$null}
. $read
if($f.Length){$tail=$false}}
Start-Sleep -Milliseconds 500}`;

/**
 * The line to type at the prompt. -F goes on with the new file after a log rotation.
 * With Sudo Mode, sudo asks for the password in the terminal itself.
 */
export function followCommand(remotePath: string, windows = false, asRoot = false): string {
  if (windows) {
    return encodedPowerShell(`$path=${powerShellLiteral(toWindowsPath(remotePath))};$lines=${LINES}${WINDOWS_TAIL}`);
  }
  const tail = `${asRoot ? 'sudo ' : ''}tail -n ${LINES} -F`;
  // Control characters act on the prompt itself, whatever the quoting (see cdCommand)
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(remotePath)) {
    const octal = Array.from(Buffer.from(remotePath, 'utf8'), (byte) => {
      const char = String.fromCharCode(byte);
      return /[A-Za-z0-9/._-]/.test(char) ? char : `\\${byte.toString(8).padStart(3, '0')}`;
    }).join('');
    return `sh -c 'f=$(printf "${octal}."); exec ${tail} "\${f%.}"'`;
  }
  return `${tail} ${quoteForAnyShell(remotePath)}`;
}

export async function followLog(connection: SSHConnection, remotePath: string): Promise<void> {
  if (!ensureCapability(connection, 'supportsShell')) { return; }
  const terminals = TerminalService.getInstance();
  try {
    const shell = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Waiting for a free channel to open terminal...', cancellable: false },
      () => CommandGuard.getInstance().openShell(connection, { term: terminals.getTermType() }, { env: terminals.buildShellEnv() })
    );
    const terminal = await terminals.createTerminal(connection, shell);
    terminal.sendText(followCommand(remotePath, isWindowsServer(connection), connection.sudoMode));
    infoLog('follow-log', 'started', { connectionId: connection.id, remotePath, asRoot: connection.sudoMode });
  } catch (error) {
    if (!(error instanceof ChannelTimeoutError)) { throw error; }
    void vscode.window.showErrorMessage(
      'Failed to open terminal: all SSH channels are busy (30s timeout). Stop a search or wait and try again.'
    );
  }
}
