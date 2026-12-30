/**
 * Search on a Windows server, which has no find or grep: one PowerShell script walks the folders
 * and reads the files through .NET. Starting PowerShell takes more than a second, so a search is
 * one command, never one per folder or per batch of files.
 *
 * The rows mean the same as on other servers. Include and exclude patterns are decided here by
 * createPathFilter(); the script only gets a rough form of them, so that it does not read what
 * is left out anyway.
 */
import { posix } from 'path';
import { StringDecoder } from 'string_decoder';
import type { ClientChannel } from 'ssh2';
import { infoLog } from '../utils/diagnosticLog';
import { powerShellCommand, quoteForPowerShell, withoutProgress } from '../utils/windowsServer';
import { createNameMatcher, createPathFilter, translateRegex, withWordEdges, type PathFilter } from './searchCommandBuilder';

export interface WindowsSearchOptions {
  searchPaths: string[];
  pattern: string;
  searchContent: boolean;
  /** Names only: the pattern is the whole name, not a part of it. */
  wholeName?: boolean;
  caseSensitive: boolean;
  regex: boolean;
  wholeWord: boolean;
  filePattern: string;
  excludePattern: string;
  /** 0 for no limit. */
  maxResults: number;
  findType: 'f' | 'd' | 'both';
  patternRoot?: string;
  signal?: AbortSignal;
  /** Told of every row when it arrives. */
  onRow?: (row: WindowsSearchOutcome['rows'][number]) => void;
}

export interface WindowsSearchOutcome {
  rows: Array<{ path: string; line?: number; match?: string }>;
  missing: string[];
  unreadable: string[];
  /** Why rows can be missing, or ''. */
  failed: string;
  aborted: boolean;
}

/** One character that is not in `not`. .NET counts an emoji as two; as in grep it is one here. */
const oneCharacter = (not: string) => `(?:[\\ud800-\\udbff][\\udc00-\\udfff]|[^${not}\\ud800-\\udfff])`;

/** The same in an expression. In a run the halves of an emoji do not matter, and the plain form is much faster. */
const notIn = (not: string, inRun: boolean) => (inRun ? `[^${not}\\n]` : oneCharacter(`${not}\\n`));

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

/**
 * Include or exclude patterns as one .NET regex for "/path/below/folder", or '' for none. It may
 * let through too much but never too little: a pattern that it cannot say is left to the client.
 * `starts` are the search folders, for patterns that are written as a whole path.
 */
export function roughPathRegex(raw: string, kind: 'include' | 'exclude', starts: string[] = []): string {
  const patterns: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of `${raw},`) {
    if (ch === '{') depth++;
    else if (ch === '}' && depth > 0) depth--;
    if (ch === ',' && depth === 0) {
      patterns.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) return ''; // a brace without its end

  const parts: string[] = [];
  for (let p of patterns.filter(Boolean)) {
    const braces = /[{}]/.test(p);
    if (/[[\]\\]/.test(p) || (braces && /[/\s]/.test(p))) {
      if (kind === 'include') return '';
      continue;
    }
    const start = starts.filter((s) => s !== '/' && (p === s || p.startsWith(`${s}/`))).sort((a, b) => b.length - a.length)[0];
    if (start) {
      if (kind === 'exclude' && starts.length > 1) continue; // for one of the folders only
      p = p.slice(start.length);
    }
    if (/^\.?\/*$/.test(p)) { // the search folder itself
      if (kind === 'include') return '';
      continue;
    }
    let anchored = /^\.?\//.test(p);
    p = anchored ? p.replace(/^\.?\/+/, '') : p.replace(/^\./, '*.');
    p = p.replace(/\/+$/, '');
    while (p.startsWith('**/')) {
      anchored = false;
      p = p.slice(3);
    }
    if (kind === 'include') p = p.replace(/(^|\/)\*$/, '$1**');
    const segments = p.split('/');
    let regex = '';
    segments.forEach((segment, i) => {
      const last = i === segments.length - 1;
      if (segment === '**' && (anchored || segments.length > 1)) regex += last ? '.*' : '(?:.*/)?';
      else regex += segmentRegex(segment) + (last ? '' : '/');
    });
    parts.push(`${anchored ? '^' : ''}/${regex}${kind === 'include' && segments[segments.length - 1] !== '**' ? '(?:/.*)?' : ''}$`);
  }
  return parts.join('|');
}

