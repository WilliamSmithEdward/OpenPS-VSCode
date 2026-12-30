/**
 * Multi-version PowerShell runtime discovery (PowerShell 7+, Preview, Windows PowerShell 5.1),
 * cached runtime probing, native Language Status Items, Status Bar switcher,
 * Activity Bar Launchpad view, and script/module scaffolding commands.
 * Never executes external PowerShell scripts: version probing uses only `pwsh --version`.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, rmSync } from 'node:fs';
import { access, lstat, open as fsOpen, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { pathAt, walk, type AstNode, type FunctionDecl, type ParameterNode } from './core/ast';
import { parseManifestDoc } from './core/manifest';
import { counterpartTestBaseName, starterPesterSource } from './core/pester';
import {
  checkRuntimeCompatibility,
  classifyRuntimePath,
  decodeTextBuffer,
  escapePsSingle,
  findBestMatchingRuntime,
  formatRunCommand,
  formatRuntimeLabel,
  nextExecutableLine,
  parsePwshVersionOutput,
  parseWindowsRegistryRuntimePaths,
  sideBySideSearchDirs,
  sortRuntimes,
  splitPsArgs,
  wellKnownRuntimePaths,
  type PsRuntimeInfo,
} from './core/runtime';
import { effectiveTargetVersionInfo, formatPsVersion } from './core/versions';
import { isUnderDir, type Workspace } from './workspace';

interface Action {
  label: string;
  tip: string;
  icon: string;
  command: string;
  args?: unknown[];
  trustedOnly?: boolean;
}

export const GROUPS: { label: string; actions: Action[] }[] = [
  {
    label: 'Run & Debug',
    actions: [
      { label: 'Run Current File', tip: 'Runs the active PowerShell script in the console or isolated task (Ctrl+F5).', icon: 'play', command: 'openps.runFile', trustedOnly: true },
      { label: 'Run Current File with Arguments...', tip: 'Prompts for script parameters (with remembered defaults) and runs the script (Shift+F8).', icon: 'debug-start', command: 'openps.runFileWithArgs', trustedOnly: true },
      { label: 'Run File with PowerShell Version...', tip: 'Pick any installed PowerShell version on this machine to run the active script once.', icon: 'versions', command: 'openps.runFileWithRuntime', trustedOnly: true },
      { label: 'Run Function in Console', tip: 'Loads the active script or module and invokes the function at the cursor in the console.', icon: 'symbol-method', command: 'openps.runFunctionAtCursor', trustedOnly: true },
      { label: 'Run Selection (F8)', tip: 'Runs the selected PowerShell lines or current statement in the console and steps to the next line.', icon: 'run-below', command: 'openps.runSelection', trustedOnly: true },
      { label: 'Dot-Source Active File in Console', tip: 'Loads functions and variables from the active .ps1 file into the interactive console.', icon: 'debug-step-into', command: 'openps.dotSourceFile', trustedOnly: true },
      { label: 'Start PowerShell Console', tip: 'Opens an interactive PowerShell terminal with the active runtime.', icon: 'terminal', command: 'openps.startConsole', trustedOnly: true },
      { label: 'Restart PowerShell Console', tip: 'Closes and restarts the OpenPS interactive PowerShell console with a clean session.', icon: 'debug-restart', command: 'openps.restartConsole', trustedOnly: true },
      { label: 'Debug Current File', tip: 'Debugs the active PowerShell script with the built-in debugger.', icon: 'debug-alt', command: 'openps.debugFile', trustedOnly: true },
      { label: 'Profile Current File', tip: 'Profiles the active script and shows hot lines in the editor.', icon: 'dashboard', command: 'openps.profileFile', trustedOnly: true },
    ],
  },
  {
    label: 'Runtime & Modules',
    actions: [
      { label: 'Select PowerShell Version', tip: 'Switch between installed PowerShell 7+, Preview, and Windows PowerShell 5.1 runtimes.', icon: 'versions', command: 'openps.selectRuntime' },
      { label: 'Select Target Compatibility Version', tip: 'Choose target PowerShell version (5.1 through 7.5) for compatibility diagnostics.', icon: 'layers', command: 'openps.selectTargetVersion' },
      { label: 'Import / Reload Module in Console', tip: 'Runs Import-Module -Force for the active module in the interactive console.', icon: 'package', command: 'openps.importModule', trustedOnly: true },
      { label: 'New PowerShell File or Module...', tip: 'Scaffold a new script, advanced function, class, module (.psm1/.psd1), or Pester test.', icon: 'new-file', command: 'openps.newScriptOrModule' },
      { label: 'Generate / Sync Module Manifest (.psd1)', tip: 'Creates or updates a .psd1 manifest with exported functions from the current module.', icon: 'file-code', command: 'openps.generateManifest' },
      { label: 'Expand All Aliases in File', tip: 'Replaces short cmdlet aliases with canonical PowerShell cmdlet names.', icon: 'wand', command: 'openps.expandAliases' },
    ],
  },
  {
    label: 'Testing & Quality',
    actions: [
      { label: 'Run All Tests', tip: 'Runs all discovered Pester tests in the Testing view.', icon: 'run-all', command: 'testing.runAll', trustedOnly: true },
      { label: 'Go to Test', tip: 'Jumps between a PowerShell script/module and its Pester *.Tests.ps1 file.', icon: 'go-to-file', command: 'openps.goToTest' },
      { label: 'Open Test Explorer', tip: 'Focuses the VS Code Testing view.', icon: 'beaker', command: 'workbench.view.testing.focus' },
      { label: 'Analyse Workspace', tip: 'Runs PSScriptAnalyzer over the workspace (when installed).', icon: 'checklist', command: 'openps.analyseWorkspace', trustedOnly: true },
    ],
  },
  {
    label: 'Workspace',
    actions: [
      { label: 'Reindex Workspace', tip: 'Rebuilds the workspace, manifest, and stub symbol index.', icon: 'refresh', command: 'openps.reindex' },
      { label: 'Open Settings', tip: 'Opens the native-themed OpenPS Settings page.', icon: 'gear', command: 'openps.openSettings' },
      { label: 'Show Output Log', tip: 'Shows the OpenPS output channel.', icon: 'output', command: 'openps.showLog' },
      { label: 'Get Started', tip: 'Opens the OpenPS walkthrough: runtime, debugging, and Pester tests.', icon: 'mortar-board', command: 'workbench.action.openWalkthrough', args: ['WilliamSmithE.openps#openps.start', false] },
    ],
  },
];

type Row =
  | { group: (typeof GROUPS)[number] }
  | { action: Action }
  | { status: string; detail: string; icon: string; tooltip?: string; warn?: boolean; action?: Action };

export function activeFolder(): vscode.WorkspaceFolder | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  return (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
}

export function psFileOf(
  resource?: vscode.Uri | { path?: string; manifestUri?: string; resourceUri?: vscode.Uri },
): vscode.Uri | undefined {
  let uri: vscode.Uri | undefined;
  if (resource instanceof vscode.Uri) {
    uri = resource;
  } else if (resource && typeof resource === 'object') {
    if (resource.resourceUri instanceof vscode.Uri) uri = resource.resourceUri;
    else if (typeof resource.path === 'string' && resource.path) uri = vscode.Uri.file(resource.path);
    else if (typeof resource.manifestUri === 'string' && resource.manifestUri) uri = vscode.Uri.parse(resource.manifestUri);
  }
  if (!uri) {
    const doc = vscode.window.activeTextEditor?.document;
    uri = doc?.languageId === 'powershell' ? doc.uri : undefined;
  }
  return uri?.scheme === 'file' ? uri : undefined;
}

const activeProbeProcs = new Set<ChildProcess>();

/** Returns true for Windows/POSIX UNC network paths (`\\host\share` or `//host/share`). */
export function isUncPath(p: string): boolean {
  return /^(?:\\\\|\/\/)/.test(p);
}

/** Validates a string[] VS Code setting at runtime so malformed JSON settings never throw TypeError. */
export function readStringArraySetting(
  cfg: vscode.WorkspaceConfiguration,
  key: string,
  fallback: readonly string[],
): string[] {
  const raw = cfg.get<unknown>(key);
  if (!Array.isArray(raw)) return [...fallback];
  return raw.filter((x): x is string => typeof x === 'string');
}

/** Validates a string VS Code setting at runtime so malformed JSON settings never throw TypeError. */
export function readStringSetting(
  cfg: vscode.WorkspaceConfiguration,
  key: string,
  fallback = '',
): string {
  const raw = cfg.get<unknown>(key);
  return typeof raw === 'string' ? raw.trim() : fallback;
}

export type BoundedFileResult =
  | { status: 'ok'; buf: Buffer; mtimeMs: number; size: number }
  | { status: 'tooLarge' }
  | { status: 'notFile' }
  | { status: 'unchanged' };

/**
 * Opens `filePath` once (`O_NONBLOCK` on POSIX), rejects UNC paths and non-regular files
 * (FIFOs, character devices such as `/dev/zero`, directories), and reads at most `maxBytes`
 * bytes in bounded chunks so growing files or infinite devices cannot OOM or stall libuv.
 */
