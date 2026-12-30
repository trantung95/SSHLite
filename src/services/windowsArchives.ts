/**
 * "Compress..." and "Extract Here" on a Windows server: one PowerShell script each, which write and
 * read .tar.gz, .tar, .gz and .zip through .NET.
 *
 * The tar.exe of Windows is not used for them. It changes names with letters that the code page of the
 * server does not have, and leaves them out of some archives (seen with 3.8.9). It only unpacks .xz and
 * .bz2, which .NET cannot read.
 */
import type * as vscode from 'vscode';
import type { SSHConnection } from '../connection/SSHConnection';
import type { ArchiveKind } from '../utils/archiveName';
import { longPowerShell } from '../utils/windowsInput';
import { toWindowsPath, withoutProgress, type ScriptValue } from '../utils/windowsServer';
import { DONE, untilStopped, type JobResult } from './serverJob';
import { HELPERS, isWindowsDrive, newPath, ownPath } from './windowsFiles';

/** Starting PowerShell and deleting many small files take long on a busy computer. */
const STOP_WAIT_MS = 60_000;

/**
 * Both scripts work in a folder of their own ($t, next to the result) that is deleted at every end, and move the
 * finished result to its name.
 * Clean goes through the folders without recursion: an archive can hold thousands of them inside each other.
 * Retry: a virus scanner can hold new files for a moment.
 */
const COMMON = String.raw`
${HELPERS}
$latin=[Text.Encoding]::GetEncoding(28591);$utf8=New-Object Text.UTF8Encoding $false,$true
$b=New-Object byte[] 1048576
$t=[IO.Path]::Combine((Full $folder),$temp)
function Check{if($stop.IsCompleted){throw 'SSHLITE_STOPPED'}}
function Say($m){try{[Console]::Error.WriteLine(($m.Replace('\\?\UNC\','\\').Replace('\\?\','') -replace '[\x00-\x1f]','?'))}catch{}}
function Why{$_.Exception.GetBaseException().Message}
function Retry([scriptblock]$do){for($k=0;;$k++){try{return (& $do)}catch{if($k -ge 20){throw};Start-Sleep -Milliseconds 250}}}
function Clean{
if(!(There $t)){return}
$all=New-Object Collections.ArrayList;[void]$all.Add($t)
for($k=0;$k -lt $all.Count;$k++){foreach($e in [IO.Directory]::GetFileSystemEntries($all[$k])){
$a=[int][IO.File]::GetAttributes($e)
if($a -band 1){[IO.File]::SetAttributes($e,128)}
if(!($a -band 16)){[IO.File]::Delete($e)}elseif(Is-Link $e){[IO.Directory]::Delete($e,$false)}else{[void]$all.Add($e)}}}
for($k=$all.Count-1;$k -ge 0;$k--){[IO.Directory]::Delete($all[$k],$false)}}
function New-Temp{try{[void][IO.Directory]::CreateDirectory($t)}catch{Say "SSHLITE_CLOSED $(Why)";throw 'SSHLITE_STOPPED'}}
[void][Reflection.Assembly]::Load('System.IO.Compression, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089')
`;

const run = (script: string): string => `${COMMON}
$code=1;$open=New-Object Collections.ArrayList
try{
${script}
$out.WriteLine('${DONE}');$code=0
}catch{if((Why) -ne 'SSHLITE_STOPPED'){Say (Why)}}
finally{
try{foreach($o in $open){try{$o.Dispose()}catch{}}
try{Retry {Clean}}catch{Say "SSHLITE_LEFT $(Why)"}
$out.Flush()}finally{[Environment]::Exit($code)}}`;

/**
 * Values: $folder, $temp, $name, $zip, $items.
 * After the first file that cannot be read, the others are only opened, to name all of them at once.
 */