function segmentRegex(glob: string): string {
  let depth = 0;
  return glob.replace(/\*+|[?{},.+()|^$]/g, (c) => {
    if (c[0] === '*') return '[^/]*';
    if (c === '?') return oneCharacter('/');
    if (c === '{') { depth++; return '(?:'; }
    if (c === '}' && depth > 0) { depth--; return ')'; }
    if (c === ',') return depth > 0 ? '|' : ',';
    return `\\${c}`;
  });
}

const escapeRegex = (text: string) => text.replace(/[\\*+?|{}[\]()^$.#]/g, '\\$&');

/** What the names of character classes stand for in .NET. None of them holds a line break. */
const CLASSES: Record<string, string> = {
  alpha: '\\p{L}\\p{Nl}', alnum: '\\p{L}\\p{N}', upper: '\\p{Lu}', lower: '\\p{Ll}', punct: '\\p{P}\\p{S}',
  digit: '0-9', xdigit: '0-9A-Fa-f', blank: ' \\t', space: '\\t\\v\\f\\r\\x85\\p{Z}', cntrl: '\\x00-\\x09\\x0b-\\x1f\\x7f',
  graph: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}', print: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}\\p{Zs}', word: '\\w', ascii: '\\x00-\\x09\\x0b-\\x7f',
};

/** What translateRegex() writes for ripgrep inside [ ], by the name of the class. */
const RIPGREP_CLASSES: Array<[string, string]> = [
  ['[^\\p{C}\\p{Z}]', 'graph'], ['[^\\p{C}]', 'print'], ['\\p{Alphabetic}\\p{N}', 'alnum'],
  ['\\p{Alphabetic}', 'alpha'], ['\\p{Uppercase}', 'upper'], ['\\p{Lowercase}', 'lower'],
];

/**
 * The expression of a search in .NET's syntax, for a text of many lines: only "\n" ends a line,
 * and nothing in the expression matches it. Throws, with a text for the user, on what has no
 * equal in .NET.
 */
export function toDotNetRegex(pattern: string, isRegex: boolean, wholeWord = false): string {
  const lines = pattern.split('\n').map((line) => {
    const regex = isRegex ? line : escapeRegex(line);
    const edged = wholeWord ? withWordEdges(regex) : regex;
    return isRegex ? fromStartOfRun(convertRegex(translateRegex(edged, 'rg'))) : edged;
  });
  const all = lines.length > 1 ? lines.map((l) => `(?:${l})`).join('|') : lines[0];
  try {
    new RegExp(all.replace(/-\[\\n\]\]/g, ']')); // finds a missing bracket before it costs a command
  } catch (err) {
    throw new Error((err as Error).message.replace(/^Invalid regular expression: .*: /s, ''));
  }
  return all;
}

/**
 * ".*foo" matches a line exactly when it matches from the start of the line, and "[^x]*foo" when
 * it matches from the start of a run of such characters. .NET does not know that and tries from
 * every character, which took minutes for a log with long lines.
 */
function fromStartOfRun(regex: string): string {
  const alternatives = [''];
  let depth = 0;
  for (const token of regex.match(/\\.|\[(?:\\.|[^\]\\])*\]|[^]/g) ?? []) {
    if (token === '(') depth++;
    else if (token === ')') depth--;
    if (token === '|' && depth === 0) alternatives.push('');
    else alternatives[alternatives.length - 1] += token;
  }
  return alternatives.map((text) => {
    const run = /^(\.|\\w|\[(?:\\.|[^\]\\])+\])[*+]/.exec(text)?.[1];
    if (run === '.') return `^${text}`;
    return run ? `(?<!${run})${text}` : text;
  }).join('|');
}

/**
 * For a search in any case. .NET knows \u03a3 and \u03c3 as one letter, but not the \u03c2 at the end of a word.
 */
function withEverySigma(regex: string): string {
  return regex.replace(/\\.|\[(?:\\.|[^\]\\])*\]|[\u03a3\u03c3\u03c2]/g, (token) => {
    if (token[0] === '\\') return token;
    if (token[0] !== '[') return '[\u03c3\u03c2]';
    // Next to a "-" the letter stays where it is: it can be the end of a range
    return token.replace(/[\u03a3\u03c3\u03c2](-?)/g, (c, dash) => (dash ? `\u03c3\u03c2${c}` : `${c}\u03c3\u03c2`));
  });
}

