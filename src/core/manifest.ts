/**
 * Zero-dependency PowerShell Module Manifest (.psd1) and #Requires parser.
 * Parses `.psd1` data files purely statically without executing PowerShell.
 */
import { detachString, type Comment, type Expr, type HashtableExpr, type ScriptDoc } from './ast';

export interface RequiredModuleRef {
  name: string;
  version?: string;
  maxVersion?: string;
  requiredVersion?: string;
  line: number;
  offset: number;
  endOffset: number;
}

export interface ManifestInfo {
  uri: string;
  name: string;
  rootModule?: string;
  moduleVersion?: string;
  guid?: string;
  author?: string;
  companyName?: string;
  description?: string;
  powerShellVersion?: string;
  compatiblePSEditions: string[];
  functionsToExport: string[];
  cmdletsToExport: string[];
  variablesToExport: string[];
  aliasesToExport: string[];
  nestedModules: string[];
  scriptsToProcess: string[];
  formatsToProcess: string[];
  typesToProcess: string[];
  requiredModules: RequiredModuleRef[];
  projectUri?: string;
  tags: string[];
}

export interface RequiresInfo {
  version?: string;
  psEdition?: 'Core' | 'Desktop';
  modules: string[];
  runAsAdministrator?: boolean;
}

export const MANIFEST_KEYS: readonly { key: string; detail: string; snippet?: string }[] = [
  { key: 'RootModule', detail: 'Script module (.psm1) or binary module associated with this manifest.', snippet: "RootModule = '${1:MyModule.psm1}'" },
  { key: 'ModuleVersion', detail: 'Version number of this module (SemVer).', snippet: "ModuleVersion = '${1:1.0.0}'" },
  { key: 'GUID', detail: 'Unique identifier for this module.', snippet: "GUID = '${1:$UUID}'" },
  { key: 'Author', detail: 'Author of this module.', snippet: "Author = '${1}'" },
  { key: 'CompanyName', detail: 'Company or vendor of this module.', snippet: "CompanyName = '${1}'" },
  { key: 'Copyright', detail: 'Copyright statement for this module.', snippet: "Copyright = '(c) ${1:2026}. All rights reserved.'" },
  { key: 'Description', detail: 'Description of the functionality provided by this module.', snippet: "Description = '${1}'" },
  { key: 'PowerShellVersion', detail: 'Minimum version of the PowerShell engine required.', snippet: "PowerShellVersion = '${1:7.0}'" },
  { key: 'CompatiblePSEditions', detail: 'Supported PowerShell editions (Core, Desktop).', snippet: "CompatiblePSEditions = @('${1|Core,Desktop|}')" },
  { key: 'RequiredModules', detail: 'Modules that must be imported prior to importing this module.', snippet: "RequiredModules = @('${1}')" },
  { key: 'RequiredAssemblies', detail: 'Assemblies that must be loaded prior to importing this module.', snippet: "RequiredAssemblies = @('${1}')" },
  { key: 'ScriptsToProcess', detail: 'Script files (.ps1) run in the caller environment prior to importing.', snippet: "ScriptsToProcess = @('${1}')" },
  { key: 'TypesToProcess', detail: 'Type files (.ps1xml) loaded when importing this module.', snippet: "TypesToProcess = @('${1}')" },
  { key: 'FormatsToProcess', detail: 'Format files (.ps1xml) loaded when importing this module.', snippet: "FormatsToProcess = @('${1}')" },
  { key: 'NestedModules', detail: 'Modules imported as nested modules of this module.', snippet: "NestedModules = @('${1}')" },
  { key: 'FunctionsToExport', detail: 'Functions to export from this module (avoid * for best performance).', snippet: "FunctionsToExport = @('${1}')" },
  { key: 'CmdletsToExport', detail: 'Cmdlets to export from this module.', snippet: 'CmdletsToExport = @()' },
  { key: 'VariablesToExport', detail: 'Variables to export from this module.', snippet: 'VariablesToExport = @()' },
  { key: 'AliasesToExport', detail: 'Aliases to export from this module.', snippet: 'AliasesToExport = @()' },
  { key: 'PrivateData', detail: 'PSData metadata (Tags, LicenseUri, ProjectUri, ReleaseNotes).', snippet: "PrivateData = @{\n        PSData = @{\n            Tags = @('${1}')\n        }\n    }" },
];