export async function readBoundedFileBuffer(
  filePath: string,
  maxBytes: number,
  skipIfMatch?: { mtimeMs: number; size: number },
): Promise<BoundedFileResult> {
  if (isUncPath(filePath)) return { status: 'notFile' };
  const flags = process.platform !== 'win32'
    ? fsConstants.O_RDONLY | fsConstants.O_NONBLOCK
    : fsConstants.O_RDONLY;
  const fh = await fsOpen(filePath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { status: 'notFile' };
    if (st.size > maxBytes) return { status: 'tooLarge' };
    if (skipIfMatch && skipIfMatch.mtimeMs === st.mtimeMs && skipIfMatch.size === st.size) {
      return { status: 'unchanged' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(65536, Math.max(1024, Math.min(st.size || 4096, maxBytes)));
    const scratch = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return { status: 'tooLarge' };
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const buf = chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]
        : Buffer.concat(chunks, total);
    return { status: 'ok', buf, mtimeMs: st.mtimeMs, size: st.size };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Reads a regular file through a single FileHandle with an explicit byte cap and BOM/UTF-16 decoding. */
export async function readBoundedFileText(filePath: string, maxBytes: number): Promise<string | undefined> {
  const res = await readBoundedFileBuffer(filePath, maxBytes);
  return res.status === 'ok' ? decodeTextBuffer(res.buf) : undefined;
}

/** Removes a temporary directory asynchronously with Windows EBUSY/EPERM retries. */
export async function removeTempDirAsync(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }).catch(() => undefined);
}

/** Terminates a spawned process and its descendant process tree across platforms. */
export function killProcessTree(proc: ChildProcess): void {
  // Never spawn taskkill / signal a PID that has already exited (prevents Windows PID reuse hazard)
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const pid = proc.pid;
  if (process.platform === 'win32') {
    if (typeof pid === 'number' && pid > 0) {
      // Run System32 taskkill /T FIRST while parent PID is alive so descendants are walked; fall back to proc.kill() after
      const taskkillExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      try {
        const killer = execFile(taskkillExe, ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 3000 }, () => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill(); } catch { /* ignore */ }
          }
        });
        killer.unref();
        return;
      } catch { /* fall through to direct kill */ }
    }
    try { proc.kill(); } catch { /* ignore */ }
    return;
  }
  if (typeof pid === 'number' && pid > 0) {
    try { process.kill(-pid, 'SIGTERM'); } catch { /* ignore */ }
    const escalate = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 500);
    escalate.unref();
  }
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
}

/**
 * Guards against inherited stdio pipes from surviving grandchildren holding `'close'`
 * open indefinitely after the direct child emits `'exit'`. Returns a cleanup function
 * to cancel the grace timer when `'close'` arrives normally.
 */
export function attachExitGrace(
  proc: ChildProcess,
  onForceClose: (code: number | null) => void,
  graceMs = 500,
): () => void {
  let graceTimer: NodeJS.Timeout | undefined;
  const onExit = (code: number | null) => {
    if (graceTimer) return;
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      try { proc.stdout?.destroy(); } catch { /* ignore */ }
      try { proc.stderr?.destroy(); } catch { /* ignore */ }
      try { proc.stdin?.destroy(); } catch { /* ignore */ }
      onForceClose(code);
    }, graceMs);
    graceTimer.unref();
  };
  proc.once('exit', onExit);
  return () => {
    proc.removeListener('exit', onExit);
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };
}

/** Best-effort synchronous temp-directory removal (for synchronous `dispose()`), with async retries if locked briefly. */
export function removeTempDirSync(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    const retry = setTimeout(() => {
      void removeTempDirAsync(dir);
    }, 250);
    retry.unref();
  }
}

/** Safely probes `pwsh --version` (pure CLI flag; never executes any PS script). */
function probePwshVersion(executable: string): Promise<{ version: string; isPreview: boolean } | undefined> {
  return new Promise((resolve) => {
    try {
      const child = execFile(executable, ['--version'], { timeout: 8000, windowsHide: true }, (err, stdout, stderr) => {
        activeProbeProcs.delete(child);
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(parsePwshVersionOutput(`${stdout}\n${stderr}`));
      });
      activeProbeProcs.add(child);
    } catch {
      resolve(undefined);
    }
  });
}

let cachedRuntimes: PsRuntimeInfo[] | undefined;
let runtimeCacheGen = 0;
let inFlightDiscovery: Promise<PsRuntimeInfo[]> | undefined;
const customRuntimeCache = new Map<string, PsRuntimeInfo>();

export function invalidateRuntimeCache(): void {
  cachedRuntimes = undefined;
  runtimeCacheGen++;
  inFlightDiscovery = undefined;
  customRuntimeCache.clear();
}

async function pathAccessible(p: string): Promise<boolean> {
  if (isUncPath(p)) return false;
  try {
    const st = await stat(p);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await access(p, fsConstants.X_OK);
    }
    return true;
  } catch (err) {
    // Windows MSIX / Store / WinGet App Execution Aliases (IO_REPARSE_TAG_APPEXECLINK) fail stat()
    // with EACCES/EINVAL even though lstat() sees the reparse point and execFile()/spawn() launches it cleanly.
    if (process.platform === 'win32') {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EINVAL' || code === 'UNKNOWN') {
        try {
          const lst = await lstat(p);
          return lst.isSymbolicLink() || lst.isFile();
        } catch {
          return false;
        }
      }
    }
    return false;
  }
}

function readConfiguredExecutable(cfg: vscode.WorkspaceConfiguration): string {
  const raw = vscode.workspace.isTrusted
    ? cfg.get<unknown>('powershell.executable')
    : cfg.inspect<unknown>('powershell.executable')?.globalValue;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed && (vscode.workspace.isTrusted || isAbsolute(trimmed)) ? trimmed : '';
}