function convertRegex(source: string): string {
  let out = '';
  const inRun = (at: number) => /[*+]/.test(source[at] ?? '');
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const next = source[++i];
      if (next === 's') out += `[${CLASSES.space}]`;
      else if (next === 'S') out += notIn(CLASSES.space, inRun(i + 1));
      else if (next === 'W') out += notIn('\\w', inRun(i + 1));
      else if (next === '<') out += '\\b(?=\\w)';
      else if (next === '>') out += '\\b(?<=\\w)';
      else if (/[1-9]/.test(next)) out += `(?:\\${next})`; // \1 and then a digit is not \10
      else out += `\\${next}`;
    } else if (c === '[') {
      const { text, end } = convertBracket(source, i);
      out += text;
      i = end;
    } else if (c === '.') {
      out += inRun(i + 1) ? '.' : notIn('', false);
    } else if (/[\ud800-\udbff]/.test(c)) {
      out += `(?:${c}${source[++i] ?? ''})`;
    } else {
      out += c;
    }
  }
  return out;
}

/** Does a range like "\t- " in the brackets hold the line break? */
function spansLineBreak(body: string): boolean {
  try {
    return new RegExp(`[${body}]`).test('\n');
  } catch {
    return false; // toDotNetRegex() says what is wrong
  }
}

function convertBracket(source: string, start: number): { text: string; end: number } {
  let i = start + 1;
  const negated = source[i] === '^';
  if (negated) i++;
  let body = '';
  const emoji: string[] = [];
  while (i < source.length && source[i] !== ']') {
    const known = RIPGREP_CLASSES.find(([text]) => source.startsWith(text, i));
    const named = /^\[:(\^?)(\w+):\]/.exec(source.slice(i, i + 20));
    if (known) {
      body += CLASSES[known[1]];
      i += known[0].length;
    } else if (named) {
      if (named[1] || !CLASSES[named[2]]) throw new Error(`${named[0]} is not supported`);
      body += CLASSES[named[2]];
      i += named[0].length;
    } else if (source[i] === '\\') {
      body += source.slice(i, i + 2);
      i += 2;
    } else if (/[\ud800-\udbff]/.test(source[i])) {
      if (source[i + 2] === '-' || source[i - 1] === '-') throw new Error('a range of emoji inside [ ] is not supported');
      emoji.push(source.slice(i, i + 2));
      i += 2;
    } else {
      body += source[i++];
    }
  }
  if (!negated && spansLineBreak(body)) body += '-[\\n]'; // .NET: without the line break
  const any = emoji.join('|');
  if (negated) return { text: any ? `(?:(?!${any})${notIn(body, false)})` : notIn(body, /[*+]/.test(source[i + 1] ?? '')), end: i };
  return { text: any ? `(?:${any}${body && `|[${body}]`})` : `[${body}]`, end: i };
}

// ---------------------------------------------------------------------------
// The script
// ---------------------------------------------------------------------------

/**
 * Each line of its output starts with a letter: S start folder, P path that matches (or file
 * with matches), M "line:text", N start folder not found, D not readable, T expression took too
 * long, E end.
 *
 * - "\\?\" lifts the limit of 260 characters; .NET before 4.6.2 refuses it.
 * - A folder with a "name surrogate" tag (0x20000000) is a junction or a link and is not
 *   entered. Folders of OneDrive have another tag. PowerShell's own LinkType is empty for the
 *   junctions of Windows itself, some of which lead back to a folder above them.
 * - A drive that is mounted in a folder has the tag of a junction (0xA0000003). It is not entered,
 *   because it can lead back too, but the user is told.
 * - [char]47 is "/": as a text it is not found when an accent follows it, at the start of a name.
 * - HResult 2 and 3 (file or folder not found): deleted during the search, or a link to nothing.
 */