const COMPRESS = run(String.raw`
$to=[IO.Path]::Combine((Full $folder),$name)
function Free{if(There $to){Say 'SSHLITE_EXISTS';throw 'SSHLITE_STOPPED'}}
Free
New-Temp
$bad=0;$put=0
$file=[IO.File]::Open([IO.Path]::Combine($t,'a'),'CreateNew','ReadWrite','None');[void]$open.Add($file)
if($zip){$z=New-Object IO.Compression.ZipArchive($file,'Create',$true)}
else{$z=New-Object IO.Compression.GZipStream($file,[IO.Compression.CompressionLevel]::Optimal,$true)}
[void]$open.Insert(0,$z)
function Octal($h,$at,$len,$v){$latin.GetBytes([Convert]::ToString([long]$v,8).PadLeft($len-1,'0')).CopyTo($h,$at)}
function Block($raw,$size,$type,$time){
$h=New-Object byte[] 512
[Array]::Copy($raw,$h,[Math]::Min($raw.Length,100))
if($type -eq '5'){Octal $h 100 8 493}else{Octal $h 100 8 420}
Octal $h 108 8 0;Octal $h 116 8 0;Octal $h 124 12 $size;Octal $h 136 12 $time
$latin.GetBytes("        $type").CopyTo($h,148)
$latin.GetBytes("ustar$([char]0)00").CopyTo($h,257)
$latin.GetBytes([Convert]::ToString([Linq.Enumerable]::Sum([int[]]$h),8).PadLeft(6,'0')+[char]0+' ').CopyTo($h,148)
$z.Write($h,0,512)}
function Pad($size){$n=(512-$size%512)%512;if($n){$z.Write((New-Object byte[] $n),0,$n)}}
function Record($k,$v){$n=$utf8.GetByteCount($v)+$k.Length+3;$l=$n+"$n".Length;if("$l".Length -gt "$n".Length){$l++};"$l $k=$v$([char]10)"}
function Header($n,$size,$type,$time){
$raw=$utf8.GetBytes($n);$more='';$s=[Math]::Max(0,[long][Math]::Floor(($time-[DateTime]'1970-01-01').TotalSeconds))
if($raw.Length -gt 100 -or $raw.Length -ne $n.Length){$more+=Record 'path' $n}
$small=$size
if($size -gt 8589934591){$more+=Record 'size' "$size";$small=0}
if($more){$x=$utf8.GetBytes($more);Block $latin.GetBytes('PaxHeader') $x.Length 'x' $s;$z.Write($x,0,$x.Length);Pad $x.Length}
Block $raw $small $type $s}
function Entry($n,$time){
$e=$z.CreateEntry($n,[IO.Compression.CompressionLevel]::Optimal)
$l=$time.ToLocalTime();if($l.Year -ge 1980 -and $l.Year -lt 2108){$e.LastWriteTime=[DateTimeOffset]$l}
$e}
$todo=New-Object Collections.Stack
for($k=$items.Count-1;$k -ge 0;$k--){$todo.Push(@([IO.Path]::Combine((Full $folder),$items[$k]),$items[$k]))}
while($todo.Count){
Check
$p,$n=$todo.Pop();$s=$null
try{
if(Is-Link $p){Say "left out ""$n"": it is a link";continue}
if([int][IO.File]::GetAttributes($p) -band 16){
$in=[IO.Directory]::GetFileSystemEntries($p);$time=[IO.Directory]::GetLastWriteTimeUtc($p)
}else{$in=$null;$s=[IO.File]::Open($p,'Open','Read','ReadWrite,Delete');$size=$s.Length;$time=[IO.File]::GetLastWriteTimeUtc($p)}
}catch{$bad++;Say "$($n): $(Why)";continue}
if($s){
if(!$bad){
if($zip){$w=(Entry $n $time).Open()}else{Header $n $size '0' $time;$w=$z}
$left=$size
while($left -gt 0){
Check
try{$r=$s.Read($b,0,[Math]::Min($b.Length,$left))}catch{$bad++;Say "$($n): $(Why)";break}
if(!$r){break}
$w.Write($b,0,$r);$left-=$r}
if($zip){$w.Dispose()}elseif(!$bad){
if($left -gt 0){[Array]::Clear($b,0,$b.Length);while($left -gt 0){$r=[int][Math]::Min($b.Length,$left);$z.Write($b,0,$r);$left-=$r}}
Pad $size}
if($s.Length -ne $size){Say "$($n): file changed while it was read"}}
$s.Dispose()
}else{
if(!$bad){if($zip){[void](Entry "$n/" $time)}else{Header "$n/" 0 '5' $time}}
for($k=$in.Length-1;$k -ge 0;$k--){$todo.Push(@($in[$k],"$n/$([IO.Path]::GetFileName($in[$k]))"))}}
$put++}
if($bad){throw 'SSHLITE_STOPPED'}
if(!$put){throw 'there is nothing to put into the archive'}
if(!$zip){$z.Write((New-Object byte[] 1024),0,1024)}
$z.Dispose();$file.Dispose()
Check
try{Retry {Free;[IO.File]::Move([IO.Path]::Combine($t,'a'),$to)}}catch{Free;throw}
`);

