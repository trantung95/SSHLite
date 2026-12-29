/** PowerShell scripts that are longer than a command may be: they are sent as the input of a short one. */
import { powerShellCommand, powerShellLiteral, type ScriptValue } from './windowsServer';

/**
 * Runs the first line of the input as a script. After that line the input only ends: when the client ends it,
 * and when the connection is lost. $stop.IsCompleted tells the script so.
 *
 * Read with a FileStream: the stream of [Console] does not report the end while the script works.
 */
const FROM_INPUT = String.raw`
$i=[Console]::OpenStandardInput()
$i=$i.GetType().GetField('_handle',36).GetValue($i).DangerousGetHandle()
$stdin=New-Object IO.FileStream((New-Object Microsoft.Win32.SafeHandles.SafeFileHandle($i,$false)),[IO.FileAccess]::Read)
$line=(New-Object IO.StreamReader $stdin).ReadLine()
if(!$line){[Environment]::Exit(1)}
$stop=$stdin.ReadAsync((New-Object byte[] 1),0,1)
. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))))`;

/** The command and its input for a script (see powerShellCommand) with `values` as its variables. */
export function longPowerShell(script: string, values: Record<string, ScriptValue>): { command: string; input: string } {
  const text = Object.entries(values).map(([name, value]) => `$${name}=${powerShellLiteral(value)}\n`).join('') + script;
  return { command: powerShellCommand(FROM_INPUT), input: `${Buffer.from(text, 'utf8').toString('base64')}\n` };
}
