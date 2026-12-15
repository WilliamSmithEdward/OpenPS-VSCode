import * as vscode from 'vscode';
import { registerDebugger } from './debugger';
import { registerLaunchpad } from './launchpad';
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
}

export function activate(context: vscode.ExtensionContext): OpenPsApi {
  const log = vscode.window.createOutputChannel('OpenPS', { log: true });
  const workspace = new Workspace(vscode.Uri.joinPath(context.extensionUri, 'stubs'), log);
  const tools = registerTools(log);
  const todos = registerTodos(workspace);
  const profiler = registerProfiler();
  const testing = registerTesting(workspace);
  const paste = registerPaste(workspace);
  const settings = registerSettingsPage();

  context.subscriptions.push(
    ...registerProviders(workspace, tools),
    ...tools.disposables,
    ...todos.disposables,
    ...registerLaunchpad(workspace, log),
    ...registerModuleExplorer(workspace),
    ...registerManifestProviders(workspace),
    ...registerDebugger(workspace),
    ...profiler.disposables,
    ...testing.disposables,
    ...paste.disposables,
    ...settings.disposables,
    ...registerMove(workspace),
    vscode.commands.registerCommand('openps.reindex', () => workspace.scan()),
    vscode.commands.registerCommand('openps.showLog', () => log.show()),
    workspace,
    log,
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
  };
}
