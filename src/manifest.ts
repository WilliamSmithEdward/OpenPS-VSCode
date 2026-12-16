/**
 * Module Manifest (.psd1) IntelliSense: key completion, CodeLens, Hover
 * (PowerShell Gallery links & compatibility info), AST-driven DocumentLinks
 * (multi-line arrays + FormatsToProcess/TypesToProcess), conservative validation,
 * and `openps.generateManifest` (.psd1 generator & exporter sync).
 */
import { randomUUID } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { Expr } from './core/ast';
import { findRootHashtable, MANIFEST_KEYS, parseManifestDoc } from './core/manifest';
import { escapePsSingle } from './core/runtime';
import { activeFolder, isUncPath, psFileOf, readStringArraySetting } from './launchpad';
import { compileExcludePair, isUnderDir, matchesExcludePath, resolvePsRelativePath, type CompiledExcludes, type Workspace } from './workspace';

async function fileExists(p: string): Promise<boolean> {
  if (isUncPath(p)) return false;
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

const PSD1_SELECTOR: vscode.DocumentSelector = { pattern: '**/*.psd1', scheme: 'file' };
const LINK_KEYS = new Set(['rootmodule', 'moduletoprocess', 'nestedmodules', 'scriptstoprocess', 'formatstoprocess', 'typestoprocess']);
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectStringLiterals(expr: Expr, out: Array<{ value: string; start: number; end: number }>): void {
  if (expr.kind === 'LiteralExpr' && expr.litKind === 'string' && typeof expr.value === 'string') {
    const innerStart = expr.raw.startsWith("'") || expr.raw.startsWith('"') ? expr.start + 1 : expr.start;
    const innerEnd = expr.raw.endsWith("'") || expr.raw.endsWith('"') ? expr.end - 1 : expr.end;
    out.push({ value: expr.value, start: innerStart, end: Math.max(innerStart, innerEnd) });
  } else if (expr.kind === 'ArrayExpr') {
    for (const el of expr.elements) collectStringLiterals(el, out);
  } else if (expr.kind === 'ParenExpr' && expr.expr) {
    collectStringLiterals(expr.expr, out);
  }
}

export function registerManifestProviders(workspace: Workspace): vscode.Disposable[] {
  const manifestDiags = vscode.languages.createDiagnosticCollection('openps-manifest');
  const codeLensEmitter = new vscode.EventEmitter<void>();
  const validateTimers = new Map<string, NodeJS.Timeout>();
  const excludeCache = new Map<string, CompiledExcludes>();
  let disposed = false;

  const getExcludes = (cfg: vscode.WorkspaceConfiguration): CompiledExcludes => {
    const pats = readStringArraySetting(cfg, 'diagnostics.exclude', []);
    const key = pats.join('\0');
    let compiled = excludeCache.get(key);
    if (!compiled) {
      if (excludeCache.size >= 64) excludeCache.clear();
      compiled = compileExcludePair(pats);
      excludeCache.set(key, compiled);
    }
    return compiled;
  };

  const validateManifest = (document: vscode.TextDocument) => {
    if (disposed || document.uri.scheme !== 'file' || !document.uri.fsPath.toLowerCase().endsWith('.psd1')) return;
    const cfg = vscode.workspace.getConfiguration('openps', document.uri);
    if (!cfg.get<boolean>('diagnostics.enable', true)) {
      manifestDiags.delete(document.uri);
      return;
    }
    const baseDir = vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
    if (matchesExcludePath(document.uri.fsPath, getExcludes(cfg), false, baseDir)) {
      manifestDiags.delete(document.uri);
      return;
    }
    const open = workspace.doc(document);
    // Only emit module-manifest diagnostics for real module manifests (not PSScriptAnalyzerSettings.psd1 or DSC data files)
    if (!parseManifestDoc(open.doc, basename(document.uri.fsPath))) {
      manifestDiags.delete(document.uri);
      return;
    }
    const ht = findRootHashtable(open.doc);
    if (!ht) {
      manifestDiags.delete(document.uri);
      return;
    }
    const diags: vscode.Diagnostic[] = [];
    for (const entry of ht.entries) {
      const k = entry.key.toLowerCase();
      if (k === 'guid' && entry.value.kind === 'LiteralExpr' && typeof entry.value.value === 'string') {
        if (!GUID_RE.test(entry.value.value.trim())) {
          const d = new vscode.Diagnostic(
            workspace.rangeOf(open, entry.value),
            vscode.l10n.t("Invalid module GUID '{0}'. Expected standard UUID format.", entry.value.value),
            vscode.DiagnosticSeverity.Warning,
          );
          d.source = 'OpenPS';
          d.code = 'manifest-guid';
          diags.push(d);
        }
      } else if (k === 'functionstoexport' || k === 'cmdletstoexport' || k === 'variablestoexport' || k === 'aliasestoexport') {
        const lits: Array<{ value: string; start: number; end: number }> = [];
        collectStringLiterals(entry.value, lits);
        if (lits.some((l) => l.value === '*')) {
          const d = new vscode.Diagnostic(
            workspace.rangeOf(open, entry.value),
            vscode.l10n.t("Wildcard {0} = '*' slows module discovery. List exported items explicitly or use @().", entry.key),
            vscode.DiagnosticSeverity.Information,
          );
          d.source = 'OpenPS';
          d.code = k === 'functionstoexport' ? 'manifest-wildcard-export' : 'manifest-wildcard-empty';
          diags.push(d);
        }
      }
    }
    manifestDiags.set(document.uri, diags);
  };

  const scheduleValidate = (document: vscode.TextDocument) => {
    if (document.uri.scheme !== 'file' || !document.uri.fsPath.toLowerCase().endsWith('.psd1')) return;
    const key = document.uri.toString();
    const prev = validateTimers.get(key);
    if (prev) clearTimeout(prev);
    validateTimers.set(key, setTimeout(() => {
      validateTimers.delete(key);
      if (!disposed) validateManifest(document);
    }, 150));
  };

  for (const d of vscode.workspace.textDocuments) validateManifest(d);

  // 1. Key Completion inside .psd1 root hashtable
  const completion = vscode.languages.registerCompletionItemProvider(PSD1_SELECTOR, {
    provideCompletionItems(document, position) {
      const line = document.lineAt(position.line).text.slice(0, position.character);
      if (!/^\s*[A-Za-z]*$/.test(line)) return [];
      const open = workspace.doc(document);
      const offset = document.offsetAt(position);
      if (open.doc.comments.some((c) => offset >= c.start && offset <= c.end)) return [];
      const ht = findRootHashtable(open.doc);
      if (!ht || offset <= ht.start || offset >= ht.end) return [];
      // Do not suggest top-level manifest keys inside nested hashtables, arrays, or strings
      if (ht.entries.some((e) => offset >= e.value.start && offset <= e.value.end)) return [];
      const existing = new Set(ht.entries.map((e) => e.key.toLowerCase()));
      return MANIFEST_KEYS
        .filter((k) => !existing.has(k.key.toLowerCase()))
        .map((k) => {
          const item = new vscode.CompletionItem(k.key, vscode.CompletionItemKind.Property);
          item.detail = k.detail;
          item.insertText = k.snippet ? new vscode.SnippetString(k.snippet) : `${k.key} = ''`;
          return item;
        });
    },
  });

  // 2. CodeLens
  const codeLens = vscode.languages.registerCodeLensProvider(PSD1_SELECTOR, {
    onDidChangeCodeLenses: codeLensEmitter.event,
    async provideCodeLenses(document, token) {
      if (token.isCancellationRequested) return [];
      const open = workspace.doc(document);
      const manifest = parseManifestDoc(open.doc, basename(document.uri.fsPath));
      if (!manifest) return [];
      const top = new vscode.Range(0, 0, 0, 0);
      const lenses: vscode.CodeLens[] = [];
      if (manifest.rootModule) {
        const targetPath = resolvePsRelativePath(dirname(document.uri.fsPath), manifest.rootModule);
        if (targetPath && await fileExists(targetPath)) {
          if (token.isCancellationRequested) return [];
          lenses.push(new vscode.CodeLens(top, {
            title: vscode.l10n.t('Open {0}', manifest.rootModule),
            command: 'vscode.open',
            arguments: [vscode.Uri.file(targetPath)],
          }));
        }
      }
      lenses.push(new vscode.CodeLens(top, {
        title: vscode.l10n.t('Sync Exported Functions'),
        command: 'openps.generateManifest',
        arguments: [document.uri],
      }));
      if (vscode.workspace.isTrusted) {
        lenses.push(new vscode.CodeLens(top, {
          title: vscode.l10n.t('Import Module in Console'),
          command: 'openps.importModule',
          arguments: [document.uri],
        }));
        lenses.push(new vscode.CodeLens(top, {
          title: vscode.l10n.t('Run Pester Tests'),
          command: 'testing.runAll',
        }));
      }
      return lenses;
    },
  });

  // 3. Hover (AST-driven so comments never trigger false hovers)
  const hover = vscode.languages.registerHoverProvider(PSD1_SELECTOR, {
    provideHover(document, position) {
      const open = workspace.doc(document);
      const offset = document.offsetAt(position);
      if (open.doc.comments.some((c) => offset >= c.start && offset <= c.end)) return undefined;

      const manifest = parseManifestDoc(open.doc, basename(document.uri.fsPath));
      if (manifest) {
        const req = manifest.requiredModules.find((r) => offset >= r.offset && offset <= r.endOffset);
        if (req) {
          const safeCode = (s: string) => s.replace(/[`\r\n]/g, '');
          const safeName = safeCode(req.name);
          const safeVer = safeCode(req.requiredVersion ?? req.version ?? 'latest');
          const gallerySlug = encodeURIComponent(req.name).replace(/\(/g, '%28').replace(/\)/g, '%29');
          const md = new vscode.MarkdownString(
            `**PowerShell Module:** \`${safeName}\` (\`${safeVer}\`)\n\n`
            + `[View on PowerShell Gallery](https://www.powershellgallery.com/packages/${gallerySlug})`,
          );
          md.isTrusted = false;
          return new vscode.Hover(md, workspace.rangeOf(open, { start: req.offset, end: req.endOffset }));
        }
      }

      const ht = findRootHashtable(open.doc);
      if (!ht) return undefined;
      for (const entry of ht.entries) {
        if (offset < entry.start || offset > entry.end) continue;
        if (entry.key.toLowerCase() === 'powershellversion' && manifest?.powerShellVersion) {
          const safePsVer = manifest.powerShellVersion.replace(/[`\r\n]/g, '');
          const md = new vscode.MarkdownString(
            `**PowerShell Compatibility:** Requires PowerShell \`${safePsVer}\` or later.\n\n`
            + `OpenPS automatically enforces syntax checks for this minimum version.`,
          );
          md.isTrusted = false;
          return new vscode.Hover(md, workspace.rangeOf(open, entry));
        }
        if (offset >= entry.keySpan.start && offset <= entry.keySpan.end) {
          const meta = MANIFEST_KEYS.find((k) => k.key.toLowerCase() === entry.key.toLowerCase());
          if (meta) {
            const md = new vscode.MarkdownString(`**\`${meta.key}\`**\n\n${meta.detail}`);
            md.isTrusted = false;
            return new vscode.Hover(md, workspace.rangeOf(open, entry.keySpan));
          }
        }
      }
      return undefined;
    },
  });

  // 4. AST-driven DocumentLinks (handles multi-line arrays, FormatsToProcess, TypesToProcess)
  const links = vscode.languages.registerDocumentLinkProvider(PSD1_SELECTOR, {
    async provideDocumentLinks(document, token) {
      const open = workspace.doc(document);
      const ht = findRootHashtable(open.doc);
      if (!ht) return [];
      const dir = dirname(document.uri.fsPath);
      const out: vscode.DocumentLink[] = [];
      const existsCache = new Map<string, boolean>();
      for (const entry of ht.entries) {
        if (token.isCancellationRequested) return out;
        if (!LINK_KEYS.has(entry.key.toLowerCase())) continue;
        const lits: Array<{ value: string; start: number; end: number }> = [];
        collectStringLiterals(entry.value, lits);
        for (const lit of lits) {
          if (token.isCancellationRequested) return out;
          const target = resolvePsRelativePath(dir, lit.value);
          if (!target) continue;
          let exists = existsCache.get(target);
          if (exists === undefined) {
            exists = await fileExists(target);
            existsCache.set(target, exists);
          }
          if (exists) {
            out.push(new vscode.DocumentLink(workspace.rangeOf(open, lit), vscode.Uri.file(target)));
          }
        }
      }
      return out;
    },
  });

  // 5. Quick Fixes for .psd1 diagnostics
  const codeActions = vscode.languages.registerCodeActionsProvider(
    PSD1_SELECTOR,
    {
      provideCodeActions(document, _range, context) {
        const actions: vscode.CodeAction[] = [];
        for (const diag of context.diagnostics) {
          if (diag.source !== 'OpenPS') continue;
          if (diag.code === 'manifest-guid') {
            const fix = new vscode.CodeAction(vscode.l10n.t('Generate new random GUID'), vscode.CodeActionKind.QuickFix);
            fix.diagnostics = [diag];
            fix.isPreferred = true;
            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, diag.range, `'${randomUUID()}'`);
            fix.edit = edit;
            actions.push(fix);
          } else if (diag.code === 'manifest-wildcard-export') {
            const fix = new vscode.CodeAction(
              vscode.l10n.t("Replace '*' with explicit exported functions"),
              vscode.CodeActionKind.QuickFix,
            );
            fix.diagnostics = [diag];
            fix.isPreferred = true;
            fix.command = {
              command: 'openps.generateManifest',
              title: vscode.l10n.t('Sync Exported Functions'),
              arguments: [document.uri],
            };
            actions.push(fix);
          } else if (diag.code === 'manifest-wildcard-empty') {
            const fix = new vscode.CodeAction(
              vscode.l10n.t("Replace '*' with @()"),
              vscode.CodeActionKind.QuickFix,
            );
            fix.diagnostics = [diag];
            fix.isPreferred = true;
            const edit = new vscode.WorkspaceEdit();
            edit.replace(document.uri, diag.range, '@()');
            fix.edit = edit;
            actions.push(fix);
          }
        }
        return actions;
      },
    },
    { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
  );

  // 6. Generate / Sync Module Manifest (.psd1) command
  const generateCmd = vscode.commands.registerCommand(
    'openps.generateManifest',
    async (resource?: vscode.Uri | { manifestUri?: string; dir?: string; path?: string }) => {
      let uri: vscode.Uri | undefined;
      if (resource instanceof vscode.Uri) {
        uri = resource;
      } else if (resource && typeof resource === 'object') {
        if (typeof resource.manifestUri === 'string' && resource.manifestUri) {
          try { uri = vscode.Uri.parse(resource.manifestUri, true); } catch { /* ignore */ }
        } else if (typeof resource.path === 'string' && resource.path) {
          uri = vscode.Uri.file(resource.path);
        } else if (typeof resource.dir === 'string' && resource.dir) {
          uri = vscode.Uri.file(resource.dir);
        }
      }
      if (!uri) uri = psFileOf() ?? activeFolder()?.uri;
      if (!uri || uri.scheme !== 'file' || isUncPath(uri.fsPath)) return;

      workspace.flush();
      const fsPath = uri.fsPath;
      const lowerFs = fsPath.toLowerCase();
      const isPsd1 = lowerFs.endsWith('.psd1');
      const isPsm1 = lowerFs.endsWith('.psm1');
      const isPs1 = lowerFs.endsWith('.ps1');
      let isDirTarget = false;
      if (!isPsd1 && !isPsm1 && !isPs1) {
        try {
          const st = await vscode.workspace.fs.stat(uri);
          isDirTarget = (st.type & vscode.FileType.Directory) !== 0;
        } catch {
          isDirTarget = false;
        }
      }

      let dir: string;
      let targetFsPath: string;
      if (isDirTarget) {
        // When invoked on a folder, match a manifest directly inside that folder rather than hijacking a parent folder's manifest
        const normDir = resolve(fsPath).toLowerCase();
        let directManifestPath: string | undefined;
        for (const m of workspace.index.manifests.values()) {
          try {
            const mp = vscode.Uri.parse(m.uri).fsPath;
            if (resolve(dirname(mp)).toLowerCase() === normDir) {
              directManifestPath = mp;
              break;
            }
          } catch { /* ignore */ }
        }
        dir = fsPath;
        targetFsPath = directManifestPath ?? fsPath;
      } else if (isPsd1) {
        dir = dirname(fsPath);
        targetFsPath = fsPath;
      } else if (isPsm1 || isPs1) {
        // When invoked on a .ps1/.psm1 inside a module subfolder (e.g. Public/Get-Foo.ps1), target the owning module's manifest
        const owningManifest = workspace.manifestFor(uri);
        targetFsPath = owningManifest ? vscode.Uri.parse(owningManifest.uri).fsPath : fsPath;
        dir = dirname(targetFsPath);
      } else {
        // Non-PowerShell file (e.g. README.md): target its containing directory
        dir = dirname(fsPath);
        targetFsPath = dir;
      }
      const targetIsPsd1 = targetFsPath.toLowerCase().endsWith('.psd1');
      const stem = targetIsPsd1 || isPsm1 ? basename(targetFsPath).replace(/\.ps[dm]1$/i, '') : basename(dir);
      const psd1Path = targetIsPsd1 ? targetFsPath : join(dir, `${stem}.psd1`);
      const psm1Name = `${stem}.psm1`;

      // Collect declared top-level public functions and aliases from files under `dir` (excluding private/ & tests/)
      const fnNames = new Set<string>();
      const aliasNames = new Set<string>();
      for (const [fUri, info] of workspace.index.files) {
        if (info.isStub) continue;
        const parsedUri = vscode.Uri.parse(fUri);
        if (parsedUri.scheme !== 'file') continue;
        const fp = parsedUri.fsPath;
        const fpLower = fp.toLowerCase();
        if (fpLower.endsWith('.tests.ps1')) continue;
        if (isUnderDir(fp, dir)) {
          const relParts = relative(dir, fp).replace(/\\/g, '/').toLowerCase().split('/');
          if (relParts.slice(0, -1).some((seg) => seg === 'private' || seg === 'tests' || seg === 'test')) {
            continue;
          }
          for (const s of info.symbols) {
            if (
              (s.kind === 'function' || s.kind === 'filter')
              && s.isTopLevel !== false
              && s.scope !== 'private'
              && !s.name.startsWith('_')
            ) {
              fnNames.add(s.name);
              for (const al of s.aliases ?? []) aliasNames.add(al);
            }
          }
          for (const al of info.aliases) aliasNames.add(al.alias);
        }
      }
      const sortedFns = [...fnNames].sort((a, b) => a.localeCompare(b));
      const sortedAliases = [...aliasNames].sort((a, b) => a.localeCompare(b));
      const exportList = sortedFns.length > 0
        ? `@(\n${sortedFns.map((f) => `        '${escapePsSingle(f)}'`).join('\n')}\n    )`
        : '@()';
      const aliasList = sortedAliases.length > 0
        ? `@(\n${sortedAliases.map((a) => `        '${escapePsSingle(a)}'`).join('\n')}\n    )`
        : '@()';

      const detectedVer = workspace.getDetectedRuntimeVersion();
      const psVer = detectedVer && /^5\./.test(detectedVer) ? '5.1' : '7.0';
      const content = [
        '@{',
        `    RootModule        = '${escapePsSingle(psm1Name)}'`,
        `    ModuleVersion     = '0.1.0'`,
        `    GUID              = '${randomUUID()}'`,
        `    Author            = ''`,
        `    Description       = '${escapePsSingle(stem)} PowerShell module'`,
        `    PowerShellVersion = '${psVer}'`,
        `    FunctionsToExport = ${exportList}`,
        `    CmdletsToExport   = @()`,
        `    VariablesToExport = @()`,
        `    AliasesToExport   = ${aliasList}`,
        '}',
        '',
      ].join('\n');

      // Atomically create a new manifest if it does not yet exist; avoid TOCTOU existsSync + writeFile
      let created = false;
      try {
        await writeFile(psd1Path, content, { encoding: 'utf8', flag: 'wx' });
        created = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          void vscode.window.showErrorMessage(vscode.l10n.t('Could not create {0}: {1}', basename(psd1Path), String(err)));
          return;
        }
      }
      if (created) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(psd1Path));
        await vscode.window.showTextDocument(doc);
        return;
      }

      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(psd1Path));
      const open = workspace.doc(doc);
      const ht = findRootHashtable(open.doc);
      if (!ht) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('Could not locate a root hashtable in {0}. Existing manifest was not modified.', basename(psd1Path)),
        );
        return;
      }
      const entry = ht.entries.find((e) => e.key.toLowerCase() === 'functionstoexport');
      const aliasEntry = ht.entries.find((e) => e.key.toLowerCase() === 'aliasestoexport');
      const we = new vscode.WorkspaceEdit();
      if (entry) {
        we.replace(doc.uri, workspace.rangeOf(open, entry.value), exportList);
      } else {
        const docText = doc.getText();
        const hasClosingBrace = ht.end > ht.start && docText.charCodeAt(ht.end - 1) === 125;
        const insertOffset = hasClosingBrace ? Math.max(ht.start + 1, ht.end - 1) : ht.end;
        const pos = doc.positionAt(insertOffset);
        const needsNewline = insertOffset > 0 && docText.charCodeAt(insertOffset - 1) !== 10;
        we.insert(doc.uri, pos, `${needsNewline ? '\n' : ''}    FunctionsToExport = ${exportList}\n`);
      }
      if (aliasEntry && sortedAliases.length > 0) {
        we.replace(doc.uri, workspace.rangeOf(open, aliasEntry.value), aliasList);
      }
      const applied = await vscode.workspace.applyEdit(we);
      await vscode.window.showTextDocument(doc);
      if (applied) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Updated FunctionsToExport with {0} function(s).', sortedFns.length),
        );
      }
    },
  );

  return [
    manifestDiags,
    codeLensEmitter,
    completion,
    codeLens,
    hover,
    links,
    codeActions,
    generateCmd,
    vscode.workspace.onDidGrantWorkspaceTrust(() => codeLensEmitter.fire()),
    vscode.workspace.onDidOpenTextDocument(validateManifest),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length > 0) scheduleValidate(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      const key = d.uri.toString();
      const t = validateTimers.get(key);
      if (t) { clearTimeout(t); validateTimers.delete(key); }
      manifestDiags.delete(d.uri);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('openps.diagnostics')) {
        excludeCache.clear();
        for (const d of vscode.workspace.textDocuments) validateManifest(d);
      }
    }),
    new vscode.Disposable(() => {
      disposed = true;
      for (const t of validateTimers.values()) clearTimeout(t);
      validateTimers.clear();
      excludeCache.clear();
    }),
  ];
}
