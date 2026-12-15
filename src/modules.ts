/**
 * Visual Studio 2026-style PowerShell Module & Script Explorer (`openps.modules`).
 * Groups PowerShell modules under `.psd1` manifests (showing RequiredModules,
 * Exported Functions with exact line navigation, and clean directory trees),
 * plus standalone workspace scripts. Refreshes only on structural index changes.
 */
import { readdir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import type { ManifestInfo } from './core/manifest';
import { isUncPath } from './launchpad';
import { isUnderDir, type Workspace } from './workspace';

const HIDDEN_DIRS = new Set(['.git', 'node_modules', 'out', 'output', 'dist', 'TestResults', '.vscode-test']);
const PS_FILES_RE = /\.(?:ps1|psm1|psd1|ps1xml|pssc|psrc|json|md)$/i;
const MAX_TREE_DEPTH = 24;
const MAX_DIR_ENTRIES = 1000;
const MAX_SYMLINK_STATS = 200;
const REFRESH_DEBOUNCE_MS = 200;

function pathKey(p: string): string {
  const norm = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

type ModNode =
  | { kind: 'module'; manifest: ManifestInfo; dir: string; manifestUri: string }
  | { kind: 'reqGroup'; manifest: ManifestInfo; dir: string }
  | { kind: 'reqMod'; name: string; version?: string; line: number; manifestUri: string; idx: number }
  | { kind: 'exportsGroup'; manifest: ManifestInfo; moduleDir: string }
  | { kind: 'exportFn'; name: string; moduleDir: string; manifestUri: string; idx: number }
  | { kind: 'scriptsRoot'; dir: string; label: string }
  | { kind: 'folder'; path: string; name: string; scopeId: string; ancestors: ReadonlySet<string>; depth: number }
  | { kind: 'file'; path: string; name: string; scopeId: string };

export function registerModuleExplorer(workspace: Workspace): vscode.Disposable[] {
  const emitter = new vscode.EventEmitter<ModNode | undefined>();
  let refreshTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  const scheduleRefresh = () => {
    if (disposed) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      if (!disposed) emitter.fire(undefined);
    }, REFRESH_DEBOUNCE_MS);
  };

  const findExportedSym = (name: string, moduleDir?: string) => {
    const candidates = (workspace.index.byName.get(name.toLowerCase()) ?? []).filter(
      (s) => !s.isStub && (s.kind === 'function' || s.kind === 'filter'),
    );
    if (moduleDir && candidates.length > 0) {
      const inModule = candidates.find((s) => {
        try {
          return isUnderDir(vscode.Uri.parse(s.uri).fsPath, moduleDir);
        } catch {
          return false;
        }
      });
      if (inModule) return inModule;
    }
    const resolved = workspace.index.resolveCommand(name)?.sym;
    return resolved && !resolved.isStub ? resolved : candidates[0];
  };

  const openSymCmd = vscode.commands.registerCommand('openps.openExportedFunction', async (name: unknown, moduleDir?: unknown) => {
    if (typeof name !== 'string' || !name) return;
    const sym = findExportedSym(name, typeof moduleDir === 'string' ? moduleDir : undefined);
    if (!sym) return;
    const loc = workspace.locationOfSym(sym);
    await vscode.window.showTextDocument(loc.uri, { selection: loc.range });
  });

  const provider: vscode.TreeDataProvider<ModNode> = {
    onDidChangeTreeData: emitter.event,
    getTreeItem(node) {
      if (node.kind === 'module') {
        const item = new vscode.TreeItem(node.manifest.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `module:${node.manifestUri}`;
        const ver = node.manifest.moduleVersion ? `v${node.manifest.moduleVersion}` : '';
        const psVer = node.manifest.powerShellVersion ? `PS ${node.manifest.powerShellVersion}+` : '';
        item.description = [ver, psVer].filter(Boolean).join(' · ');
        item.iconPath = new vscode.ThemeIcon('package');
        item.contextValue = 'openps.module';
        item.tooltip = node.manifest.description ?? `${node.manifest.name} (${node.manifest.rootModule ?? 'manifest'})`;
        return item;
      }
      if (node.kind === 'reqGroup') {
        const item = new vscode.TreeItem(vscode.l10n.t('Required Modules'), vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `reqGroup:${node.manifest.uri}`;
        item.description = `${node.manifest.requiredModules.length}`;
        item.iconPath = new vscode.ThemeIcon('library');
        return item;
      }
      if (node.kind === 'reqMod') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
        item.id = `reqMod:${node.manifestUri}:${node.idx}:${node.name}`;
        item.description = node.version ?? '';
        item.iconPath = new vscode.ThemeIcon('extensions');
        const pos = new vscode.Position(node.line, 0);
        item.command = {
          command: 'vscode.open',
          title: node.name,
          arguments: [vscode.Uri.parse(node.manifestUri), { selection: new vscode.Range(pos, pos) }],
        };
        return item;
      }
      if (node.kind === 'exportsGroup') {
        const item = new vscode.TreeItem(vscode.l10n.t('Exported Functions'), vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `exportsGroup:${node.manifest.uri}`;
        item.description = `${node.manifest.functionsToExport.filter((f) => f !== '*').length}`;
        item.iconPath = new vscode.ThemeIcon('symbol-function');
        return item;
      }
      if (node.kind === 'exportFn') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
        item.id = `exportFn:${node.manifestUri}:${node.idx}:${node.name}`;
        item.iconPath = new vscode.ThemeIcon('symbol-method');
        const sym = findExportedSym(node.name, node.moduleDir);
        if (sym) {
          item.command = {
            command: 'openps.openExportedFunction',
            title: node.name,
            arguments: [node.name, node.moduleDir],
          };
        }
        return item;
      }
      if (node.kind === 'scriptsRoot') {
        const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `scriptsRoot:${node.dir}`;
        item.iconPath = new vscode.ThemeIcon('root-folder');
        item.contextValue = 'openps.folder';
        return item;
      }
      if (node.kind === 'folder') {
        const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `folder:${node.scopeId}:${node.path}`;
        item.iconPath = new vscode.ThemeIcon('folder');
        item.contextValue = 'openps.folder';
        item.resourceUri = vscode.Uri.file(node.path);
        return item;
      }
      const uri = vscode.Uri.file(node.path);
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.None);
      item.id = `file:${node.scopeId}:${node.path}`;
      item.resourceUri = uri;
      if (/\.tests\.ps1$/i.test(node.name)) {
        item.contextValue = 'openps.testFile';
      } else if (/\.ps1$/i.test(node.name)) {
        item.contextValue = 'openps.psFile';
      }
      item.iconPath = /\.psd1$/i.test(node.name)
        ? new vscode.ThemeIcon('file-code')
        : /\.tests\.ps1$/i.test(node.name)
          ? new vscode.ThemeIcon('beaker')
          : vscode.ThemeIcon.File;
      item.command = { command: 'vscode.open', title: node.name, arguments: [uri] };
      return item;
    },
    async getChildren(node) {
      if (!node) {
        const out: ModNode[] = [];
        const manifests = [...workspace.index.manifests.values()].sort((a, b) => a.name.localeCompare(b.name));
        const moduleDirs = new Set<string>();
        for (const m of manifests) {
          const dir = dirname(vscode.Uri.parse(m.uri).fsPath);
          moduleDirs.add(pathKey(dir));
          out.push({ kind: 'module', manifest: m, dir, manifestUri: m.uri });
        }
        // Only show unique file: workspace script roots that contain at least one PowerShell file
        const seenRoots = new Set<string>();
        for (const wf of vscode.workspace.workspaceFolders ?? []) {
          if (wf.uri.scheme !== 'file') continue;
          const wfKey = pathKey(wf.uri.fsPath);
          if (moduleDirs.has(wfKey) || seenRoots.has(wfKey)) continue;
          seenRoots.add(wfKey);
          let hasPsFile = false;
          for (const [fUri, info] of workspace.index.files) {
            if (info.isStub) continue;
            const u = vscode.Uri.parse(fUri);
            if (u.scheme === 'file' && isUnderDir(u.fsPath, wf.uri.fsPath)) {
              hasPsFile = true;
              break;
            }
          }
          if (hasPsFile) {
            out.push({ kind: 'scriptsRoot', dir: wf.uri.fsPath, label: wf.name });
          }
        }
        return out;
      }
      if (node.kind === 'reqGroup') {
        return node.manifest.requiredModules.map((r, idx): ModNode => ({
          kind: 'reqMod',
          name: r.name,
          version: r.requiredVersion ?? r.version,
          line: r.line,
          manifestUri: node.manifest.uri,
          idx,
        }));
      }
      if (node.kind === 'exportsGroup') {
        return node.manifest.functionsToExport
          .filter((f) => f !== '*')
          .map((name, idx): ModNode => ({ kind: 'exportFn', name, moduleDir: node.moduleDir, manifestUri: node.manifest.uri, idx }));
      }
      if (node.kind !== 'module' && node.kind !== 'scriptsRoot' && node.kind !== 'folder') return [];
      if (node.kind === 'folder' && node.depth >= MAX_TREE_DEPTH) return [];
      const dirPath = node.kind === 'folder' ? node.path : node.dir;
      const scopeId = node.kind === 'module'
        ? node.manifestUri
        : node.kind === 'scriptsRoot'
          ? node.dir
          : node.scopeId;
      const nextDepth = node.kind === 'folder' ? node.depth + 1 : 1;

      const out: ModNode[] = [];
      if (node.kind === 'module') {
        if (node.manifest.requiredModules.length > 0) {
          out.push({ kind: 'reqGroup', manifest: node.manifest, dir: node.dir });
        }
        const explicitExports = node.manifest.functionsToExport.filter((f) => f !== '*');
        if (explicitExports.length > 0) {
          out.push({ kind: 'exportsGroup', manifest: node.manifest, moduleDir: node.dir });
        }
      }
      const moduleDirs = new Set<string>();
      for (const m of workspace.index.manifests.values()) {
        moduleDirs.add(pathKey(dirname(vscode.Uri.parse(m.uri).fsPath)));
      }
      if (isUncPath(dirPath)) return out;
      try {
        const canonDir = await realpath(dirPath).catch(() => dirPath);
        if (isUncPath(canonDir)) return out;
        const curAncestors = new Set<string>(node.kind === 'folder' ? node.ancestors : []);
        curAncestors.add(pathKey(dirPath));
        curAncestors.add(pathKey(canonDir));

        const isExcluded = workspace.excludeMatcherForDir(dirPath);
        const entries = await readdir(dirPath, { withFileTypes: true });
        const dirs: Array<{ name: string; path: string }> = [];
        const files: Array<{ name: string; path: string }> = [];
        let symlinkStats = 0;
        for (const e of entries) {
          if (dirs.length >= MAX_DIR_ENTRIES && files.length >= MAX_DIR_ENTRIES) break;
          if (e.name.startsWith('.') || HIDDEN_DIRS.has(e.name)) continue;
          const full = join(dirPath, e.name);
          let isDir = e.isDirectory();
          let isFile = e.isFile();
          if (e.isSymbolicLink()) {
            if (symlinkStats >= MAX_SYMLINK_STATS) continue;
            symlinkStats++;
            try {
              const linkTarget = await readlink(full);
              if (isUncPath(linkTarget)) continue;
              const st = await stat(full);
              isDir = st.isDirectory();
              isFile = st.isFile();
              if (isDir) {
                const targetCanon = await realpath(full);
                if (isUncPath(targetCanon) || curAncestors.has(pathKey(targetCanon))) continue;
              }
            } catch {
              continue;
            }
          }
          if (isExcluded(full, isDir)) continue;
          if (isDir) {
            if (dirs.length < MAX_DIR_ENTRIES && !moduleDirs.has(pathKey(full)) && !curAncestors.has(pathKey(full))) {
              dirs.push({ name: e.name, path: full });
            }
          } else if (isFile && files.length < MAX_DIR_ENTRIES && PS_FILES_RE.test(e.name)) {
            files.push({ name: e.name, path: full });
          }
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name));
        files.sort((a, b) => a.name.localeCompare(b.name));
        let remaining = MAX_DIR_ENTRIES;
        for (const d of dirs) {
          if (remaining-- <= 0) break;
          out.push({ kind: 'folder', path: d.path, name: d.name, scopeId, ancestors: curAncestors, depth: nextDepth });
        }
        for (const f of files) {
          if (remaining-- <= 0) break;
          out.push({ kind: 'file', path: f.path, name: f.name, scopeId });
        }
      } catch {
        // Ignore unreadable folder
      }
      return out;
    },
  };

  const view = vscode.window.createTreeView('openps.modules', { treeDataProvider: provider, showCollapseAll: true });
  return [
    view,
    emitter,
    openSymCmd,
    workspace.onDidChangeIndex(() => scheduleRefresh()),
    new vscode.Disposable(() => {
      disposed = true;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
    }),
  ];
}
