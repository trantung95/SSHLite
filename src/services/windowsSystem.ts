/**
 * What the system tools and the server monitor read from a Windows server. .NET first: its
 * numbers do not depend on the language of Windows and it also answers accounts that may not
 * use Windows Management Instrumentation (WMI), which is only asked for what .NET lacks.
 */
import type { SSHConnection } from '../connection/SSHConnection';
import { diagLog } from '../utils/diagnosticLog';
import { runPowerShell, type ScriptRunner } from '../utils/windowsServer';

/** null = Windows does not let this account read it */
export interface WindowsProcess {
  pid: number;
  name: string;
  user: string | null;
  /** Percent of one processor, as ps and top count it */
  cpu: number | null;
  /** Resident memory in bytes */
  rss: number;
  /** Reserved address space in bytes */
  vsz: number;
  /** Processor time used so far, in seconds */
  seconds: number | null;
  commandLine: string | null;
}

export interface WindowsStatus {
  hostname: string;
  uptimeSeconds: number;
  processors: number;
  /** Percent of all processors */
  cpu: number | null;
  memoryTotal: number;
  memoryFree: number;
  /** Bytes; null when WMI cannot be used */
  pageFileTotal: number | null;
  pageFileUsed: number | null;
  disks: { name: string; label: string; size: number; free: number }[];
  /** TCP listeners and UDP sockets */
  listeners: number;
  /** Bytes per second */
  network: { name: string; description: string; receive: number; send: number }[];
  /** Such as "Microsoft Windows Server 2025 Standard" */
  system: string;
  processes: WindowsProcess[];
}

export interface WindowsService { name: string; state: string; title: string }

/**
 * Read-Processes measures for $ms milliseconds: Windows only counts the processor time used
 * since the start. The time counts from the end of one reading to the end of the next: the first
 * one loads the WMI module, which can take a second. $wmi=$false is the way of an account that
 * may not use WMI.
 */
const PROCESSES = `
Add-Type -A Microsoft.VisualBasic
$ram=New-Object Microsoft.VisualBasic.Devices.ComputerInfo
$cores=[Environment]::ProcessorCount
function Read-Times{
$h=@{}
try{
if(!$wmi){throw 1}
foreach($x in Get-CimInstance -Query 'select ProcessId,KernelModeTime,UserModeTime from Win32_Process'){$h[[int]$x.ProcessId]=($x.KernelModeTime+$x.UserModeTime)/1e7}
}catch{foreach($x in Get-Process){try{$h[$x.Id]=$x.TotalProcessorTime.TotalSeconds}catch{}}}
$h}
function Read-Processes($ms,$full){
$w=[Diagnostics.Stopwatch]::StartNew()
$a=Read-Times
$s=$w.Elapsed.TotalSeconds
Start-Sleep -m $ms
$b=Read-Times
$s=$w.Elapsed.TotalSeconds-$s
$line=@{}
if($full -and $wmi){try{foreach($x in Get-CimInstance -Query 'select ProcessId,CommandLine from Win32_Process'){$line[[int]$x.ProcessId]=$x.CommandLine}}catch{}}
try{$all=Get-Process -IncludeUserName}catch{$all=Get-Process}
$cpu=$null
if($null -ne $a[0] -and $null -ne $b[0]){$cpu=[Math]::Round([Math]::Min(100,[Math]::Max(0,100-($b[0]-$a[0])*100/$s/$cores)),1)}
$list=foreach($p in $all){
if($p.Id -eq 0 -or $p.Id -eq $PID){continue}
$c=$null;$t=$b[$p.Id]
if($null -ne $t){$c=[Math]::Round([Math]::Max(0,($t-[double]$a[$p.Id])*100/$s),1)}
@{pid=$p.Id;name=$p.ProcessName;user=$p.UserName;cpu=$c;rss=$p.WorkingSet64;vsz=$p.VirtualMemorySize64;seconds=$t;commandLine=$line[$p.Id]}
}
@{cpu=$cpu;processes=@($list)}}`;

const READ_PROCESSES = `${PROCESSES}
$r=Read-Processes 400 $false
$r.memoryTotal=$ram.TotalPhysicalMemory
$out.Write((ConvertTo-Json -Compress -Depth 4 $r))`;

