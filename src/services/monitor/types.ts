/**
 * The contract of the server monitor. The page in webview-src/monitor imports these types too,
 * so this file must not import anything from VS Code or Node.
 *
 * null always means "not known". It is never replaced by 0.
 */

export type RowId = 'cpu' | 'memory' | 'disk' | 'network' | 'services';

export interface ProcessUse {
  pid: number;
  user: string | null;
  /** Short program name */
  name: string;
  /** Whole command line, or the name when the server does not tell more */
  command: string;
  /** Percent of one processor, measured just now; on macOS and BSD the recent average that ps keeps */
  cpu: number | null;
  /** Resident memory in bytes */
  memory: number | null;
  /** How long it has been running */
  seconds: number | null;
  zombie: boolean;
}

export interface DiskUse {
  mount: string;
  /** null for a disk that did not answer */
  size: number | null;
  /** What an ordinary account may still write */
  free: number | null;
  usedPercent: number | null;
  inodesUsedPercent: number | null;
  /** Reached over the network */
  network: boolean;
}

export interface NetworkUse {
  name: string;
  /** Bytes per second */
  receive: number;
  send: number;
  /** Counted in the total: not a loopback, bridge member or virtual copy of another interface */
  counted: boolean;
}

export interface FailedService {
  name: string;
  description: string;
  /** Such as "exit code 1" */
  reason: string | null;
  secondsAgo: number | null;
}

export interface CpuUse {
  /** Percent of all processors, or of the container's limit */
  busy: number | null;
  user: number | null;
  system: number | null;
  /** Waiting for a disk */
  waiting: number | null;
  /** Taken by the host of a virtual machine */
  stolen: number | null;
  /** Tasks that run or want to run */
  runnable: number | null;
  load: [number, number, number] | null;
  /** Percent of the last 10 seconds in which a task waited for a processor */
  pressure: number | null;
  /** Percent of the periods in which the container was held back at its limit */
  throttled: number | null;
}

export interface MemoryUse {
  total: number;
  available: number;
  /** Given back when a program needs it */
  cache: number | null;
  swapTotal: number | null;
  swapUsed: number | null;
  /** Bytes per second read back from swap */
  swapIn: number | null;
  pressure: number | null;
  /** Processes ended for lack of memory since the start */
  killed: number | null;
}

export interface DiskActivity {
  reading: number;
  writing: number;
  /** Of the busiest disk */
  busy: number | null;
  /** Milliseconds per request of the busiest disk */
  latency: number | null;
}

export interface Snapshot {
  /** Milliseconds since 1970, on this computer */
  at: number;
  tookMs: number;
  system: 'linux' | 'unix' | 'windows';
  host: string | null;
  os: string | null;
  /** Of the container's limit when there is one, so it can be 1.5 */
  processors: number | null;
  uptimeSeconds: number | null;
  /** The limits of this container; null when there are none */
  limits: { processors: number | null; memory: number | null } | null;
  cpu: CpuUse | null;
  memory: MemoryUse | null;
  /** null when not a single disk could be read */
  disks: DiskUse[] | null;
  diskActivity: DiskActivity | null;
  diskPressure: number | null;
  network: NetworkUse[] | null;
  /** null: this server has no systemd, or did not answer. failed is null when the system has no such state. */
  services: { running: number; failed: FailedService[] | null } | null;
  processes: ProcessUse[] | null;
  /** What could not be measured and why, for people */
  missing: string[];
}

/** A text with parts that come from the server, shown as code */
export type Phrase = Array<string | { code: string }>;

export type Level = 'bad' | 'warn' | 'note';

export interface Finding {
  id: string;
  level: Level;
  row: RowId | null;
  title: string;
  text: Phrase;
  /** Two or three words for the row */
  state: string;
  /** A folder worth measuring */
  folder?: string;
}

export interface FolderScan {
  path: string;
  /** Folders from the disk down to this one */
  trail: string[];
  status: 'running' | 'done' | 'failed';
  error: string | null;
  seconds: number;
  total: number | null;
  children: Array<{ path: string; name: string; size: number }>;
  /** Files directly in this folder; null when the scan did not finish */
  files: number | null;
  /** Folders this account may not read */
  denied: number;
  /** The time was up before everything was measured */
  partial: boolean;
  /** Disks mounted inside this folder, which are not counted */
  otherDisks: string[];
  /** It is on btrfs, where a subvolume is not counted either and may have no mount to tell of it */
  subvolumes: boolean;
}

export interface OpenPort {
  port: number;
  protocol: 'tcp' | 'udp';
  /** null when it is hidden from this account */
  process: string | null;
  /** Addresses it listens on */
  addresses: string[];
  reach: 'everywhere' | 'server' | 'address';
}

export interface PortList {
  status: 'running' | 'done' | 'failed';
  error: string | null;
  ports: OpenPort[];
}

export type WatchSeconds = 0 | 10 | 30 | 60;
export const WATCH_CHOICES: readonly WatchSeconds[] = [0, 10, 30, 60];

export interface ServerView {
  kind: 'server';
  name: string;
  address: string;
  windows: boolean;
  /** lost: the numbers are old and nothing can be done on the server */
  status: 'checking' | 'ready' | 'failed' | 'lost';
  /** The connection is being made again */
  reconnecting: boolean;
  error: string | null;
  snapshot: Snapshot | null;
  /** The numbers are from before a failed check or a lost connection */
  old: boolean;
  findings: Finding[];
  watch: WatchSeconds;
  /** Why Watch turned itself off */
  watchNote: string | null;
  /** Percent, oldest first; null is a check that failed */
  history: { cpu: Array<number | null>; memory: Array<number | null> };
  scan: FolderScan | null;
  ports: PortList | null;
}

export interface FleetRow {
  id: string;
  name: string;
  address: string;
  status: 'checking' | 'ready' | 'failed';
  level: Level | null;
  text: string;
  cpu: number | null;
  memory: number | null;
  disk: number | null;
}

export interface FleetView {
  kind: 'fleet';
  checking: boolean;
  at: number | null;
  rows: FleetRow[];
}

export type MonitorView = ServerView | FleetView;

export type ToPage = { type: 'view'; view: MonitorView };

/** What the page may ask for. Everything else is ignored. */
export type FromPage =
  | { type: 'ready' }
  | { type: 'check' }
  | { type: 'watch'; seconds: number }
  | { type: 'stop'; pid: number }
  | { type: 'scan'; path: string }
  | { type: 'stopScan' }
  | { type: 'showFolder'; path: string }
  | { type: 'ports' }
  | { type: 'forward'; port: number }
  | { type: 'serviceLog'; name: string }
  | { type: 'restartService'; name: string }
  | { type: 'services' }
  | { type: 'terminal' }
  | { type: 'reconnect' }
  | { type: 'open'; id: string }
  | { type: 'log'; level: 'info' | 'diag'; scope: string; event: string; payload?: unknown };
