/**
 * Exposes OpenPS's PowerShell static analysis, navigation, refactoring, and
 * Workspace-Trust-gated test/PSSA tools through both:
 * 1. VS Code native `languageModelTools` (`vscode.lm.registerTool`, ^1.95.0)
 * 2. A bundled loopback Streamable HTTP MCP server (`vscode.lm.registerMcpServerDefinitionProvider`
 *    + `vscode.McpHttpServerDefinition`, feature-detected for VS Code 1.101.0+).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import type { Expr } from './core/ast';
import { expandAllAliases } from './core/actions';
import { checkDoc, type Problem, type ProblemSeverity } from './core/checks';
import { compileErrors } from './core/compile';
import { formatPowerShell, type BraceStyle } from './core/format';
import { findRootHashtable, parseManifestDoc } from './core/manifest';
import { discoverPesterTests, isPesterTestFile, parsePesterXml, type PesterTestNode } from './core/pester';
import { escapePsSingle } from './core/runtime';
import { formatSymSignature, openDoc, type OpenDoc } from './core/service';
import type { Sym } from './core/symbols';
import { parseScriptAnalyzerJson, rewriteEdits } from './core/tools';
import { effectiveTargetVersion, versionErrors } from './core/versions';
import {
  activeFolder,
  attachExitGrace,
  discoverRuntimes,
  isUncPath,
  killProcessTree,
  readBoundedFileText,
  readStringSetting,
  removeTempDirAsync,
  resolvePowerShellExecutable,
} from './launchpad';
import {
  extractToolResultText,
  OpenPsMcpServer,
  type McpToolAnnotations,
  type McpToolDefinition,
} from './mcpServer';
import { findPssaSettingsFile } from './tools';
import { isIndexableUri, isUnderDir, type Workspace } from './workspace';

export const OPENPS_MCP_PROVIDER_ID = 'openps.mcpServer';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_SUBPROCESS_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_EXEC = 2;
const PS_EXT_RE = /\.(?:ps1|psm1|psd1)$/i;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTF8_PREAMBLE = `$ProgressPreference = 'SilentlyContinue'; $OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { [Console]::OutputEncoding = $OutputEncoding } catch {}; `;

function collectManifestStringLiterals(expr: Expr, out: string[]): void {
  if (expr.kind === 'LiteralExpr' && expr.litKind === 'string' && typeof expr.value === 'string') {
    out.push(expr.value);
  } else if (expr.kind === 'ArrayExpr') {
    for (const el of expr.elements) collectManifestStringLiterals(el, out);
  } else if (expr.kind === 'ParenExpr' && expr.expr) {
    collectManifestStringLiterals(expr.expr, out);
  }
}

interface McpHttpServerDefinitionCtor {
  new (
    label: string,
    uri: vscode.Uri,
    headers?: Record<string, string>,
    version?: string,
  ): unknown;
}

interface McpServerDefinitionProviderLike {
  onDidChangeMcpServerDefinitions?: vscode.Event<void>;
  provideMcpServerDefinitions(token: vscode.CancellationToken): Promise<unknown[]> | unknown[];
  resolveMcpServerDefinition?(server: unknown, token: vscode.CancellationToken): Promise<unknown> | unknown;
}

interface VscodeLmRuntime {
  McpHttpServerDefinition?: McpHttpServerDefinitionCtor;
  LanguageModelToolResult?: new (content: unknown[]) => unknown;
  LanguageModelTextPart?: new (value: string) => unknown;
  lm?: {
    registerTool?: (name: string, tool: {
      invoke(
        options: { input: Record<string, unknown>; toolInvocationToken?: unknown },
        token: vscode.CancellationToken,
      ): Promise<unknown> | unknown;
    }) => vscode.Disposable;
    registerMcpServerDefinitionProvider?: (
      id: string,
      provider: McpServerDefinitionProviderLike,
    ) => vscode.Disposable;
  };
}

interface ToolSpec {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
  run(args: Record<string, unknown>, token: vscode.CancellationToken): Promise<unknown>;
}

async function isInWorkspaceReal(fsPath: string): Promise<boolean> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) return false;
  let realTarget = fsPath;
  try {
    realTarget = await realpath(fsPath);
  } catch {
    // File may not exist yet; check its parent directory for symlink escapes
    try {
      realTarget = join(await realpath(dirname(fsPath)), basename(fsPath));
    } catch {
      realTarget = fsPath;
    }
  }
  for (const f of folders) {
    if (f.uri.scheme !== 'file') continue;
    let realRoot = f.uri.fsPath;
    try {
      realRoot = await realpath(f.uri.fsPath);
    } catch { /* fall back to raw folder path */ }
    if (isUnderDir(fsPath, f.uri.fsPath) && isUnderDir(realTarget, realRoot)) {
      return true;
    }
  }
  return false;
}

async function resolveFilePath(raw: unknown): Promise<{ ok: true; fsPath: string } | { ok: false; error: string }> {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Missing required filePath parameter.' };
  }
  const trimmed = raw.trim();
  const base = activeFolder()?.uri.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const full = isAbsolute(trimmed) ? resolve(trimmed) : (base ? resolve(base, trimmed) : resolve(trimmed));
  if (isUncPath(full)) {
    return { ok: false, error: 'UNC network paths are blocked for security.' };
  }
  if (!(await isInWorkspaceReal(full))) {
    const allowBtn = vscode.l10n.t('Allow');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('An AI agent requested access to a file outside the current workspace: {0}', full),
      { modal: true },
      allowBtn,
    );
    if (choice !== allowBtn) {
      return { ok: false, error: 'User declined access to a file outside the workspace.' };
    }
  }
  return { ok: true, fsPath: full };
}

async function loadOpenDocForPath(workspace: Workspace, fsPath: string): Promise<{ uri: vscode.Uri; open: OpenDoc; td?: vscode.TextDocument } | undefined> {
  const norm = resolve(fsPath).toLowerCase();
  const existingTd = vscode.workspace.textDocuments.find(
    (d) => d.uri.scheme === 'file' && resolve(d.uri.fsPath).toLowerCase() === norm,
  );
  if (existingTd) {
    return { uri: existingTd.uri, open: workspace.doc(existingTd), td: existingTd };
  }
  const uri = vscode.Uri.file(fsPath);
  const indexed = await workspace.getDocByUri(uri.toString());
  if (indexed) return { uri, open: indexed };
  const text = await readBoundedFileText(fsPath, MAX_READ_BYTES);
  if (text === undefined) return undefined;
  return { uri, open: openDoc(uri.toString(), text, false) };
}

