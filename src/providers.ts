/**
 * Thin VS Code language provider adapters bridging the pure OpenPS core engine
 * to VS Code's IntelliSense, diagnostics, navigation, formatting, refactoring,
 * semantic tokens, inlay hints, hierarchies, CodeLens (including Pester Run/Debug),
 * and debounced TODO decorations.
 */
import { open as fsOpen, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import * as vscode from 'vscode';
import { codeActions, expandAllAliases, organizeUsings } from './core/actions';
import { checkDoc, type Problem, type ProblemSeverity } from './core/checks';
import { compileErrors } from './core/compile';
import { formatOnTypeLine, formatPowerShell, formatPowerShellRange, type BraceStyle, type TextEdit } from './core/format';
import { discoverPesterTests, isPesterTestFile, type PesterTestNode } from './core/pester';
import { documentLinks, foldingRanges, selectionRanges, todoMatches } from './core/ranges';
import { decodeTextBuffer, detectTextEncoding, encodeTextBuffer, escapePsSingle } from './core/runtime';
import {
  SEMANTIC_TOKEN_MODIFIERS,
  SEMANTIC_TOKEN_TYPES,
  type CompletionItemKind,
  type OpenDoc,
} from './core/service';
import type { Sym, SymKind } from './core/symbols';
import { effectiveTargetVersion, versionErrors } from './core/versions';
import { isUncPath, readBoundedFileBuffer, readStringArraySetting, readStringSetting } from './launchpad';
import type { ToolsController } from './tools';
import {
  compileExcludePair,
  isIndexableUri,
  matchesExcludePath,
  resolvePsRelativePath,
  type CompiledExcludes,
  type Workspace,
} from './workspace';

const PS_SELECTOR: vscode.DocumentSelector = { language: 'powershell' };
const LEGEND = new vscode.SemanticTokensLegend([...SEMANTIC_TOKEN_TYPES], [...SEMANTIC_TOKEN_MODIFIERS]);
const DIAG_DEBOUNCE_MS = 150;
const TODO_DEBOUNCE_MS = 200;
const WORKSPACE_SWEEP_DELAY_MS = 1500;
const SLICE_MS = 16;
const MAX_TODO_DECORATIONS = 2000;
const MAX_REFERENCES = 2000;
const MAX_INCOMING_CALLERS = 500;
const MAX_INCOMING_RANGES = 2000;
const MAX_FORMAT_FILE_BYTES = 4 * 1024 * 1024;

function toVsCompletionKind(kind: CompletionItemKind): vscode.CompletionItemKind {
  switch (kind) {
    case 'function': return vscode.CompletionItemKind.Function;
    case 'method': return vscode.CompletionItemKind.Method;
    case 'property': return vscode.CompletionItemKind.Property;
    case 'class': return vscode.CompletionItemKind.Class;
    case 'enum': return vscode.CompletionItemKind.Enum;
    case 'enumMember': return vscode.CompletionItemKind.EnumMember;
    case 'variable': return vscode.CompletionItemKind.Variable;
    case 'parameter': return vscode.CompletionItemKind.Field;
    case 'keyword': return vscode.CompletionItemKind.Keyword;
    case 'value': return vscode.CompletionItemKind.EnumMember;
    case 'snippet': return vscode.CompletionItemKind.Snippet;
    case 'alias': return vscode.CompletionItemKind.Reference;
  }
}

function toVsSymbolKind(kind: SymKind): vscode.SymbolKind {
  switch (kind) {
    case 'function':
    case 'filter': return vscode.SymbolKind.Function;
    case 'class': return vscode.SymbolKind.Class;
    case 'enum': return vscode.SymbolKind.Enum;
    case 'method': return vscode.SymbolKind.Method;
    case 'property': return vscode.SymbolKind.Property;
    case 'enumMember': return vscode.SymbolKind.EnumMember;
    case 'variable':
    case 'parameter': return vscode.SymbolKind.Variable;
  }
}

function toVsSeverity(sev: Problem['severity']): vscode.DiagnosticSeverity {
  switch (sev) {
    case 'error': return vscode.DiagnosticSeverity.Error;
    case 'warning': return vscode.DiagnosticSeverity.Warning;
    case 'information': return vscode.DiagnosticSeverity.Information;
    case 'hint': return vscode.DiagnosticSeverity.Hint;
  }
}

function toVsDiagnostic(workspace: Workspace, open: OpenDoc, p: Problem): vscode.Diagnostic {
  const d = new vscode.Diagnostic(workspace.rangeOf(open, p), p.message, toVsSeverity(p.severity));
  d.source = 'OpenPS';
  d.code = p.code;
  if (p.code === 'unused-variable' || p.code === 'unreachable') d.tags = [vscode.DiagnosticTag.Unnecessary];
  if (p.code === 'obsolete') d.tags = [vscode.DiagnosticTag.Deprecated];
  return d;
}

function toVsEdits(workspace: Workspace, open: OpenDoc, edits: readonly TextEdit[]): vscode.TextEdit[] {
  return edits.map((e) => vscode.TextEdit.replace(workspace.rangeOf(open, e), e.newText));
}

/** Resolves a link target to a concrete file, probing module `.psd1`/`.psm1` when pointing at a directory. */
async function resolveExistingFileLink(fullPath: string): Promise<string | undefined> {
  if (isUncPath(fullPath)) return undefined;
  try {
    const st = await stat(fullPath);
    if (st.isFile()) return fullPath;
    if (st.isDirectory()) {
      const modName = basename(fullPath);
      for (const ext of ['.psd1', '.psm1']) {
        const candidate = join(fullPath, `${modName}${ext}`);
        try {
          if ((await stat(candidate)).isFile()) return candidate;
        } catch { /* try next */ }
      }
    }
  } catch { /* missing */ }
  return undefined;
}

/** Formats a renamed variable, parameter (`-Name`), quoted splat key, or symbol preserving syntax wrappers. */
function formatVarRenameReplacement(orig: string, cleanNew: string, isObjProp = false): string {
  if (orig.startsWith('-')) return `-${cleanNew}`;
  if (orig.startsWith("'") && orig.endsWith("'")) {
    return `'${escapePsSingle(cleanNew)}'`;
  }
  if (orig.startsWith('"') && orig.endsWith('"')) {
    return `"${cleanNew.replace(/"/g, '""')}"`;
  }
  const sigil = orig.startsWith('@') ? '@' : orig.startsWith('$') ? '$' : '';
  if (!sigil) {
    if (isObjProp) return /[^A-Za-z0-9_]/.test(cleanNew) ? `'${escapePsSingle(cleanNew)}'` : cleanNew;
    return /\s/.test(cleanNew) ? `'${escapePsSingle(cleanNew)}'` : cleanNew;
  }
  const body = orig.slice(1);
  const braced = body.startsWith('{') && body.endsWith('}');
  const inner = braced ? body.slice(1, -1) : body;
  const colon = inner.indexOf(':');
  const scopePrefix = colon > 0 ? inner.slice(0, colon + 1) : '';
  const needsBraces = braced || /[^A-Za-z0-9_]/.test(cleanNew);
  const safeInner = needsBraces ? cleanNew.replace(/}/g, '`}') : cleanNew;
  return needsBraces ? `${sigil}{${scopePrefix}${safeInner}}` : `${sigil}${scopePrefix}${cleanNew}`;
}

/** Extracts the bare identifier name without leading `-`, quotes, `$`/`@` sigil, braces, or scope. */
function extractBareName(raw: string): string {
  if (raw.startsWith('-')) return raw.slice(1);
  if ((raw.startsWith('\'') && raw.endsWith('\'')) || (raw.startsWith('"') && raw.endsWith('"'))) {
    return raw.slice(1, -1);
  }
  if (!raw.startsWith('$') && !raw.startsWith('@')) return raw;
  let body = raw.slice(1);
  if (body.startsWith('{') && body.endsWith('}')) body = body.slice(1, -1);
  const colon = body.indexOf(':');
  return colon > 0 ? body.slice(colon + 1) : body;
}

export interface TodoController {
  disposables: vscode.Disposable[];
  shown: Map<string, vscode.Range[]>;
}

export function registerTodos(workspace: Workspace): TodoController {
  const shown = new Map<string, vscode.Range[]>();
  const timers = new Map<string, NodeJS.Timeout>();
  let disposed = false;
  const dec = vscode.window.createTextEditorDecorationType({
    color: new vscode.ThemeColor('openps.todoForeground'),
    fontWeight: 'bold',
  });

  const refreshEditor = (editor: vscode.TextEditor | undefined) => {
    if (disposed || !editor) return;
    if (editor.document.languageId !== 'powershell') {
      editor.setDecorations(dec, []);
      shown.delete(editor.document.uri.toString());
      return;
    }
    const keywords = readStringArraySetting(
      vscode.workspace.getConfiguration('openps', editor.document.uri),
      'todo.keywords',
      ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG'],
    );
    const open = workspace.doc(editor.document);
    const matches = todoMatches(open.doc, keywords);
    const capped = matches.length > MAX_TODO_DECORATIONS ? matches.slice(0, MAX_TODO_DECORATIONS) : matches;
    const ranges = capped.map((m) => workspace.rangeOf(open, m));
    shown.set(editor.document.uri.toString(), ranges);
    editor.setDecorations(dec, ranges);
  };

  const scheduleEditor = (document: vscode.TextDocument) => {
    if (disposed) return;
    const key = document.uri.toString();
    const prev = timers.get(key);
    if (prev) clearTimeout(prev);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (disposed) return;
      for (const ed of vscode.window.visibleTextEditors) {
        if (ed.document === document) refreshEditor(ed);
      }
    }, TODO_DEBOUNCE_MS));
  };

  const refreshAll = () => {
    if (disposed) return;
    for (const ed of vscode.window.visibleTextEditors) refreshEditor(ed);
  };

  refreshAll();

  return {
    shown,
    disposables: [
      dec,
      vscode.window.onDidChangeActiveTextEditor((ed) => refreshEditor(ed)),
      vscode.window.onDidChangeVisibleTextEditors(() => refreshAll()),
      vscode.workspace.onDidOpenTextDocument((d) => {
        // Also refresh non-powershell docs so language-mode switches clear stale TODO decorations
        for (const ed of vscode.window.visibleTextEditors) {
          if (ed.document === d) refreshEditor(ed);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        if (e.document.languageId === 'powershell') scheduleEditor(e.document);
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        const key = d.uri.toString();
        shown.delete(key);
        const t = timers.get(key);
        if (t) { clearTimeout(t); timers.delete(key); }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('openps.todo.keywords')) refreshAll();
      }),
      new vscode.Disposable(() => {
        disposed = true;
        for (const t of timers.values()) clearTimeout(t);
        timers.clear();
        shown.clear();
      }),
    ],
  };
}