/** A tar header, packed, that announces a file larger than any archive. */
const HEADER_XZ = '/Td6WFoAAAD/EtlBBMA3gAQhARwAAAAAAAAAAET2pTPgAf8AL10AMIAzUBhoiYMB3OJuD8a5TUcdOdD8wap7NBKWwDYr1pr/yC7izEgaX6i/lFIeYQAAAAABS4AEAAAAtwlOmKgACvwCAAAAAABZWg==';
const HEADER_BZ2 = 'QlpoOTFBWSZTWeCOsKMAACBbwNyAQABXAAAA4AAeAEAACAAgAFRQNNGEaPUEo0o0ep6m1Ae6K9xA09VPGMEOId3pMJwLRy8XcqK1b72wBiXxdyRThQkOCOsKMA==';

/**
 * Values: $archive, $kind, $folder, $base, $temp, $header.
 *
 * Take gives the next bytes of the unpacked archive:
 * - .gz: .NET stops after the first part of a file that has several (from "cat a.gz b.gz", or pigz), and also in the
 *   middle of one that was cut off, both without an error. So the end of each part is looked for: it has the size
 *   of what was unpacked, and then comes the next part, zeros, or the end of the file.
 * - .xz and .bz2: tar.exe can unpack them, but not write what is in them as it is. Both formats allow several parts
 *   one after the other. So it gets a header first, which makes the whole archive the content of one file, and
 *   writes that. The header again at the end shows that it has read everything without an error.
 *
 * Place finds out where an entry goes: nowhere when that is outside the folder, when Windows would store it
 * under another name, or when the name is taken by another entry ("A" and "a").
 *
 * PowerShell compares text as people read it: characters that nobody sees do not count, so ".<U+200F>" -eq ".".
 * Names are compared with Equals and StringComparison.Ordinal instead.
 */
