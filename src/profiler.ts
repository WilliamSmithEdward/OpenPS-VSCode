/**
 * PowerShell Profile view (`openps.profile`), built-in zero-dependency script profiler,
 * and inline hot-line editor decorations.
 * Supports OpenPS JSON and Speedscope JSON (`sampled` and `evented`) profiles.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { walk } from './core/ast';
import { parse } from './core/parser';
import { buildProfileBootstrap, formatDurationUs, parseProfileJson, type ProfileCaller, type ProfileData, type ProfileFunction } from './core/profile';
import { stripClixml } from './core/runtime';
import { activeFolder, psFileOf, resolvePowerShellExecutable } from './launchpad';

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
  let current: ProfileData | undefined;
  let order: 'inclusive' | 'self' = 'inclusive';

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
    shown.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      if (!current || editor.document.languageId !== 'powershell') {
        editor.setDecorations(hotDec, []);
        editor.setDecorations(coolDec, []);
        continue;
      }
      const editorFull = editor.document.uri.scheme === 'file' ? normFsPath(editor.document.uri.fsPath) : '';
      const base = basename(editor.document.uri.fsPath).toLowerCase();

      // Prefer exact full-path matches when profile records absolute paths; fallback to basename
      const hasFullMatch = editorFull !== '' && current.functions.some((f) => f.file && normFsPath(f.file) === editorFull);

      const hot: vscode.DecorationOptions[] = [];
      const cool: vscode.DecorationOptions[] = [];
      const summary: string[] = [];

      for (const fn of current.functions) {
        if (!fn.file) continue;
        const matches = hasFullMatch
          ? normFsPath(fn.file) === editorFull
          : basename(fn.file).toLowerCase() === base;
        if (!matches) continue;
        const line = Math.max(0, Math.min(fn.line > 0 ? fn.line - 1 : 0, editor.document.lineCount - 1));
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

  const loadProfileText = (text: string): boolean => {
    const parsed = parseProfileJson(text);
    if (!parsed) return false;
    current = parsed;
    setContext();
    emitter.fire(undefined);
    updateDecorations();
    return true;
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
        return row.fn.callers.map((caller): ProfileRow => ({ kind: 'caller', caller }));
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
    try {
      const text = await readFile(picked[0].fsPath, 'utf8');
      if (!loadProfileText(text)) {
        void vscode.window.showErrorMessage(vscode.l10n.t('Could not parse profile file.'));
      }
    } catch (err) {
      void vscode.window.showErrorMessage(vscode.l10n.t('Could not read profile file: {0}', String(err)));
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

    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.isDirty) await doc.save();

    const rt = await resolvePowerShellExecutable(uri);
    if (!rt) {
      void vscode.window.showErrorMessage(vscode.l10n.t('No PowerShell runtime found. Configure openps.powershell.executable.'));
      return;
    }

    // Collect real AST executable statement lines (skips comments, here-strings, param headers, and declarations)
    const execLines = collectExecutableLines(doc.getText(), uri.toString(), 400);

    const runDir = await mkdtemp(join(tmpdir(), 'openps-profile-'));
    const outPath = join(runDir, 'profile.json');
    const psSrc = buildProfileBootstrap(uri.fsPath, outPath, execLines);
    const encoded = Buffer.from(psSrc, 'utf16le').toString('base64');

    let stderrOut = '';
    let cancelled = false;
    const targetCwd = (vscode.workspace.getWorkspaceFolder(uri) ?? activeFolder())?.uri.fsPath;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Profiling {0}...', basename(uri.fsPath)), cancellable: true },
      async (_prog, token) => {
        await new Promise<void>((res) => {
          const proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
            cwd: targetCwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
          });
          activeProcs.add(proc);
          const cancelSub = token.onCancellationRequested(() => {
            cancelled = true;
            try { proc.kill(); } catch { /* ignore */ }
          });
          proc.stderr?.on('data', (d: Buffer) => {
            if (stderrOut.length < 4096) stderrOut += d.toString('utf8');
          });
          const done = () => {
            cancelSub.dispose();
            activeProcs.delete(proc);
            res();
          };
          proc.on('close', done);
          proc.on('error', (err) => { stderrOut += err.message; done(); });
        });
      },
    );

    try {
      if (cancelled) return;
      const jsonText = await readFile(outPath, 'utf8');
      const parsed = parseProfileJson(jsonText);
      if (parsed && parsed.functions.length > 0 && loadProfileText(jsonText)) {
        void vscode.commands.executeCommand('openps.profile.focus');
      } else {
        const detail = stripClixml(stderrOut).trim().split(/\r?\n/, 1)[0];
        void vscode.window.showWarningMessage(
          detail
            ? vscode.l10n.t('Profiling finished with no samples recorded ({0}).', detail)
            : vscode.l10n.t('Profiling finished with no samples recorded.'),
        );
      }
    } catch {
      if (!cancelled) {
        const detail = stripClixml(stderrOut).trim().split(/\r?\n/, 1)[0];
        void vscode.window.showWarningMessage(
          detail
            ? vscode.l10n.t('No profile output was produced: {0}', detail)
            : vscode.l10n.t('No profile output was produced.'),
        );
      }
    } finally {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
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
    current = undefined;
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
        for (const p of activeProcs) {
          try { p.kill(); } catch { /* ignore */ }
        }
        activeProcs.clear();
      }),
    ],
  };
}
