/**
 * Schema-driven, native-themed OpenPS Settings webview page.
 * Protected by a strict per-panel random nonce CSP and kept in live two-way sync
 * with `vscode.workspace.getConfiguration('openps')`.
 * Imports DIAGNOSTIC_CODES directly from `./core/checks` so rules never drift.
 */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { DIAGNOSTIC_CODES, type ProblemCode } from './core/checks';
import { activeFolder } from './launchpad';

type ControlType = 'boolean' | 'string' | 'number' | 'enum' | 'stringArray' | 'severityMap';

interface SettingItem {
  key: string;
  label: string;
  description: string;
  type: ControlType;
  defaultValue: unknown;
  options?: { value: string; label: string }[];
  placeholder?: string;
  min?: number;
  pickerCommand?: string;
  pickerLabel?: string;
}

interface Section {
  id: string;
  title: string;
  subtitle: string;
  items: SettingItem[];
}

const RULE_DESCRIPTIONS: Record<ProblemCode, string> = {
  'unapproved-verb': 'Function uses a non-approved PowerShell verb',
  'alias-usage': 'Script uses a cmdlet alias instead of the full cmdlet name',
  'unused-variable': 'Local variable assigned a literal and never read',
  'unreachable': 'Statement after return, throw, break, continue, or exit',
  'duplicate-key': 'Duplicate static key inside a hashtable literal',
  'self-compare': 'Variable compared against itself',
  'null-on-right': '$null placed on the right side of -eq / -ne',
  'empty-catch': 'Empty catch block with no explanatory comment',
  'plaintext-password': 'Password parameter typed as plain [string]',
  'obsolete': 'Call to a deprecated / [Obsolete()] command',
  'missing-cmdletbinding': '[Parameter()] used without [CmdletBinding()]',
  'array-addition-in-loop': "Repeated '+=' on an array inside a loop (O(N^2) copies)",
};

const ALLOWED_PICKER_COMMANDS = new Set(['openps.selectRuntime', 'openps.selectTargetVersion']);
const RESTRICTED_KEYS = new Set(['powershell.executable', 'pester.command', 'scriptAnalyzer.command']);
const ALLOWED_SEVERITIES = new Set(['error', 'warning', 'information', 'hint', 'off']);
const ALLOWED_DIAG_CODES = new Set<string>(DIAGNOSTIC_CODES);