const READ_STATUS = `${PROCESSES}
function Read-Network{
$h=@{}
foreach($i in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()){
if("$($i.OperationalStatus)" -ne 'Up' -or "$($i.NetworkInterfaceType)" -match 'Loopback|Tunnel'){continue}
try{$n=$i.GetIPStatistics();$h[$i.Name]=@{name=$i.Name;description=$i.Description;receive=$n.BytesReceived;send=$n.BytesSent}}catch{}}
$h}
$n1=Read-Network;$w1=[Diagnostics.Stopwatch]::StartNew()
$r=Read-Processes $ms $true
$n2=Read-Network;$s1=$w1.Elapsed.TotalSeconds
$r.network=@(foreach($i in $n2.Values){$o=$n1[$i.name];if($o){
@{name=$i.name;description=$i.description;receive=[Math]::Max(0,($i.receive-$o.receive)/$s1);send=[Math]::Max(0,($i.send-$o.send)/$s1)}}})
$r.system=[Environment]::OSVersion.VersionString
try{if($wmi){$r.system=(Get-CimInstance -Query 'select Caption from Win32_OperatingSystem').Caption}}catch{}
$r.hostname=[Net.Dns]::GetHostName()
$r.uptimeSeconds=[Diagnostics.Stopwatch]::GetTimestamp()/[Diagnostics.Stopwatch]::Frequency
$r.processors=$cores
$r.memoryTotal=$ram.TotalPhysicalMemory
$r.memoryFree=$ram.AvailablePhysicalMemory
$r.pageFileTotal=$null
try{if($wmi){
$t=0;$u=0
foreach($x in Get-CimInstance Win32_PageFileUsage){$t+=$x.AllocatedBaseSize;$u+=$x.CurrentUsage}
$r.pageFileTotal=$t*1MB;$r.pageFileUsed=$u*1MB}}catch{}
$r.disks=@(foreach($d in [IO.DriveInfo]::GetDrives()){
if(('Fixed','Removable') -contains $d.DriveType -and $d.IsReady){@{name=$d.Name;label=$d.VolumeLabel;size=$d.TotalSize;free=$d.AvailableFreeSpace}}})
$g=[Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
$r.listeners=$g.GetActiveTcpListeners().Count+$g.GetActiveUdpListeners().Count
$out.Write((ConvertTo-Json -Compress -Depth 4 $r))`;

/** Repeats until Ctrl+C. [Console] and not $out: this runs in the user's terminal. */
export const WINDOWS_LIVE_MONITOR = `${PROCESSES}
$wmi=$true
while($true){
$r=Read-Processes 1500 $false
$up=[TimeSpan]::FromSeconds([Diagnostics.Stopwatch]::GetTimestamp()/[Diagnostics.Stopwatch]::Frequency)
$cpu=if($null -eq $r.cpu){'not available'}else{"$($r.cpu)% of $cores processors"}
$text="=== Server Monitor ($(Get-Date)) ===\`nUp $($up.Days) days $($up.ToString('hh\\:mm'))\`nCPU $cpu\`n"
$text+="Memory {0:n1} of {1:n1} GB in use\`n" -f (($ram.TotalPhysicalMemory-$ram.AvailablePhysicalMemory)/1GB),($ram.TotalPhysicalMemory/1GB)
$text+=$r.processes|Sort-Object {$_.cpu} -Descending|Select-Object -First 15|Format-Table @{l='PID';e={$_.pid}},@{l='CPU %';e={$_.cpu}},@{l='Memory MB';e={[int]($_.rss/1MB)}},@{l='Process';e={$_.name}} -AutoSize|Out-String
[Console]::Clear()
[Console]::WriteLine($text+'[Press Ctrl+C to exit]')
}`;

/** Windows answers a refused service call with error 5, whatever its language. */
export const EXPLAIN_REFUSED = (script: string): string => `try{${script}
}catch{if($_.Exception.GetBaseException().NativeErrorCode -eq 5){throw 'Access is denied. On Windows this needs an account of the Administrators group.'};throw}`;