const EXTRACT = run(String.raw`
$child=$null;$x=[IO.Path]::Combine($t,'x')
$file=New-Object IO.FileStream((Full $archive),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]'ReadWrite,Delete');[void]$open.Add($file)
if($header){
$tar="$env:SystemRoot\System32\tar.exe";$need=if($kind -eq 'tar.xz'){'liblzma'}else{'bz2lib'}
if(![IO.File]::Exists($tar)){Say 'SSHLITE_MISSING tar.exe';throw 'SSHLITE_STOPPED'}
if([string](& $tar --version) -notmatch $need){throw "the program tar.exe of this server is too old for .$kind"}}
New-Temp
[void][IO.Directory]::CreateDirectory($x)
function Damaged{throw 'the archive is damaged or incomplete'}
$oem=[Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
function Decode($raw){try{$utf8.GetString($raw)}catch{$oem.GetString($raw)}}
$gz=$null;$G=@{from=0L;got=0L}
if($kind -in 'gz','tar.gz'){$gz=New-Object IO.Compression.GZipStream($file,[IO.Compression.CompressionMode]::Decompress,$true)}
if($header){
$head=[Convert]::FromBase64String($header)
$i=New-Object Diagnostics.ProcessStartInfo $tar,'-xOf -'
$i.UseShellExecute=$false;$i.CreateNoWindow=$true;$i.WorkingDirectory="$env:SystemRoot\System32"
$i.RedirectStandardInput=$true;$i.RedirectStandardOutput=$true;$i.RedirectStandardError=$true
$child=[Diagnostics.Process]::Start($i)
$errors=$child.StandardError.ReadToEndAsync()
$to=$child.StandardInput.BaseStream;$to.Write($head,0,$head.Length);$to.Flush();$copy=$file.CopyToAsync($to)
[void]$open.Insert(0,(New-Object PSObject|Add-Member ScriptMethod Dispose {if(!$child.HasExited){$child.Kill();$child.WaitForExit()}} -PassThru))}
function Next-Part{
$at=$file.Position
if(!$G.got -and !$file.Length){return $false}
$n=[int][Math]::Min(16400,$at-$G.from);$w=New-Object byte[] ($n+3)
$file.Position=$at-$n;$n=0;while($r=$file.Read($w,$n,$w.Length-$n)){$n+=$r}
$text=$latin.GetString($w,0,$n);$size=$latin.GetString([BitConverter]::GetBytes([uint32]($G.got%4294967296)))
$start=$at-[Math]::Min(16400,$at-$G.from)
for($k=$text.IndexOf($size,[StringComparison]::Ordinal);$k -ge 0;$k=$text.IndexOf($size,$k+1,[StringComparison]::Ordinal)){
$next=$start+$k+4;$rest=$text.Substring($k+4)
if($next -eq $file.Length){$file.Position=$next;return $false}
if($rest.StartsWith("$([char]31)$([char]139)$([char]8)",[StringComparison]::Ordinal)){
$file.Position=$next;$G.from=$next;$G.got=0L
$G.gz=New-Object IO.Compression.GZipStream($file,[IO.Compression.CompressionMode]::Decompress,$true);return $true}
if(!$rest.Trim([char]0)){
$file.Position=$next;$zero=$true;while($zero -and ($r=$file.Read($w,0,$w.Length))){Check;$zero=!$latin.GetString($w,0,$r).Trim([char]0)}
if($zero){return $false}}}
Damaged}
$G.gz=$gz
function Take($to,$at,$n){
if($gz){
while($true){
$r=$G.gz.Read($to,$at,$n)
if($r){$G.got+=$r;return $r}
if($G.over -or !(Next-Part)){$G.over=$true;return 0}}}
if(!$child){return $file.Read($to,$at,$n)}
$read=$child.StandardOutput.BaseStream.ReadAsync($to,$at,$n)
while(!$read.Wait(50)){Check;Feed}
if(!$read.Result){Feed}
$read.Result}
function Feed{if(!$G.fed -and $copy.IsCompleted){$G.fed=$true;try{$i=$child.StandardInput.BaseStream;$i.Write($head,0,$head.Length);$i.Close()}catch{}}}
function Fill($to,$n){$got=0;while($got -lt $n){$r=Take $to $got ($n-$got);if(!$r){break};$got+=$r};$got}
function Skip($n){while($n -gt 0){Check;$r=Take $b 0 ([Math]::Min($b.Length,$n));if(!$r){Damaged};$n-=$r}}
$names=New-Object 'Collections.Generic.Dictionary[string,string]' ([StringComparer]::OrdinalIgnoreCase)
$wrong=New-Object Regex '[<>:"|?*\\\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\.|$)',513
$times=New-Object Collections.ArrayList
function Leave($n,$why){$G.skipped=1+$G.skipped;Say "left out ""$n"": $why"}
function Place($n,$folder){
if($n -match '^([/\\]|[A-Za-z]:)|(^|[/\\])\.\.([/\\]|$)'){Leave $n 'its path leads out of the folder';return}
$at=$x;$parts=@(foreach($q in $n.Split('/')){if($q -and !$q.Equals('.')){$q}})
if(!$parts.Count){return}
for($k=0;$k -lt $parts.Count;$k++){
$q=$parts[$k];$last=$k -eq $parts.Count-1 -and !$folder
if($wrong.IsMatch($q)){Leave $n 'Windows cannot store this name';return}
$at+='\'+$q;$was=$null
if($names.TryGetValue($at,[ref]$was)){
if($last){
if($was -ceq $at){[IO.File]::Delete($at)}else{Leave $n 'another entry has the same name on Windows';return}
}elseif($was){Leave $n 'another entry has the same name on Windows';return}
}elseif(!$last){
if(There $at){Leave $n 'another entry has the same name on Windows';return}
[void][IO.Directory]::CreateDirectory($at);$names[$at]=''}
}
if(!$folder -and (There $at)){Leave $n 'another entry has the same name on Windows';return}
$at}
function Stamp($p,$time,$folder){if($time -and $time.Year -gt 1601){if($folder){[void]$times.Add(@($p,$time))}else{[IO.File]::SetLastWriteTimeUtc($p,$time)}}}
function New-File($p){$names[$p]=$p;$G.made=1+$G.made;[IO.File]::Open($p,'CreateNew','Write','None')}
function From-Unix($s){try{([DateTime]::SpecifyKind([DateTime]'1970-01-01','Utc')).AddSeconds([Math]::Floor($s))}catch{}}

function Expand-Tar{
$h=New-Object byte[] 512;$next=@{}
function Number($at,$len){
if($h[$at] -ge 128){$v=[decimal]($h[$at] -band 127);for($k=$at+1;$k -lt $at+$len;$k++){$v=$v*256+$h[$k]};if($h[$at] -eq 255){return 0L};return [long]$v}
$v=$latin.GetString($h,$at,$len).Split([char]0)[0].Trim();if(!$v){return 0L}
if($v -match '[^0-7]'){Damaged};[Convert]::ToInt64($v,8)}
function Text($at,$len){$n=[Array]::IndexOf($h,[byte]0,$at,$len);if($n -lt 0){$n=$at+$len};$raw=New-Object byte[] ($n-$at);[Array]::Copy($h,$at,$raw,0,$raw.Length);Decode $raw}
while($true){
Check
$n=Fill $h 512
if(!$n -and !$child -and $file.Length){Say 'the archive has no end mark. It may be incomplete';break}
if($n -lt 512){Damaged}
$sum=[Linq.Enumerable]::Sum([int[]]$h)
if(!$sum){
$tail=$h
while($r=Fill $b $b.Length){Check;if($r -ge 512){$tail=New-Object byte[] 512;[Array]::Copy($b,$r-512,$tail,0,512)}else{$tail=$b[0..($r-1)]}}
if($child -and !($tail.Length -eq 512 -and $tail[0] -eq 97 -and $tail[124] -eq 128 -and $latin.GetString($tail,257,5) -eq 'ustar')){Damaged}
break}
for($k=148;$k -lt 156;$k++){$sum+=32-$h[$k]}
$want=-1;try{$want=Number 148 8}catch{}
if($sum -ne $want){if($G.any){Damaged};throw 'this is not a tar archive, or it is damaged'}
$G.any=$true
$type=[string][char]$h[156];$size=Number 124 12;$time=From-Unix (Number 136 12)
if($type -in 'L','K','x','g'){
if($size -gt 16777216){Damaged}
$raw=New-Object byte[] $size;if((Fill $raw $size) -lt $size){Damaged};Skip ((512-$size%512)%512)
if($type -eq 'L'){$next.path=Decode ($latin.GetBytes($latin.GetString($raw).TrimEnd([char]0)))}
elseif($type -eq 'K'){$next.linkpath=Decode ($latin.GetBytes($latin.GetString($raw).TrimEnd([char]0)))}
elseif($type -eq 'x'){
$s=$latin.GetString($raw);$at=0
while($at -lt $s.Length){
$k=$s.IndexOf(' ',$at);$l=0;if($k -lt 0 -or ![int]::TryParse($s.Substring($at,$k-$at),[ref]$l) -or $l -lt 5 -or $at+$l -gt $s.Length){Damaged}
$one=$s.Substring($k+1,$at+$l-$k-2);$q=$one.IndexOf('=');if($q -lt 1){Damaged}
$key=$one.Substring(0,$q);if($key.StartsWith('GNU.sparse.')){$key='sparse'}
$next[$key]=Decode $latin.GetBytes($one.Substring($q+1));$at+=$l}}
continue}
$n=Text 0 100
if($latin.GetString($h,257,6) -ceq "ustar$([char]0)"){$q=Text 345 155;if($q){$n="$q/$n"}}
if($next.path){$n=$next.path}
$link=if($next.linkpath){$next.linkpath}else{Text 157 100}
if($next.size){$size=[long]$next.size}
if($next.mtime){$time=From-Unix ([double]::Parse($next.mtime,[Globalization.CultureInfo]::InvariantCulture))}
$sparse=$type -eq 'S' -or $next.sparse;$next=@{}
if($type -in '1','2','3','4','5','6'){$size=0L}
if($size -lt 0){Damaged}
if($type -eq '5' -or ($type -in '0',[string][char]0 -and $n.EndsWith('/',[StringComparison]::Ordinal))){
$p=Place $n $true;if($p){Stamp $p $time $true;$G.made=1+$G.made}
}elseif($sparse){Leave $n 'it is stored as a sparse file';if($h[482]){throw 'it holds a sparse file of an old kind that cannot be read here'}
}elseif($type -eq '2'){Leave $n "it is a link to $link"
}elseif($type -eq '1'){
$p=Place $n $false
if($p){
$from=$x;foreach($q in $link.Split('/')){if($q -and !$q.Equals('.')){$from+='\'+$q}}
$was=$null;if($names.TryGetValue($from,[ref]$was) -and $was -ceq $from){[IO.File]::Copy($from,$p,$false);$names[$p]=$p;$G.made=1+$G.made}
else{Leave $n "it is a link to $link"}}
}elseif($type -in '3','4','6'){Leave $n 'it is a device, pipe or socket'
}elseif($type -in '0','7',[string][char]0){
$p=Place $n $false
if($p){
$w=New-File $p;[void]$open.Insert(0,$w)
$left=$size
while($left -gt 0){Check;$r=Take $b 0 ([Math]::Min($b.Length,$left));if(!$r){Damaged};$w.Write($b,0,$r);$left-=$r}
$w.Dispose();$open.RemoveAt(0);Stamp $p $time $false
Skip ((512-$size%512)%512);continue}
}else{Leave $n "it is of an unknown kind ($type)"}
Skip ($size+(512-$size%512)%512)}}

function Expand-Zip{
$len=[int][Math]::Min(65557,$file.Length);$file.Position=$file.Length-$len
$end=New-Object byte[] $len;if((Fill $end $len) -lt $len){Damaged}
$k=$latin.GetString($end).LastIndexOf("PK$([char]5)$([char]6)",[StringComparison]::Ordinal)
if($k -lt 0 -or $k+22 -gt $len){throw 'this is not a zip archive, or it is incomplete'}
$total=[long][BitConverter]::ToUInt16($end,$k+10);$size=[long][BitConverter]::ToUInt32($end,$k+12);$at=[long][BitConverter]::ToUInt32($end,$k+16)
if($total -eq 65535 -or $size -eq 4294967295 -or $at -eq 4294967295){
$q=$file.Length-$len+$k-20
if($q -ge 0){
$w=New-Object byte[] 56;$file.Position=$q;[void](Fill $w 20)
if($latin.GetString($w,0,4) -ceq "PK$([char]6)$([char]7)"){
$file.Position=[BitConverter]::ToInt64($w,8);if((Fill $w 56) -lt 56){Damaged}
$total=[BitConverter]::ToInt64($w,32);$size=[BitConverter]::ToInt64($w,40);$at=[BitConverter]::ToInt64($w,48)}}}
if($at -lt 0 -or $size -lt 0 -or $at+$size -gt $file.Length){Damaged}
$list=New-Object byte[] $size;$file.Position=$at;if((Fill $list $size) -lt $size){Damaged}
$z=New-Object IO.Compression.ZipArchive($file,'Read',$true,$latin);[void]$open.Insert(0,$z)
$entries=$z.Entries;if($entries.Count -ne $total){Damaged}
$o=0
foreach($e in $entries){
Check
if($o+46 -gt $size -or [BitConverter]::ToUInt32($list,$o) -ne 33639248){Damaged}
$made=$list[$o+5];$flags=[BitConverter]::ToUInt16($list,$o+8);$crc=[BitConverter]::ToUInt32($list,$o+16)
$nl=[BitConverter]::ToUInt16($list,$o+28);$xl=[BitConverter]::ToUInt16($list,$o+30);$mode=([BitConverter]::ToUInt32($list,$o+38) -shr 16) -band 61440
$raw=New-Object byte[] $nl;[Array]::Copy($list,$o+46,$raw,0,$nl)
$time=$e.LastWriteTime.UtcDateTime;$n=$null
for($k=$o+46+$nl;$k+4 -le $o+46+$nl+$xl;$k+=4+$l){
$id=[BitConverter]::ToUInt16($list,$k);$l=[BitConverter]::ToUInt16($list,$k+2)
if($id -eq 21589 -and $l -ge 5 -and $list[$k+4] -band 1){$time=From-Unix ([BitConverter]::ToInt32($list,$k+5))}
if($id -eq 28789 -and $l -gt 5){$u=New-Object byte[] ($l-5);[Array]::Copy($list,$k+9,$u,0,$u.Length);$n=Decode $u}}
if(!$n -or $flags -band 2048){$n=Decode $raw}
$o+=46+$nl+$xl+[BitConverter]::ToUInt16($list,$o+32)
if($made -ne 3){$n=$n.Replace('\','/');if($made -ne 19){$mode=0}}
if($n.EndsWith('/',[StringComparison]::Ordinal) -or $mode -eq 16384){$p=Place $n $true;if($p){Stamp $p $time $true;$G.made=1+$G.made};continue}
if($mode -eq 40960){Leave $n 'it is a link';continue}
if($mode -and $mode -ne 32768){Leave $n 'it is a device, pipe or socket';continue}
if($flags -band 1){throw 'it is protected with a password, and that cannot be opened here'}
$p=Place $n $false;if(!$p){continue}
$s=$e.Open();[void]$open.Insert(0,$s);$w=New-File $p;[void]$open.Insert(0,$w)
$sum=New-Object IO.MemoryStream;$c=New-Object IO.Compression.GZipStream($sum,[IO.Compression.CompressionLevel]::NoCompression,$true);$got=0L
while($r=$s.Read($b,0,$b.Length)){Check;$w.Write($b,0,$r);$sum.SetLength(0);$c.Write($b,0,$r);$got+=$r}
$c.Dispose();$w.Dispose();$s.Dispose();$open.RemoveRange(0,2)
$is=if($got){[BitConverter]::ToUInt32($sum.ToArray(),$sum.Length-8)}else{0}
if($is -ne $crc -or $got -ne $e.Length){throw "$n is damaged in the archive"}
Stamp $p $time $false}}

try{
if($kind -eq 'zip'){Expand-Zip}
elseif($kind -eq 'gz'){
$p=Place $base $false;$w=New-File $p;[void]$open.Insert(0,$w)
if(!$file.Length){Damaged}
while($r=Take $b 0 $b.Length){Check;$w.Write($b,0,$r)}
$w.Dispose()
}else{Expand-Tar}
}catch{
if($child -and (Why) -ne 'SSHLITE_STOPPED' -and $errors.Wait(3000)){foreach($m in $errors.Result.Split([char]10)){if($m -and $m -notmatch 'Truncated tar archive|Error exit delayed'){Say $m.Trim()}}}
throw}
if($G.skipped -and !$G.made){throw 'nothing in it can be stored here'}
for($k=$times.Count-1;$k -ge 0;$k--){[IO.Directory]::SetLastWriteTimeUtc($times[$k][0],$times[$k][1])}
Check
for($i=1;;$i++){
$to=[IO.Path]::Combine((Full $folder),$(if($i -eq 1){$base}else{"$base ($i)"}))
if(There $to){continue}
try{Retry {if(!(There $to)){[IO.Directory]::Move($x,$to)}};if(!(There $x)){break}}catch{if(!(There $to)){throw}}}
$out.WriteLine("SSHLITE_NUMBER $i")
`);