export const SECTIONS: Section[] = [
  {
    id: 'runtime',
    title: 'PowerShell Runtime',
    subtitle: 'Active PowerShell executable, target compatibility version, and edition preference.',
    items: [
      {
        key: 'powershell.executable',
        label: 'PowerShell Executable',
        description: 'Path to pwsh or powershell.exe (leave empty to auto-detect installed runtimes).',
        type: 'string',
        defaultValue: '',
        placeholder: 'Auto-detect',
        pickerCommand: 'openps.selectRuntime',
        pickerLabel: 'Select Version...',
      },
      {
        key: 'powershell.targetVersion',
        label: 'Target PowerShell Version',
        description: 'Target version for compatibility diagnostics (for example 5.1, 7.0, 7.4, 7.5). Empty infers from #Requires, .psd1, or active runtime.',
        type: 'string',
        defaultValue: '',
        placeholder: 'Auto (#Requires / .psd1)',
        pickerCommand: 'openps.selectTargetVersion',
        pickerLabel: 'Select Target...',
      },
      {
        key: 'powershell.edition',
        label: 'Preferred Edition',
        description: 'Preferred PowerShell edition when multiple runtimes are installed.',
        type: 'enum',
        defaultValue: 'auto',
        options: [
          { value: 'auto', label: 'Auto (PowerShell 7+ First)' },
          { value: 'Core', label: 'Core (PowerShell 7+)' },
          { value: 'Desktop', label: 'Desktop (Windows PowerShell 5.1)' },
        ],
      },
      {
        key: 'run.mode',
        label: 'Script Execution Mode',
        description: 'Run scripts in the warm interactive OpenPS console (instant, Up-Arrow and Read-Host friendly) or in a clean isolated -NoProfile task.',
        type: 'enum',
        defaultValue: 'console',
        options: [
          { value: 'console', label: 'Interactive Console (Fast)' },
          { value: 'task', label: 'Clean Isolated Process (Task)' },
        ],
      },
      {
        key: 'run.workingDirectory',
        label: 'Script Working Directory',
        description: 'Working directory used when running PowerShell scripts.',
        type: 'enum',
        defaultValue: 'workspace',
        options: [
          { value: 'workspace', label: 'Workspace Folder' },
          { value: 'file', label: "Script's Parent Folder" },
        ],
      },
      {
        key: 'run.clearBeforeRun',
        label: 'Clear Terminal Before Run',
        description: 'Clear the console or task output before each script run.',
        type: 'boolean',
        defaultValue: false,
      },
    ],
  },
  {
    id: 'index',
    title: 'Indexing',
    subtitle: 'Control workspace scanning and file size limits.',
    items: [
      {
        key: 'index.maxFileSize',
        label: 'Max Indexed File Size (bytes)',
        description: 'Skip PowerShell files larger than this size during indexing.',
        type: 'number',
        defaultValue: 1000000,
        min: 1000,
      },
      {
        key: 'index.exclude',
        label: 'Excluded Glob Patterns',
        description: 'Directories and files excluded from the workspace symbol index.',
        type: 'stringArray',
        defaultValue: ['**/.git/**', '**/node_modules/**', '**/out/**', '**/output/**', '**/dist/**', '**/TestResults/**'],
        placeholder: '**/generated/**',
      },
    ],
  },
  {
    id: 'problems',
    title: 'Problems & Analyzers',
    subtitle: 'Conservative built-in PowerShell checks, severity overrides, and optional PSScriptAnalyzer.',
    items: [
      { key: 'diagnostics.enable', label: 'Enable Diagnostics', description: 'Report syntax, compile, version, and semantic problems.', type: 'boolean', defaultValue: true },
      {
        key: 'diagnostics.scope',
        label: 'Diagnostics Scope',
        description: 'Check open files only, or sweep every workspace file in the background.',
        type: 'enum',
        defaultValue: 'open',
        options: [{ value: 'open', label: 'Open Files' }, { value: 'workspace', label: 'Entire Workspace' }],
      },
      { key: 'diagnostics.problems', label: 'Enable Semantic Checks', description: 'Report unapproved verbs, aliases, $null on right, unused variables, and more.', type: 'boolean', defaultValue: true },
      {
        key: 'diagnostics.exclude',
        label: 'Diagnostics Exclude Globs',
        description: 'Files excluded from diagnostics (still indexed for navigation).',
        type: 'stringArray',
        defaultValue: ['**/.git/**', '**/node_modules/**', '**/out/**', '**/output/**'],
        placeholder: '**/*.Generated.ps1',
      },
      { key: 'diagnostics.severity', label: 'Per-Rule Severity Overrides', description: 'Override severity per built-in rule code.', type: 'severityMap', defaultValue: {} },
      {
        key: 'scriptAnalyzer.run',
        label: 'PSScriptAnalyzer Execution',
        description: 'Run Invoke-ScriptAnalyzer on save or only via Analyse Workspace (trusted workspaces only).',
        type: 'enum',
        defaultValue: 'never',
        options: [{ value: 'never', label: 'Never (Manual Only)' }, { value: 'onSave', label: 'On Save' }],
      },
      {
        key: 'scriptAnalyzer.command',
        label: 'Custom PSScriptAnalyzer Command',
        description: 'Optional custom command override for PSScriptAnalyzer.',
        type: 'string',
        defaultValue: '',
        placeholder: 'Auto (Invoke-ScriptAnalyzer)',
      },
    ],
  },
  {
    id: 'formatting',
    title: 'Formatting & Editing',
    subtitle: 'Token-verified built-in formatter, brace style, hashtable alignment, paste usings, and file moves.',
    items: [
      {
        key: 'format.engine',
        label: 'Formatting Engine',
        description: 'Choose built-in token-verified OpenPS formatter or PSScriptAnalyzer Invoke-Formatter.',
        type: 'enum',
        defaultValue: 'openps',
        options: [{ value: 'openps', label: 'OpenPS (Built-in)' }, { value: 'scriptAnalyzer', label: 'PSScriptAnalyzer' }],
      },
      {
        key: 'format.braces',
        label: 'Opening Brace Style',
        description: 'OTBS (same line, PowerShell convention), Allman (new line), Stroustrup, or Keep existing.',
        type: 'enum',
        defaultValue: 'otbs',
        options: [
          { value: 'otbs', label: 'OTBS (One True Brace Style)' },
          { value: 'allman', label: 'Allman (New Line)' },
          { value: 'stroustrup', label: 'Stroustrup' },
          { value: 'keep', label: 'Keep Existing' },
        ],
      },
      { key: 'format.alignProperties', label: 'Align Hashtable Properties', description: "Align '=' signs across consecutive hashtable entries.", type: 'boolean', defaultValue: false },
      { key: 'paste.addUsings', label: 'Paste with Usings', description: 'Automatically add missing using statements when pasting PowerShell code across files.', type: 'boolean', defaultValue: true },
      {
        key: 'files.updateReferences',
        label: 'Update References on Move',
        description: 'Update dot-source and using module paths when moving PowerShell files.',
        type: 'enum',
        defaultValue: 'prompt',
        options: [{ value: 'prompt', label: 'Prompt' }, { value: 'always', label: 'Always' }, { value: 'never', label: 'Never' }],
      },
    ],
  },
  {
    id: 'hints',
    title: 'CodeLens & Inlay Hints',
    subtitle: 'Visual Studio style inline hints, pipeline element types, CodeLens, and TODO markers.',
    items: [
      { key: 'codeLens.references', label: 'References CodeLens', description: 'Show reference counts above functions, classes, and methods.', type: 'boolean', defaultValue: true },
      { key: 'codeLens.implementations', label: 'Implementations CodeLens', description: 'Show subclass counts above PowerShell base classes.', type: 'boolean', defaultValue: true },
      { key: 'codeLens.overrides', label: 'Overrides CodeLens', description: 'Show base method links above overridden class methods.', type: 'boolean', defaultValue: true },
      {
        key: 'inlayHints.parameterNames',
        label: 'Parameter Name Hints',
        description: 'Show inline parameter names before positional command arguments.',
        type: 'enum',
        defaultValue: 'literals',
        options: [{ value: 'none', label: 'None' }, { value: 'literals', label: 'Literals Only' }, { value: 'all', label: 'All Arguments' }],
      },
      { key: 'inlayHints.variableTypes', label: 'Inferred Variable Types', description: 'Show inferred types next to local variable assignments.', type: 'boolean', defaultValue: false },
      { key: 'inlayHints.pipelineTypes', label: 'Pipeline $_ Types', description: 'Show inferred pipeline object types next to $_ and $PSItem.', type: 'boolean', defaultValue: false },
      {
        key: 'todo.keywords',
        label: 'TODO Keywords',
        description: 'Keywords highlighted in PowerShell comments.',
        type: 'stringArray',
        defaultValue: ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG'],
        placeholder: 'NOTE',
      },
    ],
  },
  {
    id: 'testing',
    title: 'Testing (Pester)',
    subtitle: 'Pester v4/v5 execution and verbosity settings.',
    items: [
      { key: 'pester.command', label: 'Custom Pester Command', description: 'Optional override for Pester test execution.', type: 'string', defaultValue: '', placeholder: 'Auto (Invoke-Pester)' },
      {
        key: 'pester.verbosity',
        label: 'Pester Output Verbosity',
        description: 'Verbosity level passed to Invoke-Pester.',
        type: 'enum',
        defaultValue: 'Detailed',
        options: [
          { value: 'None', label: 'None' },
          { value: 'Normal', label: 'Normal' },
          { value: 'Detailed', label: 'Detailed' },
          { value: 'Diagnostic', label: 'Diagnostic' },
        ],
      },
      {
        key: 'mcp.enable',
        label: 'Bundled MCP Server',
        description: 'Expose OpenPS PowerShell tools through the bundled loopback MCP server.',
        type: 'boolean',
        defaultValue: true,
      },
    ],
  },
];

