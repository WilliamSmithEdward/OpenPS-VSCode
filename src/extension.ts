import * as vscode from 'vscode';
import { registerAgentTools } from './agentTools';
import { registerDebugger } from './debugger';
import { discoverRuntimes, registerLaunchpad } from './launchpad';
import { registerManifestProviders } from './manifest';
import { registerModuleExplorer } from './modules';
import { registerMove } from './move';
import { registerPaste } from './paste';
import { registerProfiler } from './profiler';
import { registerProviders, registerTodos } from './providers';
import { registerSettingsPage } from './settings';
import { registerTesting } from './testing';
import { registerTools } from './tools';
import { Workspace } from './workspace';

/** Typed API exposed for the VS Code host integration test suite. */
export interface OpenPsApi {
  ready(): Promise<void>;
  stats(): { files: number; symbols: number; manifests: number };
  todos(uri: vscode.Uri): vscode.Range[];
  profileCosts(uri: vscode.Uri): string[];
  loadProfile(jsonText: string): boolean;
  testCount(): number;
  settingsOpen(): boolean;
  runtimes(): Promise<Array<{ executable: string; edition: string; version?: string; source?: string }>>;
  agentTools(): string[];
}

export function activate(context: vscode.ExtensionContext): OpenPsApi {
  const push = (...items: vscode.Disposable[]) => {
    context.subscriptions.push(...items);
  };
  const log = vscode.window.createOutputChannel('OpenPS', { log: true });
  push(log);
  const workspace = new Workspace(vscode.Uri.joinPath(context.extensionUri, 'stubs'), log);
  push(workspace);
  const tools = registerTools(log, workspace);
  push(...tools.disposables);
  const todos = registerTodos(workspace);
  push(...todos.disposables);
  const profiler = registerProfiler();
  push(...profiler.disposables);
  const testing = registerTesting(workspace);
  push(...testing.disposables);
  const paste = registerPaste(workspace);
  push(...paste.disposables);
  const settings = registerSettingsPage();
  push(...settings.disposables);
  const version = typeof context.extension?.packageJSON?.version === 'string'
    ? context.extension.packageJSON.version
    : '0.0.0';
  const agentTools = registerAgentTools(workspace, log, version);
  push(...agentTools.disposables);

  push(
    ...registerProviders(workspace, tools),
    ...registerLaunchpad(workspace, log),
    ...registerModuleExplorer(workspace),
    ...registerManifestProviders(workspace),
    ...registerDebugger(workspace),
    ...registerMove(workspace),
    vscode.commands.registerCommand('openps.reindex', () => workspace.scan()),
    vscode.commands.registerCommand('openps.showLog', () => log.show()),
  );

  void workspace.scan().catch(() => undefined);

  return {
    ready: async () => {
      await workspace.ready;
      await testing.ready;
    },
    stats: () => ({
      files: workspace.index.files.size,
      symbols: workspace.index.symbolCount,
      manifests: workspace.index.manifests.size,
    }),
    todos: (uri) => todos.shown.get(uri.toString()) ?? [],
    profileCosts: (uri) => profiler.shown.get(uri.toString()) ?? [],
    loadProfile: (jsonText) => profiler.loadProfileText(jsonText),
    testCount: () => testing.testCount(),
    settingsOpen: () => settings.isOpen(),
    runtimes: async () => (await discoverRuntimes(true)).map((r) => ({
      executable: r.executable,
      edition: r.edition,
      version: r.version,
      source: r.source,
    })),
    agentTools: () => agentTools.toolNames(),
  };
}