const walkScript = (visitFile: string, visitFolder = '') => `
$long='\\\\?\\'
try{[void][IO.File]::GetAttributes($long+$env:windir)}catch{$long=''}
function Win($p){$long+$p.Substring(1).Replace('/','\\')}
function Rx($p,$o){New-Object Regex($p,[Text.RegularExpressions.RegexOptions]$o,[TimeSpan]'0:0:10')}
function Failed($p,$gone){$x=$_.Exception.GetBaseException();if(($x.HResult -band 65535) -notin 2,3){$gone=if($x -is [TimeoutException]){'T'}else{'D'}};if($gone){$out.WriteLine($gone+$p);$out.Flush()}}
function IsLink($w){
 $n=[object].Assembly.GetType('Microsoft.Win32.Win32Native');$d=$n.GetNestedType('WIN32_FIND_DATA','NonPublic')
 $x=[object[]]@($w,[Activator]::CreateInstance($d))
 $n.GetMethod('FindFirstFile',[Reflection.BindingFlags]40).Invoke($null,$x).Close()
 $t=$d.GetField('dwReserved0',[Reflection.BindingFlags]36).GetValue($x[1])
 if($t -eq 0xA0000003){
  if(!$drives.Count){$drives['']=1;try{& "$env:windir\\System32\\mountvol.exe"|%{$drives[$_.Trim()]=1}}catch{}}
  if($drives[$w.Substring($long.Length)+'\\']){$out.WriteLine('D'+$path)}
 }
 $t -band 0x20000000
}
$drives=@{}
$re=Rx $find $flags;$inc=Rx $include 512;$exc=Rx $exclude 512
$rows=0;$b=New-Object byte[] 1048576;$stack=New-Object Collections.Stack
foreach($start in $starts){
 $out.WriteLine('S'+$start)
 $skip=$(if($root){$root}else{$start}).TrimEnd('/').Length
 $own=$start -ne '/';$at='/'
 $list=if($own){
  $w=Win $start;if($start.Length -eq 3){$w+='\\'}
  try{if([IO.File]::GetAttributes($w) -band 16){[IO.DirectoryInfo]($w.TrimEnd('\\')+'\\')}else{[IO.FileInfo]$w}}catch{Failed $start 'N'}
 }else{[IO.DriveInfo]::GetDrives()|?{$_.IsReady}|%{$_.RootDirectory}}
 while($true){
  foreach($i in $list){
   $path=if($own){$start}else{$at+$i.Name.TrimEnd('\\')}
   $rel=$path.Substring($skip);$name=$path.Substring($path.LastIndexOf([char]47))
   if(!$rel){$rel=$name}
   if($exclude -and !$own -and $exc.IsMatch($rel)){continue}
   $a=[int]$i.Attributes;$w=Win $path;$s=$null
   try{
    if($a -band 16){
     if($own -or !($a -band 1024) -or !(IsLink $w)){$stack.Push($path)}${visitFolder}
    }elseif($inc.IsMatch($rel)){${visitFile}}
   }catch{Failed $path}finally{if($s){$s.Dispose()}}
  }
  $own=$false
  do{
   if(!$stack.Count){$at='';break}
   $at=$stack.Pop();$list=$null
   try{$list=([IO.DirectoryInfo]((Win $at)+'\\')).GetFileSystemInfos()}catch{Failed $at}
   $at+='/'
  }while(!$list)
  if(!$at){break}
 }
}
$out.WriteLine('E')`;

const FOUND = '$out.WriteLine(\'P\'+$path);if(++$rows -eq $max){$out.Flush()}';

const FILE_NAME = `if($files -and $re.IsMatch($name)){if($a -band 1024 -and (IsLink $w)){[IO.File]::Open($w,'Open','Read','ReadWrite,Delete').Dispose()};${FOUND}}`;
const FOLDER_NAME = `;if($folders -and $inc.IsMatch($rel) -and $re.IsMatch($name)){${FOUND}}`;

/**
 * - 0x400000: the contents are in the cloud only, and reading would download them.
 * - A text in UTF-16 is made UTF-8 first. Bytes that are no UTF-8 are read in the code page of
 *   the server, for the lines that have them; the lines are told apart before that, because a
 *   character of two bytes can swallow a line break. As for grep, a zero byte near the start means
 *   binary.
 * - Big files are read in parts that end with a line. The time limit is for one part, so small
 *   parts let slow but useful expressions finish. A long line needs a bigger part, but only in its
 *   own file.
 */