const KNOWN_KEYS = new Map<string, SettingItem>(
  SECTIONS.flatMap((s) => s.items.map((i) => [i.key, i] as const)),
);

export interface SettingsController {
  disposables: vscode.Disposable[];
  isOpen(): boolean;
}

export function registerSettingsPage(): SettingsController {
  let panel: vscode.WebviewPanel | undefined;
  let scope: 'user' | 'workspace' = 'user';

  const readState = (): { values: Record<string, unknown>; modified: Record<string, boolean> } => {
    const folder = activeFolder();
    const cfg = vscode.workspace.getConfiguration('openps', scope === 'workspace' ? folder?.uri : undefined);
    const values: Record<string, unknown> = {};
    const modified: Record<string, boolean> = {};
    for (const sec of SECTIONS) {
      for (const item of sec.items) {
        const inspected = cfg.inspect(item.key);
        if (scope === 'workspace') {
          const wsVal = inspected?.workspaceFolderValue ?? inspected?.workspaceValue;
          values[item.key] = wsVal ?? inspected?.globalValue ?? item.defaultValue;
          modified[item.key] = wsVal !== undefined;
        } else {
          values[item.key] = inspected?.globalValue ?? item.defaultValue;
          modified[item.key] = inspected?.globalValue !== undefined
            && JSON.stringify(inspected.globalValue) !== JSON.stringify(item.defaultValue);
        }
      }
    }
    return { values, modified };
  };

  const postState = (): void => {
    if (!panel) return;
    const { values, modified } = readState();
    void Promise.resolve(panel.webview.postMessage({
      type: 'state',
      scope,
      hasWorkspace: (vscode.workspace.workspaceFolders?.length ?? 0) > 0,
      values,
      modified,
    })).catch(() => undefined);
  };

  let panelSubs: vscode.Disposable[] = [];
  const disposePanelSubs = () => {
    for (const s of panelSubs) s.dispose();
    panelSubs = [];
  };

  const open = (): void => {
    if (panel) {
      panel.reveal();
      postState();
      return;
    }
    const created = vscode.window.createWebviewPanel(
      'openps.settings',
      vscode.l10n.t('OpenPS Settings'),
      vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel = created;
    const nonce = randomBytes(16).toString('hex');
    created.webview.html = renderHtml(nonce);
    disposePanelSubs();
    const disposeSub = created.onDidDispose(() => {
      if (panel === created) panel = undefined;
      disposePanelSubs();
    });

    const msgSub = created.webview.onDidReceiveMessage(async (rawMsg: unknown) => {
      try {
        if (!rawMsg || typeof rawMsg !== 'object') return;
        const msg = rawMsg as { type?: unknown; key?: unknown; value?: unknown; scope?: unknown; command?: unknown };
        if (typeof msg.type !== 'string') return;
        if (msg.type === 'ready') {
          postState();
        } else if (msg.type === 'scope' && (msg.scope === 'user' || msg.scope === 'workspace')) {
          scope = msg.scope;
          postState();
        } else if (msg.type === 'set' && typeof msg.key === 'string') {
          const meta = KNOWN_KEYS.get(msg.key);
          if (!meta) return;
          let nextVal: unknown;
          if (meta.type === 'boolean') {
            if (typeof msg.value !== 'boolean') { postState(); return; }
            nextVal = msg.value;
          } else if (meta.type === 'number') {
            if (typeof msg.value !== 'number' && (typeof msg.value !== 'string' || msg.value.trim() === '')) {
              postState();
              return;
            }
            const num = typeof msg.value === 'number' ? msg.value : Number(msg.value.trim());
            if (!Number.isFinite(num)) { postState(); return; }
            const intVal = Math.floor(num);
            nextVal = meta.min !== undefined ? Math.max(meta.min, intVal) : intVal;
          } else if (meta.type === 'enum') {
            if (typeof msg.value !== 'string' || !meta.options?.some((o) => o.value === msg.value)) {
              postState();
              return;
            }
            nextVal = msg.value;
          } else if (meta.type === 'string') {
            if (typeof msg.value !== 'string') { postState(); return; }
            if (msg.key === 'powershell.targetVersion') {
              const trimmed = msg.value.trim();
              if (!/^(\d+\.\d+)?$/.test(trimmed)) {
                void vscode.window.showWarningMessage(vscode.l10n.t('Target version must be empty or major.minor (for example 7.4 or 5.1).'));
                postState();
                return;
              }
              nextVal = trimmed;
            } else {
              nextVal = msg.value;
            }
          } else if (meta.type === 'stringArray') {
            if (!Array.isArray(msg.value)) { postState(); return; }
            let cleaned = [...new Set(
              msg.value
                .filter((x): x is string => typeof x === 'string')
                .map((x) => x.trim())
                .filter(Boolean),
            )];
            if (msg.key === 'todo.keywords') {
              cleaned = cleaned.filter((x) => /^\w+$/.test(x));
            }
            nextVal = cleaned;
          } else if (meta.type === 'severityMap') {
            if (!msg.value || typeof msg.value !== 'object' || Array.isArray(msg.value)) {
              postState();
              return;
            }
            const cleanMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(msg.value as Record<string, unknown>)) {
              if (ALLOWED_DIAG_CODES.has(k) && typeof v === 'string' && ALLOWED_SEVERITIES.has(v)) {
                cleanMap[k] = v;
              }
            }
            nextVal = Object.keys(cleanMap).length === 0 ? undefined : cleanMap;
          } else {
            postState();
            return;
          }
          const folder = activeFolder();
          const wantWorkspace = scope === 'workspace' && Boolean(vscode.workspace.workspaceFolders?.length);
          if (wantWorkspace && !vscode.workspace.isTrusted && RESTRICTED_KEYS.has(msg.key)) {
            void vscode.window.showWarningMessage(
              vscode.l10n.t('openps.{0} cannot be set at workspace scope in an untrusted workspace. Switch to User scope instead.', msg.key),
            );
            postState();
            return;
          }
          const cfg = vscode.workspace.getConfiguration('openps', wantWorkspace ? folder?.uri : undefined);
          const inspected = cfg.inspect(msg.key);
          const target = wantWorkspace
            ? (inspected?.workspaceFolderValue !== undefined && folder
              ? vscode.ConfigurationTarget.WorkspaceFolder
              : vscode.ConfigurationTarget.Workspace)
            : vscode.ConfigurationTarget.Global;
          try {
            await cfg.update(msg.key, nextVal, target);
          } catch (err) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Could not update openps.{0}: {1}', msg.key, String(err)));
          }
          postState();
        } else if (msg.type === 'reset' && typeof msg.key === 'string') {
          if (!KNOWN_KEYS.has(msg.key)) return;
          const folder = activeFolder();
          const cfg = vscode.workspace.getConfiguration('openps', scope === 'workspace' ? folder?.uri : undefined);
          const target = scope === 'workspace' && vscode.workspace.workspaceFolders?.length
            ? vscode.ConfigurationTarget.Workspace
            : vscode.ConfigurationTarget.Global;
          try {
            await cfg.update(msg.key, undefined, target);
            if (scope === 'workspace' && folder && cfg.inspect(msg.key)?.workspaceFolderValue !== undefined) {
              await cfg.update(msg.key, undefined, vscode.ConfigurationTarget.WorkspaceFolder);
            }
          } catch (err) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Could not reset openps.{0}: {1}', msg.key, String(err)));
          }
          postState();
        } else if (msg.type === 'copy' && typeof msg.key === 'string') {
          if (!KNOWN_KEYS.has(msg.key)) return;
          await vscode.env.clipboard.writeText(`openps.${msg.key}`);
          void vscode.window.setStatusBarMessage(vscode.l10n.t('Copied openps.{0}', msg.key), 2000);
        } else if (msg.type === 'picker' && typeof msg.command === 'string' && ALLOWED_PICKER_COMMANDS.has(msg.command)) {
          await vscode.commands.executeCommand(msg.command, scope);
          postState();
        } else if (msg.type === 'openJson') {
          await vscode.commands.executeCommand(
            scope === 'workspace' ? 'workbench.action.openWorkspaceSettingsFile' : 'workbench.action.openSettingsJson',
          );
        }
      } catch {
        // Ignore transient webview or shutdown errors
      }
    });
    panelSubs = [disposeSub, msgSub];
  };

  const cmd = vscode.commands.registerCommand('openps.openSettings', open);
  const onCfg = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('openps')) postState();
  });
  const onFolders = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    if ((vscode.workspace.workspaceFolders?.length ?? 0) === 0 && scope === 'workspace') {
      scope = 'user';
    }
    postState();
  });

  return {
    disposables: [
      cmd,
      onCfg,
      onFolders,
      new vscode.Disposable(() => {
        disposePanelSubs();
        panel?.dispose();
        panel = undefined;
      }),
    ],
    isOpen: () => panel !== undefined,
  };
}

