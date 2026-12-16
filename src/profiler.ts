/**
 * PowerShell Profile view (`openps.profile`), built-in zero-dependency script profiler,
 * and inline hot-line editor decorations.
 * Supports OpenPS JSON and Speedscope JSON (`sampled` and `evented`) profiles.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import { walk } from './core/ast';
import { parse } from './core/parser';
import { buildProfileBootstrap, formatDurationUs, parseProfileJson, type ProfileCaller, type ProfileData, type ProfileFunction } from './core/profile';
import { decodeTextBuffer, stripClixml } from './core/runtime';
import {
  activeFolder,
  attachExitGrace,
  killProcessTree,
  psFileOf,
  readBoundedFileBuffer,
  readBoundedFileText,
  removeTempDirAsync,
  removeTempDirSync,
  resolvePowerShellExecutable,
} from './launchpad';

const MAX_PROFILE_BYTES = 32 * 1024 * 1024;
const MAX_DECORATIONS_PER_EDITOR = 500;
const MAX_CALLERS_SHOWN = 200;

const EXECUTABLE_STMT_KINDS = new Set([
  'ExprStmt', 'PipelineStmt', 'PipelineChainStmt', 'AssignStmt',
  'ReturnStmt', 'ThrowStmt', 'FlowStmt',
  'IfStmt', 'SwitchStmt', 'ForStmt', 'ForEachStmt', 'WhileStmt', 'DoStmt', 'TryStmt',
]);

function collectExecutableLines(text: string, uriStr: string, cap = 400): number[] {
  const doc = parse(text, uriStr);
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  const lineOf = (off: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= off) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi) + 1; // 1-based for Set-PSBreakpoint
  };
  const set = new Set<number>();
  walk(doc.root, (n) => {
    if (EXECUTABLE_STMT_KINDS.has(n.kind)) {
      set.add(lineOf(n.start));
    }
  });
  const sorted = [...set].sort((a, b) => a - b);
  if (sorted.length <= cap) return sorted;
  // Evenly sample across the full script (always keeping first and last executable lines)
  const sampled: number[] = [];
  for (let i = 0; i < cap; i++) {
    const idx = Math.round((i * (sorted.length - 1)) / (cap - 1));
    sampled.push(sorted[idx]);
  }
  return [...new Set(sampled)];
}

type ProfileRow =
  | { kind: 'fn'; fn: ProfileFunction }
  | { kind: 'caller'; caller: ProfileCaller };

export interface ProfilerController {
  disposables: vscode.Disposable[];
  shown: Map<string, string[]>;
  loadProfileText(text: string): boolean;
}

function normFsPath(p: string): string {
  return resolve(p).toLowerCase();
}

export function registerProfiler(): ProfilerController {
  const emitter = new vscode.EventEmitter<ProfileRow | undefined>();
  const shown = new Map<string, string[]>();
  const activeProcs = new Set<ChildProcess>();
  const activeTempDirs = new Set<string>();
  let current: ProfileData | undefined;
  let byFullPath = new Map<string, ProfileFunction[]>();
  let byBaseName = new Map<string, ProfileFunction[]>();
  let order: 'inclusive' | 'self' = 'inclusive';
  let profileTicket = 0;
  let disposed = false;

  const indexProfilePaths = (data: ProfileData | undefined) => {
    byFullPath = new Map();
    byBaseName = new Map();
    if (!data) return;
    for (const fn of data.functions) {
      if (!fn.file) continue;
      const full = normFsPath(fn.file);
      const fl = byFullPath.get(full);
      if (fl) fl.push(fn);
      else byFullPath.set(full, [fn]);
      const base = basename(fn.file).toLowerCase();
      const bl = byBaseName.get(base);
      if (bl) bl.push(fn);
      else byBaseName.set(base, [fn]);
    }
  };

  const hotDec = vscode.window.createTextEditorDecorationType({
    after: {
      margin: '0 0 0 18px',
      color: new vscode.ThemeColor('charts.orange'),
      fontWeight: 'bold',
    },
  });
  const coolDec = vscode.window.createTextEditorDecorationType({
    after: {
      margin: '0 0 0 18px',
      color: new vscode.ThemeColor('editorCodeLens.foreground'),
    },
  });

  const updateDecorations = () => {
    if (disposed) return;
    shown.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      if (!current || editor.document.languageId !== 'powershell') {
        editor.setDecorations(hotDec, []);
        editor.setDecorations(coolDec, []);
        continue;
      }
      const editorFull = editor.document.uri.scheme === 'file' ? normFsPath(editor.document.uri.fsPath) : '';
      const base = basename(editor.document.uri.fsPath).toLowerCase();

      // Prefer exact full-path matches when profile records absolute paths; fallback to basename (O(1) pre-indexed lookup)
      const matchedFns = (editorFull !== '' ? byFullPath.get(editorFull) : undefined) ?? byBaseName.get(base) ?? [];

      const hot: vscode.DecorationOptions[] = [];
      const cool: vscode.DecorationOptions[] = [];
      const summary: string[] = [];
      const seenLines = new Set<number>();

      // Keep highest-cost entry per line and cap per editor so giant profiles never stall renderer layout
      const sortedFns = matchedFns.length > 1
        ? [...matchedFns].sort((a, b) => (order === 'self' ? b.selfUs - a.selfUs : b.inclusiveUs - a.inclusiveUs))
        : matchedFns;
      for (const fn of sortedFns) {
        if (seenLines.size >= MAX_DECORATIONS_PER_EDITOR) break;
        const line = Math.max(0, Math.min(fn.line > 0 ? fn.line - 1 : 0, editor.document.lineCount - 1));
        if (seenLines.has(line)) continue;
        seenLines.add(line);
        const endPos = editor.document.lineAt(line).range.end;
        const us = order === 'self' ? fn.selfUs : fn.inclusiveUs;
        const share = current.totalUs > 0 ? (us / current.totalUs) * 100 : 0;
        const label = `${formatDurationUs(us)} (${share.toFixed(1)}%), ${fn.calls}x`;
        summary.push(`${line + 1}: ${label}`);
        const opt: vscode.DecorationOptions = {
          range: new vscode.Range(endPos, endPos),
          renderOptions: { after: { contentText: label } },
        };
        if (share >= 10) hot.push(opt);
        else cool.push(opt);
      }
      shown.set(editor.document.uri.toString(), summary);
      editor.setDecorations(hotDec, hot);
      editor.setDecorations(coolDec, cool);
    }
  };

  const setContext = () => {
    void vscode.commands.executeCommand('setContext', 'openps.profileOpen', Boolean(current));
    void vscode.commands.executeCommand('setContext', 'openps.profileOrder', order);
  };

  const applyProfile = (parsed: ProfileData, expectedTicket?: number): boolean => {
    if (disposed) return false;
    if (expectedTicket !== undefined && expectedTicket !== profileTicket) return false;
    if (expectedTicket === undefined) profileTicket++;
    current = parsed;
    indexProfilePaths(parsed);
    setContext();
    emitter.fire(undefined);
    updateDecorations();
    return true;
  };

  const loadProfileText = (text: string): boolean => {
    if (disposed) return false;
    const parsed = parseProfileJson(text);
    if (!parsed) return false;
    return applyProfile(parsed);
  };

  const provider: vscode.TreeDataProvider<ProfileRow> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(row) {
      if (row.kind === 'caller') {
        const item = new vscode.TreeItem(`<- ${row.caller.name}`, vscode.TreeItemCollapsibleState.None);
        item.description = `${row.caller.calls}x`;
        item.iconPath = new vscode.ThemeIcon('arrow-up');
        if (row.caller.file) {
          const pos = new vscode.Position(Math.max(0, row.caller.line - 1), 0);
          item.command = {
            command: 'vscode.open',
            title: row.caller.name,
            arguments: [vscode.Uri.file(row.caller.file), { selection: new vscode.Range(pos, pos) }],
          };
        }
        return item;
      }
      const fn = row.fn;
      const us = order === 'self' ? fn.selfUs : fn.inclusiveUs;
      const share = current && current.totalUs > 0 ? (us / current.totalUs) * 100 : 0;
      const item = new vscode.TreeItem(
        fn.name,
        fn.callers.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
      );
      item.description = `${formatDurationUs(us)} (${share.toFixed(1)}%) · ${fn.calls}x`;
      item.iconPath = new vscode.ThemeIcon(share >= 10 ? 'flame' : 'symbol-function');
      if (fn.file) {
        const pos = new vscode.Position(Math.max(0, fn.line - 1), 0);
        item.command = {
          command: 'vscode.open',
          title: fn.name,
          arguments: [vscode.Uri.file(fn.file), { selection: new vscode.Range(pos, pos) }],
        };
      }
      return item;
    },
    getChildren(row) {
      if (!current) return [];
      if (!row) {
        return [...current.functions]
          .sort((a, b) => (order === 'self' ? b.selfUs - a.selfUs : b.inclusiveUs - a.inclusiveUs))
          .slice(0, 300)
          .map((fn): ProfileRow => ({ kind: 'fn', fn }));
      }
      if (row.kind === 'fn') {
        return row.fn.callers.slice(0, MAX_CALLERS_SHOWN).map((caller): ProfileRow => ({ kind: 'caller', caller }));
      }
      return [];
    },
  };

  const view = vscode.window.createTreeView('openps.profile', { treeDataProvider: provider, showCollapseAll: true });

  const openProfileCmd = vscode.commands.registerCommand('openps.openProfile', async () => {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      filters: { 'PowerShell Profiles': ['json', 'speedscope.json'] },
      openLabel: vscode.l10n.t('Open Profile'),
    });
    if (!picked?.[0]) return;
    const ticket = ++profileTicket;
    try {
      const res = await readBoundedFileBuffer(picked[0].fsPath, MAX_PROFILE_BYTES);
      if (disposed || ticket !== profileTicket) return;
      if (res.status === 'tooLarge') {
        void vscode.window.showErrorMessage(vscode.l10n.t('Profile file exceeds the 32 MB size limit.'));
        return;
      }
      if (res.status !== 'ok') {
        void vscode.window.showErrorMessage(vscode.l10n.t('Could not read profile file.'));
        return;
      }
      const parsed = parseProfileJson(decodeTextBuffer(res.buf));
      if (!parsed || !applyProfile(parsed, ticket)) {
        if (!disposed && ticket === profileTicket) {
          void vscode.window.showErrorMessage(vscode.l10n.t('Could not parse profile file.'));
        }
      }
    } catch (err) {
      if (!disposed && ticket === profileTicket) {
        void vscode.window.showErrorMessage(vscode.l10n.t('Could not read profile file: {0}', String(err)));
      }
    }
  });

  const profileFileCmd = vscode.commands.registerCommand('openps.profileFile', async (resource?: vscode.Uri) => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot profile scripts in an untrusted workspace.'));
      return;
    }
    const uri = psFileOf(resource);
    if (!uri) {
      await vscode.commands.executeCommand('openps.openProfile');
      return;
    }
    if (/\.ps[dm]1$/i.test(uri.fsPath)) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('Profile a runnable .ps1 script that imports or calls this module instead of profiling {0} directly.', basename(uri.fsPath)),
      );
      return;
    }

    // Cancel any overlapping profiler run so concurrent runs do not skew timings or clobber newer results
    const ticket = ++profileTicket;
    for (const prevProc of [...activeProcs]) killProcessTree(prevProc);

    const doc = await vscode.workspace.openTextDocument(uri);
    if (disposed || ticket !== profileTicket) return;
    if (doc.isDirty) await doc.save();
    if (disposed || ticket !== profileTicket) return;

    const rt = await resolvePowerShellExecutable(uri);
    if (disposed || ticket !== profileTicket) return;
    if (!rt) {
      void vscode.window.showErrorMessage(vscode.l10n.t('No PowerShell runtime found. Configure openps.powershell.executable.'));
      return;
    }

    // Collect real AST executable statement lines (skips comments, here-strings, param headers, and declarations)
    const execLines = collectExecutableLines(doc.getText(), uri.toString(), 400);

    const runDir = await mkdtemp(join(tmpdir(), 'openps-profile-'));
    activeTempDirs.add(runDir);
    try {
      if (disposed || ticket !== profileTicket) return;
      const outPath = join(runDir, 'profile.json');
      const bootstrapPath = join(runDir, 'profile.ps1');
      const psSrc = buildProfileBootstrap(uri.fsPath, outPath, execLines);
      await writeFile(bootstrapPath, `\uFEFF${psSrc}`, { encoding: 'utf8', mode: 0o600 });
      if (disposed || ticket !== profileTicket) return;

      let stderrOut = '';
      let cancelled = false;
      const targetCwd = (vscode.workspace.getWorkspaceFolder(uri) ?? activeFolder())?.uri.fsPath;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Profiling {0}...', basename(uri.fsPath)), cancellable: true },
        async (_prog, token) => {
          await new Promise<void>((res) => {
            if (disposed || ticket !== profileTicket || token.isCancellationRequested) {
              cancelled = true;
              res();
              return;
            }
            const errDec = new StringDecoder('utf8');
            let settled = false;
            let proc: ChildProcess;
            try {
              proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-File', bootstrapPath], {
                cwd: targetCwd,
                stdio: ['ignore', 'ignore', 'pipe'],
                detached: process.platform !== 'win32',
                windowsHide: true,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (stderrOut.length < 4096) stderrOut += msg.slice(0, 4096 - stderrOut.length);
              res();
              return;
            }
            activeProcs.add(proc);
            const cancelSub = token.onCancellationRequested(() => {
              cancelled = true;
              killProcessTree(proc);
            });
            let clearGrace: (() => void) | undefined;
            const done = () => {
              if (settled) return;
              settled = true;
              clearGrace?.();
              cancelSub.dispose();
              activeProcs.delete(proc);
              proc.stderr?.removeAllListeners('data');
              const rem = errDec.end();
              if (rem && stderrOut.length < 4096) stderrOut += rem.slice(0, 4096 - stderrOut.length);
              res();
            };
            clearGrace = attachExitGrace(proc, () => done());
            proc.stderr?.on('data', (d: Buffer) => {
              const chunk = errDec.write(d);
              if (stderrOut.length < 4096) stderrOut += chunk.slice(0, 4096 - stderrOut.length);
            });
            proc.on('close', done);
            proc.on('error', (err) => {
              if (stderrOut.length < 4096) stderrOut += err.message.slice(0, 4096 - stderrOut.length);
              done();
            });
          });
        },
      );

      if (disposed || cancelled || ticket !== profileTicket) return;
      try {
        const jsonText = await readBoundedFileText(outPath, MAX_PROFILE_BYTES);
        if (disposed || ticket !== profileTicket) return;
        const parsed = jsonText ? parseProfileJson(jsonText) : undefined;
        if (parsed && parsed.functions.length > 0 && applyProfile(parsed, ticket)) {
          void vscode.commands.executeCommand('openps.profile.focus');
        } else if (!disposed && ticket === profileTicket) {
          const detail = stripClixml(stderrOut).trim().split(/\r?\n/, 1)[0];
          void vscode.window.showWarningMessage(
            detail
              ? vscode.l10n.t('Profiling finished with no samples recorded ({0}).', detail)
              : vscode.l10n.t('Profiling finished with no samples recorded.'),
          );
        }
      } catch {
        if (!disposed && !cancelled && ticket === profileTicket) {
          const detail = stripClixml(stderrOut).trim().split(/\r?\n/, 1)[0];
          void vscode.window.showWarningMessage(
            detail
              ? vscode.l10n.t('No profile output was produced: {0}', detail)
              : vscode.l10n.t('No profile output was produced.'),
          );
        }
      }
    } finally {
      activeTempDirs.delete(runDir);
      await removeTempDirAsync(runDir);
    }
  });

  const sortSelfCmd = vscode.commands.registerCommand('openps.profile.sortBySelf', () => {
    order = 'self';
    setContext();
    emitter.fire(undefined);
    updateDecorations();
  });

  const sortIncCmd = vscode.commands.registerCommand('openps.profile.sortByInclusive', () => {
    order = 'inclusive';
    setContext();
    emitter.fire(undefined);
    updateDecorations();
  });

  const closeCmd = vscode.commands.registerCommand('openps.profile.close', () => {
    profileTicket++;
    current = undefined;
    indexProfilePaths(undefined);
    setContext();
    emitter.fire(undefined);
    updateDecorations();
  });

  setContext();

  return {
    shown,
    loadProfileText,
    disposables: [
      view,
      emitter,
      hotDec,
      coolDec,
      openProfileCmd,
      profileFileCmd,
      sortSelfCmd,
      sortIncCmd,
      closeCmd,
      vscode.window.onDidChangeVisibleTextEditors(() => updateDecorations()),
      new vscode.Disposable(() => {
        disposed = true;
        current = undefined;
        indexProfilePaths(undefined);
        shown.clear();
        for (const p of activeProcs) killProcessTree(p);
        activeProcs.clear();
        for (const tmp of activeTempDirs) removeTempDirSync(tmp);
        activeTempDirs.clear();
      }),
    ],
  };
}
