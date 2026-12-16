/**
 * Core semantic intelligence engine for OpenPS.
 * Centralized resolution, pipeline $_ type propagation, [PSCustomObject] property
 * inference, Quick Info hovers (including PowerShell operators and #Requires),
 * completions (approved verbs, #Requires, parameters, ValidateSet & enum values,
 * members, postfix, vars, types, cmdlets, help snippets), signature help,
 * scope- and lineage-safe references/rename, semantic tokens, inlay hints,
 * call/type hierarchies, and CodeLens.
 */
import type {
  AssignStmt,
  AstNode,
  ClassDecl,
  CommandExpr,
  Expr,
  FunctionDecl,
  HashtableExpr,
  MemberExpr,
  NamedBlockNode,
  PipelineExpr,
  PipelineStmt,
  ScriptBlockNode,
  ScriptDoc,
  Span,
  VarExpr,
} from './ast';
import { eachChild, pathAt, walk } from './ast';
import { fuzzyScore, type Index } from './index';
import { parse } from './parser';
import {
  APPROVED_VERB_LIST,
  AUTOMATIC_VAR_MAP,
  AUTOMATIC_VARS,
  COMMON_PARAMETERS,
  DOTNET_FQN_MAP,
  extractObjectProps,
  extractSymbols,
  normalizeTypeName,
  OPERATOR_DOCS,
  REQUIRES_DIRECTIVES,
  SHOULD_PROCESS_PARAMETERS,
  type AliasDecl,
  type AutoVarInfo,
  type FileInfo,
  type ObjectPropInfo,
  type OperatorDoc,
  type ParamInfo,
  type RequiresDirectiveInfo,
  type Sym,
} from './symbols';

export interface OpenDoc {
  doc: ScriptDoc;
  info: FileInfo;
}

export function openDoc(uri: string, text: string, isStub = false): OpenDoc {
  const doc = parse(text, uri);
  const info = extractSymbols(doc, isStub);
  return { doc, info };
}

export interface LocalBinding {
  name: string;
  key: string;
  start: number;
  end: number;
  type?: string;
  isParam: boolean;
  literalPreview?: string;
  objectProps?: Map<string, ObjectPropInfo>;
  scopeNode: AstNode;
  uri: string;
  ownerCmd?: Sym;
}

export type ResolvedTarget =
  | { kind: 'sym'; sym: Sym; viaAlias?: AliasDecl; span: Span }
  | { kind: 'local'; local: LocalBinding; span: Span }
  | { kind: 'param'; cmd: Sym; param: ParamInfo; viaAlias?: string; span: Span }
  | { kind: 'autovar'; info: AutoVarInfo; inferredType?: string; span: Span }
  | { kind: 'objprop'; owner: string; ownerScope?: AstNode; propName: string; propType: string; uri?: string; keySpan?: Span; span: Span }
  | { kind: 'env'; name: string; span: Span }
  | { kind: 'operator'; op: string; doc: OperatorDoc; span: Span }
  | { kind: 'requires'; directive: RequiresDirectiveInfo; span: Span }
  | { kind: 'size'; raw: string; bytes: number; span: Span };

export interface HoverResult {
  markdown: string;
  span: Span;
}

export type CompletionItemKind =
  | 'function'
  | 'method'
  | 'property'
  | 'class'
  | 'enum'
  | 'enumMember'
  | 'variable'
  | 'parameter'
  | 'keyword'
  | 'value'
  | 'snippet'
  | 'alias';

export interface CompletionCandidate {
  label: string;
  kind: CompletionItemKind;
  detail?: string;
  documentation?: string;
  insertText?: string;
  filterText?: string;
  isSnippet?: boolean;
  sortText?: string;
  replaceSpan?: Span;
  deleteSpan?: Span;
}

export interface SignatureParam {
  label: string;
  labelOffsets?: [number, number];
  documentation?: string;
}

export interface SignatureOverload {
  label: string;
  documentation?: string;
  parameters: SignatureParam[];
}

export interface SignatureInfo {
  label: string;
  documentation?: string;
  parameters: SignatureParam[];
  activeParameter: number;
  overloads?: SignatureOverload[];
  activeSignature?: number;
}

export interface RefHit {
  uri: string;
  start: number;
  end: number;
  isWrite: boolean;
}

export interface SemanticTokenEntry {
  start: number;
  length: number;
  type: number;
  modifiers: number;
}

export const SEMANTIC_TOKEN_TYPES = [
  'namespace',    // 0
  'type',         // 1
  'class',        // 2
  'enum',         // 3
  'enumMember',   // 4
  'function',     // 5
  'method',       // 6
  'property',     // 7
  'variable',     // 8
  'parameter',    // 9
  'keyword',      // 10
  'operator',     // 11
] as const;

export const SEMANTIC_TOKEN_MODIFIERS = [
  'declaration',    // 1 << 0
  'readonly',       // 1 << 1
  'static',         // 1 << 2
  'deprecated',     // 1 << 3
  'defaultLibrary', // 1 << 4
  'modification',   // 1 << 5
] as const;

export interface InlayHintEntry {
  offset: number;
  label: string;
  kind: 'type' | 'parameter';
}

export interface CodeLensEntry {
  start: number;
  end: number;
  kind: 'references' | 'implementations' | 'overrides';
  sym: Sym;
  target?: Sym;
}

const PASS_THROUGH_CMDS = new Set([
  'where-object', '?', 'where',
  'sort-object', 'sort',
  'tee-object', 'tee',
  'get-unique', 'gu',
]);

const GENERIC_COLLECTION_BASES = new Set([
  'list', 'ilist', 'ienumerable', 'icollection', 'ireadonlylist', 'ireadonlycollection',
  'hashset', 'iset', 'queue', 'stack', 'readonlycollection', 'observablecollection',
  'concurrentbag', 'concurrentqueue', 'concurrentstack', 'linkedlist', 'sortedset',
]);

const BOOL_COMPARE_OPS = new Set([
  '-eq', '-ieq', '-ceq', '-ne', '-ine', '-cne',
  '-gt', '-igt', '-cgt', '-ge', '-ige', '-cge',
  '-lt', '-ilt', '-clt', '-le', '-ile', '-cle',
  '-like', '-ilike', '-clike', '-notlike', '-inotlike', '-cnotlike',
  '-match', '-imatch', '-cmatch', '-notmatch', '-inotmatch', '-cnotmatch',
  '-contains', '-icontains', '-ccontains', '-notcontains', '-inotcontains', '-cnotcontains',
  '-in', '-iin', '-cin', '-notin', '-inotin', '-cnotin',
  '-is', '-isnot', '-and', '-or', '-xor',
]);

const ENV_COMMON = [
  'PATH', 'HOME', 'USERPROFILE', 'USERNAME', 'COMPUTERNAME', 'TEMP', 'TMP',
  'PSModulePath', 'ProgramFiles', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA',
  'SHELL', 'TERM', 'EDITOR', 'CI',
];

function escapeSnippet(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/\}/g, '\\}');
}

const POSTFIX_TEMPLATES: readonly { key: string; detail: string; build: (escapedExpr: string) => string }[] = [
  { key: 'foreach', detail: 'foreach ($item in expr) { ... }', build: (e) => `foreach (\\$item in ${e}) {\n    $0\n}` },
  { key: 'where', detail: 'expr | Where-Object { $_ }', build: (e) => `${e} | Where-Object { \\$_$0 }` },
  { key: 'null', detail: 'if ($null -eq expr)', build: (e) => `if (\\$null -eq ${e}) {\n    $0\n}` },
  { key: 'notnull', detail: 'if ($null -ne expr)', build: (e) => `if (\\$null -ne ${e}) {\n    $0\n}` },
  { key: 'not', detail: '-not (expr)', build: (e) => `-not (${e})$0` },
  { key: 'count', detail: '@(expr).Count', build: (e) => `@(${e}).Count$0` },
  { key: 'str', detail: '[string](expr)', build: (e) => `[string](${e})$0` },
  { key: 'throw', detail: 'throw expr', build: (e) => `throw ${e}$0` },
  { key: 'return', detail: 'return expr', build: (e) => `return ${e}$0` },
];

const TYPE_ACCELERATORS = [
  'string', 'int', 'long', 'double', 'decimal', 'bool', 'char', 'byte', 'void',
  'object', 'array', 'hashtable', 'ordered', 'psobject', 'pscustomobject',
  'pscredential', 'securestring', 'scriptblock', 'switch', 'ref', 'datetime',
  'timespan', 'guid', 'uri', 'regex', 'version', 'xml', 'math',
  'cultureinfo', 'psmoduleinfo', 'ipaddress', 'semver', 'bigint',
];

const LEARN_BASE = 'https://learn.microsoft.com/powershell/module/';

/** Unwraps one outermost array rank (`T[]` -> `T`, `T[][]` -> `T[]`) or generic collection (`List[T]` -> `T`). */
export function unwrapElementType(typeName: string | undefined): string | undefined {
  if (!typeName) return undefined;
  const trimmed = typeName.trim();
  if (/\[,*\]$/.test(trimmed)) {
    return trimmed.replace(/\[,*\]$/, '');
  }
  const open = trimmed.indexOf('[');
  if (open > 0 && trimmed.endsWith(']')) {
    const rawBase = trimmed.slice(0, open).trim();
    const dot = rawBase.lastIndexOf('.');
    const shortBase = (dot >= 0 ? rawBase.slice(dot + 1) : rawBase).replace(/`\d+$/, '').toLowerCase();
    if (GENERIC_COLLECTION_BASES.has(shortBase)) {
      const inner = trimmed.slice(open + 1, -1).trim();
      if (inner && !inner.includes(',')) return inner;
    }
  }
  return trimmed;
}

const ALL_CMD_PARAMS_CACHE = new WeakMap<Sym, ParamInfo[]>();

/** Matches a PowerShell command parameter by exact name, alias, or unique unambiguous prefix. */
export function matchParameter(allParams: readonly ParamInfo[], rawName: string): ParamInfo | undefined {
  const key = rawName.toLowerCase();
  if (!key) return undefined;
  for (const p of allParams) {
    if (p.name.toLowerCase() === key) return p;
  }
  for (const p of allParams) {
    if (p.aliases?.some((a) => a.toLowerCase() === key)) return p;
  }
  let prefixHit: ParamInfo | undefined;
  for (const p of allParams) {
    if (p.name.toLowerCase().startsWith(key)) {
      if (prefixHit) return undefined; // ambiguous prefix
      prefixHit = p;
    }
  }
  return prefixHit;
}

function allCommandParams(sym: Sym): ParamInfo[] {
  const cached = ALL_CMD_PARAMS_CACHE.get(sym);
  if (cached) return cached;
  const built = [
    ...(sym.params ?? []),
    ...(sym.isCmdletBinding ? COMMON_PARAMETERS : []),
    ...(sym.supportsShouldProcess ? SHOULD_PROCESS_PARAMETERS : []),
  ];
  ALL_CMD_PARAMS_CACHE.set(sym, built);
  return built;
}

function docsUrlForSym(sym: Sym): { url: string; label: string } | undefined {
  if (!sym.isStub) return undefined;
  if (sym.key === 'start-threadjob') {
    return {
      url: `${LEARN_BASE}threadjob/start-threadjob`,
      label: 'Microsoft Learn',
    };
  }
  const modLower = sym.moduleName?.toLowerCase();
  if (modLower && (modLower.startsWith('microsoft.powershell.') || modLower === 'powershellget')) {
    return {
      url: `${LEARN_BASE}${modLower}/${sym.name.toLowerCase()}`,
      label: 'Microsoft Learn',
    };
  }
  if (modLower === 'pester') {
    return {
      url: `https://pester.dev/docs/commands/${sym.name}`,
      label: 'Pester Docs',
    };
  }
  if (modLower === 'dotnet.types') {
    if (sym.container) {
      const cKey = sym.container.toLowerCase();
      const containerSlug = Object.hasOwn(DOTNET_FQN_MAP, cKey) ? DOTNET_FQN_MAP[cKey].toLowerCase() : undefined;
      if (!containerSlug) return undefined;
      if (sym.isConstructor) {
        return {
          url: `https://learn.microsoft.com/dotnet/api/${containerSlug}.-ctor`,
          label: 'Microsoft Learn',
        };
      }
      return {
        url: `https://learn.microsoft.com/dotnet/api/${containerSlug}.${sym.name.toLowerCase()}`,
        label: 'Microsoft Learn',
      };
    }
    const slug = Object.hasOwn(DOTNET_FQN_MAP, sym.key) ? DOTNET_FQN_MAP[sym.key].toLowerCase() : undefined;
    if (!slug) return undefined;
    return {
      url: `https://learn.microsoft.com/dotnet/api/${slug}`,
      label: 'Microsoft Learn',
    };
  }
  return undefined;
}