/** Keys that distinguish genuine PowerShell module manifests from generic `.psd1` data files (such as PSScriptAnalyzerSettings.psd1). */
const CORE_MANIFEST_KEYS = new Set([
  'rootmodule',
  'moduletoprocess',
  'moduleversion',
  'guid',
  'functionstoexport',
  'cmdletstoexport',
  'variablestoexport',
  'aliasestoexport',
  'nestedmodules',
  'requiredmodules',
  'powershellversion',
  'compatiblepseditions',
  'formatstoprocess',
  'typestoprocess',
  'scriptstoprocess',
  'dscresourcestoexport',
]);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineAtStarts(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

function unwrapExpr(expr: Expr | undefined): Expr | undefined {
  let cur = expr;
  while (cur) {
    if (cur.kind === 'ParenExpr' && cur.expr) {
      cur = cur.expr;
    } else if (cur.kind === 'CastExpr') {
      cur = cur.expr;
    } else {
      break;
    }
  }
  return cur;
}

function stringVal(expr: Expr | undefined): string | undefined {
  const cur = unwrapExpr(expr);
  if (!cur) return undefined;
  if (cur.kind === 'LiteralExpr' && cur.litKind === 'string' && typeof cur.value === 'string') {
    return detachString(cur.value);
  }
  if (cur.kind === 'IdentExpr') return detachString(cur.name);
  return undefined;
}

function versionVal(expr: Expr | undefined): string | undefined {
  const cur = unwrapExpr(expr);
  if (!cur) return undefined;
  if (cur.kind === 'LiteralExpr' && cur.litKind === 'number') {
    return detachString(cur.raw);
  }
  return stringVal(cur);
}

function flattenArrayExprs(expr: Expr | undefined): Expr[] {
  const out: Expr[] = [];
  if (!expr) return out;
  const stack: Expr[] = [expr];
  while (stack.length > 0) {
    const cur = unwrapExpr(stack.pop());
    if (!cur) continue;
    if (cur.kind === 'ArrayExpr') {
      for (let i = cur.elements.length - 1; i >= 0; i--) stack.push(cur.elements[i]);
    } else {
      out.push(cur);
    }
  }
  return out;
}

function stringList(expr: Expr | undefined): string[] {
  const out: string[] = [];
  for (const el of flattenArrayExprs(expr)) {
    const v = stringVal(el);
    if (v !== undefined) out.push(v);
  }
  return out;
}

export function findRootHashtable(doc: ScriptDoc): HashtableExpr | undefined {
  for (const stmt of doc.root.statements) {
    if (stmt.kind === 'ExprStmt') {
      const inner = unwrapExpr(stmt.expr);
      if (inner?.kind === 'HashtableExpr') return inner;
    }
    if (stmt.kind === 'PipelineStmt' && stmt.elements.length === 1) {
      const inner = unwrapExpr(stmt.elements[0]);
      if (inner?.kind === 'HashtableExpr') return inner;
    }
  }
  return undefined;
}

function parseRequiredModules(expr: Expr | undefined, starts: number[]): RequiredModuleRef[] {
  const out: RequiredModuleRef[] = [];
  const items = flattenArrayExprs(expr);
  if (items.length === 0) return out;
  for (const item of items) {
    const s = stringVal(item);
    if (s) {
      out.push({ name: s, line: lineAtStarts(starts, item.start), offset: item.start, endOffset: item.end });
      continue;
    }
    if (item.kind === 'HashtableExpr') {
      let name = '';
      let version: string | undefined;
      let maxVersion: string | undefined;
      let requiredVersion: string | undefined;
      for (const e of item.entries) {
        const k = e.key.toLowerCase();
        const v = versionVal(e.value);
        if (k === 'modulename' && v) name = v;
        else if (k === 'moduleversion' && v) version = v;
        else if (k === 'maximumversion' && v) maxVersion = v;
        else if (k === 'requiredversion' && v) requiredVersion = v;
      }
      if (name) {
        out.push({ name, version, maxVersion, requiredVersion, line: lineAtStarts(starts, item.start), offset: item.start, endOffset: item.end });
      }
    }
  }
  return out;
}

function nestedModuleList(expr: Expr | undefined): string[] {
  const out: string[] = [];
  for (const item of flattenArrayExprs(expr)) {
    const s = stringVal(item);
    if (s !== undefined) {
      out.push(s);
    } else if (item.kind === 'HashtableExpr') {
      const modEntry = item.entries.find((e) => e.key.toLowerCase() === 'modulename');
      const v = stringVal(modEntry?.value);
      if (v) out.push(v);
    }
  }
  return out;
}

export function parseManifestDoc(doc: ScriptDoc, fileName: string): ManifestInfo | undefined {
  const ht = findRootHashtable(doc);
  if (!ht) return undefined;
  // Reject non-module `.psd1` data files (e.g. PSScriptAnalyzerSettings.psd1, DSC data, localization tables)
  if (!ht.entries.some((e) => CORE_MANIFEST_KEYS.has(e.key.toLowerCase()))) return undefined;

  const baseName = fileName.replace(/\.psd1$/i, '');
  const info: ManifestInfo = {
    uri: doc.uri,
    name: baseName,
    compatiblePSEditions: [],
    functionsToExport: [],
    cmdletsToExport: [],
    variablesToExport: [],
    aliasesToExport: [],
    nestedModules: [],
    scriptsToProcess: [],
    formatsToProcess: [],
    typesToProcess: [],
    requiredModules: [],
    tags: [],
  };

  let cachedLineStarts: number[] | undefined;
  for (const entry of ht.entries) {
    const k = entry.key.toLowerCase();
    switch (k) {
      case 'rootmodule':
      case 'moduletoprocess': {
        const v = stringVal(entry.value);
        if (v) info.rootModule = v;
        break;
      }
      case 'moduleversion':
        info.moduleVersion = versionVal(entry.value);
        break;
      case 'guid':
        info.guid = stringVal(entry.value);
        break;
      case 'author':
        info.author = stringVal(entry.value);
        break;
      case 'companyname':
        info.companyName = stringVal(entry.value);
        break;
      case 'description':
        info.description = stringVal(entry.value);
        break;
      case 'powershellversion':
        info.powerShellVersion = versionVal(entry.value);
        break;
      case 'compatiblepseditions':
        info.compatiblePSEditions = stringList(entry.value);
        break;
      case 'functionstoexport':
        info.functionsToExport = stringList(entry.value);
        break;
      case 'cmdletstoexport':
        info.cmdletsToExport = stringList(entry.value);
        break;
      case 'variablestoexport':
        info.variablesToExport = stringList(entry.value);
        break;
      case 'aliasestoexport':
        info.aliasesToExport = stringList(entry.value);
        break;
      case 'nestedmodules':
        info.nestedModules = nestedModuleList(entry.value);
        break;
      case 'scriptstoprocess':
        info.scriptsToProcess = stringList(entry.value);
        break;
      case 'formatstoprocess':
        info.formatsToProcess = stringList(entry.value);
        break;
      case 'typestoprocess':
        info.typesToProcess = stringList(entry.value);
        break;
      case 'requiredmodules':
        if (!cachedLineStarts) cachedLineStarts = buildLineStarts(doc.text);
        info.requiredModules = parseRequiredModules(entry.value, cachedLineStarts);
        break;
      case 'privatedata': {
        const pd = unwrapExpr(entry.value);
        if (pd?.kind === 'HashtableExpr') {
          const psData = pd.entries.find((e) => e.key.toLowerCase() === 'psdata');
          const psDataHt = unwrapExpr(psData?.value);
          if (psDataHt?.kind === 'HashtableExpr') {
            for (const p of psDataHt.entries) {
              const pk = p.key.toLowerCase();
              if (pk === 'projecturi') info.projectUri = stringVal(p.value);
              else if (pk === 'tags') info.tags = stringList(p.value);
            }
          }
        }
        break;
      }
    }
  }

  return info;
}

/** Extracts `#Requires -Version`, `-PSEdition`, `-Modules`/`-Module`, and `-RunAsAdministrator`. */
export function parseRequires(comments: readonly Comment[]): RequiresInfo {
  const info: RequiresInfo = { modules: [] };
  for (const c of comments) {
    if (c.kind !== 'requires') continue;
    const text = c.text;
    const ver = /-Version[\s:]+['"]?(\d+(?:\.\d+)?)['"]?/i.exec(text);
    if (ver) info.version = detachString(ver[1]);
    const ed = /-PSEdition[\s:]+['"]?(Core|Desktop)['"]?\b/i.exec(text);
    if (ed) info.psEdition = ed[1].toLowerCase() === 'core' ? 'Core' : 'Desktop';
    if (/-RunAsAdministrator\b/i.test(text)) info.runAsAdministrator = true;

    const modMatch = /-Modules?[\s:]+/i.exec(text);
    if (modMatch) {
      let rest = text.slice(modMatch.index + modMatch[0].length);
      // Stop before the next top-level #Requires switch outside @{...}, @(...), and quotes
      let braceDepth = 0;
      let parenDepth = 0;
      let quote = '';
      let cut = rest.length;
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i];
        if (quote) {
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === "'" || ch === '"') quote = ch;
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (braceDepth === 0 && parenDepth === 0 && ch === '-' && i > 0 && /\s/.test(rest[i - 1])) {
          cut = i;
          break;
        }
      }
      rest = rest.slice(0, cut).trim();
      // Unwrap outer @(...) or (...) array wrappers
      if (/^@?\([\s\S]*\)$/.test(rest)) {
        rest = rest.replace(/^@?\(/, '').replace(/\)$/, '').trim();
      }
      // Extract ModuleName = '...' or unquoted ModuleName = Foo inside @{...}
      for (const hm of rest.matchAll(/ModuleName\s*=\s*(?:['"]([^'"]+)['"]|([^\s;},]+))/gi)) {
        const name = (hm[1] ?? hm[2] ?? '').trim();
        if (name) info.modules.push(detachString(name));
      }
      const withoutHashes = rest.replace(/@\{[^}]*\}/g, '');
      for (const part of withoutHashes.split(',')) {
        const clean = part.trim().replace(/^@?\(|\)$/g, '').trim().replace(/^['"]|['"]$/g, '');
        if (clean && !clean.startsWith('-') && !clean.startsWith('@')) {
          info.modules.push(detachString(clean));
        }
      }
    }
  }
  return info;
}