function computeFileProblems(
  workspace: Workspace,
  open: OpenDoc,
  uri: vscode.Uri,
): Array<{ code: string; severity: Problem['severity']; start: number; end: number; message: string }> {
  const cfg = vscode.workspace.getConfiguration('openps', uri);
  const problems: Array<{ code: string; severity: Problem['severity']; start: number; end: number; message: string }> = [];
  for (const err of open.doc.errors) {
    problems.push({ code: 'syntax', severity: 'error', start: err.start, end: err.end, message: err.message });
  }
  if (problems.length === 0) {
    for (const c of compileErrors(open.doc)) {
      problems.push({ code: 'compile', severity: 'error', start: c.start, end: c.end, message: c.message });
    }
    const configuredVer = readStringSetting(cfg, 'powershell.targetVersion');
    const manifest = uri.scheme === 'file' ? workspace.manifestFor(uri) : undefined;
    const targetVer = effectiveTargetVersion(open.doc, configuredVer, manifest, workspace.getDetectedRuntimeVersion());
    for (const v of versionErrors(open.doc, targetVer)) {
      problems.push({ code: 'ps-version', severity: 'error', start: v.start, end: v.end, message: v.message });
    }
    if (cfg.get<boolean>('diagnostics.problems', true)) {
      const sevOverrides = cfg.get<Record<string, ProblemSeverity>>('diagnostics.severity', {});
      problems.push(...checkDoc(open.doc, workspace.index, sevOverrides));
    }
  }
  if (uri.scheme === 'file' && uri.fsPath.toLowerCase().endsWith('.psd1')) {
    if (parseManifestDoc(open.doc, basename(uri.fsPath))) {
      const ht = findRootHashtable(open.doc);
      if (ht) {
        for (const entry of ht.entries) {
          const k = entry.key.toLowerCase();
          if (k === 'guid' && entry.value.kind === 'LiteralExpr' && typeof entry.value.value === 'string') {
            if (!GUID_RE.test(entry.value.value.trim())) {
              problems.push({
                code: 'manifest-guid',
                severity: 'warning',
                start: entry.value.start,
                end: entry.value.end,
                message: `Invalid module GUID '${entry.value.value}'. Expected standard UUID format.`,
              });
            }
          } else if (k === 'functionstoexport' || k === 'cmdletstoexport' || k === 'variablestoexport' || k === 'aliasestoexport') {
            const lits: string[] = [];
            collectManifestStringLiterals(entry.value, lits);
            if (lits.includes('*')) {
              problems.push({
                code: k === 'functionstoexport' ? 'manifest-wildcard-export' : 'manifest-wildcard-empty',
                severity: 'information',
                start: entry.value.start,
                end: entry.value.end,
                message: `Wildcard ${entry.key} = '*' slows module discovery. List exported items explicitly or use @().`,
              });
            }
          }
        }
      }
    }
  }
  return problems;
}

function serializePesterNodes(workspace: Workspace, open: OpenDoc, nodes: readonly PesterTestNode[]): unknown[] {
  return nodes.map((n) => {
    const r = workspace.rangeOf(open, n.span);
    return {
      kind: n.kind,
      name: n.name,
      line: r.start.line + 1,
      endLine: r.end.line + 1,
      ...(n.children.length > 0 ? { children: serializePesterNodes(workspace, open, n.children) } : {}),
    };
  });
}

function serializeSym(sym: Sym): Record<string, unknown> {
  const uri = vscode.Uri.parse(sym.uri);
  return {
    name: sym.name,
    fqn: sym.fqn,
    kind: sym.kind,
    file: uri.scheme === 'file' ? uri.fsPath : sym.uri,
    line: sym.nameLine + 1,
    column: sym.nameCol + 1,
    ...(sym.container ? { container: sym.container } : {}),
    ...(sym.returnType ? { returnType: sym.returnType } : {}),
    ...(sym.type ? { type: sym.type } : {}),
    ...(sym.params && sym.params.length > 0 ? {
      params: sym.params.map((p) => ({
        name: p.name,
        ...(p.type ? { type: p.type } : {}),
        ...(p.mandatory ? { mandatory: true } : {}),
      })),
    } : {}),
    ...(sym.isStub ? { isStub: true } : {}),
  };
}

function cancellationTokenFromAbortSignal(signal: AbortSignal): {
  token: vscode.CancellationToken;
  dispose(): void;
} {
  const source = new vscode.CancellationTokenSource();
  if (signal.aborted) source.cancel();
  const onAbort = () => source.cancel();
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    token: source.token,
    dispose: () => {
      signal.removeEventListener('abort', onAbort);
      source.dispose();
    },
  };
}

interface ExecPool {
  activeProcs: Set<ChildProcess>;
  withSlot<T>(fn: () => Promise<T>): Promise<T>;
  dispose(): void;
}

function createExecPool(): ExecPool {
  const activeProcs = new Set<ChildProcess>();
  const queue: Array<() => void> = [];
  let active = 0;
  let disposed = false;

  return {
    activeProcs,
    async withSlot<T>(fn: () => Promise<T>): Promise<T> {
      if (disposed) return fn();
      if (active >= MAX_CONCURRENT_EXEC) {
        await new Promise<void>((res) => queue.push(res));
        if (disposed) return fn();
      } else {
        active++;
      }
      try {
        return await fn();
      } finally {
        if (disposed) {
          active = Math.max(0, active - 1);
        } else {
          const next = queue.shift();
          if (next) next();
          else active--;
        }
      }
    },
    dispose(): void {
      disposed = true;
      const waiters = queue.splice(0);
      for (const wake of waiters) wake();
      for (const proc of activeProcs) killProcessTree(proc);
      activeProcs.clear();
    },
  };
}