/** A folder that things are made in: a drive too, but not the list of drives. */
function ownFolder(folder: string): string {
  if (folder.replace(/\/+$/, '') === '') { throw new Error('a whole drive cannot be put into an archive'); }
  return isWindowsDrive(folder) ? toWindowsPath(folder.replace(/\/+$/, '')) : ownPath(folder);
}

function runJob(connection: SSHConnection, script: string, values: Record<string, ScriptValue>, token: vscode.CancellationToken): Promise<JobResult> {
  const { command, input } = longPowerShell(script, values);
  return untilStopped(connection, token, async (stop) => {
    const result = await connection.execWithExitCode(command, stop, input);
    return { ...result, stderr: withoutProgress(result.stderr).replace(/\r\n/g, '\n') };
  }, STOP_WAIT_MS);
}

export async function compressOnWindows(
  connection: SSHConnection, folder: string, name: string, items: readonly string[], temp: string, token: vscode.CancellationToken
): Promise<JobResult> {
  const parent = ownFolder(folder);
  newPath(`${folder}/${name}`);
  return runJob(connection, COMPRESS, { folder: parent, name, zip: /\.zip$/i.test(name), items, temp }, token);
}

export async function extractOnWindows(
  connection: SSHConnection, archive: string, kind: ArchiveKind, base: string, temp: string, token: vscode.CancellationToken
): Promise<JobResult> {
  const header = kind === 'tar.xz' ? HEADER_XZ : kind === 'tar.bz2' ? HEADER_BZ2 : '';
  const folder = archive.slice(0, archive.lastIndexOf('/'));
  return runJob(connection, EXTRACT, { archive: ownPath(archive), kind, folder: ownFolder(folder), base, temp, header }, token);
}
