/**
 * Optional external PSScriptAnalyzer (`Invoke-ScriptAnalyzer` / `Invoke-Formatter`)
 * integration, strictly gated on `vscode.workspace.isTrusted` and parse-clean safety checks.
 * Enforces UTF-8 console encoding, guards stdin EPIPE, clears stale diagnostics, and honors
 * `openps.scriptAnalyzer.command`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { parse } from './core/parser';
import { escapePsSingle } from './core/runtime';
import { parseScriptAnalyzerJson, rewriteEdits, type ExternalCorrection } from './core/tools';
import { activeFolder, attachExitGrace, isUncPath, killProcessTree, psFileOf, readStringSetting, resolvePowerShellExecutable } from './launchpad';
import { isUnderDir, type Workspace } from './workspace';

const MAX_PSSA_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_CORRECTIONS_FILES = 500;
const MAX_CONCURRENT_PSSA = 2;

// Uses raw standard streams directly instead of `[Console]::InputEncoding`/`[Console]::In`
// so UTF-8 works reliably in consoleless GUI host processes on Windows PowerShell 5.1 and 7+.
const UTF8_PREAMBLE = `$ProgressPreference = 'SilentlyContinue'; $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; `;

export interface ToolsController {
  disposables: vscode.Disposable[];
  formatWithScriptAnalyzer(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.TextEdit[] | undefined>;
  getCorrections(uri: vscode.Uri, range: vscode.Range): ExternalCorrection[];
}

async function pathExistsAsync(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function findPssaSettingsFile(startPath?: string, folder?: vscode.WorkspaceFolder): Promise<string | undefined> {
  const rootPath = folder?.uri.fsPath && !isUncPath(folder.uri.fsPath) ? resolve(folder.uri.fsPath) : undefined;
  if (startPath && !isUncPath(startPath)) {
    let dir = resolve(startPath);
    const maxDepth = rootPath ? 16 : 1;
    for (let depth = 0; depth < maxDepth; depth++) {
      for (const rel of ['PSScriptAnalyzerSettings.psd1', '.vscode/PSScriptAnalyzerSettings.psd1']) {
        const full = join(dir, rel);
        if (await pathExistsAsync(full)) return full;
      }
      if (!rootPath || dir.toLowerCase() === rootPath.toLowerCase()) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      if (!isUnderDir(parent, rootPath)) break;
      dir = parent;
    }
  }
  if (rootPath) {
    for (const rel of ['PSScriptAnalyzerSettings.psd1', '.vscode/PSScriptAnalyzerSettings.psd1']) {
      const full = join(rootPath, rel);
      if (await pathExistsAsync(full)) return full;
    }
  }
  return undefined;
}

export function registerTools(log: vscode.LogOutputChannel, workspace?: Workspace): ToolsController {
  const collection = vscode.languages.createDiagnosticCollection('openps-pssa');
  const correctionsByFile = new Map<string, ExternalCorrection[]>();
  const fileLastSeq = new Map<string, number>();
  const dirLastSeq = new Map<string, number>();
  const deletedAtSeq = new Map<string, number>();
  let seqCounter = 0;
  const running = new Set<string>();
  const pendingReruns = new Map<string, { targetPath: string; folder?: vscode.WorkspaceFolder; interactive: boolean }>();
  const activeProcs = new Set<ChildProcess>();
  const activeTimers = new Set<NodeJS.Timeout>();
  let pssaActive = 0;
  const pssaQueue: Array<() => void> = [];
  let disposed = false;

  const newestSeqFor = (normFile: string): number => {
    let newest = fileLastSeq.get(normFile) ?? 0;
    for (const [dPath, dSeq] of dirLastSeq) {
      if (dSeq > newest && isUnderDir(normFile, dPath)) newest = dSeq;
    }
    return newest;
  };

  const markDeleted = (normPath: string) => {
    const seq = ++seqCounter;
    if (deletedAtSeq.has(normPath)) deletedAtSeq.delete(normPath);
    else if (deletedAtSeq.size >= 500) {
      const oldest = deletedAtSeq.keys().next().value;
      if (oldest !== undefined) deletedAtSeq.delete(oldest);
    }
    deletedAtSeq.set(normPath, seq);
    for (const k of [...fileLastSeq.keys()]) {
      if (isUnderDir(k, normPath)) fileLastSeq.delete(k);
    }
    for (const k of [...dirLastSeq.keys()]) {
      if (isUnderDir(k, normPath)) dirLastSeq.delete(k);
    }
  };

  const wasDeletedAfter = (normFile: string, sinceSeq: number): boolean => {
    for (const [delPath, delSeq] of deletedAtSeq) {
      if (delSeq > sinceSeq && isUnderDir(normFile, delPath)) return true;
    }
    return false;
  };

  const withPssaSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (disposed) return fn();
    if (pssaActive >= MAX_CONCURRENT_PSSA) {
      await new Promise<void>((res) => pssaQueue.push(res));
      if (disposed) return fn();
    } else {
      pssaActive++;
    }
    try {
      return await fn();
    } finally {
      if (disposed) {
        pssaActive = Math.max(0, pssaActive - 1);
      } else {
        const next = pssaQueue.shift();
        if (next) next();
        else pssaActive--;
      }
    }
  };

  const setCorrections = (normFile: string, items: ExternalCorrection[]) => {
    if (correctionsByFile.has(normFile)) {
      correctionsByFile.delete(normFile);
    } else if (correctionsByFile.size >= MAX_CORRECTIONS_FILES) {
      const oldest = correctionsByFile.keys().next().value;
      if (oldest !== undefined) correctionsByFile.delete(oldest);
    }
    correctionsByFile.set(normFile, items);
  };

  const invalidateFileDiagnostics = (targetPath: string) => {
    const normTarget = resolve(targetPath).toLowerCase();
    const seq = ++seqCounter;
    if (fileLastSeq.size >= 2000 && !fileLastSeq.has(normTarget)) {
      const oldest = fileLastSeq.keys().next().value;
      if (oldest !== undefined) fileLastSeq.delete(oldest);
    }
    fileLastSeq.set(normTarget, seq);
    correctionsByFile.delete(normTarget);
    const toDelete: vscode.Uri[] = [];
    collection.forEach((uri) => {
      if (uri.scheme === 'file' && resolve(uri.fsPath).toLowerCase() === normTarget) {
        toDelete.push(uri);
      }
    });
    for (const u of toDelete) collection.delete(u);
  };

  const clearUnderPath = (targetPath: string, maxSeq?: number) => {
    const normTarget = resolve(targetPath);
    const toDelete: vscode.Uri[] = [];
    collection.forEach((uri) => {
      if (uri.scheme !== 'file') return;
      if (isUnderDir(uri.fsPath, normTarget)) {
        const normKey = resolve(uri.fsPath).toLowerCase();
        if (maxSeq !== undefined && newestSeqFor(normKey) > maxSeq) return;
        toDelete.push(uri);
      }
    });
    for (const u of toDelete) collection.delete(u);
    for (const k of [...correctionsByFile.keys()]) {
      if (isUnderDir(k, normTarget)) {
        if (maxSeq !== undefined && newestSeqFor(k) > maxSeq) continue;
        correctionsByFile.delete(k);
      }
    }
    if (maxSeq === undefined) {
      markDeleted(normTarget.toLowerCase());
    }
  };

  const getCorrections = (uri: vscode.Uri, range: vscode.Range): ExternalCorrection[] => {
    if (uri.scheme !== 'file') return [];
    const list = correctionsByFile.get(resolve(uri.fsPath).toLowerCase());
    if (!list || list.length === 0) return [];
    return list.filter((c) => {
      const cRange = new vscode.Range(c.startLine, c.startColumn, c.endLine, c.endColumn);
      return cRange.intersection(range) !== undefined;
    });
  };

  const runScriptAnalyzer = async (targetPath: string, folder?: vscode.WorkspaceFolder, interactive = false): Promise<void> => {
    if (disposed || !vscode.workspace.isTrusted) return;
    const runKey = resolve(targetPath).toLowerCase();
    if (running.has(runKey)) {
      pendingReruns.set(runKey, {
        targetPath,
        folder,
        interactive: interactive || Boolean(pendingReruns.get(runKey)?.interactive),
      });
      return;
    }
    running.add(runKey);
    try {
      const rt = await resolvePowerShellExecutable(folder?.uri);
      if (disposed) return;
      if (!rt) {
        if (interactive) {
          void vscode.window.showErrorMessage(vscode.l10n.t('No PowerShell runtime found. Configure openps.powershell.executable.'));
        }
        return;
      }

      const customCmd = readStringSetting(vscode.workspace.getConfiguration('openps', folder?.uri), 'scriptAnalyzer.command');
      const invokeCmd = customCmd || 'Invoke-ScriptAnalyzer';
      const isFileTarget = /\.(?:ps1|psm1|psd1)$/i.test(targetPath);
      const settingsFile = await findPssaSettingsFile(isFileTarget ? dirname(targetPath) : targetPath, folder);
      if (disposed) return;
      const settingsArg = settingsFile ? ` -Settings '${escapePsSingle(settingsFile)}'` : '';

      const escaped = escapePsSingle(targetPath);
      const safePathExpr = `([System.Management.Automation.WildcardPattern]::Escape('${escaped}'))`;
      const writeJson = `$__w = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding); $__w.Write([string]$__json); $__w.Flush()`;
      const invokeStmt = customCmd
        ? `& '${escapePsSingle(invokeCmd)}' -Path ${safePathExpr} -Recurse${settingsArg}`
        : `if (-not (Get-Command Invoke-ScriptAnalyzer -ErrorAction SilentlyContinue)) { exit 42 }; Invoke-ScriptAnalyzer -Path ${safePathExpr} -Recurse${settingsArg}`;
      const psCmd = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; $__res = @(${invokeStmt}); $__json = if ($__res.Count -eq 0) { '[]' } else { ($__res | ConvertTo-Json -Depth 5 -Compress) }; ${writeJson} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
      const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');

      let runStartSeq = 0;
      const openDocVersions = new Map<string, number>();

      const result = await withPssaSlot(() => new Promise<{ stdout: string; code: number | null; timedOut: boolean; overflowed: boolean }>((resolveOut) => {
        if (disposed) {
          resolveOut({ stdout: '', code: -1, timedOut: false, overflowed: false });
          return;
        }
        // Snapshot sequence and open document versions right before spawning PSSA
        runStartSeq = ++seqCounter;
        for (const d of vscode.workspace.textDocuments) {
          if (d.uri.scheme === 'file') openDocVersions.set(resolve(d.uri.fsPath).toLowerCase(), d.version);
        }
        const decoder = new StringDecoder('utf8');
        let out = '';
        let outBytes = 0;
        let timedOut = false;
        let overflowed = false;
        let settled = false;
        let proc: ChildProcess;
        try {
          proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
            cwd: folder?.uri.fsPath ?? (isFileTarget ? dirname(targetPath) : targetPath),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
            windowsHide: true,
          });
        } catch {
          resolveOut({ stdout: '', code: -1, timedOut: false, overflowed: false });
          return;
        }
        activeProcs.add(proc);
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          timedOut = true;
          killProcessTree(proc);
        }, 30_000);
        timer.unref();
        activeTimers.add(timer);
        let clearGrace: (() => void) | undefined;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          activeTimers.delete(timer);
          clearGrace?.();
          activeProcs.delete(proc);
          proc.stdout?.removeAllListeners('data');
          if (!overflowed) out += decoder.end();
          resolveOut({ stdout: overflowed ? '' : out, code, timedOut, overflowed });
        };
        clearGrace = attachExitGrace(proc, (code) => finish(code));
        proc.stdout?.on('data', (d: Buffer) => {
          outBytes += d.length;
          if (outBytes > MAX_PSSA_STDOUT_BYTES) {
            if (!overflowed) {
              overflowed = true;
              out = '';
              killProcessTree(proc);
            }
            return;
          }
          out += decoder.write(d);
        });
        proc.stderr?.resume();
        proc.on('close', (code) => finish(code));
        proc.on('error', () => finish(-1));
      }));

      if (disposed) return;

      if (result.code === 42) {
        if (interactive) {
          void vscode.window.showWarningMessage(
            vscode.l10n.t('PSScriptAnalyzer is not installed. Install it with: Install-Module PSScriptAnalyzer -Scope CurrentUser'),
          );
        }
        return;
      }

      // Never wipe existing diagnostics when the external process crashed, overflowed, or timed out
      if (result.timedOut || result.overflowed || result.code !== 0) {
        if (interactive) {
          void vscode.window.showWarningMessage(vscode.l10n.t('PSScriptAnalyzer did not complete cleanly.'));
        }
        return;
      }

      clearUnderPath(targetPath, runStartSeq);

      const baseDir = folder?.uri.fsPath ?? (isFileTarget ? dirname(targetPath) : targetPath);
      const items = parseScriptAnalyzerJson(result.stdout, targetPath);
      const curDocsByPath = new Map<string, vscode.TextDocument>();
      for (const td of vscode.workspace.textDocuments) {
        if (td.uri.scheme === 'file') curDocsByPath.set(resolve(td.uri.fsPath).toLowerCase(), td);
      }
      const byFile = new Map<string, { uri: vscode.Uri; diags: vscode.Diagnostic[] }>();
      const pendingCorrections = new Map<string, ExternalCorrection[]>();
      for (const item of items) {
        const rawFile = item.file || targetPath;
        const fileKey = isAbsolute(rawFile) ? rawFile : resolve(baseDir, rawFile);
        const normFile = resolve(fileKey).toLowerCase();
        // Do not resurrect files deleted mid-run or overwrite newer per-file save results with an older workspace run
        if (wasDeletedAfter(normFile, runStartSeq) || newestSeqFor(normFile) > runStartSeq) {
          continue;
        }
        const sev = item.severity === 'error'
          ? vscode.DiagnosticSeverity.Error
          : item.severity === 'warning'
            ? vscode.DiagnosticSeverity.Warning
            : vscode.DiagnosticSeverity.Information;
        const d = new vscode.Diagnostic(
          new vscode.Range(item.line, item.column, item.endLine, item.endColumn),
          item.message,
          sev,
        );
        d.source = 'PSScriptAnalyzer';
        if (/^PS[A-Za-z0-9]+$/.test(item.code)) {
          d.code = {
            value: item.code,
            target: vscode.Uri.parse(`https://learn.microsoft.com/powershell/utility-modules/psscriptanalyzer/rules/${item.code.replace(/^PS/, '')}`),
          };
        } else {
          d.code = item.code;
        }
        const bucket = byFile.get(normFile);
        if (bucket) bucket.diags.push(d);
        else byFile.set(normFile, { uri: curDocsByPath.get(normFile)?.uri ?? vscode.Uri.file(fileKey), diags: [d] });

        if (item.corrections && item.corrections.length > 0) {
          const curDoc = curDocsByPath.get(normFile);
          const snapVer = openDocVersions.get(normFile);
          // Reject stale corrections if the file is open and was opened or edited mid-run
          if (!curDoc || (snapVer !== undefined && curDoc.version === snapVer)) {
            const cList = pendingCorrections.get(normFile);
            if (cList) cList.push(...item.corrections);
            else pendingCorrections.set(normFile, [...item.corrections]);
          }
        }
      }

      const normTarget = resolve(targetPath).toLowerCase();
      if (isFileTarget) {
        if (!wasDeletedAfter(normTarget, runStartSeq) && (fileLastSeq.get(normTarget) ?? 0) <= runStartSeq) {
          fileLastSeq.set(normTarget, runStartSeq);
        }
      } else if (!wasDeletedAfter(normTarget, runStartSeq) && (dirLastSeq.get(normTarget) ?? 0) <= runStartSeq) {
        if (dirLastSeq.size >= 200 && !dirLastSeq.has(normTarget)) {
          const oldest = dirLastSeq.keys().next().value;
          if (oldest !== undefined) dirLastSeq.delete(oldest);
        }
        dirLastSeq.set(normTarget, runStartSeq);
      }
      for (const [normFile, cList] of pendingCorrections) {
        setCorrections(normFile, cList);
      }

      for (const [normFile, bucket] of byFile) {
        if (fileLastSeq.size >= 2000 && !fileLastSeq.has(normFile)) {
          const oldest = fileLastSeq.keys().next().value;
          if (oldest !== undefined) fileLastSeq.delete(oldest);
        }
        fileLastSeq.set(normFile, runStartSeq);
        collection.set(bucket.uri, bucket.diags);
      }

      if (interactive) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('PSScriptAnalyzer complete: {0} finding(s).', items.length),
        );
      }
    } catch (err) {
      if (!disposed) log.warn(`PSScriptAnalyzer failed: ${String(err)}`);
    } finally {
      running.delete(runKey);
      const next = disposed ? undefined : pendingReruns.get(runKey);
      if (next) {
        pendingReruns.delete(runKey);
        void runScriptAnalyzer(next.targetPath, next.folder, next.interactive);
      }
    }
  };

  const formatWithScriptAnalyzer = async (
    document: vscode.TextDocument,
    token?: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[] | undefined> => {
    if (disposed || !vscode.workspace.isTrusted || token?.isCancellationRequested) return undefined;
    const rt = await resolvePowerShellExecutable(document.uri);
    if (disposed || !rt || token?.isCancellationRequested) return undefined;

    const startVersion = document.version;
    const original = document.getText();
    const maxFormatBytes = Math.max(Buffer.byteLength(original, 'utf8') * 4, 8 * 1024 * 1024);
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const startDir = document.uri.scheme === 'file' ? dirname(document.uri.fsPath) : folder?.uri.fsPath;
    const settingsFile = await findPssaSettingsFile(startDir, folder);
    if (disposed || token?.isCancellationRequested) return undefined;
    if (document.version !== startVersion) return [];
    const settingsArg = settingsFile ? ` -Settings '${escapePsSingle(settingsFile)}'` : '';
    const psCmd = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; $__sr = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $OutputEncoding); $raw = $__sr.ReadToEnd(); if (-not (Get-Command Invoke-Formatter -ErrorAction SilentlyContinue)) { exit 42 }; $fmt = Invoke-Formatter -ScriptDefinition $raw${settingsArg}; if ($null -eq $fmt) { exit 1 }; $__sw = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding); $__sw.Write([string]$fmt); $__sw.Flush() } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');

    const formatted = await withPssaSlot(() => new Promise<string | undefined>((resolveOut) => {
      if (disposed || token?.isCancellationRequested || document.version !== startVersion) {
        resolveOut(undefined);
        return;
      }
      const decoder = new StringDecoder('utf8');
      let out = '';
      let outBytes = 0;
      let overflowed = false;
      let settled = false;
      let proc: ChildProcess;
      try {
        proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
          cwd: folder?.uri.fsPath ?? startDir,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch {
        resolveOut(undefined);
        return;
      }
      activeProcs.add(proc);
      const cancelSub = token?.onCancellationRequested(() => killProcessTree(proc));
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        killProcessTree(proc);
      }, 15_000);
      timer.unref();
      activeTimers.add(timer);
      let clearGrace: (() => void) | undefined;
      const finish = (val: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeTimers.delete(timer);
        clearGrace?.();
        cancelSub?.dispose();
        activeProcs.delete(proc);
        proc.stdout?.removeAllListeners('data');
        resolveOut(val);
      };
      clearGrace = attachExitGrace(proc, (code) => {
        if (!overflowed) out += decoder.end();
        finish(!disposed && !overflowed && !token?.isCancellationRequested && code === 0 ? out : undefined);
      });
      proc.stdin?.on('error', () => { /* guard EPIPE if child exits early */ });
      proc.stdout?.on('data', (d: Buffer) => {
        outBytes += d.length;
        if (outBytes > maxFormatBytes) {
          if (!overflowed) {
            overflowed = true;
            out = '';
            killProcessTree(proc);
          }
          return;
        }
        out += decoder.write(d);
      });
      proc.stderr?.resume();
      proc.on('close', (code) => {
        if (!overflowed) out += decoder.end();
        finish(!disposed && !overflowed && !token?.isCancellationRequested && code === 0 ? out : undefined);
      });
      proc.on('error', () => finish(undefined));
      proc.stdin?.end(original, 'utf8');
    }));

    if (disposed || token?.isCancellationRequested) return undefined;
    // Never apply edits computed against an older document version or fall back to built-in formatter
    if (document.version !== startVersion) return [];
    if (formatted === undefined) return undefined;
    if (!formatted.trim() && original.trim()) return undefined;
    if (formatted === original) return [];
    if (parse(formatted, document.uri.toString()).errors.length > 0) return undefined;

    return rewriteEdits(original, formatted).map((e) =>
      vscode.TextEdit.replace(new vscode.Range(document.positionAt(e.start), document.positionAt(e.end)), e.newText),
    );
  };

  const onEdit = vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.contentChanges.length > 0 && e.document.uri.scheme === 'file') {
      // Clear stale disk-based PSScriptAnalyzer findings while the buffer has unsaved edits (e.g. Copilot Edits)
      invalidateFileDiagnostics(e.document.uri.fsPath);
    }
  });

  const onClose = vscode.workspace.onDidCloseTextDocument((d) => {
    if (d.uri.scheme === 'file') {
      correctionsByFile.delete(resolve(d.uri.fsPath).toLowerCase());
      if (!vscode.workspace.getWorkspaceFolder(d.uri)) {
        invalidateFileDiagnostics(d.uri.fsPath);
      }
    }
  });

  const onWorkspaceDocChange = workspace?.onDidChangeDoc((uriStr) => {
    try {
      const u = vscode.Uri.parse(uriStr);
      if (u.scheme !== 'file') return;
      if (!workspace.index.files.has(uriStr)) {
        clearUnderPath(u.fsPath);
        return;
      }
      // External disk change on a non-open file (e.g. Copilot Agent / terminal write): drop stale PSSA findings
      // and re-run if scriptAnalyzer.run is onSave.
      const isOpen = vscode.workspace.textDocuments.some(
        (d) => d.uri.scheme === 'file' && resolve(d.uri.fsPath).toLowerCase() === resolve(u.fsPath).toLowerCase(),
      );
      if (!isOpen) {
        invalidateFileDiagnostics(u.fsPath);
        if (
          /\.(?:ps1|psm1|psd1)$/i.test(u.fsPath)
          && vscode.workspace.getConfiguration('openps', u).get<string>('scriptAnalyzer.run', 'never') === 'onSave'
        ) {
          void runScriptAnalyzer(u.fsPath, vscode.workspace.getWorkspaceFolder(u), false);
        }
      }
    } catch { /* ignore */ }
  });

  const onDelete = vscode.workspace.onDidDeleteFiles((e) => {
    for (const u of e.files) {
      if (u.scheme === 'file') clearUnderPath(u.fsPath);
    }
  });

  const onRename = vscode.workspace.onDidRenameFiles((e) => {
    for (const f of e.files) {
      if (f.oldUri.scheme === 'file') clearUnderPath(f.oldUri.fsPath);
    }
  });

  const onFolders = vscode.workspace.onDidChangeWorkspaceFolders((e) => {
    for (const removed of e.removed) {
      if (removed.uri.scheme === 'file') clearUnderPath(removed.uri.fsPath);
    }
  });

  const onSave = vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.languageId !== 'powershell' || doc.uri.scheme !== 'file') return;
    if (vscode.workspace.getConfiguration('openps', doc.uri).get<string>('scriptAnalyzer.run', 'never') !== 'onSave') return;
    void runScriptAnalyzer(doc.uri.fsPath, vscode.workspace.getWorkspaceFolder(doc.uri), false);
  });

  const analyseCmd = vscode.commands.registerCommand('openps.analyseWorkspace', async () => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot run PSScriptAnalyzer in an untrusted workspace.'));
      return;
    }
    const rawFolders = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
      ? vscode.workspace.workspaceFolders
      : (activeFolder() ? [activeFolder()!] : []);
    const folders = rawFolders.filter((f) => f.uri.scheme === 'file' && !isUncPath(f.uri.fsPath));
    if (folders.length === 0) {
      const file = psFileOf();
      if (!file) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Open a PowerShell file or workspace folder to analyse.'));
        return;
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Running PSScriptAnalyzer...') },
        () => runScriptAnalyzer(file.fsPath, undefined, true),
      );
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Running PSScriptAnalyzer...') },
      async () => {
        for (const folder of folders) {
          await runScriptAnalyzer(folder.uri.fsPath, folder, true);
        }
      },
    );
  });

  const killActive = new vscode.Disposable(() => {
    disposed = true;
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    const waiters = pssaQueue.splice(0);
    for (const wake of waiters) wake();
    pendingReruns.clear();
    correctionsByFile.clear();
    fileLastSeq.clear();
    dirLastSeq.clear();
    deletedAtSeq.clear();
    for (const proc of activeProcs) killProcessTree(proc);
    activeProcs.clear();
  });

  return {
    formatWithScriptAnalyzer,
    getCorrections,
    disposables: [
      collection,
      onEdit,
      onClose,
      ...(onWorkspaceDocChange ? [onWorkspaceDocChange] : []),
      onDelete,
      onRename,
      onFolders,
      onSave,
      analyseCmd,
      killActive,
    ],
  };
}