/** Queries Windows Registry (`PowerShellCore\InstalledVersions` and `App Paths\pwsh*.exe`) via System32 `reg.exe`. */
async function queryWindowsRegistryRuntimes(): Promise<string[]> {
  if (process.platform !== 'win32') return [];
  const regExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const queries: string[][] = [
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions', '/s', '/v', 'InstallLocation'],
    ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\PowerShellCore\\InstalledVersions', '/s', '/v', 'InstallLocation'],
    ['query', 'HKCU\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions', '/s', '/v', 'InstallLocation'],
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe', '/ve'],
    ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh-preview.exe', '/ve'],
    ['query', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe', '/ve'],
    ['query', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh-preview.exe', '/ve'],
  ];
  const outputs = await Promise.all(queries.map((args) => new Promise<string>((resolveOut) => {
    try {
      const child = execFile(regExe, args, { timeout: 2500, windowsHide: true }, (_err, stdout) => {
        activeProbeProcs.delete(child);
        resolveOut(typeof stdout === 'string' ? stdout : '');
      });
      activeProbeProcs.add(child);
    } catch {
      resolveOut('');
    }
  })));
  const out: string[] = [];
  for (const stdout of outputs) {
    if (stdout) out.push(...parseWindowsRegistryRuntimePaths(stdout, process.env));
  }
  return out;
}

/** Discovers all installed PowerShell runtimes (7+, Preview, Windows PowerShell 5.1) asynchronously without blocking the event loop. */
export async function discoverRuntimes(forceRefresh = false): Promise<PsRuntimeInfo[]> {
  if (cachedRuntimes && !forceRefresh) return cachedRuntimes;
  if (inFlightDiscovery && !forceRefresh) return inFlightDiscovery;

  if (forceRefresh) {
    runtimeCacheGen++;
    customRuntimeCache.clear();
  }
  const gen = runtimeCacheGen;
  const run = (async (): Promise<PsRuntimeInfo[]> => {
    const rawPaths: string[] = [];
    const seenLex = new Set<string>();
    const enqueuePath = (p: string) => {
      const trimmed = p.trim();
      if (!trimmed) return;
      const k = trimmed.toLowerCase();
      if (seenLex.has(k)) return;
      seenLex.add(k);
      rawPaths.push(trimmed);
    };

    const configured = readConfiguredExecutable(vscode.workspace.getConfiguration('openps'));
    if (configured) enqueuePath(configured);

    for (const p of wellKnownRuntimePaths(process.platform, process.env)) {
      enqueuePath(p);
    }

    // Scan side-by-side PowerShell version folders asynchronously
    const exeName = process.platform === 'win32' ? 'pwsh.exe' : 'pwsh';
    await Promise.all(sideBySideSearchDirs(process.platform, process.env).map(async (parentDir) => {
      if (isUncPath(parentDir)) return;
      try {
        const entries = await readdir(parentDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() || entry.isSymbolicLink()) {
            enqueuePath(join(parentDir, entry.name, exeName));
          }
        }
      } catch {
        // Ignore missing or unreadable parent directory
      }
    }));

    // Scan WinGet portable PowerShell packages (including 1-level nested archive folders) and Windows Registry concurrently
    const localAppWin = process.platform === 'win32'
      ? (process.env.LOCALAPPDATA ?? (process.env.USERPROFILE ? join(process.env.USERPROFILE, 'AppData', 'Local') : undefined))
      : undefined;
    const [regPaths] = await Promise.all([
      queryWindowsRegistryRuntimes(),
      (async () => {
        if (!localAppWin || isUncPath(localAppWin)) return;
        const wingetPkgs = join(localAppWin, 'Microsoft', 'WinGet', 'Packages');
        try {
          const entries = await readdir(wingetPkgs, { withFileTypes: true });
          await Promise.all(entries.map(async (entry) => {
            if (!(entry.isDirectory() || entry.isSymbolicLink()) || !/^microsoft\.powershell/i.test(entry.name)) return;
            const pkgDir = join(wingetPkgs, entry.name);
            enqueuePath(join(pkgDir, 'pwsh.exe'));
            enqueuePath(join(pkgDir, 'pwsh-preview.exe'));
            try {
              const subEntries = await readdir(pkgDir, { withFileTypes: true });
              for (const sub of subEntries) {
                if (sub.isDirectory() || sub.isSymbolicLink()) {
                  enqueuePath(join(pkgDir, sub.name, 'pwsh.exe'));
                  enqueuePath(join(pkgDir, sub.name, 'pwsh-preview.exe'));
                }
              }
            } catch {
              // Ignore unreadable nested directory
            }
          }));
        } catch {
          // Ignore missing WinGet Packages directory
        }
      })(),
    ]);
    for (const p of regPaths) enqueuePath(p);

    // Scan absolute, non-UNC PATH entries (skip relative entries to prevent CWD hijacking and UNC shares to avoid SMB stalls)
    const pathEnv = process.env.PATH ?? process.env.Path ?? '';
    const pathNames = process.platform === 'win32'
      ? ['pwsh.exe', 'pwsh-preview.exe', 'pwsh-lts.exe', 'pwsh7.exe', 'powershell.exe']
      : ['pwsh', 'pwsh-preview', 'pwsh-lts'];
    for (const rawDir of pathEnv.split(delimiter)) {
      const dir = rawDir.trim().replace(/^"+|"+$/g, '');
      if (!dir || !isAbsolute(dir) || isUncPath(dir)) continue;
      for (const bin of pathNames) {
        enqueuePath(join(dir, bin));
      }
    }

    // Check existence and resolve symlinks asynchronously in parallel
    const resolvedCandidates = await Promise.all(rawPaths.map(async (p): Promise<{ exe: string; realKey: string } | undefined> => {
      if (!(await pathAccessible(p))) return undefined;
      let realKey = p.toLowerCase();
      try {
        realKey = (await realpath(p)).toLowerCase();
      } catch {
        // Fall back to lexical path when symlink target cannot be resolved
      }
      return { exe: p, realKey };
    }));

    const seenReal = new Set<string>();
    const candidates: string[] = [];
    for (const item of resolvedCandidates) {
      if (!item || seenReal.has(item.realKey)) continue;
      seenReal.add(item.realKey);
      candidates.push(item.exe);
    }

    const configuredLower = configured.toLowerCase();
    const probeCandidate = async (exe: string): Promise<PsRuntimeInfo | undefined> => {
      const base = classifyRuntimePath(exe);
      let version = base.version;
      let isPreview = base.isPreview;
      if (base.edition === 'Core') {
        const probed = await probePwshVersion(exe);
        if (probed) {
          version = probed.version;
          isPreview = probed.isPreview;
        } else if (exe.toLowerCase() !== configuredLower) {
          return undefined;
        }
      }
      const label = formatRuntimeLabel({ edition: base.edition, version, arch: base.arch, isPreview });
      return {
        id: exe.toLowerCase(),
        label,
        executable: exe,
        edition: base.edition,
        version,
        arch: base.arch,
        isPreview,
        source: base.source,
      };
    };

    // Probe all discovered PowerShell Core executables concurrently; drop broken shims (e.g. non-functional AppExecutionAlias)
    const probedList = await Promise.all(candidates.map(probeCandidate));
    const runtimes = probedList.filter((r): r is PsRuntimeInfo => r !== undefined);

    // Fallback to MSIX package-family App Execution Aliases when the root WindowsApps alias is missing or disabled
    if (localAppWin && !isUncPath(localAppWin)) {
      const winAppsDir = join(localAppWin, 'Microsoft', 'WindowsApps');
      const winAppsLower = `${winAppsDir.toLowerCase()}\\`;
      const hasWinAppsStable = runtimes.some((r) => !r.isPreview && r.executable.toLowerCase().startsWith(winAppsLower));
      const hasWinAppsPreview = runtimes.some((r) => r.isPreview && r.executable.toLowerCase().startsWith(winAppsLower));
      const fallbacks: string[] = [];
      if (!hasWinAppsStable) fallbacks.push(join(winAppsDir, 'Microsoft.PowerShell_8wekyb3d8bbwe', 'pwsh.exe'));
      if (!hasWinAppsPreview) {
        fallbacks.push(join(winAppsDir, 'Microsoft.PowerShellPreview_8wekyb3d8bbwe', 'pwsh-preview.exe'));
        fallbacks.push(join(winAppsDir, 'Microsoft.PowerShellPreview_8wekyb3d8bbwe', 'pwsh.exe'));
      }
      const fallbackHits = await Promise.all(fallbacks.map(async (fb) => {
        const fbKey = fb.toLowerCase();
        if (seenReal.has(fbKey) || !(await pathAccessible(fb))) return undefined;
        seenReal.add(fbKey);
        return probeCandidate(fb);
      }));
      for (const hit of fallbackHits) {
        if (!hit) continue;
        if (hit.isPreview && runtimes.some((r) => r.isPreview && r.executable.toLowerCase().startsWith(winAppsLower))) continue;
        runtimes.push(hit);
      }
    }

    const preferred = vscode.workspace.getConfiguration('openps').get<'auto' | 'Core' | 'Desktop'>('powershell.edition', 'auto');
    const sorted = sortRuntimes(runtimes, preferred);
    if (runtimeCacheGen === gen) {
      cachedRuntimes = sorted;
    }
    return sorted;
  })();

  inFlightDiscovery = run;
  try {
    return await run;
  } finally {
    if (inFlightDiscovery === run) inFlightDiscovery = undefined;
  }
}

/** Returns the active PowerShell executable path (respecting Workspace Trust and per-folder settings). */
export async function resolvePowerShellExecutable(scope?: vscode.Uri, forceRefresh = false): Promise<PsRuntimeInfo | undefined> {
  const cfg = vscode.workspace.getConfiguration('openps', scope);
  const configured = readConfiguredExecutable(cfg);
  const all = await discoverRuntimes(forceRefresh);
  if (configured) {
    const cfgKey = configured.toLowerCase();
    const exact = all.find((r) => r.executable.toLowerCase() === cfgKey);
    if (exact) return exact;
    const gen = runtimeCacheGen;
    const cachedCustom = !forceRefresh ? customRuntimeCache.get(cfgKey) : undefined;
    if (cachedCustom) return cachedCustom;
    const cls = classifyRuntimePath(configured);
    let version = cls.version;
    let isPreview = cls.isPreview;
    if (cls.edition === 'Core' && (await pathAccessible(configured))) {
      const probed = await probePwshVersion(configured);
      if (probed) {
        version = probed.version;
        isPreview = probed.isPreview;
      }
    }
    const label = formatRuntimeLabel({ edition: cls.edition, version, arch: cls.arch, isPreview });
    const info: PsRuntimeInfo = { id: cfgKey, ...cls, version, isPreview, label };
    if (runtimeCacheGen === gen) {
      if (customRuntimeCache.size >= 32) {
        const oldest = customRuntimeCache.keys().next().value;
        if (oldest !== undefined) customRuntimeCache.delete(oldest);
      }
      customRuntimeCache.set(cfgKey, info);
    }
    return info;
  }
  const preferred = cfg.get<'auto' | 'Core' | 'Desktop'>('powershell.edition', 'auto');
  return sortRuntimes(all, preferred)[0];
}

function runPsTask(
  name: string,
  exe: string,
  args: string[],
  folder?: vscode.WorkspaceFolder,
  opts?: { cwd?: string; clear?: boolean },
): void {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell commands in an untrusted workspace.'));
    return;
  }
  const exec = new vscode.ProcessExecution(exe, args, { cwd: opts?.cwd ?? folder?.uri.fsPath });
  const task = new vscode.Task({ type: 'openps', task: name }, folder ?? vscode.TaskScope.Global, name, 'OpenPS', exec);
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: Boolean(opts?.clear) };
  void Promise.resolve(vscode.tasks.executeTask(task)).catch(() => undefined);
}

function formatParamHint(params: readonly ParameterNode[]): string {
  if (params.length === 0) return '';
  const shown = params.slice(0, 6).map((p) => {
    const ty = p.type ? ` [${p.type.text}]` : '';
    const req = p.attributes.some((a) => /parameter/i.test(a.name) && a.args.some((ar) => ar.name?.toLowerCase() === 'mandatory' && !(ar.value?.kind === 'LiteralExpr' && ar.value.value === false)))
      ? '*'
      : '';
    return `-${p.name}${req}${ty}`;
  });
  return params.length > 6 ? `${shown.join(', ')}, ...` : shown.join(', ');
}