function mdCodeBlock(lang: string, body: string): string {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 96) {
      curRun++;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

function mdInlineCode(text: string): string {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 96) {
      curRun++;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }
  const delim = '`'.repeat(maxRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || text.startsWith(' ') || text.endsWith(' ') ? ' ' : '';
  return `${delim}${pad}${text}${pad}${delim}`;
}

function formatByteBreakdown(bytes: number): string {
  const exact = bytes.toLocaleString('en-US');
  if (bytes >= 1024 ** 4) return `${exact} bytes (${(bytes / 1024 ** 4).toFixed(2)} TiB)`;
  if (bytes >= 1024 ** 3) return `${exact} bytes (${(bytes / 1024 ** 3).toFixed(2)} GiB)`;
  if (bytes >= 1024 ** 2) return `${exact} bytes (${(bytes / 1024 ** 2).toFixed(2)} MiB)`;
  if (bytes >= 1024) return `${exact} bytes (${(bytes / 1024).toFixed(2)} KiB)`;
  return `${exact} bytes`;
}

function formatParamSig(p: ParamInfo): string {
  const ty = p.type ? `[${p.type}]` : '';
  const def = p.defaultValue ? ` = ${p.defaultValue}` : '';
  return `${ty}$${p.name}${def}`;
}

export function formatSymSignature(sym: Sym): string {
  if (sym.kind === 'function' || sym.kind === 'filter') {
    const params = (sym.params ?? []).slice(0, 8).map(formatParamSig).join(', ');
    const more = (sym.params?.length ?? 0) > 8 ? ', ...' : '';
    const ret = sym.returnType ? ` -> [${sym.returnType}]` : '';
    return `${sym.kind} ${sym.name}(${params}${more})${ret}`;
  }
  if (sym.kind === 'class') {
    const bases = sym.bases && sym.bases.length > 0 ? ` : ${sym.bases.join(', ')}` : '';
    return `class ${sym.name}${bases}`;
  }
  if (sym.kind === 'enum') {
    const under = sym.type ? ` : ${sym.type}` : '';
    return `enum ${sym.name}${under}`;
  }
  if (sym.kind === 'enumMember') {
    return `${sym.fqn}${sym.literalPreview ? ` = ${sym.literalPreview}` : ''}`;
  }
  if (sym.kind === 'method') {
    const mods = `${sym.isStatic ? 'static ' : ''}${sym.isHidden ? 'hidden ' : ''}`;
    const ret = sym.isConstructor ? '' : `[${sym.returnType ?? 'void'}] `;
    const params = (sym.params ?? []).map(formatParamSig).join(', ');
    return `${mods}${ret}${sym.container ? `${sym.container}.` : ''}${sym.name}(${params})`;
  }
  if (sym.kind === 'property') {
    const mods = `${sym.isStatic ? 'static ' : ''}${sym.isHidden ? 'hidden ' : ''}`;
    return `${mods}[${sym.type ?? 'object'}] ${sym.container ? `${sym.container}.` : ''}$${sym.name}`;
  }
  if (sym.kind === 'variable' || sym.kind === 'parameter') {
    const ty = sym.type ? `[${sym.type}] ` : '';
    const prev = sym.literalPreview ? ` = ${sym.literalPreview}` : '';
    const sc = sym.scope ? `${sym.scope}:` : '';
    return `${ty}$${sc}${sym.name}${prev}`;
  }
  return sym.name;
}

const REQUIRES_DIRECTIVE_PATTERNS = REQUIRES_DIRECTIVES.map((dir) => ({
  dir,
  re: new RegExp(
    dir.flag.toLowerCase() === '-modules'
      ? '(-Modules?)\\b'
      : `(${dir.flag.replace('-', '\\-')})\\b`,
    'i',
  ),
}));

function unwrapTargetVar(expr: Expr): VarExpr | undefined {
  let cur: Expr = expr;
  while (cur.kind === 'CastExpr' || cur.kind === 'AttributedExpr' || cur.kind === 'ParenExpr') {
    if (cur.kind === 'ParenExpr') {
      if (!cur.expr) return undefined;
      cur = cur.expr;
    } else {
      cur = cur.expr;
    }
  }
  return cur.kind === 'VarExpr' ? cur : undefined;
}

function unwrapHashtableValue(expr: Expr): HashtableExpr | undefined {
  let cur: Expr | undefined = expr;
  while (cur && (cur.kind === 'CastExpr' || cur.kind === 'ParenExpr' || cur.kind === 'AttributedExpr')) {
    cur = cur.kind === 'ParenExpr' ? cur.expr : cur.expr;
  }
  return cur?.kind === 'HashtableExpr' ? cur : undefined;
}

function extractGenericTypeArgs(typeName: string): string[] {
  const open = typeName.indexOf('[');
  const close = typeName.lastIndexOf(']');
  if (open < 0 || close <= open + 1) return [];
  const inner = typeName.slice(open + 1, close);
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner.charCodeAt(i);
    if (c === 91) depth++;
    else if (c === 93) depth = Math.max(0, depth - 1);
    else if (c === 44 && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

function isSwitchFlagPresent(cmd: CommandExpr, flagName: string): boolean {
  const lower = flagName.toLowerCase();
  for (const a of cmd.args) {
    if (!a.paramName) continue;
    const p = a.paramName.toLowerCase();
    if (p === lower || (p.length >= 2 && lower.startsWith(p))) {
      // `-Raw:$false` disables the switch
      if (a.value?.kind === 'LiteralExpr' && a.value.litKind === 'bool' && a.value.value === false) continue;
      return true;
    }
  }
  return false;
}

function orderedPositionalParams(
  params: readonly ParamInfo[],
  boundNames: ReadonlySet<string>,
  explicitOnly = false,
): ParamInfo[] {
  const explicit: ParamInfo[] = [];
  const implicit: ParamInfo[] = [];
  for (const p of params) {
    if (p.isSwitch) continue;
    if (boundNames.has(p.name.toLowerCase())) continue;
    if (p.position !== undefined) explicit.push(p);
    else if (!explicitOnly) implicit.push(p);
  }
  explicit.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  return explicitOnly ? explicit : [...explicit, ...implicit];
}

/** Extracts a balanced `[Type[Arg]]` / `$var` / `${var}` receiver right before `.`, `?.`, or `::`. */
function extractMemberReceiverBeforeCursor(before: string): { receiver: string; op: string; prefix: string; startOffsetInBefore: number } | undefined {
  const opMatch = /(\.|::|\?\.)([A-Za-z0-9_]*)$/.exec(before);
  if (!opMatch) return undefined;
  const opEnd = opMatch.index;
  if (opEnd <= 0) return undefined;
  const beforeOp = before.slice(0, opEnd);
  const lastChar = beforeOp.charCodeAt(beforeOp.length - 1);
  // Balanced `[Type[Nested[Arg]]]`
  if (lastChar === 93) {
    let depth = 0;
    for (let i = beforeOp.length - 1; i >= 0; i--) {
      const c = beforeOp.charCodeAt(i);
      if (c === 93) depth++;
      else if (c === 91) {
        depth--;
        if (depth === 0) {
          return {
            receiver: beforeOp.slice(i),
            op: opMatch[1],
            prefix: opMatch[2],
            startOffsetInBefore: i,
          };
        }
      }
    }
    return undefined;
  }
  const varMatch = /(\$\{[^}]+\}|\$[A-Za-z_][\w:]*)$/.exec(beforeOp);
  if (varMatch) {
    return {
      receiver: varMatch[1],
      op: opMatch[1],
      prefix: opMatch[2],
      startOffsetInBefore: varMatch.index,
    };
  }
  return undefined;
}

/** Checks whether `ht` is the direct hashtable initializer of `assign.value` (either `[PSCustomObject]@{...}` or `New-Object PSObject -Property @{...}`). */
function assignValueHashtable(value: Expr): HashtableExpr | undefined {
  const direct = unwrapHashtableValue(value);
  if (direct) return direct;
  let cur: Expr | undefined = value;
  while (cur && (cur.kind === 'ParenExpr' || cur.kind === 'CastExpr' || cur.kind === 'AttributedExpr')) {
    cur = cur.expr;
  }
  if (cur?.kind === 'CommandExpr' && cur.name.toLowerCase() === 'new-object') {
    const propArg = cur.args.find((a) => a.paramName?.toLowerCase() === 'property');
    if (propArg?.value) return unwrapHashtableValue(propArg.value);
  }
  return undefined;
}

export class Service {
  private readonly localsCache = new WeakMap<AstNode, { version: number; clsKey: string; map: Map<string, LocalBinding> }>();

  constructor(readonly index: Index) {}

  private enclosingScope(path: readonly AstNode[]): AstNode {
    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n.kind === 'FunctionDecl' || n.kind === 'ClassMethod') return n;
      if (n.kind === 'ScriptBlockExpr' && n.body.paramBlock) return n.body;
    }
    return path[0];
  }

  private enclosingClass(path: readonly AstNode[]): ClassDecl | undefined {
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].kind === 'ClassDecl') return path[i] as ClassDecl;
    }
    return undefined;
  }

  /** Collects local bindings (params + assignments + foreach/for vars) within `scopeNode`. */
  localsIn(open: OpenDoc, scopeNode: AstNode, enclosingCls?: ClassDecl): Map<string, LocalBinding> {
    const isRootScope = scopeNode === open.doc.root;
    // Root scope has no `$this`; force empty clsKey so class property initializers never thrash the root cache
    const clsKey = isRootScope ? '' : (enclosingCls?.name.toLowerCase() ?? '');
    const cached = this.localsCache.get(scopeNode);
    if (cached && cached.version === this.index.version && cached.clsKey === clsKey) {
      return cached.map;
    }

    const map = new Map<string, LocalBinding>();
    // Register in-progress map before walking so re-entrant inferExprType lookups cannot recurse infinitely
    this.localsCache.set(scopeNode, { version: this.index.version, clsKey, map });
    const ownerFnSym = scopeNode.kind === 'FunctionDecl' ? open.info.byStart.get(scopeNode.nameSpan.start) : undefined;
    const addParam = (name: string, start: number, end: number, type?: string) => {
      const key = name.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { name, key, start, end, type, isParam: true, scopeNode, uri: open.doc.uri, ownerCmd: ownerFnSym });
      }
    };

    const recordAssign = (targetVar: VarExpr, value: Expr, explicitType?: string, pipeTy?: string) => {
      const sc = targetVar.scope?.toLowerCase();
      if (sc && sc !== 'local' && !(isRootScope && sc === 'script')) return;
      const key = targetVar.name.toLowerCase();
      if (map.has(key) || key === '_' || key === 'psitem' || key === 'null') return;
      const objProps = extractObjectProps(value, open.doc.uri);
      const inferred = explicitType ?? this.inferExprType(open, value, map, 0, enclosingCls, pipeTy);
      const literalPreview = value.kind === 'LiteralExpr' && value.raw.length <= 48 ? value.raw : undefined;
      map.set(key, {
        name: targetVar.name,
        key,
        start: targetVar.start,
        end: targetVar.end,
        type: inferred,
        isParam: false,
        literalPreview,
        objectProps: objProps,
        scopeNode,
        uri: open.doc.uri,
      });
    };

    let body: ScriptBlockNode | undefined;
    if (scopeNode.kind === 'FunctionDecl') {
      for (const p of scopeNode.headerParams) {
        addParam(p.name, p.nameSpan.start, p.nameSpan.end, p.type ? normalizeTypeName(p.type.text) : undefined);
      }
      if (scopeNode.body.paramBlock) {
        for (const p of scopeNode.body.paramBlock.params) {
          addParam(p.name, p.nameSpan.start, p.nameSpan.end, p.type ? normalizeTypeName(p.type.text) : undefined);
        }
      }
      body = scopeNode.body;
    } else if (scopeNode.kind === 'ClassMethod') {
      for (const p of scopeNode.params) {
        addParam(p.name, p.nameSpan.start, p.nameSpan.end, p.type ? normalizeTypeName(p.type.text) : undefined);
      }
      body = scopeNode.body;
    } else if (scopeNode.kind === 'ScriptBlock') {
      if (scopeNode.paramBlock) {
        for (const p of scopeNode.paramBlock.params) {
          addParam(p.name, p.nameSpan.start, p.nameSpan.end, p.type ? normalizeTypeName(p.type.text) : undefined);
        }
      }
      body = scopeNode;
    }

    if (body) {
      type LocalWork =
        | { kind: 'node'; node: AstNode; pipeTy: string | undefined }
        | { kind: 'pipeStep'; elements: readonly Expr[]; idx: number; curPipe: string | undefined; outerPipe: string | undefined }
        | { kind: 'pipeAdvance'; elements: readonly Expr[]; idx: number; curPipe: string | undefined; outerPipe: string | undefined }
        | { kind: 'afterObj'; obj: Expr; rest: readonly AstNode[]; pipeTy: string | undefined };

      const stack: LocalWork[] = [{ kind: 'node', node: body, pipeTy: undefined }];
      const scratch: AstNode[] = [];
      const pushChildren = (node: AstNode, childPipe: string | undefined) => {
        scratch.length = 0;
        eachChild(node, (c) => scratch.push(c));
        for (let i = scratch.length - 1; i >= 0; i--) {
          stack.push({ kind: 'node', node: scratch[i], pipeTy: childPipe });
        }
      };

      while (stack.length > 0) {
        const frame = stack.pop()!;
        if (frame.kind === 'pipeStep') {
          const { elements, idx, curPipe, outerPipe } = frame;
          if (idx >= elements.length) continue;
          stack.push({ kind: 'pipeAdvance', elements, idx, curPipe, outerPipe });
          stack.push({ kind: 'node', node: elements[idx], pipeTy: idx > 0 ? curPipe : outerPipe });
          continue;
        }
        if (frame.kind === 'pipeAdvance') {
          const { elements, idx, curPipe, outerPipe } = frame;
          if (idx + 1 < elements.length) {
            const nextPipe = this.inferSinglePipelineStage(open, elements[idx], curPipe, map, enclosingCls);
            stack.push({ kind: 'pipeStep', elements, idx: idx + 1, curPipe: nextPipe, outerPipe });
          }
          continue;
        }
        if (frame.kind === 'afterObj') {
          const elemTy = unwrapElementType(this.inferExprType(open, frame.obj, map, 0, enclosingCls, frame.pipeTy));
          const nextPipe = elemTy ?? frame.pipeTy;
          for (let i = frame.rest.length - 1; i >= 0; i--) {
            stack.push({ kind: 'node', node: frame.rest[i], pipeTy: nextPipe });
          }
          continue;
        }

        const n = frame.node;
        const pipeTy = frame.pipeTy;
        if (n !== body && (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl')) continue;
        if (n.kind === 'ScriptBlockExpr' && n.body !== body && n.body.paramBlock) continue;
        if (n.kind === 'PipelineStmt' || n.kind === 'PipelineExpr') {
          if (n.elements.length > 0) {
            stack.push({ kind: 'pipeStep', elements: n.elements, idx: 0, curPipe: pipeTy, outerPipe: pipeTy });
          }
          continue;
        }
        if (n.kind === 'MemberExpr' && n.isCall && !n.isStatic && (n.member.toLowerCase() === 'where' || n.member.toLowerCase() === 'foreach')) {
          stack.push({ kind: 'afterObj', obj: n.object, rest: n.args, pipeTy });
          stack.push({ kind: 'node', node: n.object, pipeTy });
          continue;
        }
        if (n.kind === 'CatchClause') {
          pushChildren(n, 'errorrecord');
          continue;
        }
        if (n.kind === 'SwitchStmt') {
          stack.push({ kind: 'afterObj', obj: n.subject, rest: n.clauses, pipeTy });
          stack.push({ kind: 'node', node: n.subject, pipeTy });
          continue;
        }
        if (n.kind === 'NamedBlock' && n.blockKind === 'process' && ownerFnSym) {
          const pipeParam = ownerFnSym.params?.find((p) => p.valueFromPipeline && p.type);
          const blockPipe = pipeParam?.type ? unwrapElementType(pipeParam.type) : pipeTy;
          pushChildren(n, blockPipe);
          continue;
        }
        if (n.kind === 'AssignStmt') {
          let target: Expr = n.target;
          let explicitType: string | undefined;
          while (target.kind === 'CastExpr' || target.kind === 'AttributedExpr') {
            if (target.kind === 'CastExpr') explicitType = normalizeTypeName(target.type.text);
            target = target.expr;
          }
          if (target.kind === 'VarExpr') {
            recordAssign(target, n.value, explicitType, pipeTy);
          }
          pushChildren(n, pipeTy);
          continue;
        }
        if (n.kind === 'ForStmt' && n.init) {
          const inits = n.init.kind === 'ArrayExpr' ? n.init.elements : [n.init];
          for (const item of inits) {
            if (item.kind === 'BinaryExpr' && item.operator === '=' && item.left.kind === 'VarExpr') {
              recordAssign(item.left, item.right, undefined, pipeTy);
            } else if (item.kind === 'StmtExpr' && item.stmt.kind === 'AssignStmt' && item.stmt.operator === '=') {
              const tv = unwrapTargetVar(item.stmt.target);
              if (tv) recordAssign(tv, item.stmt.value, undefined, pipeTy);
            }
          }
          pushChildren(n, pipeTy);
          continue;
        }
        if (n.kind === 'ForEachStmt' && n.variable.name) {
          const key = n.variable.name.toLowerCase();
          if (!map.has(key)) {
            const colType = this.inferExprType(open, n.collection, map, 0, enclosingCls, pipeTy);
            const itemType = unwrapElementType(colType);
            map.set(key, {
              name: n.variable.name,
              key,
              start: n.variable.start,
              end: n.variable.end,
              type: itemType,
              isParam: false,
              scopeNode,
              uri: open.doc.uri,
            });
          }
        }
        pushChildren(n, pipeTy);
      }
    }

    return map;
  }

  /** Finds a command onto which `ht` (via `$var = @{ ... }` -> `Cmd @var`) is splatted AFTER `assign` and BEFORE any reassignment. */
  private findSplattedCommandForHashtable(
    ht: HashtableExpr,
    path: readonly AstNode[],
    preferUri?: string,
  ): { cmdSym: Sym; cmdExpr: CommandExpr } | undefined {
    let assignNode: AssignStmt | undefined;
    let varName: string | undefined;
    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n === ht) continue;
      if (n.kind === 'AssignStmt') {
        const unwrappedHt = unwrapHashtableValue(n.value);
        const targetVar = unwrapTargetVar(n.target);
        if (unwrappedHt === ht && targetVar) {
          assignNode = n;
          varName = targetVar.name.toLowerCase();
        }
        break;
      }
      if (n.kind === 'ScriptBlock' || n.kind === 'NamedBlock' || n.kind === 'FunctionDecl' || n.kind === 'ClassMethod') {
        break;
      }
    }
    if (!varName || !assignNode) return undefined;

    const varScope = this.enclosingScope(path);
    let found: CommandExpr | undefined;
    let reassigned = false;
    walk(varScope, (n) => {
      if (found || reassigned) return false;
      if (n !== varScope && (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl')) return false;
      if (n.end <= assignNode!.end) return;
      if (n.kind === 'AssignStmt' && n !== assignNode && n.operator === '=') {
        const tv = unwrapTargetVar(n.target);
        if (tv && (!tv.scope || tv.scope.toLowerCase() === 'local') && tv.name.toLowerCase() === varName) {
          reassigned = true;
          return false;
        }
      }
      if (n.kind === 'CommandExpr' && n.name && !n.invocationOp && n.start > assignNode!.end) {
        if (n.args.some((a) => a.isSplat && a.value?.kind === 'VarExpr' && a.value.name.toLowerCase() === varName)) {
          found = n;
          return false;
        }
      }
      return;
    });
    if (!found) return undefined;
    const resolved = this.index.resolveCommand(found.name, preferUri);
    if (!resolved) return undefined;
    return { cmdSym: resolved.sym, cmdExpr: found };
  }

  /** Advances a single pipeline stage forward from `upstream` to the next element type in O(1) stages. */
  private inferSinglePipelineStage(
    open: OpenDoc,
    stage: Expr,
    upstream: string | undefined,
    locals?: Map<string, LocalBinding>,
    enclosingClass?: ClassDecl,
    depth = 0,
  ): string | undefined {
    if (depth > 8) return undefined;
    if (stage.kind === 'CommandExpr') {
      const lower = stage.name.toLowerCase();
      if (PASS_THROUGH_CMDS.has(lower)) return upstream;

      if (lower === 'select-object' || lower === 'select') {
        const expandArg = stage.args.find((a) => {
          const pn = a.paramName?.toLowerCase();
          return pn !== undefined && pn.length >= 2 && 'expandproperty'.startsWith(pn);
        });
        if (expandArg?.value?.kind === 'LiteralExpr' && typeof expandArg.value.value === 'string') {
          if (upstream) {
            const mem = this.index.memberOf(upstream, expandArg.value.value, false);
            if (mem) return unwrapElementType(mem.kind === 'method' ? mem.returnType : mem.type);
          }
          return undefined;
        }
        const projectsProperties = stage.args.some((a) => {
          if (a.isRedirection || a.isSplat) return false;
          const pn = a.paramName?.toLowerCase();
          if (!pn || pn === 'property' || pn === 'excludeproperty') return true;
          // Switch like `-Unique` followed by a bare property name (`Select-Object -Unique Name`)
          if ((pn === 'unique' || pn === 'wait') && a.value && !(a.value.kind === 'LiteralExpr' && a.value.litKind === 'bool')) {
            return true;
          }
          return false;
        });
        return projectsProperties ? 'pscustomobject' : upstream;
      }

      if (lower === 'foreach-object' || lower === 'foreach' || lower === '%') {
        const memArg = stage.args.find((a) => a.paramName?.toLowerCase() === 'membername');
        if (memArg?.value?.kind === 'LiteralExpr' && typeof memArg.value.value === 'string') {
          if (upstream) {
            const mem = this.index.memberOf(upstream, memArg.value.value, false);
            if (mem) return unwrapElementType(mem.kind === 'method' ? mem.returnType : mem.type);
          }
          return undefined;
        }
        // Infer transformed element type from `-Process` or positional `{ ... }` scriptblock
        const procArg = stage.args.find((a) => a.paramName?.toLowerCase() === 'process' && a.value?.kind === 'ScriptBlockExpr')
          ?? stage.args.find((a) => !a.paramName && a.value?.kind === 'ScriptBlockExpr');
        if (procArg?.value?.kind === 'ScriptBlockExpr') {
          const stmts = procArg.value.body.statements;
          const last = stmts[stmts.length - 1];
          if (last) {
            let retExpr: Expr | undefined;
            if (last.kind === 'ExprStmt') retExpr = last.expr;
            else if (last.kind === 'ReturnStmt') retExpr = last.value;
            else if (last.kind === 'PipelineStmt') {
              const pTy = this.inferPipelineStageType(open, last.elements, last.elements.length - 1, locals, enclosingClass, upstream, depth + 1);
              return pTy ? unwrapElementType(pTy) : undefined;
            }
            if (retExpr) {
              const t = this.inferExprType(open, retExpr, locals, depth + 1, enclosingClass, upstream);
              return t ? unwrapElementType(t) : undefined;
            }
          }
        }
        return undefined;
      }
    }
    const t = this.inferExprType(open, stage, locals, depth + 1, enclosingClass, upstream);
    return t ? unwrapElementType(t) : undefined;
  }

  /** Resolves the element type produced by a pipeline stage given an optional upstream element type. */
  private inferPipelineStageType(
    open: OpenDoc,
    elements: readonly Expr[],
    upToIdx: number,
    locals?: Map<string, LocalBinding>,
    enclosingClass?: ClassDecl,
    pipelineType?: string,
    depth = 0,
  ): string | undefined {
    if (depth > 8) return undefined;
    let cur = pipelineType;
    const limit = Math.min(upToIdx, elements.length - 1);
    for (let i = 0; i <= limit; i++) {
      cur = this.inferSinglePipelineStage(open, elements[i], cur, locals, enclosingClass, depth);
    }
    return cur;
  }

  /**
   * Infers the context type for `$_` / `$PSItem` inside:
   * - pipeline stages (`Where-Object { $_.Name }`, `ForEach-Object { $_.FullName }`)
   * - `catch` blocks (`$_` is always `[errorrecord]`, with `$_.Exception`)
   * - `switch ($val) { { $_ -gt 0 } { ... } }`
   * - `process { ... }` blocks of functions with `[Parameter(ValueFromPipeline)]`
   */
  pipelineInputTypeAt(open: OpenDoc, path: readonly AstNode[], locals?: Map<string, LocalBinding>, enclosingCls?: ClassDecl): string | undefined {
    const cls = enclosingCls ?? this.enclosingClass(path);
    const getLocals = () => locals ?? this.localsIn(open, this.enclosingScope(path), cls);

    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n.kind === 'PipelineStmt' || n.kind === 'PipelineExpr') {
        const child = path[i + 1];
        if (!child) continue;
        let curIdx = -1;
        for (let k = 0; k < n.elements.length; k++) {
          const el = n.elements[k];
          if (child.start >= el.start && child.end <= el.end) {
            curIdx = k;
            break;
          }
        }
        if (curIdx > 0) {
          return this.inferPipelineStageType(open, n.elements, curIdx - 1, getLocals(), cls);
        }
      }
      if (n.kind === 'MemberExpr' && n.isCall && !n.isStatic && (n.member.toLowerCase() === 'where' || n.member.toLowerCase() === 'foreach')) {
        const child = path[i + 1];
        if (child && child !== n.object) {
          const objTy = this.inferExprType(open, n.object, getLocals(), 0, cls);
          if (objTy) return unwrapElementType(objTy);
        }
      }
      if (n.kind === 'CatchClause') {
        return 'errorrecord';
      }
      if (n.kind === 'SwitchStmt') {
        const child = path[i + 1];
        if (child && child !== n.subject) {
          const subjType = this.inferExprType(open, n.subject, getLocals(), 0, cls);
          if (subjType) return unwrapElementType(subjType);
        }
      }
      if (n.kind === 'NamedBlock' && n.blockKind === 'process') {
        const fn = path.slice(0, i).reverse().find((x): x is FunctionDecl => x.kind === 'FunctionDecl');
        if (fn) {
          const fnSym = open.info.byStart.get(fn.nameSpan.start);
          const pipeParam = fnSym?.params?.find((p) => p.valueFromPipeline && p.type);
          if (pipeParam?.type) return unwrapElementType(pipeParam.type);
        }
      }
    }
    return undefined;
  }

  private lookupVarProps(open: OpenDoc, v: VarExpr, locals?: Map<string, LocalBinding>): Map<string, ObjectPropInfo> | undefined {
    const k = v.name.toLowerCase();
    const sc = v.scope?.toLowerCase();
    if (!sc || sc === 'local') {
      const lp = locals?.get(k)?.objectProps;
      if (lp) return lp;
    }
    if (!sc || sc === 'script') {
      const rootProps = this.localsIn(open, open.doc.root).get(k)?.objectProps;
      if (rootProps) return rootProps;
    }
    return open.info.varsByKey.get(k)?.objectProps;
  }

  inferExprType(
    open: OpenDoc,
    expr: Expr,
    locals?: Map<string, LocalBinding>,
    depth = 0,
    enclosingClass?: ClassDecl,
    pipelineType?: string,
  ): string | undefined {
    if (depth > 8) return undefined;
    switch (expr.kind) {
      case 'LiteralExpr':
        if (expr.litKind === 'string') return 'string';
        if (expr.litKind === 'number') return Number.isInteger(expr.value) ? 'int' : 'double';
        if (expr.litKind === 'bool') return 'bool';
        return undefined;
      case 'HashtableExpr':
        return 'hashtable';
      case 'ArrayExpr': {
        if (expr.elements.length > 0) {
          const firstTy = this.inferExprType(open, expr.elements[0], locals, depth + 1, enclosingClass, pipelineType);
          if (firstTy && !firstTy.endsWith('[]')) return `${firstTy}[]`;
        }
        return 'array';
      }
      case 'ScriptBlockExpr':
        return 'scriptblock';
      case 'TypeNode':
        return normalizeTypeName(expr.text);
      case 'CastExpr':
        return normalizeTypeName(expr.type.text);
      case 'AttributedExpr':
        return this.inferExprType(open, expr.expr, locals, depth + 1, enclosingClass, pipelineType);
      case 'ParenExpr':
        if (expr.expr) return this.inferExprType(open, expr.expr, locals, depth + 1, enclosingClass, pipelineType);
        if (expr.pipeline) {
          if (expr.pipeline.kind === 'PipelineStmt') {
            return this.inferPipelineStageType(open, expr.pipeline.elements, expr.pipeline.elements.length - 1, locals, enclosingClass, pipelineType, depth + 1);
          }
          if (expr.pipeline.kind === 'ExprStmt') {
            return this.inferExprType(open, expr.pipeline.expr, locals, depth + 1, enclosingClass, pipelineType);
          }
          if (expr.pipeline.kind === 'AssignStmt') {
            return this.inferExprType(open, expr.pipeline.value, locals, depth + 1, enclosingClass, pipelineType);
          }
        }
        return undefined;
      case 'SubExpr': {
        const last = expr.body.statements[expr.body.statements.length - 1];
        if (!last) return undefined;
        if (last.kind === 'ExprStmt') return this.inferExprType(open, last.expr, locals, depth + 1, enclosingClass, pipelineType);
        if (last.kind === 'PipelineStmt') {
          return this.inferPipelineStageType(open, last.elements, last.elements.length - 1, locals, enclosingClass, pipelineType, depth + 1);
        }
        return undefined;
      }
      case 'StmtExpr': {
        const s = expr.stmt;
        if (s.kind === 'AssignStmt') return this.inferExprType(open, s.value, locals, depth + 1, enclosingClass, pipelineType);
        if (s.kind === 'IfStmt' && s.branches[0]) {
          const last = s.branches[0].body.statements[s.branches[0].body.statements.length - 1];
          if (last?.kind === 'ExprStmt') return this.inferExprType(open, last.expr, locals, depth + 1, enclosingClass, pipelineType);
        }
        if (s.kind === 'TryStmt') {
          const last = s.body.statements[s.body.statements.length - 1];
          if (last?.kind === 'ExprStmt') return this.inferExprType(open, last.expr, locals, depth + 1, enclosingClass, pipelineType);
        }
        return undefined;
      }
      case 'IndexExpr': {
        const objType = this.inferExprType(open, expr.object, locals, depth + 1, enclosingClass, pipelineType);
        if (!objType) return undefined;
        const lowerTy = objType.toLowerCase();
        if (lowerTy === 'string') return 'char';
        // Dictionary[K, V][$k] / IDictionary[K, V][$k] / ConcurrentDictionary[K, V][$k] -> V
        if (/(?:^|\.)(?:i|concurrent)?dictionary(?:`2)?\[/i.test(lowerTy)) {
          const genArgs = extractGenericTypeArgs(objType);
          if (genArgs.length >= 2) return normalizeTypeName(genArgs[1]);
        }
        const unwrapped = unwrapElementType(objType);
        return unwrapped !== objType ? unwrapped : undefined;
      }
      case 'BinaryExpr': {
        if (expr.operator === '-as' && expr.right.kind === 'TypeNode') {
          return normalizeTypeName(expr.right.text);
        }
        if (expr.operator === '??') {
          return this.inferExprType(open, expr.left, locals, depth + 1, enclosingClass, pipelineType)
            ?? this.inferExprType(open, expr.right, locals, depth + 1, enclosingClass, pipelineType);
        }
        if (BOOL_COMPARE_OPS.has(expr.operator)) return 'bool';
        if (expr.operator === '-f' || expr.operator === '-join') return 'string';
        if (expr.operator === '-split' || expr.operator === '-isplit' || expr.operator === '-csplit') return 'string[]';
        if (expr.operator === '..') return 'int[]';
        return undefined;
      }
      case 'TernaryExpr':
        return this.inferExprType(open, expr.whenTrue, locals, depth + 1, enclosingClass, pipelineType)
          ?? this.inferExprType(open, expr.whenFalse, locals, depth + 1, enclosingClass, pipelineType);
      case 'VarExpr': {
        const sc = expr.scope?.toLowerCase();
        if (sc === 'env') return 'string';
        const k = expr.name.toLowerCase();
        if (!sc && (k === '_' || k === 'psitem')) {
          return pipelineType ?? AUTOMATIC_VAR_MAP.get(k)?.type;
        }
        if (k === 'this' && enclosingClass) return enclosingClass.name;
        if (!sc || sc === 'local') {
          const loc = locals?.get(k);
          if (loc?.type) return loc.type;
        }
        const rootLoc = !sc || sc === 'script' ? this.localsIn(open, open.doc.root).get(k) : undefined;
        if (rootLoc?.type) return rootLoc.type;
        const fileSym = open.info.varsByKey.get(k);
        if (fileSym?.type) return fileSym.type;
        if (sc === 'global') {
          const gSym = this.index.byName.get(k)?.find((s) => s.kind === 'variable' && s.scope === 'global');
          if (gSym?.type) return gSym.type;
        }
        return AUTOMATIC_VAR_MAP.get(k)?.type;
      }
      case 'CommandExpr': {
        const lower = expr.name.toLowerCase();
        const resolved = this.index.resolveCommand(expr.name, open.doc.uri);
        const canonical = resolved?.sym.key ?? lower;
        if (canonical === 'new-object') {
          const typeArg = expr.args.find((a) => {
            const p = a.paramName?.toLowerCase();
            return !p || (p.length >= 2 && 'typename'.startsWith(p));
          });
          let tv = typeArg?.value;
          while (tv?.kind === 'ParenExpr' && tv.expr) tv = tv.expr;
          if (tv?.kind === 'LiteralExpr' && typeof tv.value === 'string') {
            return normalizeTypeName(tv.value);
          }
          if (tv?.kind === 'TypeNode') {
            return normalizeTypeName(tv.text);
          }
        }
        if (canonical === 'get-content') {
          if (isSwitchFlagPresent(expr, 'asbytestream')) return 'byte[]';
          if (isSwitchFlagPresent(expr, 'raw')) return 'string';
        }
        if (canonical === 'get-date' && (isSwitchFlagPresent(expr, 'format') || isSwitchFlagPresent(expr, 'uformat'))) return 'string';
        if (canonical === 'read-host' && isSwitchFlagPresent(expr, 'assecurestring')) return 'securestring';
        if (canonical === 'get-childitem') {
          if (isSwitchFlagPresent(expr, 'name')) return 'string[]';
          if (isSwitchFlagPresent(expr, 'directory')) return 'directoryinfo[]';
          if (isSwitchFlagPresent(expr, 'file')) return 'fileinfo[]';
        }
        if (canonical === 'resolve-path' && isSwitchFlagPresent(expr, 'relative')) return 'string[]';
        if (canonical === 'test-connection' && isSwitchFlagPresent(expr, 'quiet')) return 'bool';
        if (canonical === 'convertfrom-json' && isSwitchFlagPresent(expr, 'ashashtable')) return 'hashtable';
        if (canonical === 'group-object' && isSwitchFlagPresent(expr, 'ashashtable')) return 'hashtable';
        if (canonical === 'select-string') {
          if (isSwitchFlagPresent(expr, 'quiet')) return 'bool';
          if (isSwitchFlagPresent(expr, 'raw')) return 'string[]';
        }
        if (canonical === 'get-clipboard' && isSwitchFlagPresent(expr, 'raw')) return 'string';
        if (canonical === 'out-string' && isSwitchFlagPresent(expr, 'stream')) return 'string[]';
        if (canonical === 'split-path' && isSwitchFlagPresent(expr, 'isabsolute')) return 'bool';
        return resolved?.sym.returnType;
      }
      case 'MemberExpr': {
        if (!expr.member) return undefined;
        const objType = expr.object.kind === 'TypeNode'
          ? normalizeTypeName(expr.object.text)
          : this.inferExprType(open, expr.object, locals, depth + 1, enclosingClass, pipelineType);
        const memLower = expr.member.toLowerCase();
        if (expr.isStatic && memLower === 'new' && objType) {
          return objType;
        }
        if (objType) {
          // PowerShell intrinsic collection methods `.Where({ ... })` and `.ForEach({ ... })` / `.ForEach('Prop')`
          if (!expr.isStatic && expr.isCall) {
            if (memLower === 'where') return objType;
            if (memLower === 'foreach' && expr.args.length > 0) {
              const elemTy = unwrapElementType(objType);
              const firstArg = expr.args[0];
              if (firstArg.kind === 'LiteralExpr' && typeof firstArg.value === 'string' && elemTy) {
                const elemMem = this.index.memberOf(elemTy, firstArg.value, false);
                const mTy = elemMem ? (elemMem.kind === 'method' ? elemMem.returnType : elemMem.type) : undefined;
                if (mTy) return mTy.endsWith('[]') ? mTy : `${mTy}[]`;
              } else if (firstArg.kind === 'ScriptBlockExpr') {
                const stmts = firstArg.body.statements;
                const last = stmts[stmts.length - 1];
                const retExpr = last?.kind === 'ExprStmt' ? last.expr : last?.kind === 'ReturnStmt' ? last.value : undefined;
                if (retExpr) {
                  const rTy = this.inferExprType(open, retExpr, locals, depth + 1, enclosingClass, elemTy);
                  if (rTy) return rTy.endsWith('[]') ? rTy : `${rTy}[]`;
                }
              }
            }
          }
          // Generic List[T] and Dictionary[K, V] return type propagation
          if (!expr.isStatic && /(?:^|\.)list(?:`1)?\[/i.test(objType)) {
            const genArgs = extractGenericTypeArgs(objType);
            if (genArgs.length === 1) {
              const elem = normalizeTypeName(genArgs[0]);
              if (memLower === 'toarray') return `${elem}[]`;
              if (memLower === 'find') return elem;
              if (memLower === 'findall' || memLower === 'getrange') return objType;
            }
          }
          if (!expr.isStatic && /(?:^|\.)(?:i|concurrent)?dictionary(?:`2)?\[/i.test(objType)) {
            const genArgs = extractGenericTypeArgs(objType);
            if (genArgs.length >= 2) {
              if (memLower === 'keys') return `${normalizeTypeName(genArgs[0])}[]`;
              if (memLower === 'values') return `${normalizeTypeName(genArgs[1])}[]`;
            }
          }
          const mem = this.index.memberOf(objType, expr.member, expr.isStatic);
          if (mem) return mem.kind === 'method' ? mem.returnType : mem.type;
        }
        if (expr.object.kind === 'VarExpr') {
          const props = this.lookupVarProps(open, expr.object, locals);
          if (props) {
            for (const [pk, info] of props) {
              if (pk.toLowerCase() === expr.member.toLowerCase()) return info.type;
            }
          }
        }
        return undefined;
      }
      case 'PipelineExpr':
        return this.inferPipelineStageType(open, expr.elements, expr.elements.length - 1, locals, enclosingClass, pipelineType, depth + 1);
      default:
        return undefined;
    }
  }

  /** Centralized symbol/local/parameter/member/operator/#Requires resolution at UTF-16 `offset`. */
  resolve(open: OpenDoc, offset: number): ResolvedTarget | undefined {
    // O(log C) binary search for #Requires directive comment hover
    const comments = open.doc.comments;
    if (comments.length > 0) {
      let lo = 0;
      let hi = comments.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = comments[mid];
        if (offset < c.start) hi = mid - 1;
        else if (offset > c.end) lo = mid + 1;
        else {
          if (c.kind === 'requires') {
            for (const { dir, re } of REQUIRES_DIRECTIVE_PATTERNS) {
              const m = re.exec(c.text);
              if (m) {
                const s = c.start + m.index;
                const e = s + m[1].length;
                if (offset >= s && offset <= e) {
                  return { kind: 'requires', directive: dir, span: { start: s, end: e } };
                }
              }
            }
          }
          break;
        }
      }
    }

    const path = pathAt(open.doc.root, offset);
    const leaf = path[path.length - 1];
    if (!leaf) return undefined;

    const cls = this.enclosingClass(path);
    let cachedLocals: Map<string, LocalBinding> | undefined;
    const getLocals = (): Map<string, LocalBinding> => {
      if (!cachedLocals) cachedLocals = this.localsIn(open, this.enclosingScope(path), cls);
      return cachedLocals;
    };

    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (
        (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl' || n.kind === 'EnumDecl'
          || n.kind === 'ClassProperty' || n.kind === 'ClassMethod' || n.kind === 'EnumMember')
        && offset >= n.nameSpan.start && offset <= n.nameSpan.end
      ) {
        const sym = open.info.byStart.get(n.nameSpan.start);
        if (sym) return { kind: 'sym', sym, span: n.nameSpan };
      }
      if (n.kind === 'Parameter' && offset >= n.nameSpan.start && offset <= n.nameSpan.end) {
        if (this.enclosingScope(path) === open.doc.root) {
          const topParam = open.info.varsByKey.get(n.name.toLowerCase());
          if (topParam) return { kind: 'sym', sym: topParam, span: n.nameSpan };
        }
        const loc = getLocals().get(n.name.toLowerCase());
        if (loc) return { kind: 'local', local: loc, span: n.nameSpan };
      }
      if (n.kind === 'CommandArg' && n.paramName && n.paramSpan && offset >= n.paramSpan.start && offset <= n.paramSpan.end) {
        const parentCmd = path[i - 1];
        if (parentCmd?.kind === 'CommandExpr') {
          const cmd = this.index.resolveCommand(parentCmd.name, open.doc.uri);
          if (cmd) {
            const found = matchParameter(allCommandParams(cmd.sym), n.paramName);
            if (found) {
              const rawLower = n.paramName.toLowerCase();
              const isAlias = found.name.toLowerCase() !== rawLower && Boolean(found.aliases?.some((a) => a.toLowerCase() === rawLower));
              return { kind: 'param', cmd: cmd.sym, param: found, viaAlias: isAlias ? n.paramName : undefined, span: n.paramSpan };
            }
          }
        }
      }
      if (n.kind === 'CommandExpr' && offset >= n.nameSpan.start && offset <= n.nameSpan.end && n.name) {
        const resolved = this.index.resolveCommand(n.name, open.doc.uri);
        if (resolved) return { kind: 'sym', sym: resolved.sym, viaAlias: resolved.viaAlias, span: n.nameSpan };
        const localFn = open.info.symbols.find((s) => (s.kind === 'function' || s.kind === 'filter') && s.key === n.name.toLowerCase());
        if (localFn) return { kind: 'sym', sym: localFn, span: n.nameSpan };
      }
      if (n.kind === 'MemberExpr') {
        if (offset >= n.opSpan.start && offset <= n.opSpan.end && n.isNullConditional) {
          const doc = OPERATOR_DOCS['?.'];
          if (doc) return { kind: 'operator', op: '?.', doc, span: n.opSpan };
        }
        if (offset >= n.memberSpan.start && offset <= n.memberSpan.end && n.member) {
          const objType = n.object.kind === 'TypeNode'
            ? normalizeTypeName(n.object.text)
            : this.inferExprType(open, n.object, getLocals(), 0, cls, this.pipelineInputTypeAt(open, path, getLocals(), cls));
          if (objType) {
            if (n.isStatic && n.member.toLowerCase() === 'new') {
              const ctors = this.index.methodOverloads(objType, 'new', true);
              if (ctors.length > 0) return { kind: 'sym', sym: ctors[0], span: n.memberSpan };
              const tySym = this.index.resolveType(objType);
              if (tySym && tySym.kind !== 'enum') return { kind: 'sym', sym: tySym, span: n.memberSpan };
            }
            const mem = this.index.memberOf(objType, n.member, n.isStatic);
            if (mem) return { kind: 'sym', sym: mem, span: n.memberSpan };
          }
          if (n.object.kind === 'VarExpr') {
            const props = this.lookupVarProps(open, n.object, getLocals());
            if (props) {
              const objScope = getLocals().has(n.object.name.toLowerCase()) ? this.enclosingScope(path) : open.doc.root;
              for (const [pk, info] of props) {
                if (pk.toLowerCase() === n.member.toLowerCase()) {
                  return {
                    kind: 'objprop',
                    owner: n.object.raw,
                    ownerScope: objScope,
                    propName: pk,
                    propType: info.type,
                    uri: info.uri,
                    keySpan: info.keySpan,
                    span: n.memberSpan,
                  };
                }
              }
            }
          }
        }
      }
      if (n.kind === 'HashEntry' && n.keyIsStatic && offset >= n.keySpan.start && offset <= n.keySpan.end) {
        // Splatting intelligence: if this hashtable is splatted onto a command (`$p = @{ Path = '.' }; Get-ChildItem @p`),
        // resolve the key directly to the target command's parameter!
        const parentHt = path[i - 1];
        if (parentHt?.kind === 'HashtableExpr') {
          const splatCmd = this.findSplattedCommandForHashtable(parentHt, path.slice(0, i), open.doc.uri);
          if (splatCmd) {
            const matched = matchParameter(allCommandParams(splatCmd.cmdSym), n.key);
            if (matched) {
              const rawLower = n.key.toLowerCase();
              const isAlias = matched.name.toLowerCase() !== rawLower && Boolean(matched.aliases?.some((a) => a.toLowerCase() === rawLower));
              return { kind: 'param', cmd: splatCmd.cmdSym, param: matched, viaAlias: isAlias ? n.key : undefined, span: n.keySpan };
            }
          }
        }
        // Check if THIS exact hashtable initializes a variable (`$user = [PSCustomObject]@{ Name = 'x' }` or `New-Object PSObject -Property @{ Name = 'x' }`),
        // ignoring nested sub-hashtables so inner keys do not collide with outer properties.
        const assign = path.slice(0, i).reverse().find((x) => x.kind === 'AssignStmt');
        const targetVar = assign?.kind === 'AssignStmt' ? unwrapTargetVar(assign.target) : undefined;
        if (assign?.kind === 'AssignStmt' && targetVar && parentHt?.kind === 'HashtableExpr' && assignValueHashtable(assign.value) === parentHt) {
          const props = this.lookupVarProps(open, targetVar, getLocals());
          const info = props?.get(n.key);
          if (info) {
            const objScope = getLocals().has(targetVar.name.toLowerCase()) ? this.enclosingScope(path) : open.doc.root;
            return {
              kind: 'objprop',
              owner: targetVar.raw,
              ownerScope: objScope,
              propName: info.name,
              propType: info.type,
              uri: info.uri,
              keySpan: info.keySpan,
              span: n.keySpan,
            };
          }
        }
      }
      if (n.kind === 'TypeNode' && offset >= n.baseNameSpan.start && offset <= n.baseNameSpan.end) {
        const ty = this.index.resolveType(n.baseName || n.text);
        if (ty) return { kind: 'sym', sym: ty, span: n.baseNameSpan };
      }
      if (n.kind === 'VarExpr' && offset >= n.start && offset <= n.end) {
        const sc = n.scope?.toLowerCase();
        if (sc === 'env') {
          return { kind: 'env', name: n.name, span: { start: n.start, end: n.end } };
        }
        const k = n.name.toLowerCase();
        if (k === '_' || k === 'psitem') {
          const auto = AUTOMATIC_VAR_MAP.get(k)!;
          const inferredType = this.pipelineInputTypeAt(open, path, getLocals(), cls);
          return { kind: 'autovar', info: auto, inferredType, span: { start: n.start, end: n.end } };
        }
        if (k === 'this' && cls) {
          const auto = AUTOMATIC_VAR_MAP.get('this')!;
          return { kind: 'autovar', info: auto, inferredType: cls.name, span: { start: n.start, end: n.end } };
        }
        const scope = this.enclosingScope(path);
        const isRootScope = scope === open.doc.root;
        if (!sc || sc === 'local') {
          const loc = getLocals().get(k);
          if (loc && !isRootScope) return { kind: 'local', local: loc, span: { start: n.start, end: n.end } };
          // Walk enclosing ancestor scopes (e.g. outer function local referenced inside a parameterized ScriptBlock)
          if (!sc && !isRootScope) {
            for (let j = i - 1; j >= 0; j--) {
              const anc = path[j];
              if (anc === scope) continue;
              if (anc.kind === 'FunctionDecl' || anc.kind === 'ClassMethod') {
                const outerLoc = this.localsIn(open, anc, cls).get(k);
                if (outerLoc) return { kind: 'local', local: outerLoc, span: { start: n.start, end: n.end } };
              }
            }
          }
        }
        if (sc === 'using') {
          // `$using:var` references enclosing scope variable
          const outerPath = path.slice(0, i);
          for (let j = outerPath.length - 1; j >= 0; j--) {
            if (outerPath[j].kind === 'FunctionDecl' || outerPath[j].kind === 'ClassMethod' || outerPath[j].kind === 'ScriptBlock') {
              const loc = this.localsIn(open, outerPath[j], cls).get(k);
              if (loc) return { kind: 'local', local: loc, span: { start: n.start, end: n.end } };
            }
          }
        }
        if (sc === 'global') {
          const gSym = this.index.byName.get(k)?.find((s) => s.kind === 'variable' && s.scope === 'global');
          if (gSym) return { kind: 'sym', sym: gSym, span: { start: n.start, end: n.end } };
        }
        const topSym = open.info.varsByKey.get(k);
        if (topSym && (sc !== 'global' || topSym.scope === 'global')) {
          const rootLoc = this.localsIn(open, open.doc.root).get(k);
          const enriched = !topSym.type && rootLoc?.type ? { ...topSym, type: rootLoc.type } : topSym;
          return { kind: 'sym', sym: enriched, span: { start: n.start, end: n.end } };
        }
        if (!sc || sc === 'local') {
          const loc = getLocals().get(k);
          if (loc) return { kind: 'local', local: loc, span: { start: n.start, end: n.end } };
        }
        if (!sc) {
          const gSym = this.index.byName.get(k)?.find((s) => s.kind === 'variable' && s.scope === 'global');
          if (gSym) return { kind: 'sym', sym: gSym, span: { start: n.start, end: n.end } };
        }
        const auto = AUTOMATIC_VAR_MAP.get(k);
        if (auto) return { kind: 'autovar', info: auto, span: { start: n.start, end: n.end } };
      }
      if (n.kind === 'LiteralExpr' && n.litKind === 'number' && /(?:kb|mb|gb|tb|pb)$/i.test(n.raw) && typeof n.value === 'number') {
        return { kind: 'size', raw: n.raw, bytes: n.value, span: { start: n.start, end: n.end } };
      }
      if (n.kind === 'UnaryExpr' && n.opSpan && offset >= n.opSpan.start && offset <= n.opSpan.end) {
        const doc = OPERATOR_DOCS[n.operator];
        if (doc) return { kind: 'operator', op: n.operator, doc, span: n.opSpan };
      }
      if ((n.kind === 'PipelineStmt' || n.kind === 'ExprStmt') && n.backgroundOpSpan && offset >= n.backgroundOpSpan.start && offset <= n.backgroundOpSpan.end) {
        const doc = OPERATOR_DOCS['&'];
        if (doc) return { kind: 'operator', op: '&', doc, span: n.backgroundOpSpan };
      }
      if (n.kind === 'BinaryExpr' && offset >= n.opSpan.start && offset <= n.opSpan.end) {
        const doc = OPERATOR_DOCS[n.operator];
        if (doc) return { kind: 'operator', op: n.operator, doc, span: n.opSpan };
      }
      if (n.kind === 'AssignStmt' && offset >= n.opSpan.start && offset <= n.opSpan.end) {
        const doc = OPERATOR_DOCS[n.operator];
        if (doc) return { kind: 'operator', op: n.operator, doc, span: n.opSpan };
      }
      if (n.kind === 'PipelineChainStmt' && offset >= n.opSpan.start && offset <= n.opSpan.end) {
        const doc = OPERATOR_DOCS[n.operator];
        if (doc) return { kind: 'operator', op: n.operator, doc, span: n.opSpan };
      }
      if (n.kind === 'IndexExpr' && n.isNullConditional && offset >= n.opSpan.start && offset <= n.opSpan.end) {
        const doc = OPERATOR_DOCS['?['];
        if (doc) return { kind: 'operator', op: '?[', doc, span: n.opSpan };
      }
    }

    return undefined;
  }

  /** Visual Studio Quick Info hover formatter with Microsoft Learn docs links. */
  hover(open: OpenDoc, offset: number): HoverResult | undefined {
    const resolved = this.resolve(open, offset);
    if (!resolved) return undefined;

    if (resolved.kind === 'size') {
      return {
        markdown: `\`\`\`powershell\n${resolved.raw}\n\`\`\`\nPowerShell byte multiplier literal: **${formatByteBreakdown(resolved.bytes)}**`,
        span: resolved.span,
      };
    }

    if (resolved.kind === 'operator') {
      const ver = resolved.doc.minVersion ? ` *(PowerShell ${resolved.doc.minVersion}+)*` : '';
      return {
        markdown: `\`\`\`powershell\n(operator) ${resolved.op}\n\`\`\`\n**${resolved.doc.title}**${ver}\n\n${resolved.doc.summary}`,
        span: resolved.span,
      };
    }

    if (resolved.kind === 'requires') {
      return {
        markdown: `\`\`\`powershell\n#Requires ${resolved.directive.flag}\n\`\`\`\n${resolved.directive.doc}`,
        span: resolved.span,
      };
    }

    if (resolved.kind === 'autovar') {
      const ty = resolved.inferredType ?? resolved.info.type;
      const lines = [
        '```powershell',
        `[${ty}] $${resolved.info.name}`,
        '```',
        resolved.info.description,
      ];
      return { markdown: lines.join('\n'), span: resolved.span };
    }

    if (resolved.kind === 'env') {
      return {
        markdown: `\`\`\`powershell\n[string] $env:${resolved.name}\n\`\`\`\nEnvironment variable \`${resolved.name}\`.`,
        span: resolved.span,
      };
    }

    if (resolved.kind === 'objprop') {
      return {
        markdown: `\`\`\`powershell\n[${resolved.propType}] ${resolved.owner}.${resolved.propName}\n\`\`\`\nProperty of \`${resolved.owner}\`.`,
        span: resolved.span,
      };
    }

    if (resolved.kind === 'local') {
      const l = resolved.local;
      const ty = l.type ? `[${l.type}] ` : '';
      const prev = l.literalPreview ? ` = ${l.literalPreview}` : '';
      const kindLabel = l.isParam ? 'parameter' : 'local variable';
      const lines = [
        mdCodeBlock('powershell', `(${kindLabel}) ${ty}$${l.name}${prev}`),
      ];
      if (l.objectProps && l.objectProps.size > 0) {
        const preview = [...l.objectProps.values()].slice(0, 6).map((p) => `\`${p.name}: ${p.type}\``).join(', ');
        lines.push(`Properties: ${preview}`);
      }
      if (l.isParam && l.scopeNode.kind === 'FunctionDecl') {
        const fnSym = open.info.byStart.get(l.scopeNode.nameSpan.start);
        const pDoc = fnSym?.help?.params.get(l.key);
        if (pDoc) lines.push('', pDoc);
      }
      return { markdown: lines.join('\n'), span: resolved.span };
    }

    if (resolved.kind === 'param') {
      const p = resolved.param;
      const parts = [
        mdCodeBlock('powershell', `(parameter) ${resolved.cmd.name} -${p.name}${p.type ? ` [${p.type}]` : ''}${p.defaultValue ? ` = ${p.defaultValue}` : ''}`),
      ];
      const badges: string[] = [];
      if (p.mandatory) badges.push('Mandatory');
      if (p.position !== undefined) badges.push(`Position ${p.position}`);
      if (p.valueFromPipeline) badges.push('ValueFromPipeline');
      if (p.valueFromPipelineByPropertyName) badges.push('ValueFromPipelineByPropertyName');
      if (p.aliases && p.aliases.length > 0) badges.push(`Aliases: ${p.aliases.map((a) => `\`-${a}\``).join(', ')}`);
      if (p.validateSet) badges.push(`Allowed: ${p.validateSet.map((v) => `\`${v}\``).join(', ')}`);
      if (badges.length > 0) parts.push(badges.join(' | '));
      const pDoc = resolved.cmd.help?.params.get(p.name.toLowerCase());
      if (pDoc) parts.push('', pDoc);
      return { markdown: parts.join('\n'), span: resolved.span };
    }

    const sym = resolved.sym;
    const parts: string[] = [mdCodeBlock('powershell', formatSymSignature(sym))];
    if (resolved.viaAlias) {
      parts.push(`*Alias ${mdInlineCode(resolved.viaAlias.alias)} -> ${mdInlineCode(sym.name)}*`);
    }
    if (sym.aliases && sym.aliases.length > 0) {
      parts.push(`Aliases: ${sym.aliases.map((a) => mdInlineCode(a)).join(', ')}`);
    }
    if (sym.isDeprecated) {
      parts.push(`*Deprecated*${sym.help?.deprecated ? `: ${sym.help.deprecated}` : ''}`);
    }
    if (sym.help?.synopsis) {
      parts.push('', sym.help.synopsis);
    }
    if (sym.help?.description && sym.help.description !== sym.help.synopsis) {
      parts.push('', sym.help.description);
    }
    if (sym.help?.outputs) {
      parts.push('', `**Outputs:** ${mdInlineCode(sym.help.outputs)}`);
    }
    if (sym.help?.examples && sym.help.examples.length > 0) {
      parts.push('', '**Example:**', mdCodeBlock('powershell', sym.help.examples[0]));
    }
    const docLink = docsUrlForSym(sym);
    if (docLink) {
      parts.push('', `[${docLink.label}](${docLink.url})`);
    }
    return { markdown: parts.join('\n'), span: resolved.span };
  }

  private isInsideNonRequiresComment(doc: ScriptDoc, offset: number): boolean {
    let lo = 0;
    let hi = doc.comments.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = doc.comments[mid];
      if (offset < c.start) hi = mid - 1;
      else if (offset > c.end) lo = mid + 1;
      else return c.kind !== 'requires' && offset > c.start;
    }
    return false;
  }

  /** Context-aware completion covering verbs, #Requires, splat keys, params, ValidateSet & enums, chained AST members, postfix, vars, types, cmdlets, and help snippets. */
  complete(open: OpenDoc, offset: number): CompletionCandidate[] {
    const text = open.doc.text;
    const before = text.slice(Math.max(0, offset - 200), offset);

    // 1. `<#` Comment-Based Help auto-snippet right before a function
    if (/<#\s*$/.test(before)) {
      const nextFn = this.findFollowingFunction(open, offset);
      if (nextFn) {
        const lines = ['.SYNOPSIS', '    ${1:Brief description.}'];
        let tab = 2;
        const params = nextFn.body.paramBlock?.params ?? nextFn.headerParams;
        for (const p of params) {
          lines.push(`.PARAMETER ${p.name}`, `    \${${tab++}:Description for ${p.name}.}`);
        }
        lines.push('.EXAMPLE', `    ${nextFn.name}$0`, '#>');
        return [{
          label: '<# Comment-Based Help #>',
          kind: 'snippet',
          detail: `Generate help block for ${nextFn.name}`,
          insertText: `\n${lines.join('\n')}`,
          isSnippet: true,
        }];
      }
    }

    // 1b. `#Requires -` directive completion
    const reqMatch = /#requires\b[^\r\n]*\s-([A-Za-z]*)$/i.exec(before);
    if (reqMatch) {
      const prefix = reqMatch[1].toLowerCase();
      return REQUIRES_DIRECTIVES
        .filter((d) => !prefix || d.flag.slice(1).toLowerCase().startsWith(prefix))
        .map((d) => ({
          label: d.flag,
          kind: 'keyword' as const,
          detail: d.detail,
          documentation: d.doc,
          insertText: d.insertText.slice(1), // user already typed `-`
        }));
    }

    // Suppress noisy completions inside regular `#` / `<# ... #>` comments
    if (this.isInsideNonRequiresComment(open.doc, offset)) {
      return [];
    }

    // 1c. Approved Verbs completion right after `function ` / `filter ` (e.g. `function G|`)
    const fnVerbMatch = /(?:^|[\r\n;{])\s*(?:function|filter)\s+(?:(?:script|global|local|private):)?([A-Za-z]*)$/i.exec(before);
    if (fnVerbMatch) {
      const prefix = fnVerbMatch[1].toLowerCase();
      return APPROVED_VERB_LIST
        .filter((v) => !prefix || v.verb.toLowerCase().startsWith(prefix))
        .map((v) => ({
          label: `${v.verb}-`,
          kind: 'keyword' as const,
          detail: `Approved Verb (${v.group})`,
          documentation: v.description,
          insertText: `${v.verb}-\${1:Noun}`,
          isSnippet: true,
          sortText: `0_${v.verb}`,
        }));
    }

    const path = pathAt(open.doc.root, Math.max(0, offset - 1));
    const cls = this.enclosingClass(path);
    let cachedLocals: Map<string, LocalBinding> | undefined;
    const getLocals = (): Map<string, LocalBinding> => {
      if (!cachedLocals) cachedLocals = this.localsIn(open, this.enclosingScope(path), cls);
      return cachedLocals;
    };

    // Walk path from leaf upwards: inside `$(...)` SubExpr we are in full expression mode;
    // directly inside a string LiteralExpr (including unclosed strings) we are in string text.
    let inAnyString = false;
    let inVerbatimString = false;
    for (let i = path.length - 1; i >= 0; i--) {
      const pn = path[i];
      if (pn.kind === 'SubExpr' && offset > pn.start && offset < pn.end) break;
      if (pn.kind === 'LiteralExpr' && pn.litKind === 'string' && offset > pn.start) {
        const isClosed = pn.raw.length >= 2 && (
          pn.here
            ? (pn.raw.endsWith("'@") || pn.raw.endsWith('"@') || pn.raw.endsWith('\u2019@') || pn.raw.endsWith('\u201d@'))
            : (pn.expandable ? /["\u201c\u201d\u201e]$/.test(pn.raw) : /['\u2018\u2019\u201a\u201b]$/.test(pn.raw))
        );
        if (offset < pn.end || !isClosed) {
          inAnyString = true;
          inVerbatimString = !pn.expandable;
          break;
        }
      }
    }

    // 2. Member or static member completion: AST-driven (`$file.Directory.`, `$files[0].`, `(Get-Date).`, `$_.Exception.`, `[List[string]]::`) + balanced fallback
    // Bound to `memberSpan.end` (never `n.end`) so cursor inside `.Method($arg|)` argument lists gets normal completions!
    const activeMember = !inAnyString
      ? [...path].reverse().find(
        (n): n is MemberExpr => n.kind === 'MemberExpr' && offset >= n.opSpan.end && offset <= Math.max(n.memberSpan.end, n.opSpan.end),
      )
      : undefined;
    const memberFallback = !inAnyString && !activeMember ? extractMemberReceiverBeforeCursor(before) : undefined;

    if (activeMember || memberFallback) {
      const isStatic = activeMember ? activeMember.isStatic : memberFallback!.op === '::';
      const prefix = activeMember
        ? text.slice(activeMember.opSpan.end, offset).replace(/^\s*/, '').toLowerCase()
        : memberFallback!.prefix.toLowerCase();
      const items: CompletionCandidate[] = [];
      const seen = new Set<string>();
      let cachedPipeTy: string | undefined | null = null;
      const getPipeTy = () => {
        if (cachedPipeTy === null) cachedPipeTy = this.pipelineInputTypeAt(open, path, getLocals(), cls);
        return cachedPipeTy;
      };

      let receiverType: string | undefined;
      let receiverVar: VarExpr | undefined;
      let receiverRawForPostfix: string | undefined;
      let receiverStartForPostfix = -1;

      if (activeMember) {
        receiverType = activeMember.object.kind === 'TypeNode'
          ? normalizeTypeName(activeMember.object.text)
          : this.inferExprType(open, activeMember.object, getLocals(), 0, cls, getPipeTy());
        if (activeMember.object.kind === 'VarExpr') {
          receiverVar = activeMember.object;
          receiverRawForPostfix = activeMember.object.raw;
          receiverStartForPostfix = activeMember.object.start;
        }
      } else if (memberFallback) {
        const receiverText = memberFallback.receiver;
        if (receiverText.startsWith('[') && receiverText.endsWith(']')) {
          receiverType = normalizeTypeName(receiverText.slice(1, -1));
        } else if (receiverText.startsWith('$')) {
          receiverRawForPostfix = receiverText;
          receiverStartForPostfix = offset - (before.length - memberFallback.startOffsetInBefore);
          const rawBody = receiverText.startsWith('${') && receiverText.endsWith('}')
            ? receiverText.slice(2, -1)
            : receiverText.slice(1);
          const colon = rawBody.indexOf(':');
          const varScope = colon > 0 ? rawBody.slice(0, colon).toLowerCase() : undefined;
          const varName = (colon > 0 ? rawBody.slice(colon + 1) : rawBody).toLowerCase();
          if (!varScope && (varName === '_' || varName === 'psitem')) {
            receiverType = getPipeTy();
          } else if (!varScope && varName === 'this' && cls) {
            receiverType = cls.name;
          } else {
            const loc = !varScope || varScope === 'local' ? getLocals().get(varName) : undefined;
            const rootLoc = !varScope || varScope === 'script' ? this.localsIn(open, open.doc.root).get(varName) : undefined;
            const fileVar = open.info.varsByKey.get(varName);
            const props = loc?.objectProps ?? rootLoc?.objectProps ?? fileVar?.objectProps;
            if (props && !isStatic) {
              for (const [pk, info] of props) {
                if (!prefix || pk.toLowerCase().startsWith(prefix)) {
                  seen.add(pk.toLowerCase());
                  items.push({ label: pk, kind: 'property', detail: `[${info.type}]`, sortText: `0_${pk}` });
                }
              }
            }
            receiverType = loc?.type ?? rootLoc?.type ?? fileVar?.type ?? AUTOMATIC_VAR_MAP.get(varName)?.type;
          }
        }
      }

      if (receiverVar && !isStatic) {
        const props = this.lookupVarProps(open, receiverVar, getLocals());
        if (props) {
          for (const [pk, info] of props) {
            if (!seen.has(pk.toLowerCase()) && (!prefix || pk.toLowerCase().startsWith(prefix))) {
              seen.add(pk.toLowerCase());
              items.push({ label: pk, kind: 'property', detail: `[${info.type}]`, sortText: `0_${pk}` });
            }
          }
        }
      }

      if (receiverType) {
        const resolvedType = this.index.resolveType(receiverType);
        if (isStatic && resolvedType?.kind !== 'enum' && (!prefix || 'new'.startsWith(prefix))) {
          items.push({ label: 'new', kind: 'method', detail: `Constructor of [${receiverType}]`, insertText: 'new($0)', isSnippet: true, sortText: '0_new' });
          seen.add('new');
        }
        for (const mem of this.index.membersOf(receiverType)) {
          if (Boolean(mem.isStatic) !== isStatic) continue;
          if (mem.isConstructor) continue;
          if (prefix && !mem.key.startsWith(prefix)) continue;
          if (seen.has(mem.key)) continue;
          seen.add(mem.key);
          items.push({
            label: mem.name,
            kind: mem.kind === 'method' ? 'method' : mem.kind === 'enumMember' ? 'enumMember' : 'property',
            detail: formatSymSignature(mem),
            insertText: mem.kind === 'method' ? `${mem.name}($0)` : mem.name,
            isSnippet: mem.kind === 'method',
            sortText: `1_${mem.name}`,
          });
        }
        // Offer PowerShell intrinsic `.Where({ ... })` / `.ForEach({ ... })` methods on collections
        if (!isStatic && (unwrapElementType(receiverType) !== receiverType || receiverType.toLowerCase() === 'array')) {
          if (!seen.has('where') && (!prefix || 'where'.startsWith(prefix))) {
            seen.add('where');
            items.push({
              label: 'Where',
              kind: 'method',
              detail: 'PowerShell intrinsic collection filter',
              insertText: 'Where({ \\$_.$0 })',
              isSnippet: true,
              sortText: '2_Where',
            });
          }
          if (!seen.has('foreach') && (!prefix || 'foreach'.startsWith(prefix))) {
            seen.add('foreach');
            items.push({
              label: 'ForEach',
              kind: 'method',
              detail: 'PowerShell intrinsic collection map',
              insertText: 'ForEach({ \\$_.$0 })',
              isSnippet: true,
              sortText: '2_ForEach',
            });
          }
        }
      }

      // Postfix templates on `.` (instance variables): escape `$`, `\`, `}` for VS Code SnippetString
      if (!isStatic && receiverRawForPostfix && receiverStartForPostfix >= 0) {
        const replaceSpan: Span = { start: offset - prefix.length, end: offset };
        const deleteSpan: Span = { start: receiverStartForPostfix, end: offset - prefix.length };
        const escapedReceiver = escapeSnippet(receiverRawForPostfix);
        for (const tpl of POSTFIX_TEMPLATES) {
          if (prefix && !tpl.key.startsWith(prefix)) continue;
          items.push({
            label: tpl.key,
            kind: 'snippet',
            detail: tpl.detail,
            insertText: tpl.build(escapedReceiver),
            isSnippet: true,
            replaceSpan,
            deleteSpan,
            sortText: `9_${tpl.key}`,
          });
        }
      }
      return items;
    }

    // 2b. Splatting intelligence inside `$params = @{ ... }` splatted onto a command
    const enclosingHtIdx = (() => {
      for (let i = path.length - 1; i >= 0; i--) {
        if (path[i].kind === 'HashtableExpr') return i;
        if (path[i].kind === 'ScriptBlock') break;
      }
      return -1;
    })();
    if (enclosingHtIdx >= 0) {
      const ht = path[enclosingHtIdx] as HashtableExpr;
      const splatCmd = this.findSplattedCommandForHashtable(ht, path.slice(0, enclosingHtIdx + 1), open.doc.uri);
      if (splatCmd) {
        const allParams = allCommandParams(splatCmd.cmdSym);
        // Splat value completion: `Key = <cursor>`
        const splatValMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['"]?([A-Za-z0-9_$]*)$/.exec(before);
        if (splatValMatch) {
          const param = matchParameter(allParams, splatValMatch[1]);
          const valPrefix = splatValMatch[2].toLowerCase();
          if (param) {
            const valItems = this.completeParamValues(param, valPrefix, { start: offset - splatValMatch[2].length, end: offset }, true);
            if (valItems.length > 0) return valItems;
          }
        }
        // Splat key completion at start of entry line or after `{` / `;`
        const splatKeyMatch = /(?:@\{|[\r\n;])\s*([A-Za-z0-9_]*)$/.exec(before);
        if (splatKeyMatch && !inVerbatimString) {
          const keyPrefix = splatKeyMatch[1].toLowerCase();
          const usedKeys = new Set(ht.entries.map((e) => e.key.toLowerCase()));
          const replaceSpan: Span = { start: offset - keyPrefix.length, end: offset };
          return allParams
            .filter((p) => (!usedKeys.has(p.name.toLowerCase()) || p.name.toLowerCase() === keyPrefix) && (!keyPrefix || p.name.toLowerCase().startsWith(keyPrefix)))
            .map((p) => ({
              label: p.name,
              kind: 'parameter' as const,
              detail: `Splat for ${splatCmd.cmdSym.name}${p.type ? ` [${p.type}]` : ''}${p.mandatory ? ' (Mandatory)' : ''}`,
              documentation: splatCmd.cmdSym.help?.params.get(p.name.toLowerCase()),
              insertText: p.isSwitch ? `${p.name} = \\$true` : `${p.name} = $0`,
              isSnippet: true,
              replaceSpan,
              sortText: p.mandatory ? `0_${p.name}` : `1_${p.name}`,
            }));
        }
      }
    }

    // 3. Environment variable completion `$env:` / `${env:`
    if (!inVerbatimString) {
      const envMatch = /\$\{?env:([A-Za-z0-9_]*)$/i.exec(before);
      if (envMatch) {
        const prefix = envMatch[1].toLowerCase();
        const replaceSpan: Span = { start: offset - prefix.length, end: offset };
        return ENV_COMMON.filter((e) => !prefix || e.toLowerCase().startsWith(prefix)).map((e) => ({
          label: e,
          kind: 'variable',
          detail: 'Environment variable',
          replaceSpan,
        }));
      }

      // 4. Variable completion (`$`, `${`, and command-arg `@splat`) with exact replaceSpan and strict scope filtering
      const varMatch = /(\$\{|\$|@)(?:(script|global|local|private|using):)?([A-Za-z0-9_]*)$/i.exec(before);
      if (varMatch && (varMatch[1] !== '@' || /(?:^|[\s;,|])@[A-Za-z0-9_:]*$/.test(before))) {
        const isSplatTrigger = varMatch[1] === '@';
        const scopeFilter = varMatch[2]?.toLowerCase();
        const prefix = varMatch[3].toLowerCase();
        const replaceSpan: Span = { start: offset - prefix.length, end: offset };
        const sigil = isSplatTrigger ? '@' : '$';
        const items: CompletionCandidate[] = [];
        const seen = new Set<string>();
        const splatRank = (ty?: string) => (isSplatTrigger && ty && (ty === 'hashtable' || ty === 'ordered' || ty === 'array' || ty.endsWith('[]')) ? '0' : '1');

        if (!scopeFilter || scopeFilter === 'local' || scopeFilter === 'private') {
          for (const loc of getLocals().values()) {
            if (prefix && !loc.key.startsWith(prefix)) continue;
            seen.add(loc.key);
            items.push({
              label: `${sigil}${loc.name}`,
              kind: loc.isParam ? 'parameter' : 'variable',
              detail: loc.type ? `[${loc.type}]` : undefined,
              insertText: loc.name,
              filterText: loc.name,
              replaceSpan,
              sortText: `${splatRank(loc.type)}0_${loc.name}`,
            });
          }
        } else if (scopeFilter === 'using') {
          // Walk ancestor scopes for `$using:var`
          for (let i = path.length - 1; i >= 0; i--) {
            const n = path[i];
            if (n.kind === 'FunctionDecl' || n.kind === 'ClassMethod' || n.kind === 'ScriptBlock') {
              for (const loc of this.localsIn(open, n, cls).values()) {
                if (seen.has(loc.key) || (prefix && !loc.key.startsWith(prefix))) continue;
                seen.add(loc.key);
                items.push({
                  label: `${sigil}${loc.name}`,
                  kind: loc.isParam ? 'parameter' : 'variable',
                  detail: loc.type ? `[${loc.type}]` : undefined,
                  insertText: loc.name,
                  filterText: loc.name,
                  replaceSpan,
                  sortText: `0_${loc.name}`,
                });
              }
            }
          }
        }

        if (!scopeFilter || scopeFilter === 'script') {
          for (const s of open.info.varsByKey.values()) {
            if (seen.has(s.key) || (prefix && !s.key.startsWith(prefix))) continue;
            seen.add(s.key);
            const rootLoc = this.localsIn(open, open.doc.root).get(s.key);
            const ty = s.type ?? rootLoc?.type;
            items.push({
              label: `${sigil}${s.name}`,
              kind: 'variable',
              detail: ty ? `[${ty}]` : undefined,
              insertText: s.name,
              filterText: s.name,
              replaceSpan,
              sortText: `${splatRank(ty)}1_${s.name}`,
            });
          }
        }

        if (scopeFilter === 'global') {
          for (const s of this.index.globalVars) {
            if (seen.has(s.key) || (prefix && !s.key.startsWith(prefix))) continue;
            seen.add(s.key);
            items.push({
              label: `${sigil}${s.name}`,
              kind: 'variable',
              detail: s.type ? `[${s.type}] (global)` : '(global)',
              insertText: s.name,
              filterText: s.name,
              replaceSpan,
              sortText: `1_${s.name}`,
            });
          }
        }

        if (!scopeFilter && !isSplatTrigger) {
          for (const av of AUTOMATIC_VARS) {
            const k = av.name.toLowerCase();
            if (seen.has(k) || (prefix && !k.startsWith(prefix))) continue;
            items.push({
              label: `$${av.name}`,
              kind: 'variable',
              detail: `[${av.type}]`,
              documentation: av.description,
              insertText: av.name,
              filterText: av.name,
              replaceSpan,
              sortText: `2_${av.name}`,
            });
          }
        }
        return items;
      }

      // 5. Type accelerator / class / enum completion inside `[...`, `[List[str|`, or `[Dictionary[string, |` (skipping array/hashtable indexers `$arr[i|`!)
      const inTypeNode = path.some((n) => n.kind === 'TypeNode');
      const genericArgMatch = /(?:(?:\[[A-Za-z0-9_.`]+)\[(?:[^[\]]*,\s*)?)([A-Za-z0-9_.]*)$/.exec(before);
      const plainTypeMatch = /\[([A-Za-z0-9_.]*)$/.exec(before);
      const typeCapture = genericArgMatch
        ? genericArgMatch[1]
        : (plainTypeMatch && (inTypeNode || !/[A-Za-z0-9_)\]}]/.test(before.charAt(plainTypeMatch.index - 1))) ? plainTypeMatch[1] : undefined);
      if (typeCapture !== undefined && !inAnyString) {
        const prefix = typeCapture.toLowerCase();
        const items: CompletionCandidate[] = [];
        const seen = new Set<string>();
        const accSet = new Set(TYPE_ACCELERATORS);
        const replaceSpan: Span = { start: offset - typeCapture.length, end: offset };
        for (const s of this.index.types) {
          if (seen.has(s.key)) continue;
          const fqnSlug = Object.hasOwn(DOTNET_FQN_MAP, s.key) ? DOTNET_FQN_MAP[s.key] : undefined;
          const cleanFqn = fqnSlug ? fqnSlug.replace(/-\d+$/, '') : undefined;
          const matchesShort = !prefix || s.key.includes(prefix);
          const matchesFqn = Boolean(prefix && cleanFqn && cleanFqn.toLowerCase().includes(prefix));
          if (!matchesShort && !matchesFqn) continue;
          seen.add(s.key);
          const useFqn = Boolean(cleanFqn && ((matchesFqn && prefix.includes('.')) || (s.isStub && !accSet.has(s.key))));
          const label = useFqn && cleanFqn ? cleanFqn : s.name;
          items.push({
            label,
            kind: s.kind === 'enum' ? 'enum' : 'class',
            detail: s.isStub ? '.NET type' : 'PowerShell type',
            filterText: useFqn && cleanFqn ? `${cleanFqn} ${s.name}` : undefined,
            replaceSpan,
            sortText: s.isStub ? `2_${label}` : `0_${label}`,
          });
        }
        for (const acc of TYPE_ACCELERATORS) {
          if (seen.has(acc) || (prefix && !acc.startsWith(prefix))) continue;
          seen.add(acc);
          items.push({ label: acc, kind: 'class', detail: 'Type accelerator', replaceSpan, sortText: `1_${acc}` });
        }
        return items.slice(0, 120);
      }
    }

    // 6. Command context: dash `-Parameter` completion OR `[ValidateSet]` / enum / bool value completion
    const enclosingCmd = this.findEnclosingCommand(path, open.doc.text, offset);
    if (enclosingCmd && offset > enclosingCmd.nameSpan.end) {
      const resolvedCmd = this.index.resolveCommand(enclosingCmd.name, open.doc.uri);
      if (resolvedCmd) {
        const allParams = allCommandParams(resolvedCmd.sym);
        const afterCmdName = text.slice(Math.max(enclosingCmd.nameSpan.end, offset - 200), offset);

        // 6a. Dash parameter completion `Get-ChildItem -P|` (resolves aliases/prefixes into `used`, supports alias prefix match like `-ea`)
        if (!inAnyString) {
          const paramMatch = /(?:^|\s)-([A-Za-z0-9_]*)$/.exec(afterCmdName);
          if (paramMatch) {
            const prefix = paramMatch[1].toLowerCase();
            const replaceSpan: Span = { start: offset - prefix.length, end: offset };
            const used = new Set<string>();
            for (const a of enclosingCmd.args) {
              if (!a.paramName) continue;
              if (a.paramSpan && offset >= a.paramSpan.start && offset <= a.paramSpan.end) continue;
              used.add(a.paramName.toLowerCase());
              const matched = matchParameter(allParams, a.paramName);
              if (matched) used.add(matched.name.toLowerCase());
            }
            return allParams
              .filter((p) => {
                if (used.has(p.name.toLowerCase())) return false;
                if (!prefix) return true;
                if (p.name.toLowerCase().startsWith(prefix)) return true;
                return Boolean(p.aliases?.some((a) => a.toLowerCase().startsWith(prefix)));
              })
              .map((p) => {
                const matchedAlias = prefix && !p.name.toLowerCase().startsWith(prefix)
                  ? p.aliases?.find((a) => a.toLowerCase().startsWith(prefix))
                  : undefined;
                return {
                  label: `-${p.name}`,
                  kind: 'parameter' as const,
                  detail: `${p.type ? `[${p.type}]` : ''}${p.mandatory ? ' (Mandatory)' : ''}${matchedAlias ? ` (alias -${matchedAlias})` : ''}`,
                  documentation: resolvedCmd.sym.help?.params.get(p.name.toLowerCase()),
                  insertText: p.name,
                  filterText: matchedAlias ? `${matchedAlias} ${p.name}` : p.name,
                  replaceSpan,
                  sortText: p.mandatory ? `0_${p.name}` : matchedAlias ? `2_${p.name}` : `1_${p.name}`,
                };
              });
          }
        }

        // 6b. ValidateSet / Enum / Bool value completion after `-Param ` or `-Param:` (anchored strictly after command name)
        const valMatch = /(?:^|\s)-([A-Za-z0-9_]+)(:|\s+)['"]?([A-Za-z0-9_$.-]*)$/.exec(afterCmdName);
        if (valMatch) {
          const param = matchParameter(allParams, valMatch[1]);
          const isColon = valMatch[2] === ':';
          const rawPrefix = valMatch[3];
          if (param) {
            const valItems = this.completeParamValues(
              param,
              rawPrefix.toLowerCase(),
              { start: offset - rawPrefix.length, end: offset },
              isColon,
            );
            if (valItems.length > 0) return valItems;
          }
        }
      }
    }

    // Suppress noisy general cmdlet completions inside string literals (outside `$(...)` subexpressions)
    if (inAnyString) {
      return [];
    }

    // 7. General command / function / alias completion (first-char bucketed + noun/sub-word matching!)
    const wordMatch = /([A-Za-z_][A-Za-z0-9_-]*)$/.exec(before);
    const prefix = wordMatch ? wordMatch[1].toLowerCase() : '';
    const items: CompletionCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (s: Sym, tier: string) => {
      if (seen.has(s.key)) return;
      if (prefix && !s.key.startsWith(prefix) && !s.key.includes(prefix)) return;
      seen.add(s.key);
      items.push({
        label: s.name,
        kind: s.kind === 'class' ? 'class' : s.kind === 'enum' ? 'enum' : 'function',
        detail: formatSymSignature(s),
        documentation: s.help?.synopsis,
        sortText: `${tier}_${s.name}`,
      });
    };

    if (prefix.length >= 1) {
      const ch = prefix.charAt(0);
      for (const s of this.index.workspaceByChar.get(ch) ?? []) addCandidate(s, '0');
      for (const s of this.index.globalsByChar.get(ch) ?? []) addCandidate(s, '1');
      if (prefix.length >= 2) {
        outerWs: for (const bucket of this.index.workspaceByChar.values()) {
          for (const s of bucket) {
            if (items.length >= 150) break outerWs;
            if (!seen.has(s.key) && s.key.includes(prefix)) addCandidate(s, '2');
          }
        }
      }
      if (prefix.length >= 3 && items.length < 150) {
        outerGlob: for (const bucket of this.index.globalsByChar.values()) {
          for (const s of bucket) {
            if (items.length >= 150) break outerGlob;
            if (!seen.has(s.key) && s.key.includes(prefix)) addCandidate(s, '2');
          }
        }
      }
      // First-char bucketed aliases (O(1) bucket lookup!)
      for (const al of this.index.aliasesByChar.get(ch) ?? []) {
        const ak = al.alias.toLowerCase();
        if (!ak.startsWith(prefix) || seen.has(ak)) continue;
        seen.add(ak);
        items.push({
          label: al.alias,
          kind: 'alias',
          detail: `Alias -> ${al.target}`,
          sortText: `3_${al.alias}`,
        });
      }
    } else {
      for (const s of open.info.symbols) {
        if (s.kind === 'function' || s.kind === 'filter' || s.kind === 'class' || s.kind === 'enum') {
          addCandidate(s, '0');
        }
      }
    }

    return items.slice(0, 150);
  }

  private completeParamValues(
    param: ParamInfo,
    prefixLower: string,
    replaceSpan?: Span,
    allowSwitchBool = false,
  ): CompletionCandidate[] {
    if (param.validateSet) {
      return param.validateSet
        .filter((v) => !prefixLower || v.toLowerCase().startsWith(prefixLower))
        .map((v) => ({
          label: v,
          kind: 'value' as const,
          detail: `Allowed value for -${param.name}`,
          insertText: v,
          replaceSpan,
        }));
    }
    if (param.type) {
      const pTypeLower = param.type.toLowerCase();
      if (pTypeLower === 'bool' || (pTypeLower === 'switch' && allowSwitchBool)) {
        return ['$true', '$false']
          .filter((v) => !prefixLower || v.startsWith(prefixLower) || v.slice(1).startsWith(prefixLower))
          .map((v) => ({ label: v, kind: 'value' as const, detail: `[${param.type}]`, insertText: v, replaceSpan }));
      }
      const enumSym = this.index.resolveType(param.type);
      if (enumSym?.kind === 'enum') {
        return this.index.membersOf(enumSym.name)
          .filter((m) => m.kind === 'enumMember' && (!prefixLower || m.key.startsWith(prefixLower)))
          .map((m) => ({
            label: m.name,
            kind: 'enumMember' as const,
            detail: `${enumSym.name}::${m.name}`,
            insertText: m.name,
            replaceSpan,
          }));
      }
    }
    return [];
  }

  private findEnclosingCommand(path: readonly AstNode[], text?: string, offset?: number): CommandExpr | undefined {
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i].kind === 'CommandExpr') return path[i] as CommandExpr;
      if (path[i].kind === 'ScriptBlock') break;
    }
    // Handle trailing spaces or backtick line-continuation after a command (`Get-Item   |`, `Get-Item `\n    |`)
    if (text !== undefined && offset !== undefined) {
      const block = [...path].reverse().find(
        (n): n is ScriptBlockNode | NamedBlockNode => n.kind === 'ScriptBlock' || n.kind === 'NamedBlock',
      );
      if (block && block.statements.length > 0) {
        // Binary search last statement ending <= offset
        const stmts = block.statements;
        let lo = 0;
        let hi = stmts.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (stmts[mid].end <= offset) lo = mid + 1;
          else hi = mid;
        }
        const prev = lo > 0 ? stmts[lo - 1] : undefined;
        if (prev) {
          const gap = text.slice(prev.end, offset);
          if (/^[ \t]*(?:`[ \t]*\r?\n[ \t]*)*$/.test(gap)) {
            let expr: Expr | undefined;
            if (prev.kind === 'ExprStmt') expr = prev.expr;
            else if (prev.kind === 'PipelineStmt') expr = prev.elements[prev.elements.length - 1];
            else if (prev.kind === 'AssignStmt') expr = prev.value;
            if (expr?.kind === 'PipelineExpr') expr = expr.elements[expr.elements.length - 1];
            if (expr?.kind === 'CommandExpr') return expr;
          }
        }
      }
    }
    return undefined;
  }

  private findFollowingFunction(open: OpenDoc, offset: number): FunctionDecl | undefined {
    const text = open.doc.text;
    let firstCode = offset;
    while (firstCode < text.length) {
      const c = text.charCodeAt(firstCode);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        firstCode++;
      } else if (c === 35 && text.charCodeAt(firstCode + 1) === 62) {
        firstCode += 2;
      } else {
        break;
      }
    }
    let found: FunctionDecl | undefined;
    walk(open.doc.root, (n) => {
      if (found || n.end < firstCode || n.start > firstCode) return false;
      if (n.kind === 'FunctionDecl' && n.start === firstCode) {
        found = n;
        return false;
      }
      return;
    });
    if (found) return found;
    // Bounded 8 KB lookahead when typing an unclosed `<#` directly above a function
    const tail = text.slice(firstCode, firstCode + 8192);
    if (/^(?:function|filter|workflow|configuration)\b/i.test(tail)) {
      const sub = parse(tail, open.doc.uri);
      const first = sub.root.statements[0];
      if (first?.kind === 'FunctionDecl') return first;
    }
    return undefined;
  }

  /** Signature help for both Command Mode (`Get-ChildItem -Path .`) and `.Method(...)` / `[Class]::new(...)` calls. */
  signatureHelp(open: OpenDoc, offset: number): SignatureInfo | undefined {
    const path = pathAt(open.doc.root, Math.max(0, offset - 1));
    const cls = this.enclosingClass(path);
    let cachedLocals: Map<string, LocalBinding> | undefined;
    const getLocals = (): Map<string, LocalBinding> => {
      if (!cachedLocals) cachedLocals = this.localsIn(open, this.enclosingScope(path), cls);
      return cachedLocals;
    };

    // 1. Check `.Method(a, b)` or `[Class]::new(a, b)` call first
    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n.kind === 'MemberExpr' && n.isCall && n.member && offset >= n.memberSpan.end && offset <= n.end) {
        // Deactivate once cursor passes the closing `)` of the call
        if (open.doc.text.charCodeAt(n.end - 1) === 41 && offset >= n.end) break;
        const pipeTy = this.pipelineInputTypeAt(open, path, getLocals(), cls);
        const objType = n.object.kind === 'TypeNode'
          ? normalizeTypeName(n.object.text)
          : this.inferExprType(open, n.object, getLocals(), 0, cls, pipeTy);
        if (!objType) break;

        // Count top-level commas between `(` and `offset` (skipping strings and comments) so `'hi'.Substring(0, |)` picks the 2-arg overload
        let activeParam = 0;
        const openParenPos = open.doc.text.indexOf('(', n.memberSpan.end);
        if (openParenPos >= 0 && openParenPos < offset) {
          let pDepth = 0;
          let inQ = '';
          const src = open.doc.text;
          for (let ci = openParenPos + 1; ci < offset && ci < src.length; ci++) {
            const ch = src[ci];
            if (inQ) {
              if (ch === '`' && inQ === '"') { ci++; continue; }
              if (ch === inQ) inQ = '';
              continue;
            }
            if (ch === '<' && src[ci + 1] === '#') {
              const closeBlock = src.indexOf('#>', ci + 2);
              if (closeBlock < 0) break;
              ci = closeBlock + 1;
              continue;
            }
            if (ch === '#') {
              const nl = src.indexOf('\n', ci + 1);
              if (nl < 0) break;
              ci = nl;
              continue;
            }
            if (ch === "'" || ch === '"') inQ = ch;
            else if (ch === '(' || ch === '[' || ch === '{') pDepth++;
            else if (ch === ')' || ch === ']' || ch === '}') pDepth = Math.max(0, pDepth - 1);
            else if (ch === ',' && pDepth === 0) activeParam++;
          }
        } else {
          for (let k = 0; k < n.args.length; k++) {
            if (offset > n.args[k].end) activeParam = k + 1;
          }
        }

        const neededCount = Math.max(n.args.length, activeParam + 1);
        const overloads = this.index.methodOverloads(objType, n.member, n.isStatic);
        const activeIdx = Math.max(0, overloads.findIndex((m) => (m.params?.length ?? 0) >= neededCount));
        const mem = overloads[activeIdx] ?? overloads[0] ?? this.index.memberOf(objType, n.member, n.isStatic);
        if (!mem || !mem.params) break;

        const mappedOverloads = (overloads.length > 0 ? overloads : [mem]).map((ov) => ({
          label: formatSymSignature(ov),
          documentation: ov.help?.synopsis,
          parameters: (ov.params ?? []).map((p) => ({
            label: formatParamSig(p),
            documentation: ov.help?.params.get(p.name.toLowerCase()),
          })),
        }));
        return {
          label: formatSymSignature(mem),
          documentation: mem.help?.synopsis,
          parameters: mem.params.map((p) => ({
            label: formatParamSig(p),
            documentation: mem.help?.params.get(p.name.toLowerCase()),
          })),
          activeParameter: Math.min(activeParam, Math.max(0, mem.params.length - 1)),
          overloads: mappedOverloads,
          activeSignature: Math.min(activeIdx, Math.max(0, mappedOverloads.length - 1)),
        };
      }
    }

    // 2. Check Command Mode `Get-Item -Path ...`
    const cmd = this.findEnclosingCommand(path, open.doc.text, offset);
    if (!cmd || offset <= cmd.nameSpan.end) return undefined;
    const resolved = this.index.resolveCommand(cmd.name, open.doc.uri);
    if (!resolved || !resolved.sym.params || resolved.sym.params.length === 0) return undefined;

    const params = resolved.sym.params;
    const allCmdParams = allCommandParams(resolved.sym);
    const boundNamed = new Set<string>();
    for (const arg of cmd.args) {
      if (arg.paramName) {
        const m = matchParameter(allCmdParams, arg.paramName);
        if (m) boundNamed.add(m.name.toLowerCase());
      }
    }
    const explicitOnly = Boolean(resolved.sym.isStub || resolved.sym.positionalBinding === false);
    const posParams = orderedPositionalParams(params, boundNamed, explicitOnly);

    let activeParameter = 0;
    let positionalIdx = 0;
    for (const arg of cmd.args) {
      if (arg.start > offset) break;
      if (arg.paramName) {
        const matched = matchParameter(allCmdParams, arg.paramName);
        if (matched) {
          if (matched.isSwitch && arg.value && arg.paramSpan && open.doc.text.charCodeAt(arg.paramSpan.end) !== 58) {
            // Switch (including common switches like `-WhatIf`) followed by positional value
            const posP = posParams[positionalIdx];
            if (posP) activeParameter = params.indexOf(posP);
            if (offset > arg.value.end) {
              positionalIdx++;
              const nextP = posParams[positionalIdx];
              if (nextP) activeParameter = params.indexOf(nextP);
            }
          } else {
            const idx = params.indexOf(matched);
            if (idx >= 0) activeParameter = idx;
            // After completing a named arg value (or switch), advance highlight to next unbound positional parameter
            if (offset > arg.end && (arg.value || matched.isSwitch)) {
              const nextP = posParams[positionalIdx];
              if (nextP) activeParameter = params.indexOf(nextP);
            }
          }
        }
      } else if (!arg.isRedirection && !arg.isSplat) {
        const posP = posParams[positionalIdx];
        if (posP) activeParameter = params.indexOf(posP);
        if (offset > arg.end) {
          positionalIdx++;
          const nextP = posParams[positionalIdx];
          if (nextP) activeParameter = params.indexOf(nextP);
        }
      }
    }

    const sigParts: string[] = [resolved.sym.name];
    let cursor = resolved.sym.name.length;
    const sigParams: SignatureParam[] = [];
    for (const p of params) {
      const pLabel = `-${p.name}${p.type ? ` [${p.type}]` : ''}`;
      cursor += 1; // space separator
      const startOff = cursor;
      const endOff = startOff + pLabel.length;
      cursor = endOff;
      sigParts.push(pLabel);
      sigParams.push({
        label: pLabel,
        labelOffsets: [startOff, endOff],
        documentation: resolved.sym.help?.params.get(p.name.toLowerCase()),
      });
    }
    return {
      label: sigParts.join(' '),
      documentation: resolved.sym.help?.synopsis,
      parameters: sigParams,
      activeParameter: Math.min(Math.max(0, activeParameter), params.length - 1),
    };
  }

  /** Single-pass O(N) collector mapping each splatted HashtableExpr to its target command symbol within `open`. */
  private buildSplatBindingsInDoc(open: OpenDoc): Map<HashtableExpr, Sym> {
    const out = new Map<HashtableExpr, Sym>();
    const stack: Array<{ node: AstNode; activeHt: Map<string, HashtableExpr>; isScopeRoot: boolean }> = [
      { node: open.doc.root, activeHt: new Map(), isScopeRoot: true },
    ];
    const scratch: AstNode[] = [];
    while (stack.length > 0) {
      const frame = stack.pop()!;
      const n = frame.node;
      let activeHt = frame.activeHt;
      if (!frame.isScopeRoot && (n.kind === 'FunctionDecl' || n.kind === 'ClassMethod' || n.kind === 'ClassDecl')) {
        activeHt = new Map();
      }
      if (n.kind === 'AssignStmt' && n.operator === '=') {
        const tv = unwrapTargetVar(n.target);
        if (tv && (!tv.scope || tv.scope.toLowerCase() === 'local')) {
          const vk = tv.name.toLowerCase();
          const ht = unwrapHashtableValue(n.value);
          if (ht) activeHt.set(vk, ht);
          else activeHt.delete(vk);
        }
      } else if (n.kind === 'CommandExpr' && n.name && !n.invocationOp) {
        for (const arg of n.args) {
          if (arg.isSplat && arg.value?.kind === 'VarExpr' && (!arg.value.scope || arg.value.scope.toLowerCase() === 'local')) {
            const ht = activeHt.get(arg.value.name.toLowerCase());
            if (ht && !out.has(ht)) {
              const resolved = this.index.resolveCommand(n.name, open.doc.uri);
              if (resolved) out.set(ht, resolved.sym);
            }
          }
        }
      }
      scratch.length = 0;
      eachChild(n, (c) => scratch.push(c));
      for (let i = scratch.length - 1; i >= 0; i--) {
        stack.push({ node: scratch[i], activeHt, isScopeRoot: false });
      }
    }
    return out;
  }

  /** Collects call-site `-ParamName` and splatted hashtable key references to a function's parameter inside `open` in O(N). */
  private collectParamCallSiteRefs(open: OpenDoc, cmdSym: Sym, paramName: string, out: RefHit[], forRename = false): void {
    const cmdKey = cmdSym.key;
    const paramKey = paramName.toLowerCase();
    const allCmdParams = allCommandParams(cmdSym);
    const targetParam = allCmdParams.find((p) => p.name.toLowerCase() === paramKey);
    const aliasSet = new Set((targetParam?.aliases ?? []).map((a) => a.toLowerCase()));
    const aliasKeys = this.index.aliasesForTarget(cmdKey);
    const matchesCmd = (name: string) => {
      const k = name.includes('\\') ? name.slice(name.indexOf('\\') + 1).toLowerCase() : name.toLowerCase();
      return k === cmdKey || Boolean(aliasKeys?.has(k));
    };
    const matchesParamRaw = (raw: string): boolean => {
      const low = raw.toLowerCase();
      if (low === paramKey) return true;
      if (forRename && aliasSet.has(low)) return false; // never rename a `[Alias(...)]` call site to the param name
      const matched = matchParameter(allCmdParams, raw);
      return matched?.name.toLowerCase() === paramKey;
    };

    const splatBindings = this.buildSplatBindingsInDoc(open);

    walk(open.doc.root, (n, parent) => {
      if (n.kind === 'CommandExpr' && n.name && !n.invocationOp && matchesCmd(n.name)) {
        for (const arg of n.args) {
          if (arg.paramName && arg.paramSpan && matchesParamRaw(arg.paramName)) {
            out.push({ uri: open.doc.uri, start: arg.paramSpan.start, end: arg.paramSpan.end, isWrite: false });
          }
        }
      } else if (n.kind === 'HashEntry' && n.keyIsStatic && matchesParamRaw(n.key)) {
        if (parent?.kind === 'HashtableExpr') {
          const boundCmd = splatBindings.get(parent);
          if (boundCmd && boundCmd.key === cmdKey && boundCmd.uri === cmdSym.uri) {
            out.push({ uri: open.doc.uri, start: n.keySpan.start, end: n.keySpan.end, isWrite: true });
          }
        }
      }
    });
  }

  private collectScopeVarRefs(open: OpenDoc, scopeNode: AstNode, key: string, out: RefHit[]): void {
    walk(scopeNode, (n, parent) => {
      if (n !== scopeNode) {
        if (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl') return false;
        if (n.kind === 'ScriptBlockExpr' && n.body !== scopeNode && n.body.paramBlock && this.localsIn(open, n.body).has(key)) {
          return false;
        }
      }
      if (n.kind === 'Parameter' && n.name.toLowerCase() === key) {
        out.push({ uri: open.doc.uri, start: n.nameSpan.start, end: n.nameSpan.end, isWrite: true });
      } else if (n.kind === 'VarExpr' && n.name.toLowerCase() === key) {
        const sc = n.scope?.toLowerCase();
        if (sc && sc !== 'local' && sc !== 'using') return;
        const isWrite = (parent?.kind === 'AssignStmt' && unwrapTargetVar(parent.target) === n)
          || (parent?.kind === 'ForEachStmt' && parent.variable === n)
          || (parent?.kind === 'UnaryExpr' && (parent.operator === '++' || parent.operator === '--'));
        out.push({ uri: open.doc.uri, start: n.start, end: n.end, isWrite });
      }
      return;
    });
  }

  /** Finds scope- and lineage-accurate references to `target` within `open`. */
  referencesInDoc(open: OpenDoc, target: ResolvedTarget, opts?: { forRename?: boolean }): RefHit[] {
    const out: RefHit[] = [];
    const forRename = Boolean(opts?.forRename);

    if (target.kind === 'local') {
      if (open.doc.uri === target.local.uri) {
        this.collectScopeVarRefs(open, target.local.scopeNode, target.local.key, out);
      }
      if (target.local.isParam && target.local.ownerCmd && !target.local.ownerCmd.isStub) {
        this.collectParamCallSiteRefs(open, target.local.ownerCmd, target.local.name, out, forRename);
      }
      return out;
    }

    if (target.kind === 'param') {
      if (target.cmd.isStub) return out;
      if (open.doc.uri === target.cmd.uri) {
        walk(open.doc.root, (n) => {
          if (n.kind === 'FunctionDecl' && n.nameSpan.start === target.cmd.nameStart) {
            this.collectScopeVarRefs(open, n, target.param.name.toLowerCase(), out);
            return false;
          }
          return;
        });
      }
      this.collectParamCallSiteRefs(open, target.cmd, target.param.name, out, forRename);
      return out;
    }

    if (target.kind === 'objprop') {
      const propKey = target.propName.toLowerCase();
      const rawStripped = target.owner.replace(/^\$\{?|\}$/g, '');
      const colonIdx = rawStripped.indexOf(':');
      const ownerName = (colonIdx >= 0 ? rawStripped.slice(colonIdx + 1) : rawStripped).toLowerCase();
      if (target.uri === open.doc.uri && target.keySpan) {
        out.push({ uri: open.doc.uri, start: target.keySpan.start, end: target.keySpan.end, isWrite: true });
      }
      const rootNode = target.ownerScope && target.uri === open.doc.uri ? target.ownerScope : open.doc.root;
      const isRootOwner = rootNode === open.doc.root;
      walk(rootNode, (n, parent) => {
        if (n !== rootNode) {
          if (n.kind === 'ClassDecl') return false;
          if (n.kind === 'FunctionDecl' || n.kind === 'ClassMethod') {
            if (!isRootOwner || this.localsIn(open, n).has(ownerName)) return false;
          }
        }
        if (n.kind === 'MemberExpr' && !n.isStatic && n.member.toLowerCase() === propKey && n.object.kind === 'VarExpr') {
          if (n.object.name.toLowerCase() === ownerName) {
            const isWrite = parent?.kind === 'AssignStmt' && parent.target === n;
            out.push({ uri: open.doc.uri, start: n.memberSpan.start, end: n.memberSpan.end, isWrite });
          }
        }
        return;
      });
      return out;
    }

    if (target.kind !== 'sym') return out;
    const sym = target.sym;
    const key = sym.key;

    if (sym.kind === 'function' || sym.kind === 'filter') {
      walk(open.doc.root, (n) => {
        if (n.kind === 'FunctionDecl' && n.name.toLowerCase() === key) {
          out.push({ uri: open.doc.uri, start: n.nameSpan.start, end: n.nameSpan.end, isWrite: true });
        } else if (n.kind === 'CommandExpr' && n.name && !n.name.startsWith('.') && !n.name.includes('/') && !/\.ps[dm]?1$/i.test(n.name)) {
          const slash = n.name.indexOf('\\');
          const cmdKey = (slash > 0 ? n.name.slice(slash + 1) : n.name).toLowerCase();
          if (cmdKey === key) {
            let start = n.nameSpan.start;
            let end = n.nameSpan.end;
            if (slash > 0) {
              const rawText = open.doc.text.slice(n.nameSpan.start, n.nameSpan.end);
              const quoteOff = (rawText.startsWith("'") && rawText.endsWith("'"))
                || (rawText.startsWith('"') && rawText.endsWith('"'))
                ? 1
                : 0;
              const slashInRaw = rawText.indexOf('\\', quoteOff);
              if (slashInRaw >= quoteOff) {
                start = n.nameSpan.start + slashInRaw + 1;
                end = n.nameSpan.end - quoteOff;
              }
            }
            out.push({ uri: open.doc.uri, start, end, isWrite: false });
          }
        }
      });
      return out;
    }

    if (sym.kind === 'class' || sym.kind === 'enum') {
      walk(open.doc.root, (n) => {
        if (n.kind === 'ClassDecl' && n.name.toLowerCase() === key) {
          out.push({ uri: open.doc.uri, start: n.nameSpan.start, end: n.nameSpan.end, isWrite: true });
          for (const m of n.methods) {
            if (m.isConstructor && m.name.toLowerCase() === key) {
              out.push({ uri: open.doc.uri, start: m.nameSpan.start, end: m.nameSpan.end, isWrite: true });
            }
          }
        } else if (n.kind === 'EnumDecl' && n.name.toLowerCase() === key) {
          out.push({ uri: open.doc.uri, start: n.nameSpan.start, end: n.nameSpan.end, isWrite: true });
        } else if (n.kind === 'TypeNode') {
          const base = normalizeTypeName(n.baseName || n.text).toLowerCase();
          if (base === key) {
            // Use baseNameSpan so `[User]` / `[User[]]` / `[List[User]]` keep brackets intact on rename!
            out.push({ uri: open.doc.uri, start: n.baseNameSpan.start, end: n.baseNameSpan.end, isWrite: false });
          }
        }
      });
      return out;
    }

    if (sym.kind === 'method' || sym.kind === 'property' || sym.kind === 'enumMember') {
      const containerKey = sym.container?.toLowerCase();
      // Build set of related types: target class + subtypes + ONLY ancestors that actually declare this member (never blindly add `object`!)
      const relatedTypes = new Set<string>();
      if (containerKey) {
        relatedTypes.add(containerKey);
        if (!sym.isConstructor) {
          for (const base of this.index.lineage(containerKey)) {
            if (base.key === containerKey) continue;
            const bFile = this.index.files.get(base.uri);
            const bMembers = bFile?.membersByContainer.get(base.key);
            if (bMembers?.some((m) => m.kind === sym.kind && m.key === key && Boolean(m.isStatic) === Boolean(sym.isStatic))) {
              relatedTypes.add(base.key);
            }
          }
          for (const sub of this.index.subtypesOf(containerKey)) relatedTypes.add(sub.key);
        }
      }

      const stack: Array<{ node: AstNode; parent?: AstNode; curClass?: ClassDecl; curScope: AstNode; pipeTy?: string }> = [
        { node: open.doc.root, curScope: open.doc.root },
      ];
      const scratch: AstNode[] = [];
      while (stack.length > 0) {
        const { node, parent, curClass, curScope, pipeTy } = stack.pop()!;
        const nextClass = node.kind === 'ClassDecl' ? node : curClass;
        const nextScope = node.kind === 'FunctionDecl' || node.kind === 'ClassMethod'
          ? node
          : node.kind === 'ScriptBlockExpr' && node.body.paramBlock
            ? node.body
            : curScope;

        if (node.kind === 'PipelineStmt' || node.kind === 'PipelineExpr') {
          const locals = this.localsIn(open, nextScope, nextClass);
          const stagePipes: Array<string | undefined> = new Array(node.elements.length);
          let curPipe = pipeTy;
          for (let k = 0; k < node.elements.length; k++) {
            stagePipes[k] = k > 0 ? curPipe : pipeTy;
            if (k + 1 < node.elements.length) {
              curPipe = this.inferSinglePipelineStage(open, node.elements[k], curPipe, locals, nextClass);
            }
          }
          for (let k = node.elements.length - 1; k >= 0; k--) {
            stack.push({ node: node.elements[k], parent: node, curClass: nextClass, curScope: nextScope, pipeTy: stagePipes[k] });
          }
          continue;
        }

        if (node.kind === 'ClassDecl' && (!containerKey || relatedTypes.has(node.name.toLowerCase()))) {
          if (sym.kind === 'method') {
            for (const m of node.methods) {
              if (m.name.toLowerCase() === key && Boolean(m.isStatic) === Boolean(sym.isStatic) && Boolean(m.isConstructor) === Boolean(sym.isConstructor)) {
                out.push({ uri: open.doc.uri, start: m.nameSpan.start, end: m.nameSpan.end, isWrite: true });
              }
            }
          } else if (sym.kind === 'property') {
            for (const p of node.properties) {
              if (p.name.toLowerCase() === key && Boolean(p.isStatic) === Boolean(sym.isStatic)) {
                out.push({ uri: open.doc.uri, start: p.nameSpan.start, end: p.nameSpan.end, isWrite: true });
              }
            }
          }
        } else if (node.kind === 'EnumDecl' && sym.kind === 'enumMember' && (!containerKey || node.name.toLowerCase() === containerKey)) {
          for (const em of node.members) {
            if (em.name.toLowerCase() === key) {
              out.push({ uri: open.doc.uri, start: em.nameSpan.start, end: em.nameSpan.end, isWrite: true });
            }
          }
        } else if (node.kind === 'MemberExpr') {
          const isCtorCall = Boolean(sym.isConstructor) && node.isStatic && node.member.toLowerCase() === 'new';
          const isNormalMember = !sym.isConstructor && node.member.toLowerCase() === key && Boolean(node.isStatic) === Boolean(sym.isStatic);
          if (isCtorCall || isNormalMember) {
            const locals = this.localsIn(open, nextScope, nextClass);
            const objType = node.object.kind === 'TypeNode'
              ? normalizeTypeName(node.object.text)
              : this.inferExprType(open, node.object, locals, 0, nextClass, pipeTy);
            if (objType) {
              const objSym = this.index.resolveType(objType);
              if (objSym && (!containerKey || relatedTypes.has(objSym.key))) {
                const isWrite = !isCtorCall && parent?.kind === 'AssignStmt' && parent.target === node;
                out.push({ uri: open.doc.uri, start: node.memberSpan.start, end: node.memberSpan.end, isWrite });
              }
            }
          }
        }

        const nextPipe = node.kind === 'CatchClause' ? 'errorrecord' : pipeTy;
        scratch.length = 0;
        eachChild(node, (c) => scratch.push(c));
        for (let i = scratch.length - 1; i >= 0; i--) {
          stack.push({ node: scratch[i], parent: node, curClass: nextClass, curScope: nextScope, pipeTy: nextPipe });
        }
      }
      return out;
    }

    if (sym.kind === 'variable' || sym.kind === 'parameter') {
      const symScope = sym.scope; // 'script' | 'global' | undefined
      // If another file declares its own script-level `$Var`, unscoped `$Var` in that file does NOT refer to `$global:Var`
      const initialShadowed = symScope === 'global' && open.doc.uri !== sym.uri && open.info.varsByKey.has(key);
      const stack: Array<{ node: AstNode; parent?: AstNode; shadowed: boolean; curClass?: ClassDecl }> = [
        { node: open.doc.root, shadowed: initialShadowed },
      ];
      const scratch: AstNode[] = [];
      const pushChildren = (node: AstNode, nextShadowed: boolean, nextClass?: ClassDecl) => {
        scratch.length = 0;
        eachChild(node, (c) => scratch.push(c));
        for (let i = scratch.length - 1; i >= 0; i--) {
          stack.push({ node: scratch[i], parent: node, shadowed: nextShadowed, curClass: nextClass });
        }
      };
      while (stack.length > 0) {
        const { node, parent, shadowed, curClass } = stack.pop()!;
        const nextClass = node.kind === 'ClassDecl' ? node : curClass;
        if (node.kind === 'FunctionDecl' || node.kind === 'ClassMethod') {
          const fnLocals = this.localsIn(open, node, nextClass);
          const isShadowed = fnLocals.has(key);
          pushChildren(node, shadowed || isShadowed, nextClass);
          continue;
        }
        if (node.kind === 'ScriptBlockExpr' && node.body.paramBlock) {
          const sbLocals = this.localsIn(open, node.body, nextClass);
          const isShadowed = sbLocals.has(key);
          pushChildren(node, shadowed || isShadowed, nextClass);
          continue;
        }
        // Only match top-level script `param(...)` in the SAME file, never parameters in other files or functions
        if (node.kind === 'Parameter') {
          if (
            open.doc.uri === sym.uri
            && symScope !== 'global'
            && !shadowed
            && parent?.kind === 'ParamBlock'
            && parent === open.doc.root.paramBlock
            && node.name.toLowerCase() === key
          ) {
            out.push({ uri: open.doc.uri, start: node.nameSpan.start, end: node.nameSpan.end, isWrite: true });
          }
          continue;
        }
        if (node.kind === 'VarExpr' && node.name.toLowerCase() === key) {
          const sc = node.scope?.toLowerCase();
          const matchesExplicit = (sc === 'script' && symScope !== 'global' && open.doc.uri === sym.uri)
            || (sc === 'global' && symScope === 'global');
          const matchesUnscoped = !sc && !shadowed && (symScope === 'global' || open.doc.uri === sym.uri);
          if (matchesExplicit || matchesUnscoped) {
            const isWrite = (parent?.kind === 'AssignStmt' && unwrapTargetVar(parent.target) === node)
              || (parent?.kind === 'ForEachStmt' && parent.variable === node)
              || (parent?.kind === 'UnaryExpr' && (parent.operator === '++' || parent.operator === '--'));
            out.push({ uri: open.doc.uri, start: node.start, end: node.end, isWrite });
          }
        }
        pushChildren(node, shadowed, nextClass);
      }
      return out;
    }

    return out;
  }

  /** Semantic tokens sorted by offset and guaranteed non-overlapping. */
  semanticTokens(open: OpenDoc, rangeStart = 0, rangeEnd = open.doc.text.length): SemanticTokenEntry[] {
    const raw: SemanticTokenEntry[] = [];
    const push = (start: number, end: number, type: number, modifiers = 0) => {
      if (end <= start || end < rangeStart || start > rangeEnd) return;
      raw.push({ start, length: end - start, type, modifiers });
    };

    const stack: Array<{ node: AstNode; parent?: AstNode; paramSet: ReadonlySet<string>; writeVar?: VarExpr }> = [
      { node: open.doc.root, paramSet: new Set() },
    ];
    const scratch: AstNode[] = [];
    while (stack.length > 0) {
      const { node: n, parent, paramSet, writeVar } = stack.pop()!;
      if (n.end < rangeStart || n.start > rangeEnd) continue;

      let nextParams = paramSet;
      let nextWriteVar = writeVar;
      if (n.kind === 'AssignStmt') {
        nextWriteVar = unwrapTargetVar(n.target);
      } else if (n.kind === 'FunctionDecl') {
        const s = new Set<string>();
        for (const p of n.headerParams) s.add(p.name.toLowerCase());
        if (n.body.paramBlock) for (const p of n.body.paramBlock.params) s.add(p.name.toLowerCase());
        nextParams = s;
        if (n.name) {
          const sym = open.info.byStart.get(n.nameSpan.start);
          push(n.nameSpan.start, n.nameSpan.end, 5, 1 | (sym?.isDeprecated ? 8 : 0));
        }
      } else if (n.kind === 'ClassMethod') {
        const s = new Set<string>();
        for (const p of n.params) s.add(p.name.toLowerCase());
        nextParams = s;
        push(n.nameSpan.start, n.nameSpan.end, 6, 1 | (n.isStatic ? 4 : 0));
      } else if (n.kind === 'ScriptBlockExpr' && n.body.paramBlock) {
        const s = new Set<string>();
        for (const p of n.body.paramBlock.params) s.add(p.name.toLowerCase());
        nextParams = s;
      } else if (n.kind === 'ScriptBlock' && n === open.doc.root && n.paramBlock) {
        const s = new Set<string>();
        for (const p of n.paramBlock.params) s.add(p.name.toLowerCase());
        nextParams = s;
      } else if (n.kind === 'ClassDecl') {
        nextParams = new Set();
        if (n.name) {
          const sym = open.info.byStart.get(n.nameSpan.start);
          push(n.nameSpan.start, n.nameSpan.end, 2, 1 | (sym?.isDeprecated ? 8 : 0));
        }
      } else if (n.kind === 'EnumDecl' && n.name) {
        push(n.nameSpan.start, n.nameSpan.end, 3, 1);
      } else if (n.kind === 'EnumMember') {
        push(n.nameSpan.start, n.nameSpan.end, 4, 1 | 2);
      } else if (n.kind === 'ClassProperty') {
        push(n.nameSpan.start, n.nameSpan.end, 7, 1 | (n.isStatic ? 4 : 0));
      } else if (n.kind === 'Parameter') {
        push(n.nameSpan.start, n.nameSpan.end, 9, 1);
      } else if (n.kind === 'TypeNode' && n.baseNameSpan.end > n.baseNameSpan.start) {
        const ty = this.index.resolveType(n.baseName || n.text);
        const tokType = ty?.kind === 'enum' ? 3 : ty?.kind === 'class' ? 2 : 1;
        push(n.baseNameSpan.start, n.baseNameSpan.end, tokType, ty?.isStub ? 16 : 0);
      } else if (n.kind === 'Attribute') {
        push(n.nameSpan.start, n.nameSpan.end, 1, 0);
      } else if (n.kind === 'CommandExpr' && n.name && !n.invocationOp) {
        const res = this.index.resolveCommand(n.name, open.doc.uri);
        if (res) {
          let mods = res.sym.isStub ? 16 : 0;
          if (res.sym.isDeprecated) mods |= 8;
          push(n.nameSpan.start, n.nameSpan.end, 5, mods);
        }
      } else if (n.kind === 'CommandArg' && n.paramSpan) {
        push(n.paramSpan.start, n.paramSpan.end, 9, 0);
      } else if (n.kind === 'MemberExpr' && n.member) {
        let tokType = n.isCall ? 6 : 7;
        let mods = n.isStatic ? 4 : 0;
        if (n.isStatic && !n.isCall && n.object.kind === 'TypeNode') {
          const ty = this.index.resolveType(n.object.text);
          if (ty?.kind === 'enum') {
            tokType = 4; // enumMember
            mods |= 2; // readonly
          }
        }
        push(n.memberSpan.start, n.memberSpan.end, tokType, mods);
      } else if (n.kind === 'VarExpr') {
        const lower = n.name.toLowerCase();
        const isAuto = !n.scope && AUTOMATIC_VAR_MAP.has(lower);
        const isParamUse = (!n.scope || n.scope.toLowerCase() === 'local') && paramSet.has(lower);
        const isWrite = n === writeVar
          || (parent?.kind === 'ForEachStmt' && parent.variable === n)
          || (parent?.kind === 'UnaryExpr' && (parent.operator === '++' || parent.operator === '--'));
        let mods = isAuto ? (2 | 16) : 0;
        if (isWrite) mods |= 32; // modification
        push(n.start, n.end, isParamUse ? 9 : 8, mods);
      }

      if (n.kind === 'AssignStmt') {
        stack.push({ node: n.value, parent: n, paramSet: nextParams, writeVar: undefined });
        stack.push({ node: n.target, parent: n, paramSet: nextParams, writeVar: nextWriteVar });
      } else {
        const childWriteVar = n.kind === 'CastExpr' || n.kind === 'AttributedExpr' || n.kind === 'ParenExpr' ? nextWriteVar : undefined;
        scratch.length = 0;
        eachChild(n, (c) => scratch.push(c));
        for (let i = scratch.length - 1; i >= 0; i--) {
          stack.push({ node: scratch[i], parent: n, paramSet: nextParams, writeVar: childWriteVar });
        }
      }
    }

    raw.sort((a, b) => a.start - b.start || b.length - a.length);
    const clean: SemanticTokenEntry[] = [];
    let lastEnd = -1;
    for (const item of raw) {
      if (item.start >= lastEnd) {
        clean.push(item);
        lastEnd = item.start + item.length;
      }
    }
    return clean;
  }

  /**
   * Single-pass, O(N) stack-tracked inlay hints for positional parameter names,
   * inferred variable types, and pipeline `$_` types (zero `pathAt` calls inside walk!).
   */
  inlayHints(
    open: OpenDoc,
    rangeStart: number,
    rangeEnd: number,
    opts: { parameterNames: 'none' | 'literals' | 'all'; variableTypes: boolean; pipelineTypes: boolean },
  ): InlayHintEntry[] {
    const out: InlayHintEntry[] = [];
    if (opts.parameterNames === 'none' && !opts.variableTypes && !opts.pipelineTypes) return out;

    interface WalkCtx {
      scope: AstNode;
      cls?: ClassDecl;
      pipelineType?: string;
    }

    const stack: Array<{ node: AstNode; parent?: AstNode; ctx: WalkCtx }> = [
      { node: open.doc.root, ctx: { scope: open.doc.root } },
    ];
    const scratch: AstNode[] = [];
    while (stack.length > 0) {
      const { node: n, parent, ctx } = stack.pop()!;
      if (n.end < rangeStart || n.start > rangeEnd) continue;

      let nextCtx = ctx;
      if (n.kind === 'ClassDecl') {
        nextCtx = { ...ctx, cls: n };
      } else if (n.kind === 'FunctionDecl' || n.kind === 'ClassMethod') {
        nextCtx = { ...ctx, scope: n, pipelineType: undefined };
      } else if (n.kind === 'CatchClause') {
        nextCtx = { ...ctx, pipelineType: 'errorrecord' };
      } else if (n.kind === 'SwitchStmt') {
        const locals = this.localsIn(open, ctx.scope, ctx.cls);
        const subjType = unwrapElementType(this.inferExprType(open, n.subject, locals, 0, ctx.cls));
        const clauseCtx = { ...ctx, pipelineType: subjType ?? ctx.pipelineType };
        for (let i = n.clauses.length - 1; i >= 0; i--) {
          stack.push({ node: n.clauses[i], parent: n, ctx: clauseCtx });
        }
        stack.push({ node: n.subject, parent: n, ctx });
        continue;
      } else if (n.kind === 'NamedBlock' && n.blockKind === 'process' && ctx.scope.kind === 'FunctionDecl') {
        const fnSym = open.info.byStart.get(ctx.scope.nameSpan.start);
        const pipeParam = fnSym?.params?.find((p) => p.valueFromPipeline && p.type);
        if (pipeParam?.type) {
          nextCtx = { ...ctx, pipelineType: unwrapElementType(pipeParam.type) };
        }
      } else if (n.kind === 'PipelineStmt' || n.kind === 'PipelineExpr') {
        const pipeNode: PipelineStmt | PipelineExpr = n;
        const needPipe = opts.pipelineTypes || opts.variableTypes;
        const locals = needPipe ? this.localsIn(open, ctx.scope, ctx.cls) : undefined;
        const stagePipes: Array<string | undefined> = new Array(pipeNode.elements.length);
        let curPipe = ctx.pipelineType;
        for (let k = 0; k < pipeNode.elements.length; k++) {
          stagePipes[k] = k > 0 && needPipe ? curPipe : ctx.pipelineType;
          if (needPipe && k + 1 < pipeNode.elements.length) {
            curPipe = this.inferSinglePipelineStage(open, pipeNode.elements[k], curPipe, locals, ctx.cls);
          }
        }
        for (let k = pipeNode.elements.length - 1; k >= 0; k--) {
          const el = pipeNode.elements[k];
          if (el.end >= rangeStart && el.start <= rangeEnd) {
            stack.push({ node: el, parent: pipeNode, ctx: { ...ctx, pipelineType: stagePipes[k] } });
          }
        }
        continue;
      }

      if (opts.parameterNames !== 'none' && n.kind === 'CommandExpr' && n.name && !n.invocationOp && n.args.length > 0) {
        // Fast-skip commands that have no candidate positional arguments
        const hasPositionalCandidate = n.args.some((a) => !a.isSplat && !a.isRedirection && (!a.paramName || a.value !== undefined));
        if (hasPositionalCandidate) {
          const res = this.index.resolveCommand(n.name, open.doc.uri);
          const params = res?.sym.params;
          if (params && params.length > 0) {
            const allCmdParams = allCommandParams(res.sym);
            const boundNamed = new Set<string>();
            for (const arg of n.args) {
              if (arg.paramName) {
                const m = matchParameter(allCmdParams, arg.paramName);
                if (m) boundNamed.add(m.name.toLowerCase());
              }
            }
            const explicitOnly = Boolean(res.sym.isStub || res.sym.positionalBinding === false);
            const posParams = orderedPositionalParams(params, boundNamed, explicitOnly);
            let posIdx = 0;
            for (const arg of n.args) {
              if (arg.isSplat || arg.isRedirection) continue;
              let posVal: Expr | undefined;
              if (!arg.paramName) {
                posVal = arg.value;
              } else {
                const matched = matchParameter(allCmdParams, arg.paramName);
                if (matched?.isSwitch && arg.value && arg.paramSpan && open.doc.text.charCodeAt(arg.paramSpan.end) !== 58) {
                  posVal = arg.value;
                }
              }
              if (!posVal) continue;
              const p = posParams[posIdx++];
              if (!p) continue;
              if (opts.parameterNames === 'literals' && posVal.kind !== 'LiteralExpr') continue;
              if (posVal.start >= rangeStart && posVal.start <= rangeEnd) {
                out.push({ offset: posVal.start, label: `-${p.name}:`, kind: 'parameter' });
              }
            }
          }
        }
      }

      if (opts.variableTypes && n.kind === 'AssignStmt' && n.operator === '=') {
        let targetVar: Expr = n.target;
        let hasExplicitCast = false;
        while (targetVar.kind === 'AttributedExpr' || targetVar.kind === 'CastExpr') {
          if (targetVar.kind === 'CastExpr') hasExplicitCast = true;
          targetVar = targetVar.expr;
        }
        if (!hasExplicitCast && targetVar.kind === 'VarExpr' && !targetVar.scope) {
          const locals = this.localsIn(open, nextCtx.scope, nextCtx.cls);
          const inferred = this.inferExprType(open, n.value, locals, 0, nextCtx.cls, nextCtx.pipelineType);
          if (inferred && targetVar.end >= rangeStart && targetVar.end <= rangeEnd) {
            out.push({ offset: targetVar.end, label: `: [${inferred}]`, kind: 'type' });
          }
        }
      }

      if (opts.pipelineTypes && n.kind === 'VarExpr' && !n.scope && (n.name === '_' || n.name.toLowerCase() === 'psitem')) {
        if (parent?.kind !== 'MemberExpr' || parent.object === n) {
          const pt = nextCtx.pipelineType;
          if (pt && n.end >= rangeStart && n.end <= rangeEnd) {
            out.push({ offset: n.end, label: `: [${pt}]`, kind: 'type' });
          }
        }
      }

      scratch.length = 0;
      eachChild(n, (c) => scratch.push(c));
      for (let i = scratch.length - 1; i >= 0; i--) {
        stack.push({ node: scratch[i], parent: n, ctx: nextCtx });
      }
    }
    return out;
  }

  /** Finds overridden base method for a PowerShell class method in O(H) time. */
  overriddenMethod(sym: Sym): Sym | undefined {
    if (sym.kind !== 'method' || !sym.container || sym.isConstructor || sym.isStatic) return undefined;
    const arity = sym.params?.length ?? 0;
    const chain = this.index.lineage(sym.container);
    for (let i = 1; i < chain.length; i++) {
      const base = chain[i];
      const file = this.index.files.get(base.uri);
      if (!file) continue;
      const members = file.membersByContainer.get(base.key);
      const found = members?.find((s) => s.kind === 'method' && !s.isStatic && !s.isConstructor && s.key === sym.key && (s.params?.length ?? 0) === arity);
      if (found) return found;
    }
    return undefined;
  }

  /** Outgoing function, cmdlet, and workspace method calls inside `sym`'s declaration body (pruning nested decls). */
  outgoingCalls(open: OpenDoc, sym: Sym): { target: Sym; span: Span }[] {
    const out: { target: Sym; span: Span }[] = [];
    const stack: Array<{ node: AstNode; curClass?: ClassDecl; curScope: AstNode; pipeTy?: string }> = [
      { node: open.doc.root, curScope: open.doc.root },
    ];
    const scratch: AstNode[] = [];
    while (stack.length > 0) {
      const { node: n, curClass, curScope, pipeTy } = stack.pop()!;
      if (n.end < sym.start || n.start > sym.end) continue;
      // Prune nested function/class declarations inside `sym`'s body so their calls are not attributed to `sym`
      if (n.start > sym.start && (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl')) continue;

      const nextClass = n.kind === 'ClassDecl' ? n : curClass;
      const nextScope = n.kind === 'FunctionDecl' || n.kind === 'ClassMethod' ? n : curScope;

      if (n.kind === 'PipelineStmt' || n.kind === 'PipelineExpr') {
        const locals = this.localsIn(open, nextScope, nextClass);
        const stagePipes: Array<string | undefined> = new Array(n.elements.length);
        let curPipe = pipeTy;
        for (let k = 0; k < n.elements.length; k++) {
          stagePipes[k] = k > 0 ? curPipe : pipeTy;
          if (k + 1 < n.elements.length) {
            curPipe = this.inferSinglePipelineStage(open, n.elements[k], curPipe, locals, nextClass);
          }
        }
        for (let k = n.elements.length - 1; k >= 0; k--) {
          stack.push({ node: n.elements[k], curClass: nextClass, curScope: nextScope, pipeTy: stagePipes[k] });
        }
        continue;
      }

      if (n.start >= sym.start && n.end <= sym.end) {
        if (n.kind === 'CommandExpr' && n.name && !n.invocationOp) {
          const res = this.index.resolveCommand(n.name, open.doc.uri);
          if (res && !res.sym.isStub) {
            out.push({ target: res.sym, span: n.nameSpan });
          }
        } else if (n.kind === 'MemberExpr' && n.isCall && n.member) {
          const locals = this.localsIn(open, nextScope, nextClass);
          const objType = n.object.kind === 'TypeNode'
            ? normalizeTypeName(n.object.text)
            : this.inferExprType(open, n.object, locals, 0, nextClass, pipeTy);
          if (objType) {
            const mem = n.isStatic && n.member.toLowerCase() === 'new'
              ? this.index.methodOverloads(objType, 'new', true)[0]
              : this.index.memberOf(objType, n.member, n.isStatic);
            if (mem && !mem.isStub && mem.kind === 'method') {
              out.push({ target: mem, span: n.memberSpan });
            }
          }
        }
      }
      const nextPipe = n.kind === 'CatchClause' ? 'errorrecord' : pipeTy;
      scratch.length = 0;
      eachChild(n, (c) => scratch.push(c));
      for (let i = scratch.length - 1; i >= 0; i--) {
        stack.push({ node: scratch[i], curClass: nextClass, curScope: nextScope, pipeTy: nextPipe });
      }
    }
    return out;
  }

  /** Incoming callers (functions AND class methods) of `target` (function, filter, or method) found inside `open`. */
  incomingCallsInDoc(open: OpenDoc, target: Sym): { caller: Sym; span: Span }[] {
    const out: { caller: Sym; span: Span }[] = [];
    if (target.kind !== 'function' && target.kind !== 'filter' && target.kind !== 'method') return out;
    const targetKey = target.key;
    const targetContainer = target.container?.toLowerCase();
    const aliasKeys = (target.kind === 'function' || target.kind === 'filter')
      ? this.index.aliasesForTarget(targetKey)
      : undefined;

    const scanBody = (body: AstNode, callerSym: Sym, scopeNode: AstNode, curClass?: ClassDecl) => {
      const locals = this.localsIn(open, scopeNode, curClass);
      const scanStack: Array<{ node: AstNode; pipeTy: string | undefined }> = [{ node: body, pipeTy: undefined }];
      const scanScratch: AstNode[] = [];
      while (scanStack.length > 0) {
        const { node: inner, pipeTy } = scanStack.pop()!;
        if (inner !== body && (inner.kind === 'FunctionDecl' || inner.kind === 'ClassMethod' || inner.kind === 'ClassDecl')) {
          continue;
        }
        if (inner.kind === 'PipelineStmt' || inner.kind === 'PipelineExpr') {
          const stagePipes: Array<string | undefined> = new Array(inner.elements.length);
          let curPipe = pipeTy;
          for (let k = 0; k < inner.elements.length; k++) {
            stagePipes[k] = k > 0 ? curPipe : pipeTy;
            if (k + 1 < inner.elements.length) {
              curPipe = this.inferSinglePipelineStage(open, inner.elements[k], curPipe, locals, curClass);
            }
          }
          for (let k = inner.elements.length - 1; k >= 0; k--) {
            scanStack.push({ node: inner.elements[k], pipeTy: stagePipes[k] });
          }
          continue;
        }
        if ((target.kind === 'function' || target.kind === 'filter') && inner.kind === 'CommandExpr' && !inner.invocationOp) {
          const cmdKey = inner.name.includes('\\') ? inner.name.slice(inner.name.indexOf('\\') + 1).toLowerCase() : inner.name.toLowerCase();
          if (cmdKey === targetKey || aliasKeys?.has(cmdKey)) {
            out.push({ caller: callerSym, span: inner.nameSpan });
          }
        } else if (target.kind === 'method' && inner.kind === 'MemberExpr' && inner.isCall) {
          const isCtorMatch = Boolean(target.isConstructor) && inner.isStatic && inner.member.toLowerCase() === 'new';
          const isMethodMatch = !target.isConstructor && inner.member.toLowerCase() === targetKey && Boolean(inner.isStatic) === Boolean(target.isStatic);
          if (isCtorMatch || isMethodMatch) {
            const objType = inner.object.kind === 'TypeNode'
              ? normalizeTypeName(inner.object.text)
              : this.inferExprType(open, inner.object, locals, 0, curClass, pipeTy);
            if (objType) {
              const objSym = this.index.resolveType(objType);
              if (objSym && (!targetContainer || objSym.key === targetContainer || (!isCtorMatch && this.index.lineage(objSym.key).some((b) => b.key === targetContainer)))) {
                out.push({ caller: callerSym, span: inner.memberSpan });
              }
            }
          }
        }
        const nextPipe = inner.kind === 'CatchClause' ? 'errorrecord' : pipeTy;
        scanScratch.length = 0;
        eachChild(inner, (c) => scanScratch.push(c));
        for (let i = scanScratch.length - 1; i >= 0; i--) {
          scanStack.push({ node: scanScratch[i], pipeTy: nextPipe });
        }
      }
    };

    const callerStack: Array<{ node: AstNode; curClass?: ClassDecl }> = [{ node: open.doc.root }];
    const callerScratch: AstNode[] = [];
    while (callerStack.length > 0) {
      const { node: n, curClass } = callerStack.pop()!;
      const nextClass = n.kind === 'ClassDecl' ? n : curClass;
      if (n.kind === 'FunctionDecl') {
        const callerSym = open.info.byStart.get(n.nameSpan.start);
        if (callerSym) scanBody(n.body, callerSym, n, nextClass);
      } else if (n.kind === 'ClassMethod') {
        const callerSym = open.info.byStart.get(n.nameSpan.start);
        if (callerSym) scanBody(n.body, callerSym, n, nextClass);
      }
      callerScratch.length = 0;
      eachChild(n, (c) => callerScratch.push(c));
      for (let i = callerScratch.length - 1; i >= 0; i--) {
        callerStack.push({ node: callerScratch[i], curClass: nextClass });
      }
    }
    return out;
  }

  /** Returns CodeLens anchors for functions, classes, and methods in `open`. */
  codeLensAnchors(
    open: OpenDoc,
    opts: { references: boolean; implementations: boolean; overrides: boolean },
  ): CodeLensEntry[] {
    const out: CodeLensEntry[] = [];
    for (const s of open.info.symbols) {
      if (s.kind === 'function' || s.kind === 'filter' || s.kind === 'class' || s.kind === 'enum' || s.kind === 'method') {
        if (opts.references) {
          out.push({ start: s.nameStart, end: s.nameEnd, kind: 'references', sym: s });
        }
        if (opts.implementations && s.kind === 'class') {
          const subs = this.index.subtypesOf(s.name);
          if (subs.length > 0) {
            out.push({ start: s.nameStart, end: s.nameEnd, kind: 'implementations', sym: s });
          }
        }
        if (opts.overrides && s.kind === 'method') {
          const base = this.overriddenMethod(s);
          if (base) {
            out.push({ start: s.nameStart, end: s.nameEnd, kind: 'overrides', sym: s, target: base });
          }
        }
      }
    }
    return out;
  }

  /** Fuzzy workspace symbol search helper. */
  workspaceSymbols(query: string, limit = 150): Sym[] {
    return this.index.search(query, limit);
  }

  /** Returns the qualified name at `offset` (e.g. `UserService.Greet` or `Get-UserProfile`). */
  qualifiedName(open: OpenDoc, offset: number): string | undefined {
    const res = this.resolve(open, offset);
    if (!res) return undefined;
    if (res.kind === 'sym') return res.sym.fqn;
    if (res.kind === 'local') return `$${res.local.name}`;
    if (res.kind === 'autovar') return `$${res.info.name}`;
    if (res.kind === 'param') return `${res.cmd.name} -${res.param.name}`;
    if (res.kind === 'objprop') return `${res.owner}.${res.propName}`;
    if (res.kind === 'env') return `$env:${res.name}`;
    if (res.kind === 'operator') return res.op;
    if (res.kind === 'requires') return `#Requires ${res.directive.flag}`;
    return undefined;
  }
}

export { fuzzyScore };