const FILE_CONTENTS = `
 if($a -band 0x400000){$out.WriteLine('D'+$path);continue}
 $s=[IO.File]::Open($w,'Open','Read','ReadWrite,Delete')
 if($b.Length -gt 1048576){$b=New-Object byte[] 1048576}
 $n=0;$line=1;$first=$true;$named=$false
 do{
  while($n -lt $b.Length -and ($r=$s.Read($b,$n,$b.Length-$n))){$n+=$r}
  $more=$n -eq $b.Length
  if($first){
   $first=$false;$o=0;$x=256*$b[0]+$b[1]
   if($n -gt 1 -and $x -in 65534,65279){
    $s.Position=0;$x=$utf8.GetBytes((New-Object IO.StreamReader $s,$true).ReadToEnd());$s.Dispose()
    $s=[IO.MemoryStream]$x;$n=0;$more=$true;continue
   }
   if($n -gt 2 -and $x -eq 61371 -and $b[2] -eq 191){$o=3}
  }
  if($line -eq 1 -and [Array]::IndexOf($b,[byte]0,0,[Math]::Min($n,32768)) -ge 0){break}
  $cut=$n
  if($more){
   $cut=[Array]::LastIndexOf($b,[byte]10,$n-1)+1
   if(!$cut){$x=New-Object byte[] (2*$n);$b.CopyTo($x,0);$b=$x;continue}
  }
  if($cut -gt $o){
   $t=Decode $utf8
   if($t.IndexOf($bad) -ge 0){
    $u=$t.Split("\`n");$x=(Decode $bytes).Split("\`n")
    for($k=0;$k -lt $u.Length;$k++){if($u[$k].IndexOf($bad) -ge 0 -and !$x[$k].Equals($bytes.GetString($utf8.GetBytes($u[$k])))){$u[$k]=$local.GetString($bytes.GetBytes($x[$k]))}}
    $t=$u -join "\`n"
   }
   $l=$line;$p=0;$m=$re.Match($t)
   while($m.Success){
    $q=$m.Index
    $from=if($q){$t.LastIndexOf([char]10,$q-1)+1}else{0}
    if($from -gt $p){$l+=Breaks $t.Substring($p,$from-$p);$p=$from}
    $end=$t.IndexOf([char]10,$q);if($end -lt 0){$end=$t.Length}
    if(!$named){$named=$true;$out.WriteLine('P'+$path)}
    $out.WriteLine('M'+$l+':'+$t.Substring($from,$end-$from));if(++$rows -eq $max){$out.Flush()}
    if($end -eq $t.Length){break}
    $m=$re.Match($t,$end+1)
   }
   $line+=1+(Breaks $t)
  }
  [Array]::Copy($b,$cut,$b,0,$n-$cut);$n-=$cut;$o=0
 }while($more)
`;

const NAMES_SCRIPT = walkScript(FILE_NAME, FOLDER_NAME);
const CONTENTS_SCRIPT = `$utf8=[Text.Encoding]::UTF8;$bytes=[Text.Encoding]::GetEncoding(28591);$local=[Text.Encoding]::Default;$bad=[char]65533
function Decode($e){$x=$e.GetString($b,$o,$cut-$o).Replace("\`r\`n","\`n");if($x.EndsWith("\`n",4)){$x=$x.Substring(0,$x.Length-1)};$x}
function Breaks($x){$x.Length-$x.Replace("\`n",'').Length}
${walkScript(FILE_CONTENTS)}`;

/**
 * The end of a channel ends the login shell only: a script that writes nothing, for example in a
 * slow expression, would go on. So it writes a line to stderr twice a second and ends itself
 * when nobody is there to read it, or when the script to run has not come after `seconds`. The
 * stream of [Console] hides that error, a pipe stream does not. (To wait for the end of the
 * input instead makes PowerShell hang.)
 */
const endWithChannel = (seconds: number) => `param($came)
try{
$e=[Console]::OpenStandardError()
$h=$e.GetType().GetField("_handle",36).GetValue($e).DangerousGetHandle()
$p=New-Object IO.Pipes.AnonymousPipeClientStream([IO.Pipes.PipeDirection]::Out,(New-Object Microsoft.Win32.SafeHandles.SafePipeHandle($h,$false)))
for($n=0;$came.Count -or $n -lt ${2 * seconds};$n++){$p.Write([byte[]]10,0,1);[Threading.Thread]::Sleep(500)}
}finally{[Diagnostics.Process]::GetCurrentProcess().Kill()}`;
/**
 * Reads the script from the standard input and runs it. Not with [Console]::In: that stream stops
 * in the middle of an input longer than one packet of 32 KB, and the search never starts.
 */