export function registerLaunchpad(workspace: Workspace, log: vscode.LogOutputChannel): vscode.Disposable[] {
  const changed = new vscode.EventEmitter<void>();
  let activeRuntime: PsRuntimeInfo | undefined;
  let detectedCount = 0;
  const terminalsByExe = new Map<string, vscode.Terminal>();
  let probeTicket = 0;
  let disposed = false;

  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'openps.selectRuntime';

  // Native VS Code Language Status Items (zero status-bar clutter, rich hover details)
  const runtimeStatusItem = vscode.languages.createLanguageStatusItem('openps.runtime', { language: 'powershell' });
  runtimeStatusItem.name = 'OpenPS Runtime';
  const targetStatusItem = vscode.languages.createLanguageStatusItem('openps.target', { language: 'powershell' });
  targetStatusItem.name = 'OpenPS Compatibility Target';
  const indexStatusItem = vscode.languages.createLanguageStatusItem('openps.index', { language: 'powershell' });
  indexStatusItem.name = 'OpenPS Workspace Index';

  /** Zero-I/O UI render from cached state (safe to call on any index update). */
  const renderStatus = (): void => {
    if (disposed) return;
    const activeEd = vscode.window.activeTextEditor;
    const scopeUri = activeEd?.document.languageId === 'powershell' ? activeEd.document.uri : activeFolder()?.uri;
    const targetVer = readStringSetting(vscode.workspace.getConfiguration('openps', scopeUri), 'powershell.targetVersion');
    const shortLabel = activeRuntime
      ? activeRuntime.version
        ? `PS ${activeRuntime.version} (${activeRuntime.isPreview ? 'Preview' : activeRuntime.edition}${activeRuntime.arch ? `, ${activeRuntime.arch}` : ''})`
        : activeRuntime.label
      : vscode.l10n.t('PowerShell not found');
    const counts = workspace.workspaceCounts();
    const indexed = workspace.indexing
      ? vscode.l10n.t('Indexing workspace...')
      : vscode.l10n.t('{0} files, {1} symbols', counts.files, counts.symbols);
    const stubNote = !workspace.indexing && counts.stubFiles > 0
      ? ` (${vscode.l10n.t('+{0} built-in stubs, {1} symbols', counts.stubFiles, counts.stubSymbols)})`
      : '';

    let effectiveVerLabel = targetVer ? `Target PS ${targetVer}` : vscode.l10n.t('Target PS Auto');
    let effectiveVerDetail = targetVer ? vscode.l10n.t('Compatibility check target') : vscode.l10n.t('Inferred from #Requires / .psd1');
    let compatWarning: string | undefined;
    if (activeEd?.document.languageId === 'powershell') {
      const open = workspace.doc(activeEd.document);
      const manifest = activeEd.document.uri.scheme === 'file' ? workspace.manifestFor(activeEd.document.uri) : undefined;
      const info = effectiveTargetVersionInfo(open.doc, targetVer, manifest, activeRuntime?.version);
      if (info) {
        effectiveVerLabel = `Target PS ${formatPsVersion(info.version)}`;
        effectiveVerDetail = vscode.l10n.t('From {0}', info.source);
      }
      if (activeRuntime) {
        const compat = checkRuntimeCompatibility(activeRuntime, open.info.requires, manifest);
        if (!compat.compatible) {
          compatWarning = compat.reason;
        }
      }
    }

    const icon = workspace.indexing
      ? '$(sync~spin)'
      : (!activeRuntime || compatWarning)
        ? '$(warning)'
        : '$(terminal-powershell)';
    const installedLine = detectedCount > 1
      ? `\n\n${vscode.l10n.t('{0} PowerShell versions detected on this machine.', detectedCount)}`
      : '';

    statusBar.text = `${icon} ${shortLabel}${targetVer ? ` [target ${targetVer}]` : ''}`;
    statusBar.tooltip = new vscode.MarkdownString(
      `**OpenPS**: ${activeRuntime?.label ?? shortLabel}\n\n`
      + (activeRuntime ? `\`${activeRuntime.executable}\`\n\n` : '')
      + (compatWarning ? `$(warning) ${compatWarning}\n\n` : '')
      + `${indexed}${stubNote}${installedLine}\n\n`
      + `_${vscode.l10n.t('Click to select PowerShell version')}_`,
    );
    statusBar.show();

    runtimeStatusItem.text = shortLabel;
    runtimeStatusItem.detail = compatWarning ?? activeRuntime?.executable ?? vscode.l10n.t('Not detected');
    runtimeStatusItem.severity = (!activeRuntime || compatWarning)
      ? vscode.LanguageStatusSeverity.Warning
      : vscode.LanguageStatusSeverity.Information;
    runtimeStatusItem.command = { title: vscode.l10n.t('Select Version'), command: 'openps.selectRuntime' };

    targetStatusItem.text = effectiveVerLabel;
    targetStatusItem.detail = effectiveVerDetail;
    targetStatusItem.command = { title: vscode.l10n.t('Change Target'), command: 'openps.selectTargetVersion' };

    indexStatusItem.text = indexed;
    indexStatusItem.detail = !workspace.indexing && counts.stubFiles > 0
      ? vscode.l10n.t('+{0} built-in stubs, {1} symbols', counts.stubFiles, counts.stubSymbols)
      : undefined;
    indexStatusItem.busy = workspace.indexing;
    indexStatusItem.command = { title: vscode.l10n.t('Reindex'), command: 'openps.reindex' };

    changed.fire();
  };

  /** Probes installed runtimes once and updates cached runtime state + UI (ticket-guarded against races). */
  const probeAndRefreshRuntime = async (forceRefresh = false): Promise<void> => {
    const ticket = ++probeTicket;
    try {
      const all = await discoverRuntimes(forceRefresh);
      const resolved = await resolvePowerShellExecutable(activeFolder()?.uri, false);
      if (disposed || ticket !== probeTicket) return;
      detectedCount = all.length;
      activeRuntime = resolved;
      workspace.setDetectedRuntimeVersion(activeRuntime?.version);
      void vscode.commands.executeCommand('setContext', 'openps.pwshFound', Boolean(activeRuntime));
      renderStatus();
    } catch {
      if (!disposed && ticket === probeTicket) renderStatus();
    }
  };

  void probeAndRefreshRuntime(false);

  const provider: vscode.TreeDataProvider<Row> = {
    onDidChangeTreeData: changed.event,
    getTreeItem(row) {
      if ('group' in row) {
        return new vscode.TreeItem(vscode.l10n.t(row.group.label), vscode.TreeItemCollapsibleState.Collapsed);
      }
      if ('status' in row) {
        const item = new vscode.TreeItem(row.status, vscode.TreeItemCollapsibleState.None);
        item.description = row.detail;
        item.tooltip = row.tooltip;
        item.iconPath = new vscode.ThemeIcon(row.icon, row.warn ? new vscode.ThemeColor('problemsWarningIcon.foreground') : undefined);
        if (row.action) {
          item.command = { command: row.action.command, title: vscode.l10n.t(row.action.label), arguments: row.action.args };
        }
        return item;
      }
      const item = new vscode.TreeItem(vscode.l10n.t(row.action.label), vscode.TreeItemCollapsibleState.None);
      item.tooltip = vscode.l10n.t(row.action.tip);
      item.iconPath = new vscode.ThemeIcon(row.action.icon);
      item.command = { command: row.action.command, title: vscode.l10n.t(row.action.label), arguments: row.action.args };
      return item;
    },
    getChildren(row) {
      if (!row) {
        const counts = workspace.workspaceCounts();
        const statusRows: Row[] = [
          {
            status: activeRuntime ? activeRuntime.label : vscode.l10n.t('PowerShell not found'),
            detail: detectedCount > 1 ? vscode.l10n.t('{0} installed', detectedCount) : (activeRuntime?.source ?? activeRuntime?.executable ?? ''),
            icon: activeRuntime ? 'check' : 'warning',
            warn: !activeRuntime,
            tooltip: activeRuntime
              ? `${activeRuntime.executable}${detectedCount > 1 ? ` (${vscode.l10n.t('{0} PowerShell versions detected on this machine.', detectedCount)})` : ''}`
              : vscode.l10n.t('Click to select PowerShell version'),
            action: GROUPS[1].actions[0],
          },
          {
            status: vscode.l10n.t('Index'),
            detail: workspace.indexing
              ? vscode.l10n.t('Indexing...')
              : vscode.l10n.t('{0} files, {1} symbols', counts.files, counts.symbols),
            tooltip: !workspace.indexing && counts.stubFiles > 0
              ? vscode.l10n.t('{0} workspace files, {1} symbols (+{2} built-in stubs, {3} symbols)', counts.files, counts.symbols, counts.stubFiles, counts.stubSymbols)
              : undefined,
            icon: 'database',
          },
        ];
        return [...statusRows, ...GROUPS.map((group) => ({ group }))];
      }
      if ('group' in row) {
        return row.group.actions
          .filter((a) => !a.trustedOnly || vscode.workspace.isTrusted)
          .map((action) => ({ action }));
      }
      return [];
    },
  };

  const tree = vscode.window.createTreeView('openps.launchpad', { treeDataProvider: provider });

  const selectRuntimeCmd = vscode.commands.registerCommand('openps.selectRuntime', async (preferredScope?: 'user' | 'workspace') => {
    const runtimes = await discoverRuntimes(true);
    detectedCount = runtimes.length;
    const scopeUriInit = activeFolder()?.uri;
    const initCfg = vscode.workspace.getConfiguration('openps', scopeUriInit);
    if (!readConfiguredExecutable(initCfg)) {
      const preferred = initCfg.get<'auto' | 'Core' | 'Desktop'>('powershell.edition', 'auto');
      const best = sortRuntimes(runtimes, preferred)[0];
      if (best && best.executable.toLowerCase() !== activeRuntime?.executable.toLowerCase()) {
        activeRuntime = best;
        workspace.setDetectedRuntimeVersion(activeRuntime.version);
        void vscode.commands.executeCommand('setContext', 'openps.pwshFound', true);
        renderStatus();
      }
    }
    const activeLower = activeRuntime?.executable.toLowerCase();
    type PickItem = vscode.QuickPickItem & { executable?: string; browse?: boolean; reset?: boolean };
    const picks: PickItem[] = runtimes.map((r) => {
      const tags: string[] = [];
      if (r.executable.toLowerCase() === activeLower) tags.push(vscode.l10n.t('Active'));
      if (r.source) tags.push(r.source);
      else if (tags.length === 0) tags.push(r.edition);
      return {
        label: `$(terminal-powershell) ${r.label}`,
        description: tags.join(' · '),
        detail: r.executable,
        executable: r.executable,
      };
    });
    picks.push({
      label: `$(sparkle) ${vscode.l10n.t('Auto-detect (Reset override)')}`,
      description: vscode.l10n.t('Clear custom executable override'),
      reset: true,
    });
    picks.push({
      label: `$(folder-opened) ${vscode.l10n.t('Browse for PowerShell executable...')}`,
      description: vscode.l10n.t('Select pwsh or powershell.exe manually'),
      browse: true,
    });

    const chosen = await vscode.window.showQuickPick(picks, {
      title: vscode.l10n.t('Select PowerShell Runtime ({0} found)', runtimes.length),
      placeHolder: vscode.l10n.t('Choose a PowerShell installation for this workspace'),
    });
    if (!chosen) return;

    const scopeUri = activeFolder()?.uri;
    const hasWorkspace = Boolean(vscode.workspace.workspaceFolders?.length);
    const wantWorkspace = preferredScope === 'user'
      ? false
      : hasWorkspace && vscode.workspace.isTrusted;
    const target = wantWorkspace
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    if (preferredScope !== 'user' && hasWorkspace && !vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Workspace is untrusted: saving PowerShell runtime selection to User settings instead.'),
      );
    }

    if (chosen.reset) {
      const cfg = vscode.workspace.getConfiguration('openps', scopeUri);
      await cfg.update('powershell.executable', undefined, target);
      if (hasWorkspace && vscode.workspace.isTrusted) {
        if (cfg.inspect('powershell.executable')?.workspaceFolderValue !== undefined) {
          await cfg.update('powershell.executable', undefined, vscode.ConfigurationTarget.WorkspaceFolder);
        }
        if (cfg.inspect('powershell.executable')?.workspaceValue !== undefined) {
          await cfg.update('powershell.executable', undefined, vscode.ConfigurationTarget.Workspace);
        }
      }
      if (cfg.inspect('powershell.executable')?.globalValue !== undefined) {
        await cfg.update('powershell.executable', undefined, vscode.ConfigurationTarget.Global);
      }
      invalidateRuntimeCache();
      await probeAndRefreshRuntime(true);
      return;
    }

    let exe = chosen.executable;
    if (chosen.browse) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        openLabel: vscode.l10n.t('Select PowerShell Executable'),
      });
      exe = picked?.[0]?.fsPath;
    }
    if (!exe) return;

    const cfg = vscode.workspace.getConfiguration('openps', scopeUri);
    await cfg.update('powershell.executable', exe, target);
    if (target === vscode.ConfigurationTarget.Workspace && cfg.inspect('powershell.executable')?.workspaceFolderValue !== undefined) {
      await cfg.update('powershell.executable', exe, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    log.info(`Selected PowerShell runtime: ${exe}`);
    invalidateRuntimeCache();
    await probeAndRefreshRuntime(true);
  });

  const selectTargetVerCmd = vscode.commands.registerCommand('openps.selectTargetVersion', async (preferredScope?: 'user' | 'workspace') => {
    const scopeUri = activeFolder()?.uri;
    const currentVal = readStringSetting(vscode.workspace.getConfiguration('openps', scopeUri), 'powershell.targetVersion');
    const rawOptions: Array<{ label: string; description: string; value: string }> = [
      { label: vscode.l10n.t('Auto'), description: vscode.l10n.t('Infer from #Requires, .psd1, or active runtime'), value: '' },
      { label: 'PowerShell 7.5', description: 'Core (latest)', value: '7.5' },
      { label: 'PowerShell 7.4', description: 'Core (LTS)', value: '7.4' },
      { label: 'PowerShell 7.3', description: 'Core (clean block)', value: '7.3' },
      { label: 'PowerShell 7.2', description: 'Core', value: '7.2' },
      { label: 'PowerShell 7.1', description: 'Core', value: '7.1' },
      { label: 'PowerShell 7.0', description: 'Core (ternary, ??, ??=, ?., &&, ||, -Parallel)', value: '7.0' },
      { label: 'Windows PowerShell 5.1', description: 'Desktop edition compatibility', value: '5.1' },
    ];
    const options: (vscode.QuickPickItem & { value: string })[] = rawOptions.map((o) => ({
      ...o,
      description: o.value === currentVal ? `${o.description} (${vscode.l10n.t('Active')})` : o.description,
    }));
    const picked = await vscode.window.showQuickPick(options, {
      title: vscode.l10n.t('Select Target PowerShell Compatibility Version'),
    });
    if (!picked) return;
    const hasWorkspace = Boolean(vscode.workspace.workspaceFolders?.length);
    const target = preferredScope === 'user'
      ? vscode.ConfigurationTarget.Global
      : hasWorkspace
        ? vscode.ConfigurationTarget.Workspace
        : vscode.ConfigurationTarget.Global;
    const cfg = vscode.workspace.getConfiguration('openps', scopeUri);
    await cfg.update('powershell.targetVersion', picked.value, target);
    if (target === vscode.ConfigurationTarget.Workspace && cfg.inspect('powershell.targetVersion')?.workspaceFolderValue !== undefined) {
      await cfg.update('powershell.targetVersion', picked.value, vscode.ConfigurationTarget.WorkspaceFolder);
    }
    renderStatus();
  });

  const MAX_REMEMBERED_ARGS = 100;
  const lastArgsByKey = new Map<string, string>();
  const rememberArgs = (key: string, val: string): void => {
    lastArgsByKey.delete(key);
    lastArgsByKey.set(key, val);
    if (lastArgsByKey.size > MAX_REMEMBERED_ARGS) {
      const oldest = lastArgsByKey.keys().next().value;
      if (oldest !== undefined) lastArgsByKey.delete(oldest);
    }
  };
  const pendingConsoleWaits = new Set<() => void>();

  const warnNoRuntime = async (): Promise<void> => {
    const selectBtn = vscode.l10n.t('Select PowerShell Version');
    const picked = await vscode.window.showErrorMessage(
      vscode.l10n.t('No PowerShell runtime found. Configure openps.powershell.executable.'),
      selectBtn,
    );
    if (picked === selectBtn) {
      await vscode.commands.executeCommand('openps.selectRuntime');
    }
  };

  const getOrCreateTerminal = async (
    scopeUri?: vscode.Uri,
    overrideRuntime?: PsRuntimeInfo,
  ): Promise<{ terminal: vscode.Terminal; isNew: boolean; runtime: PsRuntimeInfo } | undefined> => {
    if (disposed) return undefined;
    const rt = overrideRuntime ?? (await resolvePowerShellExecutable(scopeUri ?? activeFolder()?.uri));
    if (disposed) return undefined;
    if (!rt) {
      await warnNoRuntime();
      return undefined;
    }
    const key = rt.executable.toLowerCase();
    let term = terminalsByExe.get(key);
    let isNew = false;
    if (!term || term.exitStatus !== undefined) {
      const termTag = rt.version
        ? `PS ${rt.version}${rt.arch ? ` ${rt.arch}` : ''}`
        : rt.edition;
      term = vscode.window.createTerminal({
        name: `OpenPS (${termTag})`,
        shellPath: rt.executable,
        shellArgs: ['-NoLogo'],
        cwd: (scopeUri ? vscode.workspace.getWorkspaceFolder(scopeUri)?.uri.fsPath : undefined) ?? activeFolder()?.uri.fsPath,
      });
      terminalsByExe.set(key, term);
      isNew = true;
    }
    term.show(true);
    return { terminal: term, isNew, runtime: rt };
  };

  const sendToConsole = async (commandText: string, scopeUri?: vscode.Uri, overrideRuntime?: PsRuntimeInfo): Promise<void> => {
    if (disposed) return;
    const handle = await getOrCreateTerminal(scopeUri, overrideRuntime);
    if (!handle || disposed || handle.terminal.exitStatus !== undefined) return;
    if (!commandText.includes('\n') && handle.terminal.shellIntegration) {
      handle.terminal.shellIntegration.executeCommand(commandText);
      return;
    }
    if (handle.isNew) {
      // Wait up to 1.5s for shell integration to initialize on the fresh PowerShell terminal
      const integrated = await new Promise<boolean>((resolveWait) => {
        if (handle.terminal.shellIntegration) {
          resolveWait(true);
          return;
        }
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          shellSub.dispose();
          closeSub.dispose();
          pendingConsoleWaits.delete(cancel);
          resolveWait(ok);
        };
        const cancel = () => finish(false);
        const timer = setTimeout(() => finish(false), 1500);
        const shellSub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
          if (e.terminal === handle.terminal) finish(true);
        });
        const closeSub = vscode.window.onDidCloseTerminal((t) => {
          if (t === handle.terminal) finish(false);
        });
        pendingConsoleWaits.add(cancel);
      });
      if (disposed || handle.terminal.exitStatus !== undefined) return;
      if (integrated && !commandText.includes('\n') && handle.terminal.shellIntegration) {
        handle.terminal.shellIntegration.executeCommand(commandText);
        return;
      }
    }
    if (disposed || handle.terminal.exitStatus !== undefined) return;
    handle.terminal.sendText(commandText, true);
  };

  const executeScript = async (uri: vscode.Uri, rawArgs?: string, overrideRuntime?: PsRuntimeInfo): Promise<void> => {
    if (/\.ps[dm]1$/i.test(uri.fsPath)) {
      await vscode.commands.executeCommand('openps.importModule', uri);
      return;
    }
    // Save unsaved changes so execution always runs the latest buffer
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (openDoc?.isDirty) {
      await openDoc.save();
    }

    let targetRt = overrideRuntime ?? (await resolvePowerShellExecutable(uri));
    if (!targetRt) {
      await warnNoRuntime();
      return;
    }

    // Check #Requires / .psd1 compatibility when using the default runtime and offer 1-click compatible run
    if (!overrideRuntime) {
      const parsed = openDoc ? workspace.doc(openDoc) : await workspace.getDocByUri(uri.toString());
      const manifest = workspace.manifestFor(uri);
      if (parsed) {
        const compat = checkRuntimeCompatibility(targetRt, parsed.info.requires, manifest);
        if (!compat.compatible) {
          const all = await discoverRuntimes();
          const best = findBestMatchingRuntime(all, parsed.info.requires, manifest);
          if (best && best.executable.toLowerCase() !== targetRt.executable.toLowerCase()) {
            const runOnceBtn = vscode.l10n.t('Run with {0}', best.label);
            const switchBtn = vscode.l10n.t('Switch Workspace & Run');
            const anywayBtn = vscode.l10n.t('Run Anyway');
            const choice = await vscode.window.showWarningMessage(
              compat.reason ?? vscode.l10n.t('Active PowerShell runtime does not match script requirements.'),
              runOnceBtn,
              switchBtn,
              anywayBtn,
            );
            if (!choice) return;
            if (choice === runOnceBtn) {
              targetRt = best;
            } else if (choice === switchBtn) {
              targetRt = best;
              const cfg = vscode.workspace.getConfiguration('openps', uri);
              const target = vscode.workspace.workspaceFolders?.length
                ? vscode.ConfigurationTarget.Workspace
                : vscode.ConfigurationTarget.Global;
              await cfg.update('powershell.executable', best.executable, target);
              if (target === vscode.ConfigurationTarget.Workspace && cfg.inspect('powershell.executable')?.workspaceFolderValue !== undefined) {
                await cfg.update('powershell.executable', best.executable, vscode.ConfigurationTarget.WorkspaceFolder);
              }
              invalidateRuntimeCache();
              await probeAndRefreshRuntime(true);
            }
          }
        }
      }
    }

    const cfg = vscode.workspace.getConfiguration('openps', uri);
    const mode = cfg.get<'console' | 'task'>('run.mode', 'console');
    const wdMode = cfg.get<'workspace' | 'file'>('run.workingDirectory', 'workspace');
    const clear = cfg.get<boolean>('run.clearBeforeRun', false);
    const scriptDir = dirname(uri.fsPath);

    if (mode === 'task') {
      const argv = rawArgs?.trim() ? splitPsArgs(rawArgs) : [];
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      runPsTask(
        `Run ${basename(uri.fsPath)}`,
        targetRt.executable,
        ['-NoProfile', '-File', uri.fsPath, ...argv],
        folder,
        { cwd: wdMode === 'file' ? scriptDir : folder?.uri.fsPath, clear },
      );
      return;
    }

    const cmd = formatRunCommand({
      scriptPath: uri.fsPath,
      args: rawArgs,
      cwd: wdMode === 'file' ? scriptDir : undefined,
      clear,
    });
    await sendToConsole(cmd, uri, targetRt);
  };

  const runFileWithRuntimeCmd = vscode.commands.registerCommand('openps.runFileWithRuntime', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell script (.ps1) to run it with a chosen version.'));
      return;
    }
    const runtimes = await discoverRuntimes(true);
    detectedCount = runtimes.length;
    if (runtimes.length === 0) {
      await warnNoRuntime();
      return;
    }
    const activeLower = activeRuntime?.executable.toLowerCase();
    const picked = await vscode.window.showQuickPick(
      runtimes.map((r) => {
        const tags: string[] = [];
        if (r.executable.toLowerCase() === activeLower) tags.push(vscode.l10n.t('Active'));
        if (r.source) tags.push(r.source);
        return {
          label: `$(terminal-powershell) ${r.label}`,
          description: tags.join(' · '),
          detail: r.executable,
          runtime: r,
        };
      }),
      {
        title: vscode.l10n.t('Run {0} with PowerShell Version', basename(uri.fsPath)),
        placeHolder: vscode.l10n.t('Choose which installed PowerShell runtime to execute this script with'),
      },
    );
    if (!picked) return;
    await executeScript(uri, undefined, picked.runtime);
  });

  const runFileCmd = vscode.commands.registerCommand('openps.runFile', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      // Allow running unsaved untitled PowerShell scratch buffers directly in the console
      const activeDoc = resource instanceof vscode.Uri && resource.scheme === 'untitled'
        ? vscode.workspace.textDocuments.find((d) => d.uri.toString() === resource.toString())
        : !resource
          ? vscode.window.activeTextEditor?.document
          : undefined;
      if (activeDoc && activeDoc.languageId === 'powershell' && activeDoc.uri.scheme === 'untitled') {
        const text = activeDoc.getText().replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd();
        if (!text.trim()) return;
        const clear = vscode.workspace.getConfiguration('openps').get<boolean>('run.clearBeforeRun', false);
        if (clear) await sendToConsole('Clear-Host');
        await sendToConsole(text);
        return;
      }
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell file to run it.'));
      return;
    }
    await executeScript(uri);
  });

  const runFileWithArgsCmd = vscode.commands.registerCommand('openps.runFileWithArgs', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell script (.ps1) to run it with arguments.'));
      return;
    }
    if (/\.ps[dm]1$/i.test(uri.fsPath)) {
      await vscode.commands.executeCommand('openps.importModule', uri);
      return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const open = workspace.doc(doc);
    const paramHint = formatParamHint(open.doc.root.paramBlock?.params ?? []);
    const key = uri.toString();
    const args = await vscode.window.showInputBox({
      title: vscode.l10n.t('Run {0} with Arguments', basename(uri.fsPath)),
      prompt: paramHint
        ? vscode.l10n.t('Parameters: {0}', paramHint)
        : vscode.l10n.t('Enter arguments to pass to {0}', basename(uri.fsPath)),
      placeHolder: paramHint || "-Name 'value' -Verbose",
      value: lastArgsByKey.get(key) ?? '',
    });
    if (args === undefined) return;
    rememberArgs(key, args);
    await executeScript(uri, args);
  });

  const runFunctionCmd = vscode.commands.registerCommand('openps.runFunctionAtCursor', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell functions in an untrusted workspace.'));
      return;
    }
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell script or module to run a function.'));
      return;
    }
    const open = workspace.doc(ed.document);
    const off = workspace.offsetOf(open, ed.selection.active);
    const path = pathAt(open.doc.root, off);
    let targetFn = [...path].reverse().find((n): n is FunctionDecl => n.kind === 'FunctionDecl' && Boolean(n.name));
    if (!targetFn) {
      const fns: FunctionDecl[] = [];
      walk(open.doc.root, (n) => {
        if (n.kind === 'FunctionDecl' && n.name) fns.push(n);
      });
      if (fns.length === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No PowerShell functions found in this file.'));
        return;
      }
      if (fns.length === 1) {
        targetFn = fns[0];
      } else {
        const picked = await vscode.window.showQuickPick(
          fns.map((fn) => ({
            label: fn.name,
            description: formatParamHint(fn.body.paramBlock?.params ?? fn.headerParams),
            fn,
          })),
          { title: vscode.l10n.t('Select Function to Run in Console') },
        );
        if (!picked) return;
        targetFn = picked.fn;
      }
    }

    const fnParams = targetFn.body.paramBlock?.params ?? targetFn.headerParams;
    const key = `${ed.document.uri.toString()}#${targetFn.name.toLowerCase()}`;
    let callArgs = '';
    if (fnParams.length > 0) {
      const hint = formatParamHint(fnParams);
      const input = await vscode.window.showInputBox({
        title: vscode.l10n.t('Run {0}', targetFn.name),
        prompt: vscode.l10n.t('Parameters: {0} (leave empty to use defaults)', hint),
        placeHolder: hint,
        value: lastArgsByKey.get(key) ?? '',
      });
      if (input === undefined) return;
      rememberArgs(key, input);
      callArgs = input.trim();
    }

    const invokePart = callArgs ? `${targetFn.name} ${callArgs}` : targetFn.name;
    const clear = vscode.workspace.getConfiguration('openps', ed.document.uri).get<boolean>('run.clearBeforeRun', false);
    const clearPrefix = clear ? 'Clear-Host; ' : '';

    if (ed.document.uri.scheme === 'file') {
      if (ed.document.isDirty) await ed.document.save();
      const esc = escapePsSingle(ed.document.uri.fsPath);
      const loadPart = /\.psm1$/i.test(ed.document.uri.fsPath)
        ? `Import-Module '${esc}' -Force`
        : `. '${esc}'`;
      await sendToConsole(`${clearPrefix}${loadPart}; ${invokePart}`, ed.document.uri);
      return;
    }

    // Untitled buffer: define the function inline and invoke it
    const fnText = open.doc.text.slice(targetFn.start, targetFn.end).replace(/\r\n/g, '\n').trim();
    if (clear) await sendToConsole('Clear-Host');
    await sendToConsole(`${fnText}\n${invokePart}`);
  });

  const startConsoleCmd = vscode.commands.registerCommand('openps.startConsole', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot open a PowerShell console in an untrusted workspace.'));
      return;
    }
    await getOrCreateTerminal();
  });

  const restartConsoleCmd = vscode.commands.registerCommand('openps.restartConsole', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot open a PowerShell console in an untrusted workspace.'));
      return;
    }
    const rt = await resolvePowerShellExecutable(activeFolder()?.uri);
    if (rt) {
      const key = rt.executable.toLowerCase();
      const existing = terminalsByExe.get(key);
      if (existing) {
        try { existing.dispose(); } catch { /* ignore */ }
        terminalsByExe.delete(key);
      }
    }
    await getOrCreateTerminal(undefined, rt);
  });

  const SMART_F8_STMT_KINDS = new Set<AstNode['kind']>([
    'PipelineStmt', 'PipelineChainStmt', 'AssignStmt', 'ExprStmt',
    'IfStmt', 'SwitchStmt', 'ForStmt', 'ForEachStmt', 'WhileStmt', 'DoStmt', 'TryStmt',
    'FunctionDecl', 'ClassDecl', 'EnumDecl', 'UsingStmt', 'DataStmt', 'TrapStmt',
  ]);
  const SMART_F8_CONTAINER_KINDS = new Set<AstNode['kind']>([
    'IfStmt', 'SwitchStmt', 'ForStmt', 'ForEachStmt', 'WhileStmt', 'DoStmt', 'TryStmt',
    'FunctionDecl', 'ClassDecl', 'EnumDecl',
  ]);

  const runSelectionCmd = vscode.commands.registerCommand('openps.runSelection', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PowerShell code in an untrusted workspace.'));
      return;
    }
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') return;
    let text: string;
    let advanceAfterLine: number | undefined;
    if (!ed.selection.isEmpty) {
      text = ed.document.getText(ed.selection);
    } else {
      const curLineObj = ed.document.lineAt(ed.selection.active.line);
      const curLine = curLineObj.text;
      const trimmedLine = curLine.trim();
      const open = workspace.doc(ed.document);
      const lineFirstOff = workspace.offsetOf(open, new vscode.Position(curLineObj.lineNumber, curLineObj.firstNonWhitespaceCharacterIndex));
      const lineTrimEndOff = workspace.offsetOf(open, new vscode.Position(curLineObj.lineNumber, curLine.trimEnd().length));
      const enclosingComment = open.doc.comments.find((c) => lineFirstOff >= c.start && lineTrimEndOff <= c.end);
      // Do not grab an enclosing block when cursor sits on a blank or comment-only line (including inside <# ... #>)
      if (!trimmedLine || trimmedLine.startsWith('#') || enclosingComment) {
        const stepFromLine = enclosingComment ? workspace.rangeOf(open, enclosingComment).end.line : curLineObj.lineNumber;
        const nextLine = nextExecutableLine(ed.document.getText().split(/\r?\n/), stepFromLine);
        if (nextLine !== undefined) {
          const targetCol = ed.document.lineAt(nextLine).firstNonWhitespaceCharacterIndex;
          const nextPos = new vscode.Position(nextLine, targetCol);
          ed.selection = new vscode.Selection(nextPos, nextPos);
          ed.revealRange(new vscode.Range(nextPos, nextPos));
        }
        return;
      }
      // Smart F8: jump past leading indent before resolving enclosing statement
      const effectiveCol = Math.max(ed.selection.active.character, curLineObj.firstNonWhitespaceCharacterIndex);
      const off = workspace.offsetOf(open, new vscode.Position(curLineObj.lineNumber, effectiveCol));
      const path = pathAt(open.doc.root, off);
      let smartStmt: AstNode | undefined;
      for (let i = path.length - 1; i >= 0; i--) {
        if (SMART_F8_STMT_KINDS.has(path[i].kind)) {
          smartStmt = path[i];
          break;
        }
      }
      if (smartStmt) {
        const stmtRange = workspace.rangeOf(open, smartStmt);
        const isContainerBody = SMART_F8_CONTAINER_KINDS.has(smartStmt.kind) && stmtRange.start.line !== curLineObj.lineNumber;
        if (!isContainerBody && stmtRange.end.line > stmtRange.start.line) {
          text = open.doc.text.slice(smartStmt.start, smartStmt.end);
          advanceAfterLine = stmtRange.end.line;
        } else {
          text = curLine;
          advanceAfterLine = curLineObj.lineNumber;
        }
      } else {
        text = curLine;
        advanceAfterLine = curLineObj.lineNumber;
      }
    }
    if (!text.trim()) return;
    // Normalize CRLF -> LF and strip surrounding blank lines so PowerShell executes cleanly
    const normalized = text.replace(/\r\n/g, '\n').replace(/^\n+/, '').trimEnd();
    await sendToConsole(normalized, ed.document.uri);
    // Advance cursor to the next executable line for smooth interactive F8 stepping
    if (advanceAfterLine !== undefined && ed === vscode.window.activeTextEditor) {
      const nextLine = nextExecutableLine(ed.document.getText().split(/\r?\n/), advanceAfterLine);
      if (nextLine !== undefined && nextLine < ed.document.lineCount) {
        const targetCol = ed.document.lineAt(nextLine).firstNonWhitespaceCharacterIndex;
        const nextPos = new vscode.Position(nextLine, targetCol);
        ed.selection = new vscode.Selection(nextPos, nextPos);
        ed.revealRange(new vscode.Range(nextPos, nextPos));
      }
    }
  });

  const dotSourceCmd = vscode.commands.registerCommand('openps.dotSourceFile', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot dot-source scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell script (.ps1) to dot-source it.'));
      return;
    }
    const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (openDoc?.isDirty) {
      await openDoc.save();
    }
    const clear = vscode.workspace.getConfiguration('openps', uri).get<boolean>('run.clearBeforeRun', false);
    const wdMode = vscode.workspace.getConfiguration('openps', uri).get<'workspace' | 'file'>('run.workingDirectory', 'workspace');
    await sendToConsole(
      formatRunCommand({ scriptPath: uri.fsPath, dotSource: true, clear, cwd: wdMode === 'file' ? dirname(uri.fsPath) : undefined }),
      uri,
    );
  });

  const importModuleCmd = vscode.commands.registerCommand(
    'openps.importModule',
    async (resource?: vscode.Uri | { manifestUri?: string; path?: string; dir?: string }) => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot import PowerShell modules in an untrusted workspace.'));
        return;
      }
      let uri: vscode.Uri | undefined;
      if (resource instanceof vscode.Uri) {
        uri = resource;
      } else if (resource && typeof resource === 'object') {
        if (resource.manifestUri) uri = vscode.Uri.parse(resource.manifestUri);
        else if (resource.path) uri = vscode.Uri.file(resource.path);
        else if (resource.dir) uri = vscode.Uri.file(resource.dir);
      }
      if (!uri) {
        const active = psFileOf();
        if (active && /\.ps[dm]1$/i.test(active.fsPath)) {
          uri = active;
        } else {
          const nearest = active ? workspace.manifestFor(active) : undefined;
          if (nearest) {
            uri = vscode.Uri.parse(nearest.uri);
          } else {
            const firstManifest = [...workspace.index.manifests.keys()][0];
            if (firstManifest) uri = vscode.Uri.parse(firstManifest);
          }
        }
      }
      if (!uri || uri.scheme !== 'file' || isUncPath(uri.fsPath)) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell module (.psm1 or .psd1) to import it.'));
        return;
      }
      let modDir = dirname(uri.fsPath);
      try {
        if ((await stat(uri.fsPath)).isDirectory()) modDir = uri.fsPath;
      } catch { /* use dirname */ }
      for (const td of vscode.workspace.textDocuments) {
        if (!td.isDirty || td.languageId !== 'powershell' || td.uri.scheme !== 'file') continue;
        if (td.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase() || isUnderDir(td.uri.fsPath, modDir)) {
          await td.save();
        }
      }
      const clear = vscode.workspace.getConfiguration('openps', uri).get<boolean>('run.clearBeforeRun', false);
      const escaped = escapePsSingle(uri.fsPath);
      await sendToConsole(`${clear ? 'Clear-Host; ' : ''}Import-Module '${escaped}' -Force`, uri);
    },
  );

  const goToTestCmd = vscode.commands.registerCommand('openps.goToTest', async () => {
    const uri = psFileOf();
    if (!uri) return;
    const { isTest, candidates } = counterpartTestBaseName(basename(uri.fsPath));
    // When invoked from a .psd1 manifest, also consider its RootModule's counterpart test file
    if (!isTest && /\.psd1$/i.test(uri.fsPath)) {
      const openDoc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      const manifest = openDoc ? parseManifestDoc(workspace.doc(openDoc).doc, basename(uri.fsPath)) : workspace.index.manifests.get(uri.toString());
      if (manifest?.rootModule) {
        const rootCands = counterpartTestBaseName(basename(manifest.rootModule)).candidates;
        for (const rc of rootCands) {
          if (!candidates.includes(rc)) candidates.push(rc);
        }
      }
    }
    const curDir = dirname(uri.fsPath);
    for (const cand of candidates) {
      const sibling = join(curDir, cand);
      if (await access(sibling).then(() => true, () => false)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(sibling));
        await vscode.window.showTextDocument(doc);
        return;
      }
      const safeGlobName = cand.replace(/[*?[\]{}]/g, '?');
      const rawFound = await vscode.workspace.findFiles(
        `**/${safeGlobName}`,
        workspace.findFilesExcludeGlob(uri) ?? '**/node_modules/**',
        20,
      );
      const candLower = cand.toLowerCase();
      const found = rawFound.filter((f) => basename(f.fsPath).toLowerCase() === candLower);
      if (found.length > 0) {
        const best = found.find((f) => dirname(f.fsPath).toLowerCase() === curDir.toLowerCase()) ?? found[0];
        const doc = await vscode.workspace.openTextDocument(best);
        await vscode.window.showTextDocument(doc);
        return;
      }
    }
    if (!isTest) {
      const testPath = join(curDir, candidates[0]);
      const create = await vscode.window.showInformationMessage(
        vscode.l10n.t('No Pester test file found for {0}. Create {1}?', basename(uri.fsPath), candidates[0]),
        vscode.l10n.t('Create Test File'),
      );
      if (create) {
        await writeFile(testPath, starterPesterSource(basename(uri.fsPath)), 'utf8');
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(testPath));
        await vscode.window.showTextDocument(doc);
      }
    }
  });

  const confirmOverwrite = async (filePath: string): Promise<boolean> => {
    if (!(await access(filePath).then(() => true, () => false))) return true;
    const overwrite = vscode.l10n.t('Overwrite');
    const ans = await vscode.window.showWarningMessage(
      vscode.l10n.t('{0} already exists. Overwrite it?', basename(filePath)),
      { modal: true },
      overwrite,
    );
    return ans === overwrite;
  };

  const newFileCmd = vscode.commands.registerCommand('openps.newScriptOrModule', async (target?: vscode.Uri | { path?: string; dir?: string }) => {
    const kind = await vscode.window.showQuickPick(
      [
        { label: 'Script (.ps1)', value: 'script' },
        { label: 'Advanced Function (.ps1)', value: 'function' },
        { label: 'PowerShell Class (.ps1)', value: 'class' },
        { label: 'Module (.psm1 + .psd1)', value: 'module' },
        { label: 'Pester Test (.Tests.ps1)', value: 'test' },
      ],
      { title: vscode.l10n.t('New PowerShell File or Module') },
    );
    if (!kind) return;
    const isClass = kind.value === 'class';
    const name = await vscode.window.showInputBox({
      prompt: isClass
        ? vscode.l10n.t('Enter a PowerShell class name (letters, digits, underscore)')
        : vscode.l10n.t('Enter a name (for example Get-Report or MyModule)'),
      validateInput: (v) => {
        const clean = v.trim();
        if (isClass) {
          return /^[A-Za-z_][A-Za-z0-9_]*$/.test(clean) ? undefined : vscode.l10n.t('Class names cannot contain hyphens');
        }
        return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(clean) ? undefined : vscode.l10n.t('Enter a valid PowerShell name');
      },
    });
    if (!name) return;

    let baseDir = target instanceof vscode.Uri
      ? target.fsPath
      : (target?.path ?? target?.dir ?? activeFolder()?.uri.fsPath);
    if (!baseDir) {
      const activePs = psFileOf();
      if (activePs) baseDir = dirname(activePs.fsPath);
    }
    if (baseDir) {
      try {
        if ((await stat(baseDir)).isFile()) baseDir = dirname(baseDir);
      } catch { /* keep as-is */ }
    }
    if (!baseDir) return;

    const clean = name.trim();
    const defaultPsVer = activeRuntime?.edition === 'Desktop' ? '5.1' : '7.0';
    if (kind.value === 'module') {
      const psm1 = join(baseDir, `${clean}.psm1`);
      const psd1 = join(baseDir, `${clean}.psd1`);
      if (!(await confirmOverwrite(psm1)) || !(await confirmOverwrite(psd1))) return;
      const guid = randomUUID();
      const fnNoun = clean.replace(/[^A-Za-z0-9_]/g, '') || 'Module';
      await writeFile(psm1, `<#\n.SYNOPSIS\n    ${clean} module.\n#>\nfunction Get-${fnNoun}Info {\n    [CmdletBinding()]\n    param()\n    [PSCustomObject]@{ Name = '${clean}'; Version = '0.1.0' }\n}\n\nExport-ModuleMember -Function 'Get-${fnNoun}Info'\n`, 'utf8');
      await writeFile(psd1, `@{\n    RootModule        = '${clean}.psm1'\n    ModuleVersion     = '0.1.0'\n    GUID              = '${guid}'\n    Author            = ''\n    Description       = '${clean} PowerShell module'\n    PowerShellVersion = '${defaultPsVer}'\n    FunctionsToExport = @('Get-${fnNoun}Info')\n    CmdletsToExport   = @()\n    VariablesToExport = @()\n    AliasesToExport   = @()\n}\n`, 'utf8');
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(psm1));
      await vscode.window.showTextDocument(doc);
      return;
    }

    const fileName = kind.value === 'test' ? `${clean}.Tests.ps1` : `${clean}.ps1`;
    const filePath = join(baseDir, fileName);
    if (!(await confirmOverwrite(filePath))) return;

    let content = '';
    if (kind.value === 'script') {
      content = `#Requires -Version ${defaultPsVer}\n[CmdletBinding()]\nparam()\n\nWrite-Verbose 'Starting ${clean}'\n`;
    } else if (kind.value === 'function') {
      content = `<#\n.SYNOPSIS\n    ${clean}.\n.PARAMETER Name\n    Target name.\n.EXAMPLE\n    ${clean} -Name 'Example'\n#>\nfunction ${clean} {\n    [CmdletBinding()]\n    param(\n        [Parameter(Mandatory)]\n        [string]$Name\n    )\n\n    process {\n        $Name\n    }\n}\n`;
    } else if (kind.value === 'class') {
      content = `class ${clean} {\n    [string]$Name\n\n    ${clean}([string]$name) {\n        $this.Name = $name\n    }\n}\n`;
    } else {
      content = starterPesterSource(`${clean}.ps1`);
    }
    await writeFile(filePath, content, 'utf8');
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc);
  });

  const openManifestCmd = vscode.commands.registerCommand('openps.openManifest', async (arg?: { manifestUri?: string }) => {
    const activeUri = psFileOf();
    const uriStr = arg?.manifestUri
      ?? (activeUri ? workspace.manifestFor(activeUri)?.uri : undefined)
      ?? [...workspace.index.manifests.keys()][0];
    if (!uriStr) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uriStr));
    await vscode.window.showTextDocument(doc);
  });

  let lastFolderUri = activeFolder()?.uri.toString();

  return [
    tree,
    changed,
    statusBar,
    runtimeStatusItem,
    targetStatusItem,
    indexStatusItem,
    selectRuntimeCmd,
    selectTargetVerCmd,
    runFileCmd,
    runFileWithArgsCmd,
    runFileWithRuntimeCmd,
    runFunctionCmd,
    startConsoleCmd,
    restartConsoleCmd,
    runSelectionCmd,
    dotSourceCmd,
    importModuleCmd,
    goToTestCmd,
    newFileCmd,
    openManifestCmd,
    workspace.onDidChangeIndex(() => renderStatus()),
    workspace.onDidChangeDoc((uri) => {
      if (uri === vscode.window.activeTextEditor?.document.uri.toString()) renderStatus();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      const nextFolderUri = activeFolder()?.uri.toString();
      if (nextFolderUri !== lastFolderUri) {
        lastFolderUri = nextFolderUri;
        void probeAndRefreshRuntime(false);
      } else {
        renderStatus();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('openps.powershell.executable') || e.affectsConfiguration('openps.powershell.edition')) {
        invalidateRuntimeCache();
        void probeAndRefreshRuntime(true);
      } else if (e.affectsConfiguration('openps.powershell.targetVersion')) {
        renderStatus();
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      invalidateRuntimeCache();
      void probeAndRefreshRuntime(true);
    }),
    vscode.window.onDidCloseTerminal((t) => {
      for (const [k, term] of terminalsByExe) {
        if (term === t) {
          terminalsByExe.delete(k);
          break;
        }
      }
    }),
    new vscode.Disposable(() => {
      disposed = true;
      probeTicket++;
      invalidateRuntimeCache();
      for (const cancel of [...pendingConsoleWaits]) cancel();
      pendingConsoleWaits.clear();
      for (const p of activeProbeProcs) killProcessTree(p);
      activeProbeProcs.clear();
      terminalsByExe.clear();
      lastArgsByKey.clear();
    }),
  ];
}