const LIST_SERVICES = EXPLAIN_REFUSED(`
Add-Type -A System.ServiceProcess
$list=foreach($s in [ServiceProcess.ServiceController]::GetServices()){@{name=$s.ServiceName;state="$($s.Status)";title=$s.DisplayName}}
$out.Write((ConvertTo-Json -Compress @($list)))`);

/** The name is compared, not searched: Get-Service would read "*" and "[" as a pattern. */
const SERVICE_ACTION = EXPLAIN_REFUSED(`
Add-Type -A System.ServiceProcess
$all=[ServiceProcess.ServiceController]::GetServices()
$s=$all|Where-Object{$_.ServiceName -eq $name}|Select-Object -First 1
if(!$s -and $action -eq 'status'){$s=$all|Where-Object{$_.DisplayName -eq $name}|Select-Object -First 1}
if(!$s){throw "There is no service named $name"}
if($action -eq 'stop' -or $action -eq 'restart'){
$needs=@($s.DependentServices|Where-Object{"$($_.Status)" -ne 'Stopped'}|ForEach-Object{$_.ServiceName})
if($needs){throw "These running services need $($s.ServiceName), stop them first: $($needs -join ', ')"}
if("$($s.Status)" -ne 'Stopped'){$s.Stop();$s.WaitForStatus('Stopped',[TimeSpan]'0:1')}}
if($action -eq 'start' -or $action -eq 'restart'){
if("$($s.Status)" -ne 'Running'){$s.Start();$s.WaitForStatus('Running',[TimeSpan]'0:1')}}
$s.Refresh()
$out.WriteLine("$($s.ServiceName) - $($s.DisplayName)")
$out.WriteLine("  State:       $($s.Status)")
if($action -eq 'status'){
try{
$i=Get-CimInstance Win32_Service -Filter ("Name='"+$s.ServiceName.Replace('\\','\\\\').Replace("'","\\'")+"'")
$out.WriteLine("  Start type:  $($i.StartMode)")
if($i.ProcessId){$out.WriteLine("  Process ID:  $($i.ProcessId)")}
$out.WriteLine("  Account:     $($i.StartName)")
$out.WriteLine("  Program:     $($i.PathName)")
if($i.ExitCode){$out.WriteLine("  Exit code:   $($i.ExitCode)")}
if($i.Description){$out.WriteLine("  Description: $($i.Description)")}
}catch{}
$n=@($s.ServicesDependedOn|ForEach-Object{$_.ServiceName})
if($n){$out.WriteLine("  Needs:       $($n -join ', ')")}}`);

/** taskkill and not .NET: it refuses the processes without which Windows stops at once. */
const KILL = `
$ErrorActionPreference='Continue'
$text=& "$env:SystemRoot\\System32\\taskkill.exe" /F /PID $id 2>&1|ForEach-Object{"$_"}
if($LASTEXITCODE){throw (($text|Where-Object{$_.Trim()}) -join ' ')}`;

async function runJson<T>(connection: ScriptRunner, what: string, script: string, values: Record<string, number | boolean>): Promise<T> {
  const started = Date.now();
  const json = await runPowerShell(connection, script, values);
  diagLog('windows-system', what, { host: connection.host.name, ms: Date.now() - started, bytes: json.length });
  return JSON.parse(json) as T;
}

export function readWindowsProcesses(connection: SSHConnection, wmi = true): Promise<{ memoryTotal: number; processes: WindowsProcess[] }> {
  return runJson(connection, 'processes', READ_PROCESSES, { wmi });
}

export function readWindowsStatus(connection: ScriptRunner, measureMs = 400, wmi = true): Promise<WindowsStatus> {
  return runJson(connection, 'status', READ_STATUS, { wmi, ms: measureMs });
}

export function readWindowsServices(connection: ScriptRunner): Promise<WindowsService[]> {
  return runJson(connection, 'services', LIST_SERVICES, {});
}

export function runWindowsServiceAction(
  connection: SSHConnection, name: string, action: 'status' | 'start' | 'stop' | 'restart'
): Promise<string> {
  return runPowerShell(connection, SERVICE_ACTION, { name, action });
}

export async function killWindowsProcess(connection: SSHConnection, id: number): Promise<void> {
  await runPowerShell(connection, KILL, { id });
}