class CountLens extends vscode.CodeLens {
  constructor(
    range: vscode.Range,
    readonly sym: Sym,
    readonly kind: 'references' | 'implementations' | 'overrides',
    readonly target?: Sym,
  ) {
    super(range);
  }
}

export function registerProviders(workspace: Workspace, tools: ToolsController): vscode.Disposable[] {
  const diagCollection = vscode.languages.createDiagnosticCollection('openps');
  const problemCache = new Map<string, { docVersion: number; indexVersion: number; problems: Problem[] }>();
  const diagTimers = new Map<string, NodeJS.Timeout>();
  const callHierarchySyms = new WeakMap<vscode.CallHierarchyItem, Sym>();
  const typeHierarchySyms = new WeakMap<vscode.TypeHierarchyItem, Sym>();
  const codeLensEmitter = new vscode.EventEmitter<void>();
  let wsSweepTicket = 0;
  let wsSweepTimer: NodeJS.Timeout | undefined;
  let declRefreshTimer: NodeJS.Timeout | undefined;
  let codeLensTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  const fireCodeLensDebounced = () => {
    if (disposed) return;
    if (codeLensTimer) clearTimeout(codeLensTimer);
    codeLensTimer = setTimeout(() => {
      codeLensTimer = undefined;
      if (!disposed) codeLensEmitter.fire();
    }, 150);
  };

  // Multi-root-safe cache of compiled diagnostics.exclude globs
  const diagExcludeCache = new Map<string, CompiledExcludes>();
  const getDiagExcludes = (cfg: vscode.WorkspaceConfiguration): CompiledExcludes => {
    const pats = readStringArraySetting(cfg, 'diagnostics.exclude', []);
    const key = pats.join('\0');
    let cached = diagExcludeCache.get(key);
    if (!cached) {
      if (diagExcludeCache.size >= 64) diagExcludeCache.clear();
      cached = compileExcludePair(pats);
      diagExcludeCache.set(key, cached);
    }
    return cached;
  };

  const isDiagExcludedOrDisabled = (uri: vscode.Uri): boolean => {
    const cfg = vscode.workspace.getConfiguration('openps', uri);
    if (!cfg.get<boolean>('diagnostics.enable', true)) return true;
    if (uri.scheme === 'file') {
      const baseDir = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
      if (matchesExcludePath(uri.fsPath, getDiagExcludes(cfg), false, baseDir)) return true;
    }
    return false;
  };

  const resolveDoc = async (uriStr: string, currentDoc?: vscode.TextDocument, currentOpen?: OpenDoc): Promise<OpenDoc | undefined> => {
    if (currentDoc && currentOpen && uriStr === currentDoc.uri.toString()) {
      return currentOpen;
    }
    return workspace.getDocByUri(uriStr);
  };

  const computeProblems = (open: OpenDoc, uri: vscode.Uri): Problem[] => {
    const cfg = vscode.workspace.getConfiguration('openps', uri);
    if (!cfg.get<boolean>('diagnostics.enable', true)) return [];
    if (uri.scheme === 'file') {
      const baseDir = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
      if (matchesExcludePath(uri.fsPath, getDiagExcludes(cfg), false, baseDir)) return [];
    }

    const problems: Problem[] = [];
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
    return problems;
  };

  const publishDocDiagnostics = (document: vscode.TextDocument) => {
    if (disposed || document.languageId !== 'powershell') return;
    if (!isIndexableUri(document.uri) || workspace.isStubUri(document.uri) || isDiagExcludedOrDisabled(document.uri)) {
      diagCollection.delete(document.uri);
      problemCache.delete(document.uri.toString());
      return;
    }
    const open = workspace.doc(document);
    const problems = computeProblems(open, document.uri);
    problemCache.set(document.uri.toString(), {
      docVersion: document.version,
      indexVersion: workspace.index.version,
      problems,
    });
    diagCollection.set(document.uri, problems.map((p) => toVsDiagnostic(workspace, open, p)));
  };

  const scheduleDocDiagnostics = (document: vscode.TextDocument) => {
    if (disposed || document.languageId !== 'powershell' || !isIndexableUri(document.uri) || workspace.isStubUri(document.uri)) return;
    const key = document.uri.toString();
    const prev = diagTimers.get(key);
    if (prev) clearTimeout(prev);
    diagTimers.set(key, setTimeout(() => {
      diagTimers.delete(key);
      if (!disposed && !document.isClosed) publishDocDiagnostics(document);
    }, DIAG_DEBOUNCE_MS));
  };

  const pruneNonOpenDiagnostics = () => {
    const openUris = new Set(
      vscode.workspace.textDocuments
        .filter((d) => d.languageId === 'powershell' && isIndexableUri(d.uri))
        .map((d) => d.uri.toString()),
    );
    const stale: vscode.Uri[] = [];
    diagCollection.forEach((uri) => {
      if (!openUris.has(uri.toString())) stale.push(uri);
    });
    for (const u of stale) {
      diagCollection.delete(u);
      problemCache.delete(u.toString());
    }
  };

  const hasAnyWorkspaceScope = (): boolean => {
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) {
      return folders.some((wf) => {
        const c = vscode.workspace.getConfiguration('openps', wf.uri);
        return c.get<boolean>('diagnostics.enable', true) && c.get<string>('diagnostics.scope', 'open') === 'workspace';
      });
    }
    const cfg = vscode.workspace.getConfiguration('openps');
    return cfg.get<boolean>('diagnostics.enable', true) && cfg.get<string>('diagnostics.scope', 'open') === 'workspace';
  };

  const scheduleWorkspaceSweep = () => {
    if (wsSweepTimer) clearTimeout(wsSweepTimer);
    wsSweepTimer = undefined;
    wsSweepTicket++;
    if (disposed || workspace.indexing) return;
    if (!hasAnyWorkspaceScope()) {
      pruneNonOpenDiagnostics();
      return;
    }
    const myTicket = wsSweepTicket;
    wsSweepTimer = setTimeout(async () => {
      wsSweepTimer = undefined;
      try {
        if (disposed || myTicket !== wsSweepTicket || workspace.indexing) return;
        const openUris = new Set(vscode.workspace.textDocuments.map((d) => d.uri.toString()));
        // Prune deleted/excluded files left in diagCollection
        const stale: vscode.Uri[] = [];
        diagCollection.forEach((u) => {
          const s = u.toString();
          if (!openUris.has(s) && !workspace.index.files.has(s)) stale.push(u);
        });
        for (const u of stale) {
          diagCollection.delete(u);
          problemCache.delete(u.toString());
        }

        const uris = [...workspace.index.files.keys()].filter((u) => !workspace.isStub(u) && !openUris.has(u));
        let sliceStart = Date.now();
        for (const uriStr of uris) {
          if (disposed || myTicket !== wsSweepTicket || workspace.indexing) return;
          const uri = vscode.Uri.parse(uriStr);
          const fCfg = vscode.workspace.getConfiguration('openps', uri);
          if (!fCfg.get<boolean>('diagnostics.enable', true) || fCfg.get<string>('diagnostics.scope', 'open') !== 'workspace') {
            diagCollection.delete(uri);
            problemCache.delete(uriStr);
            continue;
          }
          const open = await workspace.getDocByUri(uriStr);
          if (disposed || myTicket !== wsSweepTicket) return;
          if (!open) continue;
          // Skip if the user opened this file while we were reading it from disk
          if (vscode.workspace.textDocuments.some((d) => d.uri.toString() === uriStr)) continue;
          const problems = computeProblems(open, uri);
          diagCollection.set(uri, problems.map((p) => toVsDiagnostic(workspace, open, p)));
          if (Date.now() - sliceStart >= SLICE_MS) {
            await new Promise<void>((r) => setTimeout(r, 0));
            sliceStart = Date.now();
          }
        }
      } catch {
        // Ignore transient workspace shutdown errors during background sweep
      }
    }, WORKSPACE_SWEEP_DELAY_MS);
  };

  const refreshOpenDiagnostics = () => {
    if (disposed) return;
    for (const d of vscode.workspace.textDocuments) {
      if (d.languageId === 'powershell') publishDocDiagnostics(d);
    }
    scheduleWorkspaceSweep();
  };

  void workspace.ready.then(() => refreshOpenDiagnostics()).catch(() => undefined);

  // 1. Hover
  const hoverProvider = vscode.languages.registerHoverProvider(PS_SELECTOR, {
    provideHover(document, position) {
      const open = workspace.doc(document);
      const off = workspace.offsetOf(open, position);
      const res = workspace.service.hover(open, off);
      if (!res) return undefined;
      const md = new vscode.MarkdownString(res.markdown);
      md.isTrusted = false;
      return new vscode.Hover(md, workspace.rangeOf(open, res.span));
    },
  });

  // 2. Completion
  const completionProvider = vscode.languages.registerCompletionItemProvider(
    PS_SELECTOR,
    {
      provideCompletionItems(document, position) {
        const open = workspace.doc(document);
        const off = workspace.offsetOf(open, position);
        const items = workspace.service.complete(open, off);
        return items.map((c) => {
          const item = new vscode.CompletionItem(c.label, toVsCompletionKind(c.kind));
          item.detail = c.detail;
          if (c.documentation) {
            const md = new vscode.MarkdownString(c.documentation);
            md.isTrusted = false;
            item.documentation = md;
          }
          if (c.sortText) item.sortText = c.sortText;
          if (c.filterText) item.filterText = c.filterText;
          if (c.insertText !== undefined) {
            item.insertText = c.isSnippet ? new vscode.SnippetString(c.insertText) : c.insertText;
          }
          if (c.replaceSpan) item.range = workspace.rangeOf(open, c.replaceSpan);
          if (c.deleteSpan) {
            item.additionalTextEdits = [vscode.TextEdit.delete(workspace.rangeOf(open, c.deleteSpan))];
          }
          return item;
        });
      },
    },
    '.', ':', '-', '$', '[', ' ', '#',
  );

  // 3. Signature Help (supports multi-overload method/constructor signatures)
  const signatureProvider = vscode.languages.registerSignatureHelpProvider(
    PS_SELECTOR,
    {
      provideSignatureHelp(document, position) {
        const open = workspace.doc(document);
        const off = workspace.offsetOf(open, position);
        const sig = workspace.service.signatureHelp(open, off);
        if (!sig) return undefined;
        const help = new vscode.SignatureHelp();
        const list = sig.overloads && sig.overloads.length > 0
          ? sig.overloads
          : [{ label: sig.label, documentation: sig.documentation, parameters: sig.parameters }];
        help.signatures = list.map((ov) => {
          const info = new vscode.SignatureInformation(ov.label, ov.documentation ? new vscode.MarkdownString(ov.documentation) : undefined);
          info.parameters = ov.parameters.map((p) => new vscode.ParameterInformation(p.labelOffsets ?? p.label, p.documentation));
          return info;
        });
        help.activeSignature = sig.activeSignature ?? 0;
        help.activeParameter = sig.activeParameter;
        return help;
      },
    },
    ' ', '-', '(', ',',
  );

  // 4. Definition (supports locals, symbols, $this, command parameters, splat keys, and [PSCustomObject] keys)
  const definitionProvider = vscode.languages.registerDefinitionProvider(PS_SELECTOR, {
    async provideDefinition(document, position) {
      const open = workspace.doc(document);
      const off = workspace.offsetOf(open, position);
      const res = workspace.service.resolve(open, off);
      if (!res) return undefined;
      if (res.kind === 'local') {
        return new vscode.Location(document.uri, workspace.rangeOf(open, { start: res.local.start, end: res.local.end }));
      }
      if (res.kind === 'autovar' && res.info.name === 'this' && res.inferredType) {
        const ty = workspace.index.resolveType(res.inferredType);
        if (ty) return workspace.locationOfSym(ty);
      }
      if (res.kind === 'param') {
        if (res.param.nameStart !== undefined && res.param.nameEnd !== undefined) {
          const targetDoc = await resolveDoc(res.cmd.uri, document, open);
          if (targetDoc) {
            return new vscode.Location(
              vscode.Uri.parse(res.cmd.uri),
              workspace.rangeOf(targetDoc, { start: res.param.nameStart, end: res.param.nameEnd }),
            );
          }
        }
        return workspace.locationOfSym(res.cmd);
      }
      if (res.kind === 'objprop' && res.uri && res.keySpan) {
        const targetDoc = await resolveDoc(res.uri, document, open);
        if (!targetDoc) return undefined;
        return new vscode.Location(vscode.Uri.parse(res.uri), workspace.rangeOf(targetDoc, res.keySpan));
      }
      if (res.kind === 'sym') {
        return workspace.locationOfSym(res.sym);
      }
      return undefined;
    },
  });

  // 5. Declaration (base overridden method or alias target)
  const declarationProvider = vscode.languages.registerDeclarationProvider(PS_SELECTOR, {
    provideDeclaration(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (res?.kind !== 'sym') return undefined;
      const base = workspace.service.overriddenMethod(res.sym);
      return workspace.locationOfSym(base ?? res.sym);
    },
  });

  // 6. Type Definition
  const typeDefProvider = vscode.languages.registerTypeDefinitionProvider(PS_SELECTOR, {
    provideTypeDefinition(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (!res) return undefined;
      let typeName: string | undefined;
      if (res.kind === 'local') typeName = res.local.type;
      else if (res.kind === 'param') typeName = res.param.type;
      else if (res.kind === 'sym') typeName = res.sym.type ?? res.sym.returnType;
      else if (res.kind === 'autovar') typeName = res.inferredType ?? res.info.type;
      else if (res.kind === 'objprop') typeName = res.propType;
      if (!typeName) return undefined;
      const ty = workspace.index.resolveType(typeName);
      if (!ty) return undefined;
      return workspace.locationOfSym(ty);
    },
  });

  // 7. Implementations (subclasses of PowerShell classes AND overriding subclass methods, zero disk reads)
  const implProvider = vscode.languages.registerImplementationProvider(PS_SELECTOR, {
    provideImplementation(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (res?.kind !== 'sym') return undefined;
      if (res.sym.kind === 'class') {
        return workspace.index.subtypesOf(res.sym.name).map((s) => workspace.locationOfSym(s));
      }
      if (res.sym.kind === 'method' && res.sym.container && !res.sym.isConstructor && !res.sym.isStatic) {
        const arity = res.sym.params?.length ?? 0;
        const locs: vscode.Location[] = [];
        for (const sub of workspace.index.subtypesOf(res.sym.container)) {
          const subFile = workspace.index.files.get(sub.uri);
          const members = subFile?.membersByContainer.get(sub.key);
          const ov = members?.find((m) => m.kind === 'method' && !m.isStatic && !m.isConstructor && m.key === res.sym.key && (m.params?.length ?? 0) === arity);
          if (ov) locs.push(workspace.locationOfSym(ov));
        }
        return locs;
      }
      return undefined;
    },
  });

  const getCrossFileParamCmd = (res: ReturnType<Workspace['service']['resolve']>): { cmd: Sym; declStart?: number } | undefined => {
    if (!res) return undefined;
    if (res.kind === 'param' && !res.cmd.isStub) {
      return { cmd: res.cmd, declStart: res.param.nameStart };
    }
    if (res.kind === 'local' && res.local.isParam && res.local.ownerCmd && !res.local.ownerCmd.isStub) {
      return { cmd: res.local.ownerCmd, declStart: res.local.start };
    }
    return undefined;
  };

  // 8. References (Bloom-filtered across workspace with cancellation and IPC cap, including cross-file function parameters)
  const referencesProvider = vscode.languages.registerReferenceProvider(PS_SELECTOR, {
    async provideReferences(document, position, ctx, token) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (!res) return [];
      const locs: vscode.Location[] = [];
      const paramCmd = getCrossFileParamCmd(res);
      if (paramCmd) {
        const aliases = [...(workspace.index.aliasesForTarget(paramCmd.cmd.key) ?? [])];
        const visited = new Set<string>();
        const cts = new vscode.CancellationTokenSource();
        const fwd = token.onCancellationRequested(() => cts.cancel());
        const scanDoc = (d: OpenDoc) => {
          if (visited.has(d.doc.uri)) return;
          visited.add(d.doc.uri);
          for (const hit of workspace.service.referencesInDoc(d, res)) {
            if (!ctx.includeDeclaration && hit.uri === paramCmd.cmd.uri && paramCmd.declStart !== undefined && hit.start === paramCmd.declStart) continue;
            if (locs.length >= MAX_REFERENCES) {
              cts.cancel();
              return;
            }
            locs.push(new vscode.Location(vscode.Uri.parse(hit.uri), workspace.rangeOf(d, hit)));
          }
        };
        try {
          await workspace.eachMentioningAny([paramCmd.cmd.name, ...aliases], scanDoc, cts.token);
          if (!token.isCancellationRequested && locs.length < MAX_REFERENCES && !visited.has(paramCmd.cmd.uri)) {
            const declDoc = await resolveDoc(paramCmd.cmd.uri, document, open);
            if (declDoc) scanDoc(declDoc);
          }
        } finally {
          fwd.dispose();
          cts.dispose();
        }
        return locs;
      }
      if (res.kind === 'local' || res.kind === 'objprop') {
        for (const hit of workspace.service.referencesInDoc(open, res)) {
          if (!ctx.includeDeclaration && res.kind === 'local' && hit.start === res.local.start) continue;
          if (!ctx.includeDeclaration && res.kind === 'objprop' && res.keySpan && hit.start === res.keySpan.start) continue;
          if (locs.length >= MAX_REFERENCES) break;
          locs.push(new vscode.Location(document.uri, workspace.rangeOf(open, hit)));
        }
        return locs;
      }
      if (res.kind === 'sym') {
        // Non-global top-level script variables/parameters only resolve within their declaring file
        if ((res.sym.kind === 'variable' || res.sym.kind === 'parameter') && res.sym.scope !== 'global') {
          const declDoc = await resolveDoc(res.sym.uri, document, open);
          if (declDoc) {
            for (const hit of workspace.service.referencesInDoc(declDoc, res)) {
              if (!ctx.includeDeclaration && hit.uri === res.sym.uri && hit.start === res.sym.nameStart) continue;
              if (locs.length >= MAX_REFERENCES) break;
              locs.push(new vscode.Location(vscode.Uri.parse(hit.uri), workspace.rangeOf(declDoc, hit)));
            }
          }
          return locs;
        }
        const searchWord = res.sym.isConstructor && res.sym.container ? res.sym.container : res.sym.name;
        const cts = new vscode.CancellationTokenSource();
        const fwd = token.onCancellationRequested(() => cts.cancel());
        try {
          await workspace.eachMentioning(searchWord, (d) => {
            for (const hit of workspace.service.referencesInDoc(d, res)) {
              if (!ctx.includeDeclaration && hit.uri === res.sym.uri && hit.start === res.sym.nameStart) continue;
              if (locs.length >= MAX_REFERENCES) {
                cts.cancel();
                return;
              }
              locs.push(new vscode.Location(vscode.Uri.parse(hit.uri), workspace.rangeOf(d, hit)));
            }
          }, cts.token);
        } finally {
          fwd.dispose();
          cts.dispose();
        }
      }
      return locs;
    },
  });

  // 9. Document Highlights (Read / Write)
  const highlightProvider = vscode.languages.registerDocumentHighlightProvider(PS_SELECTOR, {
    provideDocumentHighlights(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (!res) return [];
      return workspace.service.referencesInDoc(open, res).map((hit) => new vscode.DocumentHighlight(
        workspace.rangeOf(open, hit),
        hit.isWrite ? vscode.DocumentHighlightKind.Write : vscode.DocumentHighlightKind.Read,
      ));
    },
  });

  // 10. Rename (preserves `$`, `@`, `${...}`, `$scope:`, `-Param`, quoted splat keys, and `[Type]`; supports cross-file params)
  const renameProvider = vscode.languages.registerRenameProvider(PS_SELECTOR, {
    prepareRename(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (!res) throw new Error(vscode.l10n.t('Cannot rename this symbol.'));
      if (res.kind === 'sym') {
        if (res.sym.isStub) throw new Error(vscode.l10n.t('Cannot rename built-in PowerShell symbols.'));
        if (res.viaAlias) throw new Error(vscode.l10n.t('Cannot rename a command through an alias; rename the target function directly.'));
        if (res.sym.isConstructor) throw new Error(vscode.l10n.t('Rename the class declaration to rename its constructor.'));
      } else if (res.kind === 'param') {
        if (res.cmd.isStub) throw new Error(vscode.l10n.t('Cannot rename built-in PowerShell parameters.'));
        if (res.viaAlias) throw new Error(vscode.l10n.t('Cannot rename a parameter through an alias; rename the parameter declaration directly.'));
      } else if (res.kind !== 'local' && res.kind !== 'objprop') {
        throw new Error(vscode.l10n.t('Cannot rename this symbol.'));
      }
      const range = workspace.rangeOf(open, res.span);
      const raw = document.getText(range);
      return { range, placeholder: extractBareName(raw) };
    },
    async provideRenameEdits(document, position, newName, token) {
      const cleanNew = extractBareName(newName.trim());
      if (!cleanNew || /[\r\n\0]/.test(cleanNew)) return undefined;
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (!res) return undefined;
      if (res.kind === 'sym') {
        if (res.sym.isStub || res.viaAlias || res.sym.isConstructor) return undefined;
        if (res.sym.kind === 'class' || res.sym.kind === 'enum' || res.sym.kind === 'method' || res.sym.kind === 'property' || res.sym.kind === 'enumMember') {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanNew)) return undefined;
        } else if (res.sym.kind === 'function' || res.sym.kind === 'filter') {
          if (/[\s'"$;{}()|&<>`\\/]/.test(cleanNew)) return undefined;
        } else if (res.sym.kind === 'parameter') {
          if (!/^[A-Za-z0-9_]+$/.test(cleanNew)) return undefined;
        } else if (res.sym.kind === 'variable') {
          if (cleanNew.includes(':')) return undefined;
        }
      } else if (res.kind === 'param') {
        if (res.cmd.isStub || res.viaAlias) return undefined;
        if (!/^[A-Za-z0-9_]+$/.test(cleanNew)) return undefined;
      } else if (res.kind === 'local') {
        if (res.local.isParam) {
          if (!/^[A-Za-z0-9_]+$/.test(cleanNew)) return undefined;
        } else if (cleanNew.includes(':')) {
          return undefined;
        }
      }
      const isObjProp = res.kind === 'objprop';
      const edit = new vscode.WorkspaceEdit();
      const visited = new Set<string>();
      const applyHits = (d: OpenDoc) => {
        if (visited.has(d.doc.uri)) return;
        visited.add(d.doc.uri);
        const uri = vscode.Uri.parse(d.doc.uri);
        for (const hit of workspace.service.referencesInDoc(d, res, { forRename: true })) {
          const orig = d.doc.text.slice(hit.start, hit.end);
          const replacement = formatVarRenameReplacement(orig, cleanNew, isObjProp);
          edit.replace(uri, workspace.rangeOf(d, hit), replacement);
        }
      };
      const paramCmd = getCrossFileParamCmd(res);
      if (paramCmd) {
        const aliases = [...(workspace.index.aliasesForTarget(paramCmd.cmd.key) ?? [])];
        await workspace.eachMentioningAny([paramCmd.cmd.name, ...aliases], applyHits, token);
        if (!token.isCancellationRequested && !visited.has(paramCmd.cmd.uri)) {
          const declDoc = await resolveDoc(paramCmd.cmd.uri, document, open);
          if (declDoc) applyHits(declDoc);
        }
      } else if (res.kind === 'local' || res.kind === 'objprop') {
        applyHits(open);
      } else if (res.kind === 'sym') {
        if ((res.sym.kind === 'variable' || res.sym.kind === 'parameter') && res.sym.scope !== 'global') {
          const declDoc = await resolveDoc(res.sym.uri, document, open);
          if (declDoc) applyHits(declDoc);
        } else {
          await workspace.eachMentioning(res.sym.name, applyHits, token);
        }
      }
      if (token.isCancellationRequested) return undefined;
      return edit;
    },
  });

  // 11. Document Symbols (hierarchical outline, guarded against empty names and out-of-bounds selectionRange)
  const docSymProvider = vscode.languages.registerDocumentSymbolProvider(PS_SELECTOR, {
    provideDocumentSymbols(document) {
      const open = workspace.doc(document);
      const top: vscode.DocumentSymbol[] = [];
      const classMap = new Map<string, vscode.DocumentSymbol>();

      const makeDocSym = (name: string, s: Sym): vscode.DocumentSymbol => {
        const fullSpan = { start: s.start, end: Math.max(s.start, s.end) };
        const selStart = Math.max(fullSpan.start, Math.min(s.nameStart, fullSpan.end));
        const selEnd = Math.max(selStart, Math.min(s.nameEnd, fullSpan.end));
        return new vscode.DocumentSymbol(
          name,
          s.type ?? s.returnType ?? '',
          toVsSymbolKind(s.kind),
          workspace.rangeOf(open, fullSpan),
          workspace.rangeOf(open, { start: selStart, end: selEnd }),
        );
      };

      for (const s of open.info.symbols) {
        if (s.container || !s.name) continue;
        const label = s.kind === 'variable' || s.kind === 'parameter' ? `$${s.name}` : s.name;
        const ds = makeDocSym(label, s);
        top.push(ds);
        if (s.kind === 'class' || s.kind === 'enum') classMap.set(s.key, ds);
      }

      for (const s of open.info.symbols) {
        if (!s.container || !s.name) continue;
        const parent = classMap.get(s.container.toLowerCase());
        if (!parent) continue;
        parent.children.push(makeDocSym(s.kind === 'property' ? `$${s.name}` : s.name, s));
      }

      return top;
    },
  });

  // 12. Workspace Symbols (0 ms, ZERO disk reads using precomputed Sym line/col!)
  const wsSymProvider = vscode.languages.registerWorkspaceSymbolProvider({
    provideWorkspaceSymbols(query, token) {
      if (token.isCancellationRequested) return [];
      workspace.flush();
      const syms = workspace.service.workspaceSymbols(query, 150);
      return syms
        .filter((s) => Boolean(s.name))
        .map((s) => new vscode.SymbolInformation(
          s.name,
          toVsSymbolKind(s.kind),
          s.container ?? '',
          workspace.locationOfSym(s),
        ));
    },
  });

  // 13. Document & Range Semantic Tokens
  const buildTokens = (open: OpenDoc, rangeStart: number, rangeEnd: number): vscode.SemanticTokens => {
    const builder = new vscode.SemanticTokensBuilder(LEGEND);
    for (const tok of workspace.service.semanticTokens(open, rangeStart, rangeEnd)) {
      const r = workspace.rangeOf(open, { start: tok.start, end: tok.start + tok.length });
      if (r.start.line === r.end.line) {
        builder.push(r.start.line, r.start.character, tok.length, tok.type, tok.modifiers);
      }
    }
    return builder.build();
  };

  const semanticProvider = vscode.languages.registerDocumentSemanticTokensProvider(PS_SELECTOR, {
    provideDocumentSemanticTokens(document) {
      const open = workspace.doc(document);
      return buildTokens(open, 0, open.doc.text.length);
    },
  }, LEGEND);

  const rangeSemanticProvider = vscode.languages.registerDocumentRangeSemanticTokensProvider(PS_SELECTOR, {
    provideDocumentRangeSemanticTokens(document, range) {
      const open = workspace.doc(document);
      return buildTokens(open, workspace.offsetOf(open, range.start), workspace.offsetOf(open, range.end));
    },
  }, LEGEND);

  // 14. Inlay Hints
  const inlayProvider = vscode.languages.registerInlayHintsProvider(PS_SELECTOR, {
    provideInlayHints(document, range) {
      const cfg = vscode.workspace.getConfiguration('openps', document.uri);
      const open = workspace.doc(document);
      const entries = workspace.service.inlayHints(
        open,
        workspace.offsetOf(open, range.start),
        workspace.offsetOf(open, range.end),
        {
          parameterNames: cfg.get<'none' | 'literals' | 'all'>('inlayHints.parameterNames', 'literals'),
          variableTypes: cfg.get<boolean>('inlayHints.variableTypes', false),
          pipelineTypes: cfg.get<boolean>('inlayHints.pipelineTypes', false),
        },
      );
      return entries.map((e) => {
        const pos = workspace.rangeOf(open, { start: e.offset, end: e.offset }).start;
        const hint = new vscode.InlayHint(
          pos,
          e.label,
          e.kind === 'parameter' ? vscode.InlayHintKind.Parameter : vscode.InlayHintKind.Type,
        );
        hint.paddingRight = e.kind === 'parameter';
        return hint;
      });
    },
  });

  // 15. CodeLens (References, Implementations, Overrides + inline Pester Run | Debug lenses!)
  const MAX_CODELENS_CACHE = 256;
  const MAX_CODELENS_LOCS = 500;
  const MAX_CODELENS_CONCURRENCY = 2;
  const codeLensCache = new Map<string, { locs: vscode.Location[]; truncated: boolean }>();
  let codeLensCacheVersion = -1;
  let activeLensResolutions = 0;
  const lensWaitQueue: Array<(granted: boolean) => void> = [];

  const clearCodeLensCache = () => {
    codeLensCache.clear();
    codeLensCacheVersion = -1;
  };

  const acquireLensSlot = (token: vscode.CancellationToken): Promise<boolean> => {
    if (disposed || token.isCancellationRequested) return Promise.resolve(false);
    if (activeLensResolutions < MAX_CODELENS_CONCURRENCY) {
      activeLensResolutions++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolveSlot) => {
      let settled = false;
      const waiter = (granted: boolean) => {
        if (settled) return;
        settled = true;
        cancelSub.dispose();
        resolveSlot(granted);
      };
      const cancelSub = token.onCancellationRequested(() => {
        if (settled) return;
        settled = true;
        const idx = lensWaitQueue.indexOf(waiter);
        if (idx >= 0) lensWaitQueue.splice(idx, 1);
        cancelSub.dispose();
        resolveSlot(false);
      });
      lensWaitQueue.push(waiter);
    });
  };

  const releaseLensSlot = () => {
    if (lensWaitQueue.length > 0 && !disposed) {
      const next = lensWaitQueue.shift()!;
      next(true);
      return;
    }
    activeLensResolutions = Math.max(0, activeLensResolutions - 1);
  };

  const formatRefLensTitle = (count: number, truncated: boolean): string => {
    if (truncated) return vscode.l10n.t('{0}+ references', MAX_CODELENS_LOCS);
    return count === 1 ? vscode.l10n.t('1 reference') : vscode.l10n.t('{0} references', count);
  };

  const codeLensProvider = vscode.languages.registerCodeLensProvider(PS_SELECTOR, {
    onDidChangeCodeLenses: codeLensEmitter.event,
    provideCodeLenses(document) {
      if (workspace.indexing) return [];
      const cfg = vscode.workspace.getConfiguration('openps', document.uri);
      const open = workspace.doc(document);
      const lenses: vscode.CodeLens[] = [];

      const anchors = workspace.service.codeLensAnchors(open, {
        references: cfg.get<boolean>('codeLens.references', true),
        implementations: cfg.get<boolean>('codeLens.implementations', true),
        overrides: cfg.get<boolean>('codeLens.overrides', true),
      });
      for (const a of anchors) {
        lenses.push(new CountLens(workspace.rangeOf(open, a), a.sym, a.kind, a.target));
      }

      // Inline Pester `Run | Debug` CodeLenses above Describe / Context / It blocks
      if (vscode.workspace.isTrusted && document.uri.scheme === 'file' && isPesterTestFile(document.uri.fsPath)) {
        const nodes = discoverPesterTests(open.doc);
        const addTestLenses = (list: PesterTestNode[]) => {
          for (const n of list) {
            const range = workspace.rangeOf(open, n.span);
            lenses.push(new vscode.CodeLens(range, {
              title: `$(play) ${vscode.l10n.t('Run')}`,
              command: 'openps.runPesterNode',
              arguments: [{ uri: document.uri.toString(), id: `${document.uri.toString()}::${n.id}`, debug: false }],
            }));
            lenses.push(new vscode.CodeLens(range, {
              title: `$(debug-alt) ${vscode.l10n.t('Debug')}`,
              command: 'openps.runPesterNode',
              arguments: [{ uri: document.uri.toString(), id: `${document.uri.toString()}::${n.id}`, debug: true }],
            }));
            addTestLenses(n.children);
          }
        };
        addTestLenses(nodes);
      }

      return lenses;
    },
    async resolveCodeLens(lens, token) {
      if (!(lens instanceof CountLens) || disposed || token.isCancellationRequested) return lens;
      if (lens.kind === 'overrides' && lens.target) {
        const loc = workspace.locationOfSym(lens.target);
        lens.command = {
          title: vscode.l10n.t('overrides {0}', lens.target.fqn),
          command: 'vscode.open',
          arguments: [loc.uri, { selection: loc.range }],
        };
        return lens;
      }
      if (lens.kind === 'implementations') {
        const subs = workspace.index.subtypesOf(lens.sym.name);
        const locs = subs.slice(0, MAX_CODELENS_LOCS).map((s) => workspace.locationOfSym(s));
        lens.command = {
          title: subs.length === 1
            ? vscode.l10n.t('1 subclass')
            : vscode.l10n.t('{0} subclasses', subs.length),
          command: 'editor.action.showReferences',
          arguments: [vscode.Uri.parse(lens.sym.uri), lens.range.start, locs],
        };
        return lens;
      }

      const idxVer = workspace.index.version;
      if (codeLensCacheVersion !== idxVer) {
        codeLensCache.clear();
        codeLensCacheVersion = idxVer;
      }
      const cacheKey = `${lens.sym.uri}\0${lens.sym.nameStart}\0${lens.sym.key}`;
      const hitCache = codeLensCache.get(cacheKey);
      if (hitCache) {
        codeLensCache.delete(cacheKey);
        codeLensCache.set(cacheKey, hitCache);
        lens.command = {
          title: formatRefLensTitle(hitCache.locs.length, hitCache.truncated),
          command: 'editor.action.showReferences',
          arguments: [vscode.Uri.parse(lens.sym.uri), lens.range.start, hitCache.locs],
        };
        return lens;
      }

      if (!(await acquireLensSlot(token))) return lens;
      try {
        if (disposed || token.isCancellationRequested) return lens;
        const verAfterWait = workspace.index.version;
        if (codeLensCacheVersion !== verAfterWait) {
          codeLensCache.clear();
          codeLensCacheVersion = verAfterWait;
        }
        const recheck = codeLensCache.get(cacheKey);
        if (recheck) {
          lens.command = {
            title: formatRefLensTitle(recheck.locs.length, recheck.truncated),
            command: 'editor.action.showReferences',
            arguments: [vscode.Uri.parse(lens.sym.uri), lens.range.start, recheck.locs],
          };
          return lens;
        }

        // Count references across the workspace via Bloom filter (bounded concurrency + IPC cap)
        const locs: vscode.Location[] = [];
        let truncated = false;
        const target = { kind: 'sym' as const, sym: lens.sym, span: { start: lens.sym.nameStart, end: lens.sym.nameEnd } };
        const searchWord = lens.sym.isConstructor && lens.sym.container ? lens.sym.container : lens.sym.name;
        const cts = new vscode.CancellationTokenSource();
        const fwd = token.onCancellationRequested(() => cts.cancel());
        try {
          await workspace.eachMentioning(searchWord, (d) => {
            for (const hit of workspace.service.referencesInDoc(d, target)) {
              if (hit.uri === lens.sym.uri && hit.start === lens.sym.nameStart) continue;
              if (locs.length >= MAX_CODELENS_LOCS) {
                truncated = true;
                cts.cancel();
                return;
              }
              locs.push(new vscode.Location(vscode.Uri.parse(hit.uri), workspace.rangeOf(d, hit)));
            }
          }, cts.token);
        } finally {
          fwd.dispose();
          cts.dispose();
        }
        if (disposed || token.isCancellationRequested) return lens;
        if (workspace.index.version === verAfterWait) {
          if (codeLensCache.size >= MAX_CODELENS_CACHE) {
            const oldest = codeLensCache.keys().next().value;
            if (oldest !== undefined) codeLensCache.delete(oldest);
          }
          codeLensCache.set(cacheKey, { locs, truncated });
        }
        lens.command = {
          title: formatRefLensTitle(locs.length, truncated),
          command: 'editor.action.showReferences',
          arguments: [vscode.Uri.parse(lens.sym.uri), lens.range.start, locs],
        };
        return lens;
      } finally {
        releaseLensSlot();
      }
    },
  });

  // 16. Call Hierarchy (grouped call ranges per caller/callee, supports functions + class methods)
  const callHierarchyProvider = vscode.languages.registerCallHierarchyProvider(PS_SELECTOR, {
    async prepareCallHierarchy(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (res?.kind !== 'sym' || (res.sym.kind !== 'function' && res.sym.kind !== 'filter' && res.sym.kind !== 'method')) {
        return undefined;
      }
      const td = await resolveDoc(res.sym.uri, document, open);
      if (!td) return undefined;
      const item = new vscode.CallHierarchyItem(
        toVsSymbolKind(res.sym.kind),
        res.sym.name,
        res.sym.container ?? '',
        vscode.Uri.parse(res.sym.uri),
        workspace.rangeOf(td, { start: res.sym.start, end: res.sym.end }),
        workspace.rangeOf(td, { start: res.sym.nameStart, end: res.sym.nameEnd }),
      );
      callHierarchySyms.set(item, res.sym);
      return item;
    },
    async provideCallHierarchyOutgoingCalls(item, token) {
      const sym = callHierarchySyms.get(item);
      if (!sym || token.isCancellationRequested) return [];
      const open = await workspace.getDocByUri(sym.uri);
      if (!open || token.isCancellationRequested) return [];
      const grouped = new Map<string, { target: Sym; ranges: vscode.Range[] }>();
      for (const c of workspace.service.outgoingCalls(open, sym)) {
        const gKey = `${c.target.uri}:${c.target.nameStart}`;
        const existing = grouped.get(gKey);
        const r = workspace.rangeOf(open, c.span);
        if (existing) existing.ranges.push(r);
        else grouped.set(gKey, { target: c.target, ranges: [r] });
      }
      const out: vscode.CallHierarchyOutgoingCall[] = [];
      for (const entry of grouped.values()) {
        if (token.isCancellationRequested) return out;
        const loc = workspace.locationOfSym(entry.target);
        const targetItem = new vscode.CallHierarchyItem(
          toVsSymbolKind(entry.target.kind),
          entry.target.name,
          entry.target.container ?? '',
          loc.uri,
          loc.range,
          loc.range,
        );
        callHierarchySyms.set(targetItem, entry.target);
        out.push(new vscode.CallHierarchyOutgoingCall(targetItem, entry.ranges));
      }
      return out;
    },
    async provideCallHierarchyIncomingCalls(item, token) {
      const sym = callHierarchySyms.get(item);
      if (!sym || token.isCancellationRequested) return [];
      const grouped = new Map<string, { caller: Sym; item: vscode.CallHierarchyItem; ranges: vscode.Range[] }>();
      const searchWord = sym.isConstructor && sym.container ? sym.container : sym.name;
      const searchWords = [searchWord];
      if (!sym.isConstructor && (sym.kind === 'function' || sym.kind === 'filter')) {
        const aliases = workspace.index.aliasesForTarget(sym.key);
        if (aliases) searchWords.push(...aliases);
      }
      const cts = new vscode.CancellationTokenSource();
      const fwd = token.onCancellationRequested(() => cts.cancel());
      let totalRanges = 0;
      try {
        await workspace.eachMentioningAny(searchWords, (d) => {
          for (const c of workspace.service.incomingCallsInDoc(d, sym)) {
            if (totalRanges >= MAX_INCOMING_RANGES) {
              cts.cancel();
              return;
            }
            const gKey = `${c.caller.uri}:${c.caller.nameStart}`;
            const r = workspace.rangeOf(d, c.span);
            const existing = grouped.get(gKey);
            if (existing) {
              existing.ranges.push(r);
              totalRanges++;
            } else {
              if (grouped.size >= MAX_INCOMING_CALLERS) {
                cts.cancel();
                return;
              }
              const fromItem = new vscode.CallHierarchyItem(
                toVsSymbolKind(c.caller.kind),
                c.caller.name,
                c.caller.container ?? '',
                vscode.Uri.parse(c.caller.uri),
                workspace.rangeOf(d, { start: c.caller.start, end: c.caller.end }),
                workspace.rangeOf(d, { start: c.caller.nameStart, end: c.caller.nameEnd }),
              );
              callHierarchySyms.set(fromItem, c.caller);
              grouped.set(gKey, { caller: c.caller, item: fromItem, ranges: [r] });
              totalRanges++;
            }
          }
        }, cts.token);
      } finally {
        fwd.dispose();
        cts.dispose();
      }
      return [...grouped.values()].map((g) => new vscode.CallHierarchyIncomingCall(g.item, g.ranges));
    },
  });

  // 17. Type Hierarchy (PowerShell classes, zero disk reads & 1-hop direct subtypes)
  const typeHierarchyProvider = vscode.languages.registerTypeHierarchyProvider(PS_SELECTOR, {
    prepareTypeHierarchy(document, position) {
      const open = workspace.doc(document);
      const res = workspace.service.resolve(open, workspace.offsetOf(open, position));
      if (res?.kind !== 'sym' || res.sym.kind !== 'class') return undefined;
      const loc = workspace.locationOfSym(res.sym);
      const item = new vscode.TypeHierarchyItem(
        vscode.SymbolKind.Class,
        res.sym.name,
        '',
        loc.uri,
        loc.range,
        loc.range,
      );
      typeHierarchySyms.set(item, res.sym);
      return item;
    },
    provideTypeHierarchySupertypes(item) {
      const sym = typeHierarchySyms.get(item);
      if (!sym?.bases) return [];
      const out: vscode.TypeHierarchyItem[] = [];
      for (const b of sym.bases) {
        const bs = workspace.index.resolveType(b);
        if (!bs) continue;
        const loc = workspace.locationOfSym(bs);
        const ti = new vscode.TypeHierarchyItem(
          vscode.SymbolKind.Class,
          bs.name,
          '',
          loc.uri,
          loc.range,
          loc.range,
        );
        typeHierarchySyms.set(ti, bs);
        out.push(ti);
      }
      return out;
    },
    provideTypeHierarchySubtypes(item) {
      const sym = typeHierarchySyms.get(item);
      if (!sym) return [];
      const out: vscode.TypeHierarchyItem[] = [];
      for (const s of workspace.index.directSubtypesOf(sym.name)) {
        const loc = workspace.locationOfSym(s);
        const ti = new vscode.TypeHierarchyItem(
          vscode.SymbolKind.Class,
          s.name,
          '',
          loc.uri,
          loc.range,
          loc.range,
        );
        typeHierarchySyms.set(ti, s);
        out.push(ti);
      }
      return out;
    },
  });

  // 18. Folding & Smart Select
  const foldingProvider = vscode.languages.registerFoldingRangeProvider(PS_SELECTOR, {
    provideFoldingRanges(document) {
      const open = workspace.doc(document);
      return foldingRanges(open.doc).map((f) => {
        const r = workspace.rangeOf(open, f);
        const kind = f.kind === 'comment'
          ? vscode.FoldingRangeKind.Comment
          : f.kind === 'imports'
            ? vscode.FoldingRangeKind.Imports
            : f.kind === 'region'
              ? vscode.FoldingRangeKind.Region
              : undefined;
        return new vscode.FoldingRange(r.start.line, r.end.line, kind);
      });
    },
  });

  const selectionProvider = vscode.languages.registerSelectionRangeProvider(PS_SELECTOR, {
    provideSelectionRanges(document, positions) {
      const open = workspace.doc(document);
      return positions.map((pos) => {
        const spans = selectionRanges(open.doc, workspace.offsetOf(open, pos));
        let cur: vscode.SelectionRange | undefined;
        for (let i = spans.length - 1; i >= 0; i--) {
          cur = new vscode.SelectionRange(workspace.rangeOf(open, spans[i]), cur);
        }
        return cur ?? new vscode.SelectionRange(new vscode.Range(pos, pos));
      });
    },
  });

  // 19. Document Links (async fs access; dot-source, Join-Path $PSScriptRoot, using module, .LINK URLs)
  const linkProvider = vscode.languages.registerDocumentLinkProvider(PS_SELECTOR, {
    async provideDocumentLinks(document, token) {
      const open = workspace.doc(document);
      const out: vscode.DocumentLink[] = [];
      const dir = document.uri.scheme === 'file' ? dirname(document.uri.fsPath) : undefined;
      const resolvedCache = new Map<string, string | undefined>();
      for (const l of documentLinks(open.doc)) {
        if (token.isCancellationRequested) return out;
        if (l.kind === 'url') {
          try {
            out.push(new vscode.DocumentLink(workspace.rangeOf(open, l), vscode.Uri.parse(l.target, true)));
          } catch {
            // Skip malformed URI targets
          }
        } else if (dir) {
          const full = resolvePsRelativePath(dir, l.target);
          if (!full) continue;
          let resolvedFile: string | undefined;
          if (resolvedCache.has(full)) {
            resolvedFile = resolvedCache.get(full);
          } else {
            resolvedFile = await resolveExistingFileLink(full);
            resolvedCache.set(full, resolvedFile);
          }
          if (resolvedFile) {
            out.push(new vscode.DocumentLink(workspace.rangeOf(open, l), vscode.Uri.file(resolvedFile)));
          }
        }
      }
      return out;
    },
  });

  // 20. Code Actions (context.only fast path, diagnostic binding, built-in Quick Fixes/Refactorings, PSScriptAnalyzer fixes)
  const codeActionProvider = vscode.languages.registerCodeActionsProvider(
    PS_SELECTOR,
    {
      provideCodeActions(document, range, context) {
        const open = workspace.doc(document);
        const only = context.only;

        // Fast path for save-time source actions
        if (only) {
          const wantsOrganize = only.contains(vscode.CodeActionKind.SourceOrganizeImports)
            || vscode.CodeActionKind.SourceOrganizeImports.contains(only);
          const wantsFixAll = only.contains(vscode.CodeActionKind.SourceFixAll)
            || vscode.CodeActionKind.SourceFixAll.contains(only);
          const wantsQuickOrRefactor = only.contains(vscode.CodeActionKind.QuickFix)
            || only.contains(vscode.CodeActionKind.Refactor);
          if ((wantsOrganize || wantsFixAll) && !wantsQuickOrRefactor) {
            const sourceOut: vscode.CodeAction[] = [];
            if (wantsOrganize) {
              const usingEdits = organizeUsings(open.doc);
              if (usingEdits.length > 0) {
                const act = new vscode.CodeAction('Organize using statements', vscode.CodeActionKind.SourceOrganizeImports);
                const we = new vscode.WorkspaceEdit();
                we.set(document.uri, toVsEdits(workspace, open, usingEdits));
                act.edit = we;
                sourceOut.push(act);
              }
            }
            if (wantsFixAll) {
              const key = document.uri.toString();
              const entry = problemCache.get(key);
              const problems = (entry && entry.docVersion === document.version && entry.indexVersion === workspace.index.version)
                ? entry.problems
                : computeProblems(open, document.uri);
              const aliasEdits = problems
                .filter((p) => p.code === 'alias-usage' && p.suggestion)
                .map((p) => ({ start: p.start, end: p.end, newText: p.suggestion! }));
              if (aliasEdits.length > 0) {
                const act = new vscode.CodeAction(`Expand all cmdlet aliases (${aliasEdits.length})`, vscode.CodeActionKind.SourceFixAll);
                const we = new vscode.WorkspaceEdit();
                we.set(document.uri, toVsEdits(workspace, open, aliasEdits));
                act.edit = we;
                sourceOut.push(act);
              }
            }
            return sourceOut;
          }
        }

        const key = document.uri.toString();
        const entry = problemCache.get(key);
        const problems = (entry && entry.docVersion === document.version && entry.indexVersion === workspace.index.version)
          ? entry.problems
          : computeProblems(open, document.uri);
        if (isIndexableUri(document.uri) && (!entry || entry.docVersion !== document.version || entry.indexVersion !== workspace.index.version)) {
          problemCache.set(key, { docVersion: document.version, indexVersion: workspace.index.version, problems });
        }
        const span = { start: workspace.offsetOf(open, range.start), end: workspace.offsetOf(open, range.end) };
        const items = codeActions(open, span, problems, workspace.index);
        const out = items.map((a) => {
          const kind = a.kind === 'quickfix'
            ? vscode.CodeActionKind.QuickFix
            : a.kind === 'source.organizeImports'
              ? vscode.CodeActionKind.SourceOrganizeImports
              : a.kind === 'source.fixAll'
                ? vscode.CodeActionKind.SourceFixAll
                : vscode.CodeActionKind.Refactor;
          const act = new vscode.CodeAction(a.title, kind);
          act.isPreferred = a.isPreferred;
          if (a.problem && context.diagnostics.length > 0) {
            const pRange = workspace.rangeOf(open, a.problem);
            const matched = context.diagnostics.filter((d) => d.source === 'OpenPS' && d.code === a.problem!.code && d.range.intersection(pRange));
            if (matched.length > 0) act.diagnostics = matched;
          }
          const we = new vscode.WorkspaceEdit();
          we.set(document.uri, toVsEdits(workspace, open, a.edits));
          act.edit = we;
          return act;
        });

        // Surface PSScriptAnalyzer SuggestedCorrections as native Quick Fixes
        for (const corr of tools.getCorrections(document.uri, range)) {
          if (
            corr.startLine < 0
            || corr.endLine < corr.startLine
            || corr.endLine >= document.lineCount
            || corr.startColumn < 0
            || corr.endColumn < 0
            || corr.startColumn > document.lineAt(corr.startLine).text.length
            || corr.endColumn > document.lineAt(corr.endLine).text.length
          ) {
            continue;
          }
          const act = new vscode.CodeAction(`PSScriptAnalyzer: ${corr.description}`, vscode.CodeActionKind.QuickFix);
          const corrRange = new vscode.Range(corr.startLine, corr.startColumn, corr.endLine, corr.endColumn);
          const matched = context.diagnostics.filter((d) => d.source === 'PSScriptAnalyzer' && d.range.intersection(corrRange));
          if (matched.length > 0) act.diagnostics = matched;
          const we = new vscode.WorkspaceEdit();
          we.replace(document.uri, corrRange, corr.text);
          act.edit = we;
          out.push(act);
        }

        return out;
      },
    },
    {
      providedCodeActionKinds: [
        vscode.CodeActionKind.QuickFix,
        vscode.CodeActionKind.Refactor,
        vscode.CodeActionKind.SourceOrganizeImports,
        vscode.CodeActionKind.SourceFixAll,
      ],
    },
  );

  // 21. Formatting (Document, Range, O(tokens) On-Type)
  const formatDoc = async (
    document: vscode.TextDocument,
    options: vscode.FormattingOptions,
    token?: vscode.CancellationToken,
  ): Promise<vscode.TextEdit[]> => {
    const cfg = vscode.workspace.getConfiguration('openps', document.uri);
    const engine = cfg.get<'openps' | 'scriptAnalyzer'>('format.engine', 'openps');
    if (engine === 'scriptAnalyzer') {
      // `extEdits !== undefined` means Invoke-Formatter ran cleanly (even when `[]` = already formatted);
      // do NOT fall back to built-in formatter when already formatted, preventing formatter ping-pong!
      const extEdits = await tools.formatWithScriptAnalyzer(document, token);
      if (extEdits !== undefined) return extEdits;
      if (token?.isCancellationRequested) return [];
    }
    const text = document.getText();
    const formatted = formatPowerShell(text, {
      tabSize: options.tabSize,
      insertSpaces: options.insertSpaces,
      braces: cfg.get<BraceStyle>('format.braces', 'otbs'),
      alignProperties: cfg.get<boolean>('format.alignProperties', false),
    });
    if (!formatted) return [];
    const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(text.length));
    return [vscode.TextEdit.replace(fullRange, formatted)];
  };

  const docFmtProvider = vscode.languages.registerDocumentFormattingEditProvider(PS_SELECTOR, {
    provideDocumentFormattingEdits(document, options, token) {
      return formatDoc(document, options, token);
    },
  });

  const rangeFmtProvider = vscode.languages.registerDocumentRangeFormattingEditProvider(PS_SELECTOR, {
    provideDocumentRangeFormattingEdits(document, range, options) {
      const cfg = vscode.workspace.getConfiguration('openps', document.uri);
      const open = workspace.doc(document);
      const edits = formatPowerShellRange(document.getText(), range.start.line, range.end.line, {
        tabSize: options.tabSize,
        insertSpaces: options.insertSpaces,
        alignProperties: cfg.get<boolean>('format.alignProperties', false),
      });
      return edits ? toVsEdits(workspace, open, edits) : [];
    },
  });

  const onTypeFmtProvider = vscode.languages.registerOnTypeFormattingEditProvider(
    PS_SELECTOR,
    {
      provideOnTypeFormattingEdits(document, position, _ch, options) {
        const open = workspace.doc(document);
        const edit = formatOnTypeLine(open.doc, position.line, {
          tabSize: options.tabSize,
          insertSpaces: options.insertSpaces,
        });
        return edit ? toVsEdits(workspace, open, [edit]) : [];
      },
    },
    '}', '\n',
  );

  // 22. Commands
  const expandAliasesCmd = vscode.commands.registerCommand('openps.expandAliases', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') return;
    const open = workspace.doc(ed.document);
    const edits = expandAllAliases(open.doc, workspace.index);
    if (edits.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('No cmdlet aliases found in this file.'));
      return;
    }
    const we = new vscode.WorkspaceEdit();
    we.set(ed.document.uri, toVsEdits(workspace, open, edits));
    await vscode.workspace.applyEdit(we);
  });

  const organizeUsingsCmd = vscode.commands.registerCommand('openps.organizeUsings', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') return;
    const open = workspace.doc(ed.document);
    const edits = organizeUsings(open.doc);
    if (edits.length === 0) return;
    const we = new vscode.WorkspaceEdit();
    we.set(ed.document.uri, toVsEdits(workspace, open, edits));
    await vscode.workspace.applyEdit(we);
  });

  const copyQualCmd = vscode.commands.registerCommand('openps.copyQualifiedName', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') return;
    const open = workspace.doc(ed.document);
    const qn = workspace.service.qualifiedName(open, workspace.offsetOf(open, ed.selection.active));
    if (!qn) return;
    await vscode.env.clipboard.writeText(qn);
    void vscode.window.setStatusBarMessage(vscode.l10n.t('Copied {0}', qn), 2000);
  });

  const showDepsCmd = vscode.commands.registerCommand('openps.showDependencies', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== 'powershell') return;
    const open = workspace.doc(ed.document);
    const dir = ed.document.uri.scheme === 'file' ? dirname(ed.document.uri.fsPath) : undefined;
    type DepItem = vscode.QuickPickItem & { targetPath?: string; span?: { start: number; end: number } };
    const items: DepItem[] = [];
    for (const u of open.info.usings) {
      let targetPath: string | undefined;
      if (u.usingKind === 'module' && dir) {
        const cleaned = u.target.replace(/^\$\{?psscriptroot\}?[\\/]/i, './');
        if (cleaned.includes('/') || cleaned.includes('\\') || /\.ps[dm]1$/i.test(cleaned)) {
          targetPath = resolvePsRelativePath(dir, cleaned);
        }
      }
      items.push({
        label: `using ${u.usingKind} ${u.target}`,
        description: targetPath ? vscode.workspace.asRelativePath(targetPath) : u.usingKind,
        targetPath,
        span: { start: u.start, end: u.end },
      });
    }
    for (const d of open.info.dotSources) {
      let targetPath: string | undefined;
      if (dir) {
        const cleaned = d.target.replace(/^\$\{?psscriptroot\}?[\\/]/i, './');
        if (!cleaned.includes('$')) targetPath = resolvePsRelativePath(dir, cleaned);
      }
      items.push({
        label: `. ${d.raw}`,
        description: targetPath ? vscode.workspace.asRelativePath(targetPath) : 'dot-source',
        targetPath,
        span: d.span,
      });
    }
    for (const m of open.info.requires.modules) {
      items.push({
        label: `#Requires -Modules ${m}`,
        description: 'module requirement',
      });
    }
    if (items.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('No dependencies found in this file.'));
      return;
    }
    const chosen = await vscode.window.showQuickPick(items, { title: vscode.l10n.t('Script / Module Dependencies') });
    if (!chosen) return;
    if (chosen.targetPath) {
      const resolvedFile = await resolveExistingFileLink(chosen.targetPath);
      if (resolvedFile) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedFile));
        await vscode.window.showTextDocument(doc);
        return;
      }
    }
    if (chosen.span) {
      const r = workspace.rangeOf(open, chosen.span);
      if (!ed.document.isClosed && vscode.window.visibleTextEditors.includes(ed)) {
        ed.selection = new vscode.Selection(r.start, r.start);
        ed.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      } else {
        await vscode.window.showTextDocument(ed.document.uri, { selection: r });
      }
    }
  });

  const showDependantsCmd = vscode.commands.registerCommand('openps.showDependants', async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.uri.scheme !== 'file') return;
    workspace.flush();
    const targetPath = resolve(ed.document.uri.fsPath).toLowerCase();
    const targetBase = basename(targetPath);
    const targetStem = targetBase.replace(/\.(?:ps1|psm1|psd1)$/i, '');
    const dependants: { label: string; uri: vscode.Uri }[] = [];

    for (const [uriStr, info] of workspace.index.files) {
      if (info.isStub || uriStr === ed.document.uri.toString()) continue;
      const u = vscode.Uri.parse(uriStr);
      if (u.scheme !== 'file') continue;
      const fileDir = dirname(u.fsPath);
      const matchesTarget = (rawTarget: string): boolean => {
        const cleaned = rawTarget.replace(/^\$\{?psscriptroot\}?[\\/]/i, './');
        if (cleaned.includes('/') || cleaned.includes('\\') || /\.ps[dm]?1$/i.test(cleaned)) {
          const resolved = resolvePsRelativePath(fileDir, cleaned);
          return resolved !== undefined && resolved.toLowerCase() === targetPath;
        }
        return cleaned.toLowerCase() === targetStem || cleaned.toLowerCase() === targetBase;
      };
      const hit = info.dotSources.some((d) => matchesTarget(d.target))
        || info.usings.some((us) => us.usingKind === 'module' && matchesTarget(us.target))
        || info.requires.modules.some((m) => m.toLowerCase() === targetStem || m.toLowerCase() === targetBase);
      if (hit) {
        dependants.push({ label: vscode.workspace.asRelativePath(u), uri: u });
      }
    }
    if (dependants.length === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('No dependants found in this workspace.'));
      return;
    }
    const chosen = await vscode.window.showQuickPick(dependants, { title: vscode.l10n.t('Script / Module Dependants') });
    if (chosen) {
      const doc = await vscode.workspace.openTextDocument(chosen.uri);
      await vscode.window.showTextDocument(doc);
    }
  });

  let formattingWorkspace = false;
  const formatFilesCmd = vscode.commands.registerCommand('openps.formatFiles', async () => {
    if (formattingWorkspace) return;
    formattingWorkspace = true;
    try {
      const uris = [...workspace.index.files.keys()].filter((u) => !workspace.isStub(u));
      const openEdits: Array<{ uri: vscode.Uri; version: number; range: vscode.Range; text: string }> = [];
      let pendingDiskWrites: Array<{ uriStr: string; path: string; bytes: Buffer; mtimeMs: number; size: number }> = [];
      let appliedDisk = 0;

      const writeClosedIfUnchanged = async (
        w: { uriStr: string; path: string; bytes: Buffer; mtimeMs: number; size: number },
        liveOpen: ReadonlySet<string>,
      ): Promise<boolean> => {
        // Never overwrite a file if opened in an editor, deleted, or modified on disk since read
        if (disposed || liveOpen.has(w.uriStr) || isUncPath(w.path)) return false;
        let fh;
        try {
          fh = await fsOpen(w.path, 'r+');
          const st = await fh.stat();
          if (!st.isFile() || st.mtimeMs !== w.mtimeMs || st.size !== w.size) return false;
          let offset = 0;
          while (offset < w.bytes.length) {
            const { bytesWritten } = await fh.write(w.bytes, offset, w.bytes.length - offset, offset);
            if (bytesWritten <= 0) return false;
            offset += bytesWritten;
          }
          await fh.truncate(w.bytes.length);
          return true;
        } catch {
          return false;
        } finally {
          if (fh) await fh.close().catch(() => undefined);
        }
      };

      const flushDiskBatch = async () => {
        if (pendingDiskWrites.length === 0) return;
        const batch = pendingDiskWrites;
        pendingDiskWrites = [];
        const liveOpen = new Set(vscode.workspace.textDocuments.map((d) => d.uri.toString()));
        const results = await Promise.all(batch.map((w) => writeClosedIfUnchanged(w, liveOpen)));
        for (const ok of results) if (ok) appliedDisk++;
      };

      const cancelled = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: vscode.l10n.t('Formatting workspace PowerShell files...'),
          cancellable: true,
        },
        async (progress, token) => {
          const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
          const total = Math.max(1, uris.length);
          let sliceStart = Date.now();
          for (let i = 0; i < uris.length; i++) {
            if (disposed || token.isCancellationRequested) return true;
            const uriStr = uris[i];
            const uri = vscode.Uri.parse(uriStr);
            const cfg = vscode.workspace.getConfiguration('openps', uri);
            if (uri.scheme === 'file') {
              if (isUncPath(uri.fsPath)) continue;
              const baseDir = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
              if (matchesExcludePath(uri.fsPath, getDiagExcludes(cfg), false, baseDir)) continue;
            }
            const editorCfg = vscode.workspace.getConfiguration('editor', uri);
            const rawTab = editorCfg.get<unknown>('tabSize', 4);
            const tabSize = typeof rawTab === 'number' && Number.isFinite(rawTab) ? rawTab : 4;
            const insertSpaces = editorCfg.get<boolean>('insertSpaces', true);
            const braces = cfg.get<BraceStyle>('format.braces', 'otbs');
            const alignProperties = cfg.get<boolean>('format.alignProperties', false);

            const liveDocBefore = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
            if (liveDocBefore) {
              const open = workspace.doc(liveDocBefore);
              const formatted = formatPowerShell(open.doc.text, { tabSize, insertSpaces, braces, alignProperties });
              if (formatted) {
                const liveDocAfter = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
                if (liveDocAfter && liveDocAfter.version === liveDocBefore.version) {
                  openEdits.push({
                    uri,
                    version: liveDocAfter.version,
                    range: workspace.rangeOf(open, { start: 0, end: open.doc.text.length }),
                    text: formatted,
                  });
                }
              }
            } else if (uri.scheme === 'file') {
              // Read directly from disk (bypassing stale diskDocCache) and preserve UTF-8 BOM / UTF-16 encodings
              const readRes = await readBoundedFileBuffer(uri.fsPath, MAX_FORMAT_FILE_BYTES).catch(() => undefined);
              if (disposed || token.isCancellationRequested) return true;
              if (readRes && readRes.status === 'ok') {
                const encoding = detectTextEncoding(readRes.buf);
                let text: string;
                if (encoding === 'utf8' || encoding === 'utf8-bom') {
                  const payload = encoding === 'utf8-bom' ? readRes.buf.subarray(3) : readRes.buf;
                  try {
                    text = strictUtf8.decode(payload);
                  } catch {
                    continue; // Skip legacy non-UTF-8 files rather than replacing invalid bytes with U+FFFD
                  }
                } else {
                  if ((readRes.buf.byteLength - 2) % 2 !== 0) continue;
                  text = decodeTextBuffer(readRes.buf);
                }
                const formatted = formatPowerShell(text, { tabSize, insertSpaces, braces, alignProperties });
                if (formatted) {
                  const liveDocAfter = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
                  if (!liveDocAfter) {
                    pendingDiskWrites.push({
                      uriStr,
                      path: uri.fsPath,
                      bytes: encodeTextBuffer(formatted, encoding),
                      mtimeMs: readRes.mtimeMs,
                      size: readRes.size,
                    });
                    if (pendingDiskWrites.length >= 16) await flushDiskBatch();
                  }
                }
              }
            }
            if ((i + 1) % 10 === 0) {
              progress.report({ increment: (10 / total) * 100 });
            }
            if (Date.now() - sliceStart >= SLICE_MS) {
              await new Promise<void>((r) => setTimeout(r, 0));
              sliceStart = Date.now();
            }
          }
          await flushDiskBatch();
          return false;
        },
      );
      if (disposed) return;
      if (cancelled) {
        if (appliedDisk > 0) {
          void vscode.window.showInformationMessage(
            vscode.l10n.t('Formatting cancelled after updating {0} PowerShell files.', appliedDisk),
          );
        }
        return;
      }
      if (openEdits.length === 0 && appliedDisk === 0) {
        void vscode.window.showInformationMessage(vscode.l10n.t('All workspace PowerShell files are already formatted.'));
        return;
      }
      // Apply open-editor changes via WorkspaceEdit (preserving undo), skipping docs edited in the meantime
      let applied = appliedDisk;
      for (let i = 0; i < openEdits.length; i += 32) {
        if (disposed) break;
        const we = new vscode.WorkspaceEdit();
        let batchCount = 0;
        for (const e of openEdits.slice(i, i + 32)) {
          const live = vscode.workspace.textDocuments.find((d) => d.uri.toString() === e.uri.toString());
          if (!live || live.version !== e.version) continue;
          we.replace(e.uri, e.range, e.text);
          batchCount++;
        }
        if (batchCount > 0 && await vscode.workspace.applyEdit(we)) applied += batchCount;
      }
      void vscode.window.showInformationMessage(vscode.l10n.t('Formatted {0} PowerShell files.', applied));
    } finally {
      formattingWorkspace = false;
    }
  });

  return [
    diagCollection,
    codeLensEmitter,
    hoverProvider,
    completionProvider,
    signatureProvider,
    definitionProvider,
    declarationProvider,
    typeDefProvider,
    implProvider,
    referencesProvider,
    highlightProvider,
    renameProvider,
    docSymProvider,
    wsSymProvider,
    semanticProvider,
    rangeSemanticProvider,
    inlayProvider,
    codeLensProvider,
    callHierarchyProvider,
    typeHierarchyProvider,
    foldingProvider,
    selectionProvider,
    linkProvider,
    codeActionProvider,
    docFmtProvider,
    rangeFmtProvider,
    onTypeFmtProvider,
    expandAliasesCmd,
    organizeUsingsCmd,
    copyQualCmd,
    showDepsCmd,
    showDependantsCmd,
    formatFilesCmd,
    vscode.workspace.onDidOpenTextDocument((d) => publishDocDiagnostics(d)),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0 && e.document.languageId === 'powershell' && isIndexableUri(e.document.uri)) {
        scheduleDocDiagnostics(e.document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      const key = d.uri.toString();
      const pendingTimer = diagTimers.get(key);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        diagTimers.delete(key);
      }
      problemCache.delete(key);
      const scope = vscode.workspace.getConfiguration('openps', d.uri).get<string>('diagnostics.scope', 'open');
      if (!isIndexableUri(d.uri) || workspace.isStubUri(d.uri) || scope !== 'workspace') {
        diagCollection.delete(d.uri);
      }
    }),
    workspace.onDidChangeDoc((uriStr) => {
      if (!workspace.index.files.has(uriStr)) {
        diagCollection.delete(vscode.Uri.parse(uriStr));
        problemCache.delete(uriStr);
        return;
      }
      // Re-evaluate a non-open workspace file changed on disk (e.g. external/Copilot disk edit or close-without-save)
      // immediately instead of holding stale findings until the 1500ms full-workspace sweep completes.
      if (vscode.workspace.textDocuments.some((d) => d.uri.toString() === uriStr)) return;
      const uri = vscode.Uri.parse(uriStr);
      if (!isIndexableUri(uri) || workspace.isStubUri(uri)) return;
      const fCfg = vscode.workspace.getConfiguration('openps', uri);
      if (!fCfg.get<boolean>('diagnostics.enable', true) || fCfg.get<string>('diagnostics.scope', 'open') !== 'workspace') {
        diagCollection.delete(uri);
        problemCache.delete(uriStr);
        return;
      }
      void workspace.getDocByUri(uriStr).then((open) => {
        if (disposed || !open) return;
        if (vscode.workspace.textDocuments.some((d) => d.uri.toString() === uriStr)) return;
        const problems = computeProblems(open, uri);
        diagCollection.set(uri, problems.map((p) => toVsDiagnostic(workspace, open, p)));
      }).catch(() => undefined);
    }),
    workspace.onDidChangeIndex(() => {
      clearCodeLensCache();
      fireCodeLensDebounced();
      scheduleWorkspaceSweep();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      fireCodeLensDebounced();
    }),
    workspace.onDidChangeRuntimeVersion(() => refreshOpenDiagnostics()),
    workspace.onDidChangeDeclarations(() => {
      if (disposed) return;
      clearCodeLensCache();
      if (declRefreshTimer) clearTimeout(declRefreshTimer);
      declRefreshTimer = setTimeout(() => {
        declRefreshTimer = undefined;
        if (disposed) return;
        fireCodeLensDebounced();
        refreshOpenDiagnostics();
      }, 250);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('openps.diagnostics')) {
        diagExcludeCache.clear();
        refreshOpenDiagnostics();
      } else if (e.affectsConfiguration('openps.powershell')) {
        refreshOpenDiagnostics();
      }
      if (e.affectsConfiguration('openps.codeLens')) {
        fireCodeLensDebounced();
      }
    }),
    new vscode.Disposable(() => {
      disposed = true;
      wsSweepTicket++;
      while (lensWaitQueue.length > 0) lensWaitQueue.shift()!(false);
      clearCodeLensCache();
      for (const t of diagTimers.values()) clearTimeout(t);
      diagTimers.clear();
      problemCache.clear();
      diagExcludeCache.clear();
      if (wsSweepTimer) { clearTimeout(wsSweepTimer); wsSweepTimer = undefined; }
      if (declRefreshTimer) { clearTimeout(declRefreshTimer); declRefreshTimer = undefined; }
      if (codeLensTimer) { clearTimeout(codeLensTimer); codeLensTimer = undefined; }
    }),
  ];
}