async function runPowerShellCommand(
  pool: ExecPool,
  executable: string,
  psScript: string,
  cwd: string,
  timeoutMs: number,
  token: vscode.CancellationToken,
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean; overflowed: boolean }> {
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return pool.withSlot(() => new Promise((resolveOut) => {
    if (token.isCancellationRequested) {
      resolveOut({ stdout: '', stderr: 'Cancelled', code: -1, timedOut: false, overflowed: false });
      return;
    }
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let proc: ChildProcess;
    try {
      proc = spawn(executable, ['-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      resolveOut({ stdout: '', stderr: String(err), code: -1, timedOut: false, overflowed: false });
      return;
    }
    pool.activeProcs.add(proc);
    const cancelSub = token.onCancellationRequested(() => killProcessTree(proc));
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, timeoutMs);
    timer.unref();
    let clearGrace: (() => void) | undefined;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearGrace?.();
      cancelSub.dispose();
      pool.activeProcs.delete(proc);
      if (!overflowed) stdout += outDec.end();
      stderr += errDec.end();
      resolveOut({ stdout: overflowed ? '' : stdout, stderr, code, timedOut, overflowed });
    };
    clearGrace = attachExitGrace(proc, (code) => finish(code));
    proc.stdout?.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_SUBPROCESS_STDOUT_BYTES) {
        if (!overflowed) {
          overflowed = true;
          stdout = '';
          killProcessTree(proc);
        }
        return;
      }
      stdout += outDec.write(chunk);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr += errDec.write(chunk);
    });
    proc.on('close', (code) => finish(code));
    proc.on('error', () => finish(-1));
  }));
}