function renderHtml(nonce: string): string {
  const sectionsJson = JSON.stringify(SECTIONS).replace(/</g, '\\u003c');
  const codesJson = JSON.stringify(DIAGNOSTIC_CODES);
  const ruleDocsJson = JSON.stringify(RULE_DESCRIPTIONS).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<title>OpenPS Settings</title>
<style nonce="${nonce}">
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 0; }
  .top { position: sticky; top: 0; z-index: 10; display: flex; gap: 8px; align-items: center; padding: 14px 20px; background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
  .top h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .search { flex: 1; padding: 6px 10px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 4px; }
  .scope button, .json-btn, .pick-btn, .mod-btn { padding: 5px 10px; background: transparent; color: var(--vscode-foreground); border: 1px solid var(--vscode-panel-border); border-radius: 4px; cursor: pointer; }
  .scope button.active, .mod-btn.active, .pick-btn:hover { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: var(--vscode-button-background); }
  .layout { display: grid; grid-template-columns: 200px 1fr; max-width: 1120px; margin: 0 auto; }
  nav { padding: 16px; border-right: 1px solid var(--vscode-panel-border); }
  nav a { display: block; padding: 6px 8px; color: var(--vscode-foreground); text-decoration: none; border-radius: 4px; margin-bottom: 4px; }
  nav a:hover { background: var(--vscode-list-hoverBackground); }
  main { padding: 20px; }
  section { margin-bottom: 28px; }
  .sub { color: var(--vscode-descriptionForeground); margin: 2px 0 14px; font-size: 12px; }
  .card { padding: 12px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin-bottom: 10px; background: var(--vscode-sideBar-background); }
  .card.modified { border-left: 3px solid var(--vscode-settings-modifiedItemIndicator, #007acc); }
  .dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--vscode-settings-modifiedItemIndicator, #007acc); margin-left: 6px; vertical-align: middle; }
  .key-pill { font-family: var(--vscode-editor-font-family); font-size: 11px; padding: 1px 6px; border-radius: 4px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); border: none; cursor: pointer; margin-left: 6px; opacity: 0.85; }
  .key-pill:hover { opacity: 1; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .inline-ctrl { display: flex; gap: 8px; align-items: center; }
  .desc { color: var(--vscode-descriptionForeground); font-size: 12px; margin: 4px 0 8px; }
  .rule-desc { color: var(--vscode-descriptionForeground); font-size: 11px; margin-left: 8px; }
  input[type=text], input[type=number], select { padding: 5px 8px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); border-radius: 4px; min-width: 240px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 12px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); font-size: 12px; }
  .chip button { border: none; background: transparent; color: inherit; cursor: pointer; }
  .reset { font-size: 11px; background: transparent; color: var(--vscode-textLink-foreground); border: none; cursor: pointer; }
  .empty { color: var(--vscode-descriptionForeground); padding: 24px 0; text-align: center; }
</style>
</head>
<body>
  <div class="top">
    <h1>OpenPS Settings</h1>
    <input id="search" class="search" type="text" placeholder="Search settings... (press / to focus)" />
    <button id="modOnly" class="mod-btn">Modified (0)</button>
    <div class="scope">
      <button id="scopeUser" class="active">User</button>
      <button id="scopeWs">Workspace</button>
    </div>
    <button id="openJson" class="json-btn">Open settings.json</button>
  </div>
  <div class="layout">
    <nav id="nav"></nav>
    <main id="main"></main>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const SECTIONS = ${sectionsJson};
  const CODES = ${codesJson};
  const RULE_DOCS = ${ruleDocsJson};
  let state = { scope: 'user', hasWorkspace: false, values: {}, modified: {} };
  let filter = '';
  let onlyModified = false;

  const nav = document.getElementById('nav');
  const main = document.getElementById('main');
  const search = document.getElementById('search');
  const modOnly = document.getElementById('modOnly');
  const scopeUser = document.getElementById('scopeUser');
  const scopeWs = document.getElementById('scopeWs');
  const openJson = document.getElementById('openJson');

  search.addEventListener('input', () => { filter = search.value.toLowerCase(); render(); });
  modOnly.addEventListener('click', () => { onlyModified = !onlyModified; modOnly.classList.toggle('active', onlyModified); render(); });
  scopeUser.addEventListener('click', () => vscode.postMessage({ type: 'scope', scope: 'user' }));
  scopeWs.addEventListener('click', () => vscode.postMessage({ type: 'scope', scope: 'workspace' }));
  openJson.addEventListener('click', () => vscode.postMessage({ type: 'openJson' }));

  window.addEventListener('keydown', (ev) => {
    if (ev.key === '/' && document.activeElement !== search && document.activeElement?.tagName !== 'INPUT') {
      ev.preventDefault();
      search.focus();
      search.select();
    } else if (ev.key === 'Escape' && filter) {
      search.value = '';
      filter = '';
      render();
    }
  });

  window.addEventListener('message', (e) => {
    if (e.data.type === 'state') {
      state = e.data;
      scopeUser.classList.toggle('active', state.scope === 'user');
      scopeWs.classList.toggle('active', state.scope === 'workspace');
      scopeWs.disabled = !state.hasWorkspace;
      render();
    }
  });

  function isModified(item) {
    return Boolean(state.modified && state.modified[item.key]);
  }

  function render() {
    const scrollY = window.scrollY;
    const focusedKey = document.activeElement?.dataset?.settingKey || '';
    const modCount = SECTIONS.reduce((acc, s) => acc + s.items.filter(isModified).length, 0);
    modOnly.textContent = 'Modified (' + modCount + ')';

    nav.innerHTML = '';
    main.innerHTML = '';
    let renderedCount = 0;

    for (const sec of SECTIONS) {
      const items = sec.items.filter(i => {
        if (onlyModified && !isModified(i)) return false;
        if (!filter) return true;
        return i.label.toLowerCase().includes(filter) || i.key.toLowerCase().includes(filter) || i.description.toLowerCase().includes(filter);
      });
      if (!items.length) continue;
      renderedCount += items.length;
      const secMod = items.some(isModified);
      const a = document.createElement('a');
      a.href = '#' + sec.id;
      a.textContent = sec.title;
      if (secMod) {
        const dot = document.createElement('span');
        dot.className = 'dot';
        dot.title = 'Modified';
        a.appendChild(dot);
      }
      nav.appendChild(a);

      const sEl = document.createElement('section');
      sEl.id = sec.id;
      const h2 = document.createElement('h2');
      h2.textContent = sec.title;
      const sub = document.createElement('div');
      sub.className = 'sub';
      sub.textContent = sec.subtitle;
      sEl.append(h2, sub);

      for (const item of items) {
        const val = state.values[item.key] ?? item.defaultValue;
        const mod = isModified(item);
        const card = document.createElement('div');
        card.className = mod ? 'card modified' : 'card';
        const head = document.createElement('div');
        head.className = 'row';
        const left = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = item.label;
        const keyBtn = document.createElement('button');
        keyBtn.className = 'key-pill';
        keyBtn.textContent = 'openps.' + item.key;
        keyBtn.title = 'Click to copy setting key';
        keyBtn.onclick = () => vscode.postMessage({ type: 'copy', key: item.key });
        left.append(title, keyBtn);
        const reset = document.createElement('button');
        reset.className = 'reset';
        reset.textContent = state.scope === 'workspace' ? 'Reset workspace override' : 'Reset to default';
        reset.style.visibility = mod ? 'visible' : 'hidden';
        reset.onclick = () => vscode.postMessage({ type: 'reset', key: item.key });
        head.append(left, reset);
        const desc = document.createElement('div');
        desc.className = 'desc';
        desc.textContent = item.description;
        card.append(head, desc);

        if (item.type === 'boolean') {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.dataset.settingKey = item.key;
          cb.checked = Boolean(val);
          cb.onchange = () => vscode.postMessage({ type: 'set', key: item.key, value: cb.checked });
          card.appendChild(cb);
        } else if (item.type === 'string' || item.type === 'number') {
          const wrap = document.createElement('div');
          wrap.className = 'inline-ctrl';
          const inp = document.createElement('input');
          inp.type = item.type === 'number' ? 'number' : 'text';
          inp.dataset.settingKey = item.key;
          inp.value = String(val ?? '');
          if (item.min !== undefined) inp.min = String(item.min);
          if (item.placeholder) inp.placeholder = item.placeholder;
          inp.onchange = () => {
            if (item.type === 'number') {
              if (!inp.value.trim()) { render(); return; }
              const n = Number(inp.value);
              if (!Number.isFinite(n)) { render(); return; }
              const iv = Math.floor(n);
              vscode.postMessage({ type: 'set', key: item.key, value: item.min !== undefined ? Math.max(item.min, iv) : iv });
            } else {
              vscode.postMessage({ type: 'set', key: item.key, value: inp.value });
            }
          };
          wrap.appendChild(inp);
          if (item.pickerCommand) {
            const pBtn = document.createElement('button');
            pBtn.className = 'pick-btn';
            pBtn.textContent = item.pickerLabel || 'Select...';
            pBtn.onclick = () => vscode.postMessage({ type: 'picker', command: item.pickerCommand });
            wrap.appendChild(pBtn);
          }
          card.appendChild(wrap);
        } else if (item.type === 'enum') {
          const sel = document.createElement('select');
          sel.dataset.settingKey = item.key;
          for (const opt of item.options || []) {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            o.selected = val === opt.value;
            sel.appendChild(o);
          }
          sel.onchange = () => vscode.postMessage({ type: 'set', key: item.key, value: sel.value });
          card.appendChild(sel);
        } else if (item.type === 'stringArray') {
          const arr = Array.isArray(val) ? [...val] : [];
          const chips = document.createElement('div');
          chips.className = 'chips';
          arr.forEach((entry, idx) => {
            const chip = document.createElement('span');
            chip.className = 'chip';
            chip.textContent = entry;
            const x = document.createElement('button');
            x.textContent = '\u00D7';
            x.onclick = () => {
              const nextArr = arr.filter((_, i) => i !== idx);
              vscode.postMessage({ type: 'set', key: item.key, value: nextArr });
            };
            chip.appendChild(x);
            chips.appendChild(chip);
          });
          const add = document.createElement('input');
          add.type = 'text';
          add.dataset.settingKey = item.key;
          add.placeholder = 'Add ' + (item.placeholder || 'value') + ' and press Enter';
          add.onkeydown = (ev) => {
            if (ev.key === 'Enter' && add.value.trim()) {
              const v = add.value.trim();
              if (!arr.includes(v)) {
                arr.push(v);
                vscode.postMessage({ type: 'set', key: item.key, value: arr });
              }
              add.value = '';
            }
          };
          card.append(chips, add);
        } else if (item.type === 'severityMap') {
          const map = (val && typeof val === 'object') ? { ...val } : {};
          for (const code of CODES) {
            const r = document.createElement('div');
            r.className = 'row';
            r.style.marginBottom = '4px';
            const leftCol = document.createElement('div');
            const lbl = document.createElement('strong');
            lbl.style.fontSize = '12px';
            lbl.textContent = code;
            const rdesc = document.createElement('span');
            rdesc.className = 'rule-desc';
            rdesc.textContent = RULE_DOCS[code] || '';
            leftCol.append(lbl, rdesc);
            const sel = document.createElement('select');
            sel.dataset.settingKey = item.key + ':' + code;
            for (const lvl of ['', 'error', 'warning', 'information', 'hint', 'off']) {
              const o = document.createElement('option');
              o.value = lvl;
              o.textContent = lvl || 'Default';
              o.selected = (map[code] || '') === lvl;
              sel.appendChild(o);
            }
            sel.onchange = () => {
              if (!sel.value) delete map[code];
              else map[code] = sel.value;
              vscode.postMessage({ type: 'set', key: item.key, value: map });
            };
            r.append(leftCol, sel);
            card.appendChild(r);
          }
        }
        sEl.appendChild(card);
      }
      main.appendChild(sEl);
    }

    if (renderedCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = onlyModified ? 'No modified settings match your filter.' : 'No settings match your search.';
      main.appendChild(empty);
    }

    window.scrollTo(0, scrollY);
    if (focusedKey) {
      const controls = main.querySelectorAll('[data-setting-key]');
      for (const el of controls) {
        if (el.dataset.settingKey === focusedKey) {
          el.focus();
          break;
        }
      }
    }
  }

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
