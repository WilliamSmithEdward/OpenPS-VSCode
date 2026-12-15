/**
 * Optional external PSScriptAnalyzer (`Invoke-ScriptAnalyzer` / `Invoke-Formatter`)
 * integration, strictly gated on `vscode.workspace.isTrusted` and parse-clean safety checks.
 * Enforces UTF-8 console encoding, guards stdin EPIPE, clears stale diagnostics, and honors
 * `openps.scriptAnalyzer.command`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { parse } from './core/parser';
import { escapePsSingle } from './core/runtime';
import { parseScriptAnalyzerJson, rewriteEdits, type ExternalCorrection } from './core/tools';
import { activeFolder, attachExitGrace, killProcessTree, psFileOf, resolvePowerShellExecutable } from './launchpad';
import { isUnderDir } from './workspace';

const MAX_PSSA_STDOUT_BYTES = 16 * 1024 * 1024;

// Uses raw standard streams directly instead of `[Console]::InputEncoding`/`[Console]::In`
// so UTF-8 works reliably in consoleless GUI host processes on Windows PowerShell 5.1 and 7+.
const UTF8_PREAMBLE = `$ProgressPreference = 'SilentlyContinue'; $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; `;

export interface ToolsController {
  disposables: vscode.Disposable[];
  formatWithScriptAnalyzer(document: vscode.TextDocument, token?: vscode.CancellationToken): Promise<vscode.TextEdit[] | undefined>;
  getCorrections(uri: vscode.Uri, range: vscode.Range): ExternalCorrection[];
}

function findPssaSettingsFile(startPath?: string, folder?: vscode.WorkspaceFolder): string | undefined {
  const rootPath = folder?.uri.fsPath ? resolve(folder.uri.fsPath) : undefined;
  if (startPath) {
    let dir = resolve(startPath);
    for (let depth = 0; depth < 16; depth++) {
      for (const rel of ['PSScriptAnalyzerSettings.psd1', '.vscode/PSScriptAnalyzerSettings.psd1']) {
        const full = join(dir, rel);
        if (existsSync(full)) return full;
      }
      if (rootPath && dir.toLowerCase() === rootPath.toLowerCase()) break;
      const parent = dirname(dir);
      if (parent === dir) break;
      if (rootPath && !isUnderDir(parent, rootPath)) break;
      dir = parent;
    }
  }
  if (rootPath) {
    for (const rel of ['PSScriptAnalyzerSettings.psd1', '.vscode/PSScriptAnalyzerSettings.psd1']) {
      const full = join(rootPath, rel);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

export function registerTools(log: vscode.LogOutputChannel): ToolsController {
  const collection = vscode.languages.createDiagnosticCollection('openps-pssa');
  const correctionsByFile = new Map<string, ExternalCorrection[]>();
  const running = new Set<string>();
  const pendingReruns = new Map<string, { folder?: vscode.WorkspaceFolder; interactive: boolean }>();
  const activeProcs = new Set<ChildProcess>();
  let disposed = false;

  const clearUnderPath = (targetPath: string) => {
    const normTarget = resolve(targetPath);
    const toDelete: vscode.Uri[] = [];
    collection.forEach((uri) => {
      if (uri.scheme !== 'file') return;
      if (isUnderDir(uri.fsPath, normTarget)) {
        toDelete.push(uri);
        correctionsByFile.delete(resolve(uri.fsPath).toLowerCase());
      }
    });
    for (const u of toDelete) collection.delete(u);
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
    if (running.has(targetPath)) {
      pendingReruns.set(targetPath, { folder, interactive: interactive || Boolean(pendingReruns.get(targetPath)?.interactive) });
      return;
    }
    const rt = await resolvePowerShellExecutable(folder?.uri);
    if (disposed) return;
    if (!rt) {
      if (interactive) {
        void vscode.window.showErrorMessage(vscode.l10n.t('No PowerShell runtime found. Configure openps.powershell.executable.'));
      }
      return;
    }

    const customCmd = vscode.workspace.getConfiguration('openps', folder?.uri).get<string>('scriptAnalyzer.command', '').trim();
    const invokeCmd = customCmd || 'Invoke-ScriptAnalyzer';
    const isFileTarget = /\.(?:ps1|psm1|psd1)$/i.test(targetPath);
    const settingsFile = findPssaSettingsFile(isFileTarget ? dirname(targetPath) : targetPath, folder);
    const settingsArg = settingsFile ? ` -Settings '${escapePsSingle(settingsFile)}'` : '';

    // Snapshot open document versions so stale corrections are not stored if the user edits mid-run
    const openDocVersions = new Map<string, number>();
    for (const d of vscode.workspace.textDocuments) {
      if (d.uri.scheme === 'file') openDocVersions.set(resolve(d.uri.fsPath).toLowerCase(), d.version);
    }

    running.add(targetPath);
    try {
      const escaped = escapePsSingle(targetPath);
      const safePathExpr = `([System.Management.Automation.WildcardPattern]::Escape('${escaped}'))`;
      const writeJson = `$__w = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding); $__w.Write([string]$__json); $__w.Flush()`;
      const invokeStmt = customCmd
        ? `& '${escapePsSingle(invokeCmd)}' -Path ${safePathExpr} -Recurse${settingsArg}`
        : `if (-not (Get-Command Invoke-ScriptAnalyzer -ErrorAction SilentlyContinue)) { exit 42 }; Invoke-ScriptAnalyzer -Path ${safePathExpr} -Recurse${settingsArg}`;
      const psCmd = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; $__res = @(${invokeStmt}); $__json = if ($__res.Count -eq 0) { '[]' } else { ($__res | ConvertTo-Json -Depth 5 -Compress) }; ${writeJson} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
      const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');

      const result = await new Promise<{ stdout: string; code: number | null; timedOut: boolean; overflowed: boolean }>((resolveOut) => {
        if (disposed) {
          resolveOut({ stdout: '', code: -1, timedOut: false, overflowed: false });
          return;
        }
        const decoder = new StringDecoder('utf8');
        let out = '';
        let outBytes = 0;
        let timedOut = false;
        let overflowed = false;
        let settled = false;
        const proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
          cwd: folder?.uri.fsPath ?? (isFileTarget ? dirname(targetPath) : targetPath),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
        activeProcs.add(proc);
        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(proc);
        }, 30_000);
        let clearGrace: (() => void) | undefined;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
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
      });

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

      clearUnderPath(targetPath);

      const baseDir = folder?.uri.fsPath ?? (isFileTarget ? dirname(targetPath) : targetPath);
      const items = parseScriptAnalyzerJson(result.stdout, targetPath);
      const byFile = new Map<string, vscode.Diagnostic[]>();
      for (const item of items) {
        const rawFile = item.file || targetPath;
        const fileKey = isAbsolute(rawFile) ? rawFile : resolve(baseDir, rawFile);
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
        const list = byFile.get(fileKey);
        if (list) list.push(d);
        else byFile.set(fileKey, [d]);

        if (item.corrections && item.corrections.length > 0) {
          const normFile = resolve(fileKey).toLowerCase();
          const curDoc = vscode.workspace.textDocuments.find((td) => td.uri.scheme === 'file' && resolve(td.uri.fsPath).toLowerCase() === normFile);
          const snapVer = openDocVersions.get(normFile);
          if (!curDoc || snapVer === undefined || curDoc.version === snapVer) {
            const cList = correctionsByFile.get(normFile);
            if (cList) cList.push(...item.corrections);
            else correctionsByFile.set(normFile, [...item.corrections]);
          }
        }
      }

      for (const [file, diags] of byFile) {
        collection.set(vscode.Uri.file(file), diags);
      }

      if (interactive) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('PSScriptAnalyzer complete: {0} finding(s).', items.length),
        );
      }
    } catch (err) {
      log.warn(`PSScriptAnalyzer failed: ${String(err)}`);
    } finally {
      running.delete(targetPath);
      const next = disposed ? undefined : pendingReruns.get(targetPath);
      if (next) {
        pendingReruns.delete(targetPath);
        void runScriptAnalyzer(targetPath, next.folder, next.interactive);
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

    const original = document.getText();
    const maxFormatBytes = Math.max(Buffer.byteLength(original, 'utf8') * 4, 8 * 1024 * 1024);
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const startDir = document.uri.scheme === 'file' ? dirname(document.uri.fsPath) : folder?.uri.fsPath;
    const settingsFile = findPssaSettingsFile(startDir, folder);
    const settingsArg = settingsFile ? ` -Settings '${escapePsSingle(settingsFile)}'` : '';
    const psCmd = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; $__sr = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $OutputEncoding); $raw = $__sr.ReadToEnd(); if (-not (Get-Command Invoke-Formatter -ErrorAction SilentlyContinue)) { exit 42 }; $fmt = Invoke-Formatter -ScriptDefinition $raw${settingsArg}; if ($null -eq $fmt) { exit 1 }; $__sw = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding); $__sw.Write([string]$fmt); $__sw.Flush() } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    const encoded = Buffer.from(psCmd, 'utf16le').toString('base64');

    const formatted = await new Promise<string | undefined>((resolveOut) => {
      if (disposed || token?.isCancellationRequested) {
        resolveOut(undefined);
        return;
      }
      const decoder = new StringDecoder('utf8');
      let out = '';
      let outBytes = 0;
      let overflowed = false;
      let settled = false;
      const proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
        cwd: folder?.uri.fsPath ?? startDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      activeProcs.add(proc);
      const cancelSub = token?.onCancellationRequested(() => killProcessTree(proc));
      const timer = setTimeout(() => killProcessTree(proc), 15_000);
      let clearGrace: (() => void) | undefined;
      const finish = (val: string | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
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
    });

    if (disposed || formatted === undefined || token?.isCancellationRequested) return undefined;
    if (!formatted.trim() && original.trim()) return undefined;
    if (formatted === original) return [];
    if (parse(formatted, document.uri.toString()).errors.length > 0) return undefined;

    return rewriteEdits(original, formatted).map((e) =>
      vscode.TextEdit.replace(new vscode.Range(document.positionAt(e.start), document.positionAt(e.end)), e.newText),
    );
  };

  const onEdit = vscode.workspace.onDidChangeTextDocument((e) => {
    if (e.contentChanges.length > 0 && e.document.uri.scheme === 'file') {
      correctionsByFile.delete(resolve(e.document.uri.fsPath).toLowerCase());
    }
  });

  const onClose = vscode.workspace.onDidCloseTextDocument((d) => {
    if (d.uri.scheme === 'file') {
      correctionsByFile.delete(resolve(d.uri.fsPath).toLowerCase());
    }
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
    const folders = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0
      ? vscode.workspace.workspaceFolders
      : (activeFolder() ? [activeFolder()!] : []);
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
    pendingReruns.clear();
    correctionsByFile.clear();
    for (const proc of activeProcs) killProcessTree(proc);
    activeProcs.clear();
  });

  return {
    formatWithScriptAnalyzer,
    getCorrections,
    disposables: [collection, onEdit, onClose, onDelete, onRename, onFolders, onSave, analyseCmd, killActive],
  };
}