const runFromInput = (seconds: number) => `$came=New-Object Collections.ArrayList
[void][PowerShell]::Create().AddScript('${endWithChannel(seconds)}').AddArgument($came).BeginInvoke()
$i=[Console]::OpenStandardInput()
$h=$i.GetType().GetField('_handle',36).GetValue($i).DangerousGetHandle()
$line=(New-Object IO.StreamReader((New-Object IO.FileStream((New-Object Microsoft.Win32.SafeHandles.SafeFileHandle($h,$false)),[IO.FileAccess]::Read)))).ReadLine()
[void]$came.Add(1)
&([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))))`;

/**
 * The command of a search and the line to write to its standard input. That line is the script:
 * with its patterns and a list of files it is longer than Windows allows a command to be. On a
 * slow connection a long one needs its time to arrive.
 */
export function buildWindowsSearch(o: WindowsSearchOptions, starts: string[], find: string, secondsToArrive = 300): { command: string; input: string } {
  const literal = (value: string | number | boolean) => (typeof value === 'string' ? quoteForPowerShell(value) : typeof value === 'number' ? value : `$${value}`);
  const roots = o.patternRoot ? [o.patternRoot] : starts;
  const values: Record<string, string | number | boolean> = {
    find, root: o.patternRoot ?? '', max: o.maxResults,
    // CultureInvariant; IgnoreCase; Multiline and Compiled
    flags: 512 + (o.caseSensitive ? 0 : 1) + (o.searchContent ? 10 : 0),
    include: roughPathRegex(o.filePattern, 'include', roots), exclude: roughPathRegex(o.excludePattern, 'exclude', roots),
    files: o.findType !== 'd', folders: o.findType !== 'f',
  };
  const script = [
    `$starts=@(${starts.map(quoteForPowerShell).join(',')})`,
    ...Object.entries(values).map(([name, value]) => `$${name}=${literal(value)}`),
    o.searchContent ? CONTENTS_SCRIPT : NAMES_SCRIPT,
  ].join('\n');
  return { command: powerShellCommand(runFromInput(secondsToArrive)), input: `${Buffer.from(script, 'utf8').toString('base64')}\n` };
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

const MAX_SLOW_FILES = 3;

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Does a live search of `start` return this path? Folders above `start` and itself are never excluded. */
function createRowFilter(include: string, exclude: string, patternRoot = ''): (path: string, start: string) => boolean {
  const filters = new Map<string, PathFilter>();
  let folder = '';
  let folderExcluded = false;
  return (path, start) => {
    const root = (patternRoot || start).replace(/\/$/, '');
    const rel = path.slice(root.length + 1) || nameOf(path);
    const filter = filters.get(root) ?? createPathFilter(include, exclude, root);
    filters.set(root, filter);
    if (!filter.includes(rel)) return false;
    if (path === start) return true;
    if (filter.excludes(rel)) return false;
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (parent !== folder) {
      folder = parent;
      folderExcluded = false;
      for (let at = parent; at.length > start.length && !folderExcluded; at = at.slice(0, at.lastIndexOf('/'))) {
        folderExcluded = filter.excludes(at.slice(root.length + 1));
      }
    }
    return !folderExcluded;
  };
}

/**
 * Run a search. `exec` opens the channel of a command. Rejects when the expression is refused or
 * nothing could be searched; a search that ended early keeps its rows and says why in `failed`.
 */
export async function searchWindowsServer(
  exec: (command: string) => Promise<ClientChannel>,
  options: WindowsSearchOptions,
): Promise<WindowsSearchOutcome> {
  const outcome: WindowsSearchOutcome = { rows: [], missing: [], unreadable: [], failed: '', aborted: false };
  let find: string;
  try {
    // A name is matched by "*query*" or as a whole, as createNameMatcher() does
    find = options.searchContent
      ? toDotNetRegex(options.pattern, options.regex, options.wholeWord)
      : options.pattern.split(/([*?])/).map((p) => (p === '*' ? '.*' : p === '?' ? oneCharacter('\\n') : escapeRegex(p))).join('');
    if (!options.searchContent && options.wholeName) find = `^/(?:${find})$`; // the script puts a / before the name
  } catch (err) {
    throw new Error(`This regular expression cannot be used: ${(err as Error).message}`);
  }
  // "\\?\" paths are taken as they are, so "." and ".." have to go first
  const clean = (path: string) => posix.normalize(path).replace(/(?<=.)\/$/, '');
  if (!options.caseSensitive) find = withEverySigma(find);
  const starts: string[] = [];
  for (const path of options.searchPaths) {
    if (/^\/([A-Za-z]:(\/|$)|$)/.test(clean(path))) starts.push(clean(path));
    else outcome.missing.push(path);
  }
  if (starts.length === 0) return outcome;

  const patternRoot = options.patternRoot && clean(options.patternRoot);
  const { command, input } = buildWindowsSearch({ ...options, patternRoot }, starts, find);
  const { signal, searchContent, maxResults } = options;
  const { rows } = outcome;
  const accepts = createRowFilter(options.filePattern, options.excludePattern, patternRoot);
  const nameMatches = createNameMatcher(options.pattern, options.caseSensitive, options.wholeName);
  const stream = await exec(command);

  let started = false;
  let ended = false;
  let limitReached = false;
  const tooSlow: string[] = [];
  let start = '';
  let file = '';
  const stop = () => {
    try { stream.signal('TERM'); } catch { /* signal not supported */ }
    stream.close();
  };
  const add = (row: WindowsSearchOutcome['rows'][number]) => {
    rows.push(row);
    options.onRow?.(row);
    if (maxResults > 0 && rows.length >= maxResults) {
      limitReached = true;
      stop();
    }
  };
  const takeLine = (line: string) => {
    const text = line.slice(1);
    switch (line[0]) {
      case 'S': start = text; break;
      case 'P':
        file = accepts(text, start) ? text : '';
        // The start itself can be found by its name as with find, but a drive is no folder with a name
        if (!searchContent && file && nameMatches(nameOf(file)) && !(file === start && /^\/.:$/.test(file))) add({ path: file });
        break;
      case 'M': {
        const colon = text.indexOf(':');
        if (file) add({ path: file, line: Number(text.slice(0, colon)), match: text.slice(colon + 1).trim() });
        break;
      }
      case 'N': outcome.missing.push(text); break;
      case 'D': if (text === start || !excluded(text)) outcome.unreadable.push(text); break;
      case 'T':
        tooSlow.push(text);
        // Every further file can take as long
        if (tooSlow.length === MAX_SLOW_FILES) stop();
        break;
      case 'E': ended = true; break;
    }
  };
  const pathOnly = createRowFilter('', options.excludePattern, patternRoot);
  const excluded = (path: string) => !pathOnly(path, start);

  const errors: Buffer[] = [];
  const problem = await new Promise<string>((resolve) => {
    const onAbort = () => {
      outcome.aborted = true;
      stop();
      resolve('');
    };
    const finish = (text: string) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(text);
    };
    const decoder = new StringDecoder('utf8');
    const pieces: string[] = [];
    stream.on('data', (data: Buffer) => {
      if (limitReached || outcome.aborted) return;
      const text = decoder.write(data);
      if (!text.includes('\n')) {
        pieces.push(text); // part of a very long line
        return;
      }
      const lines = (pieces.join('') + text).split('\n');
      pieces.splice(0, pieces.length, lines.pop()!);
      for (const line of lines) {
        if (started) takeLine(line);
        else started = line.endsWith('SSHLITE_OUTPUT_START');
        if (limitReached) return finish('');
      }
    });
    stream.stderr.on('data', (data: Buffer) => { errors.push(data); });
    stream.on('error', (err: Error) => finish(err.message));
    stream.stderr.on('error', (err: Error) => finish(err.message));
    stream.on('close', (code: number | null | undefined, exitSignal?: string) => {
      const said = withoutProgress(Buffer.concat(errors).toString('utf8')).trim();
      finish(ended ? '' : said || `the command ended early (${exitSignal ? `signal ${exitSignal}` : `exit code ${code ?? 'unknown'}`})`);
    });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.end(input);
  });

  if (outcome.aborted || limitReached) return outcome;
  if (tooSlow.length > 0) {
    const reason = `takes too long, for example in ${tooSlow[0]}`;
    if (rows.length === 0) throw new Error(`This regular expression ${reason}. The search was cut short, so results can be missing.`);
    outcome.failed = `the regular expression is too slow: it ${reason}`;
  } else if (problem) {
    infoLog('windows-search', 'ended-early', { problem: problem.slice(0, 200), rows: rows.length, started });
    const refused = /^parsing ".*" - (.*)/s.exec(problem);
    if (refused) throw new Error(`This regular expression cannot be used: ${refused[1]}`);
    if (rows.length === 0) throw new Error(`Search failed: ${problem}`);
    outcome.failed = problem;
  }
  return outcome;
}