function buildToolSpecs(workspace: Workspace, execPool: ExecPool): ToolSpec[] {
  return [
    {
      name: 'openps_getDiagnostics',
      title: 'OpenPS: Get Diagnostics',
      description: 'Run OpenPS static analysis (syntax, compile, PowerShell 5.1-7.5 version checks, built-in lints, and .psd1 manifest checks) on a file (using live unsaved edits if open) or across the workspace without executing any scripts.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a PowerShell file (.ps1, .psm1, .psd1). Omit to check all indexed workspace files.' },
          maxFindings: { type: 'number', description: 'Maximum diagnostics to return (default 200).' },
        },
      },
      annotations: { title: 'OpenPS: Get Diagnostics', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args, token) {
        await workspace.ready;
        const limit = Math.max(1, Math.min(1000, typeof args.maxFindings === 'number' ? Math.floor(args.maxFindings) : 200));
        const findings: unknown[] = [];
        let filesChecked = 0;

        const collectFor = (uri: vscode.Uri, open: OpenDoc) => {
          filesChecked++;
          const probs = computeFileProblems(workspace, open, uri);
          for (const p of probs) {
            if (findings.length >= limit) break;
            const r = workspace.rangeOf(open, p);
            findings.push({
              file: uri.scheme === 'file' ? uri.fsPath : uri.toString(),
              line: r.start.line + 1,
              column: r.start.character + 1,
              endLine: r.end.line + 1,
              endColumn: r.end.character + 1,
              severity: p.severity,
              code: p.code,
              message: p.message,
            });
          }
        };

        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          const loaded = await loadOpenDocForPath(workspace, resolved.fsPath);
          if (!loaded) return { error: `Could not read file: ${resolved.fsPath}` };
          collectFor(loaded.uri, loaded.open);
        } else {
          workspace.flush();
          const uris = [...workspace.index.files.keys()].filter((u) => !workspace.isStub(u));
          for (const uriStr of uris) {
            if (token.isCancellationRequested || findings.length >= limit) break;
            const uri = vscode.Uri.parse(uriStr);
            if (!isIndexableUri(uri)) continue;
            const open = await workspace.getDocByUri(uriStr);
            if (open) collectFor(uri, open);
          }
        }
        return { filesChecked, totalFindings: findings.length, truncated: findings.length >= limit, findings };
      },
    },
    {
      name: 'openps_listSymbols',
      title: 'OpenPS: List Symbols',
      description: 'List PowerShell functions, filters, classes, enums, methods, properties, parameters, and aliases in a specific file or across the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a PowerShell file. Omit to search across the workspace.' },
          query: { type: 'string', description: 'Optional substring/fuzzy filter on symbol name.' },
          includeStubs: { type: 'boolean', description: 'Include built-in PowerShell/Pester/.NET stub symbols (default false).' },
          limit: { type: 'number', description: 'Maximum symbols to return (default 150).' },
        },
      },
      annotations: { title: 'OpenPS: List Symbols', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        await workspace.ready;
        workspace.flush();
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        const includeStubs = args.includeStubs === true;
        const limit = Math.max(1, Math.min(500, typeof args.limit === 'number' ? Math.floor(args.limit) : 150));

        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          const loaded = await loadOpenDocForPath(workspace, resolved.fsPath);
          if (!loaded) return { error: `Could not read file: ${resolved.fsPath}` };
          const qLower = query.toLowerCase();
          const syms = loaded.open.info.symbols
            .filter((s) => s.kind !== 'parameter' && s.kind !== 'variable' && (!qLower || s.name.toLowerCase().includes(qLower)))
            .slice(0, limit)
            .map(serializeSym);
          const aliases = loaded.open.info.aliases
            .filter((a) => !qLower || a.alias.toLowerCase().includes(qLower) || a.target.toLowerCase().includes(qLower))
            .map((a) => ({ alias: a.alias, target: a.target }));
          return { file: resolved.fsPath, symbols: syms, aliases };
        }

        let syms: Sym[];
        if (query) {
          syms = workspace.service.workspaceSymbols(query, limit * 2)
            .filter((s) => includeStubs || !s.isStub)
            .slice(0, limit);
        } else {
          syms = [];
          for (const [uriStr, info] of workspace.index.files) {
            if (!includeStubs && workspace.isStub(uriStr)) continue;
            for (const s of info.symbols) {
              if (s.kind === 'parameter' || s.kind === 'variable') continue;
              syms.push(s);
              if (syms.length >= limit) break;
            }
            if (syms.length >= limit) break;
          }
        }
        return { count: syms.length, symbols: syms.map(serializeSym) };
      },
    },
    {
      name: 'openps_inspectSymbol',
      title: 'OpenPS: Inspect Symbol',
      description: 'Inspect Quick Info, parameter signatures, comment-based help, and inferred types for a PowerShell symbol at a 1-based (line, column) position or by name (works for workspace symbols and built-in PowerShell/Pester/.NET stubs).',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to a PowerShell file (required when inspecting by line/column).' },
          line: { type: 'number', description: '1-based line number.' },
          column: { type: 'number', description: '1-based column number.' },
          name: { type: 'string', description: 'Symbol or cmdlet/alias name to inspect across workspace and built-in stubs.' },
        },
      },
      annotations: { title: 'OpenPS: Inspect Symbol', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        await workspace.ready;
        workspace.flush();
        if (typeof args.filePath === 'string' && args.filePath.trim() && typeof args.line === 'number') {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          const loaded = await loadOpenDocForPath(workspace, resolved.fsPath);
          if (!loaded) return { error: `Could not read file: ${resolved.fsPath}` };
          const pos = new vscode.Position(Math.max(0, Math.floor(args.line) - 1), Math.max(0, Math.floor(typeof args.column === 'number' ? args.column : 1) - 1));
          const off = workspace.offsetOf(loaded.open, pos);
          const hover = workspace.service.hover(loaded.open, off);
          const target = workspace.service.resolve(loaded.open, off);
          return {
            found: Boolean(hover || target),
            hoverMarkdown: hover?.markdown ?? null,
            resolvedKind: target?.kind ?? null,
            symbols: target?.kind === 'sym' ? [serializeSym(target.sym)] : [],
          };
        }
        if (typeof args.name === 'string' && args.name.trim()) {
          const key = args.name.trim().toLowerCase();
          const aliasDecls = workspace.index.aliases.get(key) ?? [];
          const direct = workspace.index.byName.get(key) ?? [];
          const resolvedFromAlias = aliasDecls.flatMap((a) => workspace.index.byName.get(a.target.toLowerCase()) ?? []);
          const matches = [...direct, ...resolvedFromAlias];
          return {
            name: args.name.trim(),
            aliases: aliasDecls.map((a) => ({ alias: a.alias, target: a.target })),
            matches: matches.slice(0, 20).map((s) => ({
              ...serializeSym(s),
              signature: formatSymSignature(s),
              ...(s.help?.synopsis ? { synopsis: s.help.synopsis } : {}),
            })),
          };
        }
        return { error: 'Provide either (filePath, line, column) or name.' };
      },
    },
    {
      name: 'openps_findReferences',
      title: 'OpenPS: Find References',
      description: 'Find semantic cross-file definition and references for a PowerShell symbol (case-insensitive, alias-aware, splatting-aware) at a 1-based (line, column) position or by symbol name.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path to a PowerShell file (required when resolving by line/column).' },
          line: { type: 'number', description: '1-based line number.' },
          column: { type: 'number', description: '1-based column number.' },
          name: { type: 'string', description: 'Optional symbol name to find references for without a file position.' },
          limit: { type: 'number', description: 'Maximum reference locations to return (default 200).' },
        },
      },
      annotations: { title: 'OpenPS: Find References', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args, token) {
        await workspace.ready;
        workspace.flush();
        const limit = Math.max(1, Math.min(1000, typeof args.limit === 'number' ? Math.floor(args.limit) : 200));

        let targetUri: vscode.Uri | undefined;
        let targetPos: vscode.Position | undefined;

        if (typeof args.filePath === 'string' && args.filePath.trim() && typeof args.line === 'number') {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          targetUri = vscode.Uri.file(resolved.fsPath);
          targetPos = new vscode.Position(Math.max(0, Math.floor(args.line) - 1), Math.max(0, Math.floor(typeof args.column === 'number' ? args.column : 1) - 1));
        } else if (typeof args.name === 'string' && args.name.trim()) {
          const key = args.name.trim().toLowerCase();
          const sym = (workspace.index.byName.get(key) ?? []).find((s) => !s.isStub);
          if (!sym) return { found: false, references: [] };
          targetUri = vscode.Uri.parse(sym.uri);
          targetPos = new vscode.Position(sym.nameLine, sym.nameCol);
        } else {
          return { error: 'Provide either (filePath, line, column) or name.' };
        }

        const loaded = await loadOpenDocForPath(workspace, targetUri.fsPath);
        if (!loaded) return { error: `Could not read file: ${targetUri.fsPath}` };
        const off = workspace.offsetOf(loaded.open, targetPos);
        const res = workspace.service.resolve(loaded.open, off);
        if (!res) return { found: false, references: [] };

        const hits: Array<{ file: string; line: number; column: number; isWrite: boolean }> = [];
        const addHits = (d: OpenDoc) => {
          const u = vscode.Uri.parse(d.info.uri);
          const f = u.scheme === 'file' ? u.fsPath : d.info.uri;
          for (const h of workspace.service.referencesInDoc(d, res)) {
            if (hits.length >= limit) break;
            const r = workspace.rangeOf(d, h);
            hits.push({ file: f, line: r.start.line + 1, column: r.start.character + 1, isWrite: h.isWrite });
          }
        };

        if (res.kind === 'local' || res.kind === 'param') {
          addHits(loaded.open);
        } else {
          const searchWords = new Set<string>();
          if (res.kind === 'sym') {
            searchWords.add(res.sym.name);
            const aliases = workspace.index.aliasesByTarget.get(res.sym.key);
            if (aliases) for (const a of aliases) searchWords.add(a);
          } else if (res.kind === 'objprop') {
            searchWords.add(res.propName);
          } else if (res.kind === 'env') {
            searchWords.add(res.name);
          }
          await workspace.eachMentioningAny([...searchWords], (d) => {
            if (hits.length < limit) addHits(d);
          }, token);
        }

        return { found: true, kind: res.kind, count: hits.length, truncated: hits.length >= limit, references: hits };
      },
    },
    {
      name: 'openps_getModuleInfo',
      title: 'OpenPS: Get Module Info',
      description: 'Inspect PowerShell module manifests (.psd1), exported functions/cmdlets/aliases, required modules, and workspace dot-source/import dependencies.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a .psd1, .psm1, or .ps1 file. Omit to list all workspace manifests.' },
        },
      },
      annotations: { title: 'OpenPS: Get Module Info', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        await workspace.ready;
        workspace.flush();
        const serializeManifest = (m: ReturnType<typeof workspace.manifestFor>) => {
          if (!m) return null;
          const u = vscode.Uri.parse(m.uri);
          return {
            name: m.name,
            file: u.scheme === 'file' ? u.fsPath : m.uri,
            moduleVersion: m.moduleVersion ?? null,
            rootModule: m.rootModule ?? null,
            powerShellVersion: m.powerShellVersion ?? null,
            functionsToExport: m.functionsToExport,
            cmdletsToExport: m.cmdletsToExport,
            aliasesToExport: m.aliasesToExport,
            requiredModules: m.requiredModules,
          };
        };

        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          const uri = vscode.Uri.file(resolved.fsPath);
          const loaded = await loadOpenDocForPath(workspace, resolved.fsPath);
          const manifest = workspace.manifestFor(uri);
          const info = loaded?.open.info;
          return {
            file: resolved.fsPath,
            manifest: serializeManifest(manifest),
            dotSources: info?.dotSources ?? [],
            usings: info?.usings ?? [],
            exports: info?.exports ?? [],
            requires: info?.requires ?? null,
          };
        }

        const manifests = [...workspace.index.manifests.values()].map((m) => serializeManifest(m));
        return { count: manifests.length, manifests };
      },
    },
    {
      name: 'openps_listPesterTests',
      title: 'OpenPS: List Pester Tests',
      description: 'Discover Pester Describe/Context/It test blocks and line numbers using pure static AST analysis without executing any PowerShell scripts.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a *.Tests.ps1 file. Omit to list all Pester test files in the workspace.' },
        },
      },
      annotations: { title: 'OpenPS: List Pester Tests', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args, token) {
        await workspace.ready;
        workspace.flush();
        const files: Array<{ file: string; tests: unknown[] }> = [];

        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          const loaded = await loadOpenDocForPath(workspace, resolved.fsPath);
          if (!loaded) return { error: `Could not read file: ${resolved.fsPath}` };
          const nodes = discoverPesterTests(loaded.open.doc);
          files.push({ file: resolved.fsPath, tests: serializePesterNodes(workspace, loaded.open, nodes) });
        } else {
          for (const uriStr of workspace.index.files.keys()) {
            if (token.isCancellationRequested) break;
            if (workspace.isStub(uriStr)) continue;
            const u = vscode.Uri.parse(uriStr);
            if (u.scheme !== 'file' || !isPesterTestFile(u.fsPath)) continue;
            const open = await workspace.getDocByUri(uriStr);
            if (!open) continue;
            const nodes = discoverPesterTests(open.doc);
            if (nodes.length > 0) {
              files.push({ file: u.fsPath, tests: serializePesterNodes(workspace, open, nodes) });
            }
          }
        }
        return { testFiles: files.length, files };
      },
    },
    {
      name: 'openps_listRuntimes',
      title: 'OpenPS: List PowerShell Runtimes',
      description: 'List installed PowerShell runtimes discovered on this machine (PowerShell 7+, Preview, Windows PowerShell 5.1) along with the active selected runtime and target version setting.',
      inputSchema: {
        type: 'object',
        properties: {
          refresh: { type: 'boolean', description: 'Force re-probing installed runtimes instead of using cached results (default false).' },
        },
      },
      annotations: { title: 'OpenPS: List PowerShell Runtimes', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        const force = args.refresh === true;
        const folder = activeFolder();
        const all = await discoverRuntimes(force);
        const active = await resolvePowerShellExecutable(folder?.uri, false);
        const targetVersion = readStringSetting(vscode.workspace.getConfiguration('openps', folder?.uri), 'powershell.targetVersion') || 'auto';
        return {
          active: active ? {
            executable: active.executable,
            edition: active.edition,
            version: active.version ?? null,
            source: active.source ?? null,
          } : null,
          targetVersion,
          runtimes: all.map((r) => ({
            executable: r.executable,
            edition: r.edition,
            version: r.version ?? null,
            arch: r.arch ?? null,
            isPreview: Boolean(r.isPreview),
            source: r.source ?? null,
          })),
        };
      },
    },
    {
      name: 'openps_formatDocument',
      title: 'OpenPS: Format Document',
      description: 'Format a PowerShell file using OpenPS token-verified formatting (OTBS/Allman/Stroustrup/Keep + hashtable alignment) and apply changes via WorkspaceEdit (supports dryRun).',
      inputSchema: {
        type: 'object',
        required: ['filePath'],
        properties: {
          filePath: { type: 'string', description: 'Path to the PowerShell file to format.' },
          dryRun: { type: 'boolean', description: 'If true, return edit count without modifying the file (default false).' },
        },
      },
      annotations: { title: 'OpenPS: Format Document', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        const resolved = await resolveFilePath(args.filePath);
        if (!resolved.ok) return { error: resolved.error };
        const td = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.fsPath));
        if (!PS_EXT_RE.test(resolved.fsPath) && td.languageId !== 'powershell') {
          return { error: `Refused to format non-PowerShell file: ${resolved.fsPath}` };
        }
        const startVersion = td.version;
        const open = workspace.doc(td);
        if (open.doc.errors.length > 0) {
          return { error: 'Refused to format: file contains syntax errors.', syntaxErrors: open.doc.errors.length };
        }
        const cfg = vscode.workspace.getConfiguration('openps', td.uri);
        const braces = cfg.get<BraceStyle>('format.braces', 'otbs');
        const alignProperties = cfg.get<boolean>('format.alignProperties', true);
        const editorCfg = vscode.workspace.getConfiguration('editor', td.uri);
        const tabSize = editorCfg.get<number>('tabSize', 4);
        const insertSpaces = editorCfg.get<boolean>('insertSpaces', true);
        const original = td.getText();
        const formatted = formatPowerShell(original, { tabSize, insertSpaces, braces, alignProperties });
        if (formatted === undefined || formatted === original) {
          return { file: resolved.fsPath, changed: false, edits: 0 };
        }
        const edits = rewriteEdits(original, formatted);
        if (args.dryRun === true) {
          return { file: resolved.fsPath, changed: edits.length > 0, dryRun: true, edits: edits.length };
        }
        if (td.version !== startVersion) {
          return { error: 'Document changed concurrently before edits could be applied; retry.' };
        }
        const we = new vscode.WorkspaceEdit();
        for (const e of edits) {
          we.replace(td.uri, new vscode.Range(td.positionAt(e.start), td.positionAt(e.end)), e.newText);
        }
        const applied = await vscode.workspace.applyEdit(we);
        return { file: resolved.fsPath, changed: applied, edits: edits.length };
      },
    },
    {
      name: 'openps_expandAliases',
      title: 'OpenPS: Expand Aliases',
      description: 'Replace PowerShell cmdlet aliases (gci, %, ?, ft, sls, etc.) with canonical cmdlet names across a file using AST-aware edits (supports dryRun).',
      inputSchema: {
        type: 'object',
        required: ['filePath'],
        properties: {
          filePath: { type: 'string', description: 'Path to the PowerShell file.' },
          dryRun: { type: 'boolean', description: 'If true, preview replacements without editing the file (default false).' },
        },
      },
      annotations: { title: 'OpenPS: Expand Aliases', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run(args) {
        await workspace.ready;
        const resolved = await resolveFilePath(args.filePath);
        if (!resolved.ok) return { error: resolved.error };
        const td = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.fsPath));
        if (!PS_EXT_RE.test(resolved.fsPath) && td.languageId !== 'powershell') {
          return { error: `Refused to expand aliases in non-PowerShell file: ${resolved.fsPath}` };
        }
        const startVersion = td.version;
        const open = workspace.doc(td);
        const edits = expandAllAliases(open.doc, workspace.index);
        if (edits.length === 0) {
          return { file: resolved.fsPath, changed: false, replacements: [] };
        }
        const summary = edits.map((e) => ({
          line: workspace.rangeOf(open, e).start.line + 1,
          from: open.doc.text.slice(e.start, e.end),
          to: e.newText,
        }));
        if (args.dryRun === true) {
          return { file: resolved.fsPath, changed: true, dryRun: true, count: summary.length, replacements: summary };
        }
        if (td.version !== startVersion) {
          return { error: 'Document changed concurrently before edits could be applied; retry.' };
        }
        const we = new vscode.WorkspaceEdit();
        for (const e of edits) {
          we.replace(td.uri, workspace.rangeOf(open, e), e.newText);
        }
        const applied = await vscode.workspace.applyEdit(we);
        return { file: resolved.fsPath, changed: applied, count: summary.length, replacements: summary };
      },
    },
    {
      name: 'openps_renameSymbol',
      title: 'OpenPS: Rename Symbol',
      description: 'Semantically rename a PowerShell function, class, parameter, or variable across the workspace using AST-backed rename and WorkspaceEdit (supports dryRun).',
      inputSchema: {
        type: 'object',
        required: ['filePath', 'line', 'column', 'newName'],
        properties: {
          filePath: { type: 'string', description: 'Path to the PowerShell file containing the symbol.' },
          line: { type: 'number', description: '1-based line number of the symbol.' },
          column: { type: 'number', description: '1-based column number of the symbol.' },
          newName: { type: 'string', description: 'New identifier name.' },
          dryRun: { type: 'boolean', description: 'If true, preview affected files and edit counts without applying (default false).' },
        },
      },
      annotations: { title: 'OpenPS: Rename Symbol', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      async run(args) {
        await workspace.ready;
        const resolved = await resolveFilePath(args.filePath);
        if (!resolved.ok) return { error: resolved.error };
        if (typeof args.line !== 'number' || typeof args.column !== 'number' || typeof args.newName !== 'string' || !args.newName.trim()) {
          return { error: 'Required parameters: filePath, line (1-based), column (1-based), newName.' };
        }
        const td = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.fsPath));
        if (!PS_EXT_RE.test(resolved.fsPath) && td.languageId !== 'powershell') {
          return { error: `Refused to rename symbol in non-PowerShell file: ${resolved.fsPath}` };
        }
        const startVersion = td.version;
        const pos = new vscode.Position(Math.max(0, Math.floor(args.line) - 1), Math.max(0, Math.floor(args.column) - 1));
        const we = await vscode.commands.executeCommand<vscode.WorkspaceEdit | undefined>(
          'vscode.executeDocumentRenameProvider',
          td.uri,
          pos,
          args.newName.trim(),
        );
        if (!we || we.size === 0) {
          return { renamed: false, files: [], totalEdits: 0 };
        }
        const entries = we.entries();
        const files = entries.map(([u, edits]) => ({
          file: u.scheme === 'file' ? u.fsPath : u.toString(),
          edits: edits.length,
        }));
        const totalEdits = files.reduce((sum, f) => sum + f.edits, 0);
        if (args.dryRun === true) {
          return { renamed: false, dryRun: true, files, totalEdits };
        }
        if (td.version !== startVersion) {
          return { error: 'Document changed concurrently before rename could be applied; retry.' };
        }
        const applied = await vscode.workspace.applyEdit(we);
        return { renamed: applied, files, totalEdits };
      },
    },
    {
      name: 'openps_runPesterTests',
      title: 'OpenPS: Run Pester Tests',
      description: 'Run Pester tests for a file or workspace folder using the active PowerShell runtime and return structured pass/fail results. Requires VS Code Workspace Trust.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a Pester test file or directory. Defaults to the active workspace folder.' },
          testName: { type: 'string', description: 'Optional Pester test/Describe name filter.' },
          timeoutSeconds: { type: 'number', description: 'Timeout in seconds (default 60, max 300).' },
        },
      },
      annotations: { title: 'OpenPS: Run Pester Tests', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      async run(args, token) {
        if (!vscode.workspace.isTrusted) {
          return { error: 'OpenPS refuses to execute Pester tests in an untrusted workspace.' };
        }
        const folder = activeFolder();
        let targetPath: string;
        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          targetPath = resolved.fsPath;
        } else if (folder && folder.uri.scheme === 'file' && !isUncPath(folder.uri.fsPath)) {
          targetPath = folder.uri.fsPath;
        } else {
          return { error: 'No target filePath or local workspace folder available.' };
        }
        const rt = await resolvePowerShellExecutable(folder?.uri);
        if (!rt) return { error: 'No PowerShell runtime found. Configure openps.powershell.executable.' };

        const timeoutMs = Math.max(5, Math.min(300, typeof args.timeoutSeconds === 'number' ? Math.floor(args.timeoutSeconds) : 60)) * 1000;
        const tmpDir = await mkdtemp(join(tmpdir(), 'openps-mcp-pester-'));
        const xmlPath = join(tmpDir, 'results.xml');
        try {
          const filterName = typeof args.testName === 'string' && args.testName.trim() ? args.testName.trim() : undefined;
          const customPesterCmd = readStringSetting(vscode.workspace.getConfiguration('openps', folder?.uri), 'pester.command');
          const safeTarget = escapePsSingle(targetPath);
          const safeXml = escapePsSingle(xmlPath);
          const filterExpr = filterName ? `$cfg.Filter.FullName = @('*${escapePsSingle(filterName)}*'); ` : '';
          const invokePesterBody = customPesterCmd
            ? `& '${escapePsSingle(customPesterCmd)}' -Path '${safeTarget}' -OutputFile '${safeXml}' -OutputFormat NUnitXml | Out-Null`
            : `if (-not (Get-Module -ListAvailable -Name Pester)) { exit 42 }; Import-Module Pester -ErrorAction Stop; $p = Get-Module Pester | Sort-Object Version -Descending | Select-Object -First 1; if ($p.Version.Major -ge 5) { $cfg = New-PesterConfiguration; $cfg.Run.Path = @('${safeTarget}'); $cfg.Run.PassThru = $false; $cfg.Output.Verbosity = 'None'; $cfg.TestResult.Enabled = $true; $cfg.TestResult.OutputPath = '${safeXml}'; $cfg.TestResult.OutputFormat = 'NUnitXml'; ${filterExpr}Invoke-Pester -Configuration $cfg | Out-Null } else { Invoke-Pester -Script '${safeTarget}' -OutputFile '${safeXml}' -OutputFormat NUnitXml -Show None${filterName ? ` -TestName '${escapePsSingle(filterName)}'` : ''} | Out-Null }`;
          const script = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; ${invokePesterBody} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
          const cwd = folder?.uri.fsPath ?? dirname(targetPath);
          const res = await runPowerShellCommand(execPool, rt.executable, script, cwd, timeoutMs, token);
          if (res.code === 42) return { error: 'Pester module is not installed in the selected PowerShell runtime.' };
          if (res.timedOut) return { error: `Pester timed out after ${timeoutMs / 1000}s.` };
          let xml = '';
          try {
            xml = await readFile(xmlPath, 'utf8');
          } catch {
            return { error: res.stderr.trim() || `Pester exited with code ${res.code} without producing NUnit XML results.` };
          }
          const cases = parsePesterXml(xml);
          const passed = cases.filter((c) => c.passed).length;
          const failed = cases.filter((c) => !c.passed && !c.skipped);
          const skipped = cases.filter((c) => c.skipped).length;
          return {
            target: targetPath,
            runtime: rt.label,
            total: cases.length,
            passed,
            failed: failed.length,
            skipped,
            failures: failed.slice(0, 50).map((f) => ({
              name: f.name,
              message: f.message ?? '',
              ...(f.file ? { file: f.file } : {}),
              ...(f.line !== undefined ? { line: f.line } : {}),
            })),
          };
        } finally {
          await removeTempDirAsync(tmpDir);
        }
      },
    },
    {
      name: 'openps_runScriptAnalyzer',
      title: 'OpenPS: Run PSScriptAnalyzer',
      description: 'Run Invoke-ScriptAnalyzer on a PowerShell file or workspace folder using the active PowerShell runtime and return structured findings. Requires VS Code Workspace Trust.',
      inputSchema: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Optional path to a PowerShell file or directory. Defaults to the active workspace folder.' },
          timeoutSeconds: { type: 'number', description: 'Timeout in seconds (default 30, max 120).' },
        },
      },
      annotations: { title: 'OpenPS: Run PSScriptAnalyzer', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      async run(args, token) {
        if (!vscode.workspace.isTrusted) {
          return { error: 'OpenPS refuses to execute PSScriptAnalyzer in an untrusted workspace.' };
        }
        const folder = activeFolder();
        let targetPath: string;
        if (typeof args.filePath === 'string' && args.filePath.trim()) {
          const resolved = await resolveFilePath(args.filePath);
          if (!resolved.ok) return { error: resolved.error };
          targetPath = resolved.fsPath;
        } else if (folder && folder.uri.scheme === 'file' && !isUncPath(folder.uri.fsPath)) {
          targetPath = folder.uri.fsPath;
        } else {
          return { error: 'No target filePath or local workspace folder available.' };
        }
        const rt = await resolvePowerShellExecutable(folder?.uri);
        if (!rt) return { error: 'No PowerShell runtime found. Configure openps.powershell.executable.' };

        const timeoutMs = Math.max(5, Math.min(120, typeof args.timeoutSeconds === 'number' ? Math.floor(args.timeoutSeconds) : 30)) * 1000;
        const customCmd = readStringSetting(vscode.workspace.getConfiguration('openps', folder?.uri), 'scriptAnalyzer.command');
        const isFileTarget = PS_EXT_RE.test(targetPath);
        const settingsFile = await findPssaSettingsFile(isFileTarget ? dirname(targetPath) : targetPath, folder);
        const settingsArg = settingsFile ? ` -Settings '${escapePsSingle(settingsFile)}'` : '';
        const escaped = escapePsSingle(targetPath);
        const safePathExpr = `([System.Management.Automation.WildcardPattern]::Escape('${escaped}'))`;
        const invokeStmt = customCmd
          ? `& '${escapePsSingle(customCmd)}' -Path ${safePathExpr} -Recurse${settingsArg}`
          : `if (-not (Get-Command Invoke-ScriptAnalyzer -ErrorAction SilentlyContinue)) { exit 42 }; Invoke-ScriptAnalyzer -Path ${safePathExpr} -Recurse${settingsArg}`;
        const writeJson = `$__w = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $OutputEncoding); $__w.Write([string]$__json); $__w.Flush()`;
        const script = `${UTF8_PREAMBLE}try { $ErrorActionPreference = 'Stop'; $__res = @(${invokeStmt}); $__json = if ($__res.Count -eq 0) { '[]' } else { ($__res | ConvertTo-Json -Depth 5 -Compress) }; ${writeJson} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
        const cwd = folder?.uri.fsPath ?? dirname(targetPath);
        const res = await runPowerShellCommand(execPool, rt.executable, script, cwd, timeoutMs, token);
        if (res.code === 42) {
          return { error: 'PSScriptAnalyzer is not installed. Install it with: Install-Module PSScriptAnalyzer -Scope CurrentUser' };
        }
        if (res.timedOut) return { error: `PSScriptAnalyzer timed out after ${timeoutMs / 1000}s.` };
        if (res.overflowed || res.code !== 0) {
          return { error: res.stderr.trim() || `PSScriptAnalyzer exited with code ${res.code}.` };
        }
        const items = parseScriptAnalyzerJson(res.stdout, targetPath);
        return {
          target: targetPath,
          totalFindings: items.length,
          findings: items.slice(0, 200).map((it) => ({
            file: it.file,
            line: it.line + 1,
            column: it.column + 1,
            severity: it.severity,
            code: it.code,
            message: it.message,
          })),
        };
      },
    },
  ];
}

export interface AgentToolsController {
  disposables: vscode.Disposable[];
  toolNames(): string[];
}

export function registerAgentTools(
  workspace: Workspace,
  log: vscode.LogOutputChannel,
  version: string,
): AgentToolsController {
  const execPool = createExecPool();
  const disposables: vscode.Disposable[] = [new vscode.Disposable(() => execPool.dispose())];
  const specs = buildToolSpecs(workspace, execPool);
  const runtime = vscode as unknown as VscodeLmRuntime;

  const makeLmResult = (payload: unknown): unknown => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
    if (typeof runtime.LanguageModelToolResult === 'function' && typeof runtime.LanguageModelTextPart === 'function') {
      return new runtime.LanguageModelToolResult([new runtime.LanguageModelTextPart(text)]);
    }
    return { content: [{ value: text }] };
  };

  // 1. Register native VS Code Language Model Tools (works on VS Code ^1.95.0+)
  const registerLmTool = runtime.lm?.registerTool;
  if (typeof registerLmTool === 'function') {
    for (const spec of specs) {
      try {
        disposables.push(
          registerLmTool.call(runtime.lm, spec.name, {
            async invoke(options, token) {
              const args = (options?.input && typeof options.input === 'object') ? options.input : {};
              const out = await spec.run(args, token);
              return makeLmResult(out);
            },
          }),
        );
      } catch (err) {
        log.warn(`Failed to register language model tool ${spec.name}: ${String(err)}`);
      }
    }
  }

  // 2. Register bundled loopback Streamable HTTP MCP Server Definition Provider (VS Code 1.101.0+)
  const registerMcp = runtime.lm?.registerMcpServerDefinitionProvider;
  let McpHttpServerDefinition: McpHttpServerDefinitionCtor | undefined;
  try {
    McpHttpServerDefinition = runtime.McpHttpServerDefinition;
  } catch {
    McpHttpServerDefinition = undefined;
  }

  if (typeof registerMcp === 'function' && typeof McpHttpServerDefinition === 'function') {
    const mcpDefs: McpToolDefinition[] = specs.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: spec.annotations,
      async invoke(args, signal) {
        const { token, dispose } = cancellationTokenFromAbortSignal(signal);
        try {
          const out = await spec.run(args, token);
          const isErr = Boolean(out && typeof out === 'object' && 'error' in out && typeof (out as { error?: unknown }).error === 'string');
          return { text: extractToolResultText(makeLmResult(out)), isError: isErr };
        } finally {
          dispose();
        }
      },
    }));

    let serverPromise: Promise<OpenPsMcpServer> | undefined;
    let liveServer: OpenPsMcpServer | undefined;
    let disposed = false;

    const ensureServer = async (): Promise<OpenPsMcpServer> => {
      if (liveServer) return liveServer;
      if (!serverPromise) {
        serverPromise = OpenPsMcpServer.start({
          tools: mcpDefs,
          version,
          log: (line) => log.info(line),
        }).then((started) => {
          if (disposed) {
            started.dispose();
            throw new Error('OpenPS MCP server disposed during startup');
          }
          liveServer = started;
          log.info(`OpenPS MCP server listening on 127.0.0.1:${started.port}`);
          return started;
        }).catch((err) => {
          serverPromise = undefined;
          throw err;
        });
      }
      return serverPromise;
    };

    const isMcpEnabled = (): boolean =>
      vscode.workspace.getConfiguration('openps').get<boolean>('mcp.enable', true);

    const buildServerDef = (server: OpenPsMcpServer): unknown =>
      new McpHttpServerDefinition!(
        vscode.l10n.t('OpenPS PowerShell Tools'),
        vscode.Uri.parse(server.url),
        { Authorization: `Bearer ${server.token}` },
        version,
      );

    const didChangeEmitter = new vscode.EventEmitter<void>();
    const providerDisp = registerMcp.call(runtime.lm, OPENPS_MCP_PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: didChangeEmitter.event,
      async provideMcpServerDefinitions(): Promise<unknown[]> {
        if (disposed || !isMcpEnabled()) return [];
        const server = await ensureServer();
        return [buildServerDef(server)];
      },
      async resolveMcpServerDefinition(): Promise<unknown> {
        if (disposed || !isMcpEnabled()) return undefined;
        // Refresh cached definitions after restarts/cache loads so they always point at the live port and Bearer token
        const server = await ensureServer();
        return buildServerDef(server);
      },
    });

    const cfgDisp = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('openps.mcp.enable')) return;
      if (!isMcpEnabled() && liveServer) {
        liveServer.dispose();
        liveServer = undefined;
        serverPromise = undefined;
      }
      didChangeEmitter.fire();
    });

    disposables.push(
      didChangeEmitter,
      cfgDisp,
      new vscode.Disposable(() => {
        disposed = true;
        providerDisp.dispose();
        liveServer?.dispose();
        liveServer = undefined;
      }),
    );
  }

  return {
    disposables,
    toolNames: () => specs.map((s) => s.name),
  };
}
