/**
 * Pure PowerShell quick fixes, source actions, and refactorings.
 * Returns UTF-16 offset edits with zero `vscode` imports.
 */
import type {
  AssignStmt,
  AstNode,
  BinaryExpr,
  CatchClause,
  CommandExpr,
  Expr,
  FunctionDecl,
  HashEntry,
  HashtableExpr,
  IfStmt,
  IndexExpr,
  LiteralExpr,
  MemberExpr,
  NamedBlockNode,
  ParameterNode,
  PipelineChainStmt,
  ScriptBlockNode,
  ScriptDoc,
  Span,
  Stmt,
  TernaryExpr,
  VarExpr,
} from './ast';
import { pathAt, walk } from './ast';
import type { Problem } from './checks';
import type { TextEdit } from './format';
import { parseHelpComment } from './helpdoc';
import type { Index } from './index';
import type { OpenDoc } from './service';
import { normalizeAttributeName } from './symbols';

export interface CodeActionItem {
  title: string;
  kind: 'quickfix' | 'refactor' | 'source.organizeImports' | 'source.fixAll';
  isPreferred?: boolean;
  edits: TextEdit[];
  problem?: Problem;
}

const INVERT_OP: Record<string, string> = {
  '-eq': '-ne', '-ne': '-eq',
  '-ieq': '-ine', '-ine': '-ieq',
  '-ceq': '-cne', '-cne': '-ceq',
  '-lt': '-ge', '-ge': '-lt',
  '-gt': '-le', '-le': '-gt',
  '-ilt': '-ige', '-ige': '-ilt',
  '-igt': '-ile', '-ile': '-igt',
  '-clt': '-cge', '-cge': '-clt',
  '-cgt': '-cle', '-cle': '-cgt',
  '-like': '-notlike', '-notlike': '-like',
  '-ilike': '-inotlike', '-inotlike': '-ilike',
  '-clike': '-cnotlike', '-cnotlike': '-clike',
  '-match': '-notmatch', '-notmatch': '-match',
  '-imatch': '-inotmatch', '-inotmatch': '-imatch',
  '-cmatch': '-cnotmatch', '-cnotmatch': '-cmatch',
  '-contains': '-notcontains', '-notcontains': '-contains',
  '-icontains': '-inotcontains', '-inotcontains': '-icontains',
  '-ccontains': '-cnotcontains', '-cnotcontains': '-ccontains',
  '-in': '-notin', '-notin': '-in',
  '-iin': '-inotin', '-inotin': '-iin',
  '-cin': '-cnotin', '-cnotin': '-cin',
  '-is': '-isnot', '-isnot': '-is',
};

const STMT_KINDS = new Set([
  'ExprStmt', 'PipelineStmt', 'PipelineChainStmt', 'AssignStmt',
  'ReturnStmt', 'ThrowStmt', 'FlowStmt',
]);

function detectEol(text: string): string {
  const nl = text.indexOf('\n');
  return nl > 0 && text.charCodeAt(nl - 1) === 13 ? '\r\n' : '\n';
}

function lineStartOf(text: string, offset: number): number {
  const nl = text.lastIndexOf('\n', Math.max(0, offset - 1));
  return nl < 0 ? (text.charCodeAt(0) === 0xfeff ? 1 : 0) : nl + 1;
}

function lineIndentOf(text: string, offset: number): string {
  const ls = lineStartOf(text, offset);
  let p = ls;
  while (p < text.length) {
    const ch = text.charCodeAt(p);
    if (ch !== 32 && ch !== 9) break;
    p++;
  }
  return text.slice(ls, p);
}

function fullLineSpan(text: string, start: number, end: number): Span {
  const ls = lineStartOf(text, start);
  let le = text.indexOf('\n', end);
  if (le < 0) le = text.length;
  else le++;
  return { start: ls, end: le };
}

function lineEndOf(text: string, offset: number): number {
  const nl = text.indexOf('\n', offset);
  return nl < 0 ? text.length : nl;
}

function prevLineEndsWithBacktick(text: string, lineStart: number): boolean {
  if (lineStart <= 0) return false;
  const prevEnd = lineStart - 1;
  const prevStart = lineStartOf(text, prevEnd);
  return text.slice(prevStart, prevEnd).trimEnd().endsWith('`');
}

function formatHashValue(text: string, expr: Expr): string {
  const raw = text.slice(expr.start, expr.end).trim();
  // Recursively quote bareword elements inside implicit comma arrays: `Get-Process -Name pwsh, code` -> `@('pwsh', 'code')`
  if (expr.kind === 'ArrayExpr' && !expr.explicit) {
    const items = expr.elements.map((el) => formatHashValue(text, el));
    return `@(${items.join(', ')})`;
  }
  // Unquoted bareword command argument must be quoted inside a hashtable literal
  if (expr.kind === 'LiteralExpr' && expr.litKind === 'string' && !expr.here) {
    const first = raw.charAt(0);
    if (first !== "'" && first !== '"' && first !== '\u2018' && first !== '\u201c') {
      if (expr.parts && expr.parts.length > 0) {
        return `"${raw.replace(/"/g, '""')}"`;
      }
      return `'${raw.replace(/'/g, "''")}'`;
    }
  }
  return raw;
}

/** Expands every known cmdlet alias in `doc` to its full canonical cmdlet name. */
export function expandAllAliases(doc: ScriptDoc, index: Index): TextEdit[] {
  const edits: TextEdit[] = [];
  walk(doc.root, (n) => {
    if (n.kind === 'CommandExpr' && n.name && !n.invocationOp) {
      const lower = n.name.toLowerCase();
      const directFunc = index.byName.get(lower)?.some((s) => s.kind === 'function' || s.kind === 'filter');
      if (directFunc) return;
      const al = index.resolveAlias(lower);
      if (al && al.isStub && al.target.toLowerCase() !== lower) {
        edits.push({ start: n.nameSpan.start, end: n.nameSpan.end, newText: al.target });
      }
    }
  });
  return edits;
}

/** Sorts and deduplicates leading `using` statements (namespace -> assembly -> module), preserving interleaved comments. */
export function organizeUsings(doc: ScriptDoc): TextEdit[] {
  const usings = doc.root.usings;
  if (usings.length <= 1) return [];
  const start = usings[0].start;
  const end = usings[usings.length - 1].end;

  // Preserve comments or #Requires directives interleaved between using statements
  const hasInterleavedComment = doc.comments.some((c) => c.start >= start && c.end <= end);
  if (hasInterleavedComment) return [];

  const eol = detectEol(doc.text);
  const order: Record<string, number> = { namespace: 0, assembly: 1, module: 2, command: 3 };

  const unique = new Map<string, { kind: string; raw: string; target: string; origIdx: number }>();
  let origIdx = 0;
  for (const u of usings) {
    const raw = doc.text.slice(u.start, u.end).trim();
    const key = `${u.usingKind}:${u.target.toLowerCase()}`;
    if (!unique.has(key)) {
      unique.set(key, { kind: u.usingKind, raw, target: u.target.toLowerCase(), origIdx });
    }
    origIdx++;
  }
  // Only sort `using namespace` alphabetically; preserve load order within `using assembly` and `using module`
  const sorted = [...unique.values()]
    .sort((a, b) => {
      const kd = (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
      if (kd !== 0) return kd;
      return a.kind === 'namespace' ? a.target.localeCompare(b.target) : a.origIdx - b.origIdx;
    })
    .map((u) => u.raw)
    .join(eol);

  if (doc.text.slice(start, end) === sorted) return [];
  return [{ start, end, newText: sorted }];
}

function hasStmtByBinarySearch(stmts: readonly Stmt[], target: AstNode): boolean {
  let lo = 0;
  let hi = stmts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = stmts[mid];
    if (s === target) return true;
    if (s.start < target.start) lo = mid + 1;
    else if (s.start > target.start) hi = mid - 1;
    else {
      for (let i = Math.max(0, mid - 2); i <= Math.min(stmts.length - 1, mid + 2); i++) {
        if (stmts[i] === target) return true;
      }
      return false;
    }
  }
  return false;
}

/** True when `stmt` is a direct statement inside its enclosing ScriptBlock or NamedBlock (safe to insert a statement before it). */
function findSafeEnclosingStatement(path: readonly AstNode[]): AstNode | undefined {
  for (let i = path.length - 1; i >= 1; i--) {
    const node = path[i];
    const parent = path[i - 1];
    // Unsafe containers or scope boundaries where walking further out would hoist across a block/declaration
    if (
      node.kind === 'ParamBlock'
      || node.kind === 'ClassProperty'
      || node.kind === 'Attribute'
      || node.kind === 'EnumDecl'
      || node.kind === 'UsingStmt'
      || node.kind === 'ScriptBlock'
      || node.kind === 'NamedBlock'
      || node.kind === 'FunctionDecl'
      || node.kind === 'ClassMethod'
      || node.kind === 'ClassDecl'
      || node.kind === 'ScriptBlockExpr'
      || node.kind === 'SubExpr'
    ) {
      return undefined;
    }
    if (parent.kind === 'ScriptBlock' && hasStmtByBinarySearch(parent.statements, node)) {
      return node;
    }
    if (parent.kind === 'NamedBlock' && hasStmtByBinarySearch(parent.statements, node)) {
      return node;
    }
    // Reject expressions nested inside control-flow conditions/headers
    if (
      parent.kind === 'IfStmt'
      || parent.kind === 'WhileStmt'
      || parent.kind === 'DoStmt'
      || parent.kind === 'ForStmt'
      || parent.kind === 'ForEachStmt'
      || parent.kind === 'SwitchStmt'
    ) {
      return undefined;
    }
  }
  return undefined;
}

function startsWithTypeNode(expr: Expr): boolean {
  let cur: Expr = expr;
  while (cur.kind === 'MemberExpr' || cur.kind === 'IndexExpr') cur = cur.object;
  return cur.kind === 'TypeNode';
}

function buildSplattingEdit(
  text: string,
  cmd: CommandExpr,
  path: readonly AstNode[],
  index?: Index,
): CodeActionItem | undefined {
  if (!cmd.name) return undefined;
  const rawNamed = cmd.args.filter((a) => a.paramName && !a.isSplat && !a.isRedirection);
  const trailingArgs: string[] = [];
  for (const a of cmd.args) {
    if (!a.paramName || a.isSplat || a.isRedirection) {
      const t = text.slice(a.start, a.end).trim();
      if (t) trailingArgs.push(t);
    }
  }
  if (rawNamed.length < 2) return undefined;

  // Resolve known switch parameters so a switch that absorbed a positional arg isn't turned into `Switch = 'positional'`
  const switchParams = new Set<string>();
  if (index) {
    const resolved = index.resolveCommand(cmd.name);
    if (resolved?.sym.params) {
      for (const p of resolved.sym.params) {
        if (p.isSwitch) {
          switchParams.add(p.name.toLowerCase());
          for (const al of p.aliases ?? []) switchParams.add(al.toLowerCase());
        }
      }
    }
  }

  const named: Array<{ paramName: string; value?: Expr }> = [];
  // Reject duplicate named parameters and native `-flag=val` syntax
  const seenParams = new Set<string>();
  for (const a of rawNamed) {
    if (a.paramSpan && a.value && text.slice(a.paramSpan.end, a.value.start).includes('=')) {
      return undefined;
    }
    const k = a.paramName!.toLowerCase();
    if (seenParams.has(k)) return undefined;
    seenParams.add(k);
    if (
      a.value
      && a.paramSpan
      && switchParams.has(k)
      && !text.slice(a.paramSpan.end, a.value.start).includes(':')
    ) {
      named.push({ paramName: a.paramName! });
      const posText = text.slice(a.value.start, a.value.end).trim();
      if (posText) trailingArgs.push(posText);
    } else {
      named.push({ paramName: a.paramName!, value: a.value });
    }
  }

  // Only offer when enclosing statement sits directly inside a ScriptBlock or NamedBlock
  const stmtNode = findSafeEnclosingStatement(path);
  if (!stmtNode || !STMT_KINDS.has(stmtNode.kind)) return undefined;
  const anchorStart = stmtNode.start;
  const ls = lineStartOf(text, anchorStart);
  if (prevLineEndsWithBacktick(text, ls)) return undefined;

  const eol = detectEol(text);
  const indent = lineIndentOf(text, anchorStart);
  const hasCodeBeforeOnLine = text.slice(ls, anchorStart).trim().length > 0;

  const nounPart = cmd.name.includes('-') ? cmd.name.slice(cmd.name.indexOf('-') + 1) : cmd.name;
  const varBase = nounPart.replace(/[^A-Za-z0-9]/g, '') || 'cmd';
  const varName = `${varBase.charAt(0).toLowerCase()}${varBase.slice(1)}Params`;

  const headText = text.slice(cmd.start, cmd.nameSpan.end).trim();
  const tailText = trailingArgs.join(' ');
  const splattedCall = `${headText} @${varName}${tailText ? ` ${tailText}` : ''}`;

  if (hasCodeBeforeOnLine) {
    // Same-line block/statement (e.g. `ForEach-Object { Copy-Item ... }` or `$a = 1; Copy-Item ...`):
    // insert inline inside the block so `$_` and earlier statements stay in scope!
    const inlineEntries = named.map((a) => `${a.paramName} = ${a.value ? formatHashValue(text, a.value) : '$true'}`);
    const inlineDecl = `$${varName} = @{ ${inlineEntries.join('; ')} }; `;
    return {
      title: `Convert '${cmd.name}' to splatting (@${varName})`,
      kind: 'refactor',
      edits: anchorStart === cmd.start
        ? [{ start: cmd.start, end: cmd.end, newText: `${inlineDecl}${splattedCall}` }]
        : [
          { start: anchorStart, end: anchorStart, newText: inlineDecl },
          { start: cmd.start, end: cmd.end, newText: splattedCall },
        ],
    };
  }

  const entries = named.map((a) => {
    const val = a.value ? formatHashValue(text, a.value) : '$true';
    return `${indent}    ${a.paramName} = ${val}`;
  });
  const hashDecl = `${indent}$${varName} = @{${eol}${entries.join(eol)}${eol}${indent}}${eol}`;

  return {
    title: `Convert '${cmd.name}' to splatting (@${varName})`,
    kind: 'refactor',
    edits: ls === cmd.start
      ? [{ start: ls, end: cmd.end, newText: `${hashDecl}${splattedCall}` }]
      : [
        { start: ls, end: ls, newText: hashDecl },
        { start: cmd.start, end: cmd.end, newText: splattedCall },
      ],
  };
}

/** Reverse refactoring: inline `@params` hashtable splat back into command parameters. */
function buildInlineSplatEdit(
  doc: ScriptDoc,
  cmd: CommandExpr,
  path: readonly AstNode[],
): CodeActionItem | undefined {
  const text = doc.text;
  const splatArg = cmd.args.find((a) => a.isSplat && a.value?.kind === 'VarExpr');
  if (!splatArg || splatArg.value?.kind !== 'VarExpr') return undefined;
  const splatVar = splatArg.value;
  if (splatVar.scope && splatVar.scope.toLowerCase() !== 'local') return undefined;
  const varKey = splatVar.name.toLowerCase();

  // Locate enclosing ScriptBlock or NamedBlock
  const block = [...path].reverse().find(
    (n): n is ScriptBlockNode | NamedBlockNode => n.kind === 'ScriptBlock' || n.kind === 'NamedBlock',
  );
  if (!block) return undefined;

  // Binary-search statement index of `cmd` and scan backwards (bounded) for latest `$params = @{ ... }`
  const stmts = block.statements;
  let lo = 0;
  let hi = stmts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (stmts[mid].start < cmd.start) lo = mid + 1;
    else hi = mid;
  }
  const cmdStmtIdx = Math.min(lo, stmts.length);

  let declStmt: AssignStmt | undefined;
  let ht: HashtableExpr | undefined;
  let declIdx = -1;
  const minScan = Math.max(0, cmdStmtIdx - 200);

  for (let i = cmdStmtIdx - 1; i >= minScan; i--) {
    const st = stmts[i];
    if (st.start >= cmd.start) continue;
    if (
      st.kind === 'AssignStmt'
      && st.operator === '='
      && st.target.kind === 'VarExpr'
      && (!st.target.scope || st.target.scope.toLowerCase() === 'local')
      && st.target.name.toLowerCase() === varKey
    ) {
      let val: Expr = st.value;
      if (val.kind === 'CastExpr') val = val.expr;
      if (val.kind === 'HashtableExpr') {
        declStmt = st;
        ht = val;
        declIdx = i;
      }
      break;
    }
  }
  if (!declStmt || !ht || ht.entries.length === 0) return undefined;
  if (!ht.entries.every((e) => e.keyIsStatic && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.key))) return undefined;

  // Abort if `$params` is mutated or referenced between `declStmt` and `cmd` (e.g. `$params.Recurse = $true`)
  let mutatedBetween = false;
  for (let i = declIdx + 1; i < stmts.length; i++) {
    const st = stmts[i];
    if (st.start >= cmd.start) break;
    walk(st, (n) => {
      if (mutatedBetween) return false;
      if (n.kind === 'VarExpr' && (!n.scope || n.scope.toLowerCase() === 'local') && n.name.toLowerCase() === varKey) {
        mutatedBetween = true;
        return false;
      }
      return;
    });
    if (mutatedBetween) return undefined;
  }

  // Count total references across the entire enclosing variable scope (FunctionDecl / ClassMethod / doc.root)
  // so declarations referenced in another NamedBlock or after an `if`/loop are never deleted!
  const varScope: AstNode = [...path].reverse().find(
    (n) => n.kind === 'FunctionDecl' || n.kind === 'ClassMethod',
  ) ?? doc.root;
  let refCount = 0;
  let visited = 0;
  walk(varScope, (n) => {
    if (visited > 2000) {
      refCount = 999;
      return false;
    }
    visited++;
    if (n !== varScope && (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl')) return false;
    if (n.kind === 'VarExpr' && (!n.scope || n.scope.toLowerCase() === 'local') && n.name.toLowerCase() === varKey) {
      refCount++;
    }
    return;
  });

  const parts: string[] = [];
  for (const entry of ht.entries) {
    const val = entry.value;
    if (val.kind === 'LiteralExpr' && val.litKind === 'bool') {
      parts.push(val.value ? `-${entry.key}` : `-${entry.key}:$false`);
    } else {
      const valText = text.slice(val.start, val.end).trim();
      const isNegativeNum = val.kind === 'UnaryExpr' && val.operator === '-' && val.operand.kind === 'LiteralExpr' && val.operand.litKind === 'number';
      const hasComplexArrayEl = val.kind === 'ArrayExpr' && !val.explicit && (
        valText.includes('\n')
        || val.elements.some((el) =>
          el.kind === 'BinaryExpr'
          || el.kind === 'TernaryExpr'
          || el.kind === 'PipelineExpr'
          || el.kind === 'CommandExpr'
          || el.kind === 'StmtExpr'
          || el.kind === 'CastExpr'
          || startsWithTypeNode(el)
        )
      );
      const needsParens = val.kind === 'BinaryExpr'
        || val.kind === 'TernaryExpr'
        || val.kind === 'PipelineExpr'
        || val.kind === 'CommandExpr'
        || val.kind === 'StmtExpr'
        || val.kind === 'CastExpr'
        || startsWithTypeNode(val)
        || (val.kind === 'UnaryExpr' && !isNegativeNum)
        || hasComplexArrayEl;
      parts.push(`-${entry.key} ${needsParens ? `(${valText})` : valText}`);
    }
  }

  const edits: TextEdit[] = [{ start: splatArg.start, end: splatArg.end, newText: parts.join(' ') }];
  // Remove the declaration line if it was only declared and splatted here (refCount === 2: LHS + splat)
  if (refCount === 2) {
    const ls = lineStartOf(text, declStmt.start);
    const le = lineEndOf(text, declStmt.end);
    const before = text.slice(ls, declStmt.start).trim();
    const after = text.slice(declStmt.end, le).trim();
    if (!before && !after) {
      const span = fullLineSpan(text, declStmt.start, declStmt.end);
      edits.unshift({ start: span.start, end: span.end, newText: '' });
    }
  }

  return {
    title: `Inline splat '@${splatVar.name}' into '${cmd.name}'`,
    kind: 'refactor',
    edits,
  };
}

function buildCommentHelpAction(text: string, fn: FunctionDecl): CodeActionItem | undefined {
  const eol = detectEol(text);
  const params = fn.body.paramBlock?.params ?? fn.headerParams;

  if (!fn.helpComment) {
    const indent = lineIndentOf(text, fn.start);
    const lines = [
      `${indent}<#`,
      `${indent}.SYNOPSIS`,
      `${indent}    Short description for ${fn.name}.`,
    ];
    for (const p of params) {
      lines.push(`${indent}.PARAMETER ${p.name}`, `${indent}    Description for ${p.name}.`);
    }
    lines.push(`${indent}.EXAMPLE`, `${indent}    ${fn.name}`, `${indent}#>`);
    const insertAt = lineStartOf(text, fn.start);
    return {
      title: `Generate comment-based help for '${fn.name}'`,
      kind: 'refactor',
      edits: [{ start: insertAt, end: insertAt, newText: `${lines.join(eol)}${eol}` }],
    };
  }

  // Sync existing `<# ... #>` comment-based help when parameters are missing `.PARAMETER` docs
  if (fn.helpComment.kind === 'block' && params.length > 0 && /^[ \t]*\.(?:SYNOPSIS|DESCRIPTION|PARAMETER|EXAMPLE)/im.test(fn.helpComment.text)) {
    const parsed = parseHelpComment(fn.helpComment.text);
    const missing = params.filter((p) => !parsed?.params.has(p.name.toLowerCase()));
    if (missing.length > 0) {
      const closeIdx = fn.helpComment.text.lastIndexOf('#>');
      if (closeIdx > 0) {
        const closeLineStart = lineStartOf(text, fn.helpComment.start + closeIdx);
        const closeOffset = fn.helpComment.start + closeIdx;
        const onlyIndentBeforeClose = text.slice(closeLineStart, closeOffset).trim().length === 0;
        const insertOffset = onlyIndentBeforeClose ? closeLineStart : closeOffset;
        const helpIndent = lineIndentOf(text, fn.helpComment.start);
        const additions = missing
          .map((p) => `${helpIndent}.PARAMETER ${p.name}${eol}${helpIndent}    Description for ${p.name}.`)
          .join(eol);
        return {
          title: `Sync comment-based help (add ${missing.length} missing parameter${missing.length === 1 ? '' : 's'})`,
          kind: 'refactor',
          edits: [{
            start: insertOffset,
            end: insertOffset,
            newText: onlyIndentBeforeClose ? `${additions}${eol}` : `${eol}${additions}${eol}${helpIndent}`,
          }],
        };
      }
    }
  }

  return undefined;
}

/** Converts `function Foo([string]$a, $b = 1) { ... }` to `[CmdletBinding()] param(...)`. */
function buildConvertToAdvancedFunctionAction(doc: ScriptDoc, fn: FunctionDecl): CodeActionItem | undefined {
  if (fn.declKind !== 'function' && fn.declKind !== 'filter') return undefined;
  if (fn.headerParams.length === 0 || fn.body.paramBlock) return undefined;
  const text = doc.text;
  // Locate header `(...)` via binary-searched token slice (immune to comments containing `)`)
  let lo = 0;
  let hi = doc.tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (doc.tokens[mid].start < fn.nameSpan.end) lo = mid + 1;
    else hi = mid;
  }
  let closeParenEnd = -1;
  let parenDepth = 0;
  for (let i = lo; i < doc.tokens.length; i++) {
    const tok = doc.tokens[i];
    if (tok.start >= fn.body.start) break;
    if (tok.kind === 'op' && (tok.text === '(' || tok.text === '@(' || tok.text === '$(')) parenDepth++;
    else if (tok.kind === 'op' && tok.text === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        closeParenEnd = tok.end;
        break;
      }
    }
  }
  if (closeParenEnd < 0) return undefined;

  const eol = detectEol(text);
  const fnIndent = lineIndentOf(text, fn.start);
  const bodyIndent = `${fnIndent}    `;
  const paramLines = fn.headerParams.map((p, idx) => {
    const raw = text.slice(p.start, p.end).trim();
    const comma = idx < fn.headerParams.length - 1 ? ',' : '';
    const hasParamAttr = p.attributes.some((a) => normalizeAttributeName(a.name) === 'parameter');
    return hasParamAttr
      ? `${bodyIndent}    ${raw}${comma}`
      : `${bodyIndent}    [Parameter()]${eol}${bodyIndent}    ${raw}${comma}`;
  });
  const paramBlockText = `${eol}${bodyIndent}[CmdletBinding()]${eol}${bodyIndent}param(${eol}${paramLines.join(eol)}${eol}${bodyIndent})${eol}`;

  // Preserve leading inside-body help comment so it stays before `[CmdletBinding()] param(...)`
  if (fn.body.end <= fn.body.start || text.charCodeAt(fn.body.start) !== 123) return undefined;
  let insertOffset = fn.body.start + 1;
  if (fn.helpComment && fn.helpComment.start > fn.body.start && fn.helpComment.end < fn.body.end) {
    const firstStmt = fn.body.statements[0] ?? fn.body.namedBlocks[0];
    if (!firstStmt || fn.helpComment.end <= firstStmt.start) {
      insertOffset = fn.helpComment.end;
    }
  }

  return {
    title: `Convert '${fn.name}' to advanced function ([CmdletBinding()] param)`,
    kind: 'refactor',
    edits: [
      { start: fn.nameSpan.end, end: closeParenEnd, newText: '' },
      { start: insertOffset, end: insertOffset, newText: paramBlockText },
    ],
  };
}

function buildArrayListConversionEdit(
  doc: ScriptDoc,
  varName: string,
  addSpan: Span,
  seenScopes?: Set<string>,
): CodeActionItem | undefined {
  const path = pathAt(doc.root, addSpan.start);
  const scopeNode: AstNode = [...path].reverse().find(
    (n) => n.kind === 'FunctionDecl' || n.kind === 'ClassMethod',
  ) ?? doc.root;
  const varKey = varName.toLowerCase();
  if (seenScopes) {
    const scopeKey = `${scopeNode.start}:${varKey}`;
    if (seenScopes.has(scopeKey)) return undefined;
    seenScopes.add(scopeKey);
  }
  // Never convert a function/method/script parameter to List<object> (caller still passes array)
  const scopeParams: readonly ParameterNode[] = scopeNode.kind === 'FunctionDecl'
    ? [...scopeNode.headerParams, ...(scopeNode.body.paramBlock?.params ?? [])]
    : scopeNode.kind === 'ClassMethod'
      ? scopeNode.params
      : (doc.root.paramBlock?.params ?? []);
  if (scopeParams.some((p) => p.name.toLowerCase() === varKey)) return undefined;

  const edits: TextEdit[] = [];
  let initOffset = Infinity;
  let earliestAddOffset = Infinity;
  let activeEditEnd = -1;
  let unsafe = false;

  walk(scopeNode, (n) => {
    if (unsafe) return false;
    if (n !== scopeNode && (n.kind === 'FunctionDecl' || n.kind === 'ClassDecl')) return false;
    if (n.kind === 'AssignStmt') {
      let target: Expr = n.target;
      let hasCast = false;
      while (target.kind === 'CastExpr' || target.kind === 'AttributedExpr') {
        if (target.kind === 'CastExpr') hasCast = true;
        target = target.expr;
      }
      if (target.kind !== 'VarExpr' || (target.scope && target.scope.toLowerCase() !== 'local')) return;
      if (target.name.toLowerCase() !== varKey) return;

      // Reject nested self-assignments like `$r += ($r += $x)` which would emit strictly overlapping edits
      if (n.start < activeEditEnd) {
        unsafe = true;
        return false;
      }

      if (n.operator === '=') {
        if (n.value.kind === 'ArrayExpr' && n.value.elements.length === 0) {
          // If LHS has an array type constraint like `[string[]]$r = @()`, coercing a List back to `[string[]]` crashes `.Add()`
          if (hasCast) {
            unsafe = true;
            return false;
          }
          initOffset = Math.min(initOffset, n.start);
          activeEditEnd = Math.max(activeEditEnd, n.end);
          edits.push({
            start: n.value.start,
            end: n.value.end,
            newText: '[System.Collections.Generic.List[object]]::new()',
          });
        } else {
          // Reassigned to a non-empty array or arbitrary value: unsafe to convert `+=` to `.Add()`
          unsafe = true;
          return false;
        }
      } else if (n.operator === '+=') {
        earliestAddOffset = Math.min(earliestAddOffset, n.start);
        activeEditEnd = Math.max(activeEditEnd, n.end);
        const valText = doc.text.slice(n.value.start, n.value.end).trim();
        if (n.value.kind === 'ArrayExpr') {
          const arrArg = n.value.explicit ? valText : `@(${valText})`;
          edits.push({
            start: n.start,
            end: n.end,
            newText: `${target.raw}.AddRange([object[]]${arrArg})`,
          });
        } else {
          const needsParens = n.value.kind === 'CommandExpr'
            || n.value.kind === 'PipelineExpr'
            || n.value.kind === 'StmtExpr';
          edits.push({
            start: n.start,
            end: n.end,
            newText: `${target.raw}.Add(${needsParens ? `(${valText})` : valText})`,
          });
        }
      }
    }
    return;
  });

  if (unsafe || !Number.isFinite(initOffset) || earliestAddOffset < initOffset || edits.length < 2) return undefined;
  return {
    title: `Convert '$${varName}' to [System.Collections.Generic.List[object]]`,
    kind: 'quickfix',
    isPreferred: true,
    edits,
  };
}

function dedentCommon(selected: string): string[] {
  const lines = selected.split(/\r?\n/);
  let minIndent = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = /^[ \t]*/.exec(l);
    if (m && m[0].length < minIndent) minIndent = m[0].length;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  return lines.map((l) => (l.trim() ? l.slice(minIndent) : ''));
}

export function codeActions(
  open: OpenDoc,
  range: Span,
  problems: Problem[],
  index?: Index,
): CodeActionItem[] {
  const { doc } = open;
  const text = doc.text;
  const eol = detectEol(text);
  const actions: CodeActionItem[] = [];

  const overlaps = (s: Span) => s.start <= range.end && s.end >= range.start;

  // 1. Diagnostic-driven Quick Fixes (deduplicated and capped so giant selections cannot blow up memory)
  const seenArrayListFixes = new Set<string>();
  const MAX_PROBLEM_ACTIONS = 200;
  for (const p of problems) {
    if (actions.length >= MAX_PROBLEM_ACTIONS) break;
    if (!overlaps(p)) continue;
    const before = actions.length;

    if (p.code === 'alias-usage' && p.suggestion) {
      actions.push({
        title: `Expand alias to '${p.suggestion}'`,
        kind: 'quickfix',
        isPreferred: true,
        edits: [{ start: p.start, end: p.end, newText: p.suggestion }],
      });
    } else if (p.code === 'unapproved-verb' && p.suggestion) {
      actions.push({
        title: `Rename to approved verb '${p.suggestion}'`,
        kind: 'quickfix',
        isPreferred: true,
        edits: [{ start: p.start, end: p.end, newText: p.suggestion }],
      });
    } else if (p.code === 'null-on-right') {
      const path = pathAt(doc.root, p.start);
      const bin = [...path].reverse().find(
        (n): n is BinaryExpr => n.kind === 'BinaryExpr' && n.start === p.start && n.end === p.end,
      );
      if (bin) {
        const rawLeft = text.slice(bin.left.start, bin.left.end);
        const needsParens = bin.left.kind === 'BinaryExpr'
          || bin.left.kind === 'TernaryExpr'
          || bin.left.kind === 'PipelineExpr'
          || bin.left.kind === 'StmtExpr';
        const safeLeft = needsParens ? `(${rawLeft})` : rawLeft;
        actions.push({
          title: `Swap to '$null ${bin.operator} ${safeLeft}'`,
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: bin.start, end: bin.end, newText: `$null ${bin.operator} ${safeLeft}` }],
        });
      }
    } else if (p.code === 'missing-cmdletbinding') {
      const path = pathAt(doc.root, p.start);
      const fn = [...path].reverse().find((n): n is FunctionDecl => n.kind === 'FunctionDecl');
      const pb = fn ? fn.body.paramBlock : doc.root.paramBlock;
      if (pb) {
        const pbLineStart = lineStartOf(text, pb.start);
        const prefixOnLine = text.slice(pbLineStart, pb.start).trim();
        if (prefixOnLine.length > 0) {
          // Single-line function or leading block comment on the same line as `param(`
          actions.push({
            title: 'Add [CmdletBinding()] attribute',
            kind: 'quickfix',
            isPreferred: true,
            edits: [{ start: pb.start, end: pb.start, newText: '[CmdletBinding()] ' }],
          });
        } else {
          const ind = lineIndentOf(text, pb.start);
          actions.push({
            title: 'Add [CmdletBinding()] attribute',
            kind: 'quickfix',
            isPreferred: true,
            edits: [{ start: pbLineStart, end: pbLineStart, newText: `${ind}[CmdletBinding()]${eol}` }],
          });
        }
      } else if (fn && fn.headerParams.length === 0) {
        const fnIndent = lineIndentOf(text, fn.start);
        const bodyIndent = `${fnIndent}    `;
        let insertAt = fn.body.start + 1;
        if (fn.helpComment && fn.helpComment.start > fn.body.start && fn.helpComment.end < fn.body.end) {
          const firstStmt = fn.body.statements[0] ?? fn.body.namedBlocks[0];
          if (!firstStmt || fn.helpComment.end <= firstStmt.start) insertAt = fn.helpComment.end;
        }
        actions.push({
          title: 'Add [CmdletBinding()] param()',
          kind: 'quickfix',
          isPreferred: true,
          edits: [{
            start: insertAt,
            end: insertAt,
            newText: `${eol}${bodyIndent}[CmdletBinding()]${eol}${bodyIndent}param()${eol}`,
          }],
        });
      }
    } else if (p.code === 'unreachable') {
      const ls = lineStartOf(text, p.start);
      const le = lineEndOf(text, p.end);
      const beforeOnLine = text.slice(ls, p.start).trim();
      const afterOnLine = text.slice(p.end, le).trim();
      if (beforeOnLine.length > 0 || afterOnLine.length > 0) {
        // Same-line neighbor code (e.g. `return 1; dead }` or `dead }`): delete only the unreachable statement span
        let delStart = p.start;
        if (beforeOnLine.length > 0) {
          const semi = text.lastIndexOf(';', p.start);
          if (semi >= ls) delStart = semi;
        }
        let delEnd = p.end;
        if (beforeOnLine.length === 0 && afterOnLine.startsWith(';')) {
          const semi = text.indexOf(';', p.end);
          if (semi >= p.end && semi < le) delEnd = semi + 1;
        }
        actions.push({
          title: 'Remove unreachable statement',
          kind: 'quickfix',
          edits: [{ start: delStart, end: delEnd, newText: '' }],
        });
      } else {
        const span = fullLineSpan(text, p.start, p.end);
        actions.push({
          title: 'Remove unreachable statement',
          kind: 'quickfix',
          edits: [{ start: span.start, end: span.end, newText: '' }],
        });
      }
    } else if (p.code === 'unused-variable') {
      const path = pathAt(doc.root, p.start);
      const v = [...path].reverse().find((n): n is VarExpr => n.kind === 'VarExpr' && n.start === p.start);
      if (v) {
        const assign = [...path].reverse().find((n): n is AssignStmt => n.kind === 'AssignStmt');
        const targetSpan = assign ? { start: assign.target.start, end: assign.target.end } : { start: v.start, end: v.end };
        const isBraced = v.raw.startsWith('${') && v.raw.endsWith('}');
        const scopePrefix = v.scope ? `${v.scope}:` : '';
        const escapedName = isBraced ? v.name.replace(/}/g, '`}') : v.name;
        const prefixed = isBraced
          ? `\${${scopePrefix}_${escapedName}}`
          : `$${scopePrefix}_${v.name}`;
        actions.push({
          title: `Prefix with '_' (${prefixed})`,
          kind: 'quickfix',
          edits: [{ start: v.start, end: v.end, newText: prefixed }],
        });
        actions.push({
          title: 'Assign to $null',
          kind: 'quickfix',
          edits: [{ start: targetSpan.start, end: targetSpan.end, newText: '$null' }],
        });
      }
    } else if (p.code === 'empty-catch') {
      const path = pathAt(doc.root, p.start);
      const cc = [...path].reverse().find((n): n is CatchClause => n.kind === 'CatchClause' && n.start === p.start);
      if (cc && cc.body.end > cc.body.start + 1) {
        const ind = lineIndentOf(text, cc.start);
        const isSingleLine = lineStartOf(text, cc.body.start) === lineStartOf(text, cc.body.end);
        const commentBody = isSingleLine
          ? '{ <# Intentionally ignored #> }'
          : `{${eol}${ind}    # Intentionally ignored${eol}${ind}}`;
        const rethrowBody = isSingleLine
          ? '{ throw }'
          : `{${eol}${ind}    throw${eol}${ind}}`;
        actions.push({
          title: 'Add comment explaining ignored error',
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: cc.body.start, end: cc.body.end, newText: commentBody }],
        });
        actions.push({
          title: 'Re-throw caught error (throw)',
          kind: 'quickfix',
          edits: [{ start: cc.body.start, end: cc.body.end, newText: rethrowBody }],
        });
      }
    } else if (p.code === 'plaintext-password') {
      const path = pathAt(doc.root, p.start);
      const param = [...path].reverse().find((n): n is ParameterNode => n.kind === 'Parameter');
      if (param?.type) {
        actions.push({
          title: 'Change parameter type to [SecureString]',
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: param.type.start, end: param.type.end, newText: '[SecureString]' }],
        });
      }
    } else if (p.code === 'duplicate-key') {
      const path = pathAt(doc.root, p.start);
      const entry = [...path].reverse().find((n): n is HashEntry => n.kind === 'HashEntry' && n.keySpan.start === p.start);
      if (entry) {
        const ls = lineStartOf(text, entry.start);
        const le = lineEndOf(text, entry.end);
        const before = text.slice(ls, entry.start).trim();
        const after = text.slice(entry.end, le).trim();
        const semi = after.startsWith(';') ? text.indexOf(';', entry.end) : -1;
        const delSpan = !before && !after
          ? fullLineSpan(text, entry.start, entry.end)
          : { start: entry.start, end: semi >= entry.end ? semi + 1 : entry.end };
        actions.push({
          title: `Remove duplicate key '${entry.key}'`,
          kind: 'quickfix',
          edits: [{ start: delSpan.start, end: delSpan.end, newText: '' }],
        });
      }
    } else if (p.code === 'array-addition-in-loop' && p.suggestion) {
      const listFix = buildArrayListConversionEdit(doc, p.suggestion, p, seenArrayListFixes);
      if (listFix) actions.push(listFix);
    } else if (p.code === 'compile') {
      if (p.message.includes('Trailing comma')) {
        actions.push({
          title: 'Remove trailing comma',
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: p.start, end: p.end, newText: '' }],
        });
      }
      // Quick Fix for unbraced null-conditional `$obj?.Prop` / `$obj?[0]` -> `${obj}?.Prop`
      const path = pathAt(doc.root, p.start);
      const nullCond = [...path].reverse().find(
        (n): n is MemberExpr | IndexExpr => (n.kind === 'MemberExpr' || n.kind === 'IndexExpr')
          && n.isNullConditional
          && n.object.kind === 'VarExpr'
          && !n.object.raw.startsWith('${')
          && n.object.start === p.start,
      );
      if (nullCond && nullCond.object.kind === 'VarExpr') {
        const braced = `\${${nullCond.object.raw.slice(1)}}`;
        actions.push({
          title: `Wrap receiver in braces (${braced})`,
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: nullCond.object.start, end: nullCond.object.end, newText: braced }],
        });
      }
    } else if (p.code === 'ps-version') {
      // PS 7 -> 5.1 backport Quick Fixes for `??`, `??=`, `? :`, `&&`, and `||`
      const path = pathAt(doc.root, p.start);
      const bin = [...path].reverse().find(
        (n): n is BinaryExpr => n.kind === 'BinaryExpr' && n.operator === '??' && n.opSpan.start === p.start,
      );
      if (bin) {
        const rawL = text.slice(bin.left.start, bin.left.end).trim();
        const needsLParens = bin.left.kind === 'BinaryExpr' || bin.left.kind === 'TernaryExpr' || bin.left.kind === 'UnaryExpr';
        const l = needsLParens ? `(${rawL})` : rawL;
        const r = text.slice(bin.right.start, bin.right.end).trim();
        actions.push({
          title: "Backport '??' to PowerShell 5.1 if/else",
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: bin.start, end: bin.end, newText: `$(if ($null -ne ${l}) { ${l} } else { ${r} })` }],
        });
      }
      const assignIdx = path.findIndex(
        (n): n is AssignStmt => n.kind === 'AssignStmt' && n.operator === '??=' && n.opSpan.start === p.start,
      );
      if (assignIdx > 0) {
        const assign = path[assignIdx] as AssignStmt;
        const assignParent = path[assignIdx - 1];
        const isDirectStmt = (assignParent.kind === 'ScriptBlock' && hasStmtByBinarySearch(assignParent.statements, assign))
          || (assignParent.kind === 'NamedBlock' && hasStmtByBinarySearch(assignParent.statements, assign));
        if (isDirectStmt && assign.target.kind !== 'CastExpr') {
          const t = text.slice(assign.target.start, assign.target.end).trim();
          const v = text.slice(assign.value.start, assign.value.end).trim();
          actions.push({
            title: "Backport '??=' to PowerShell 5.1 if statement",
            kind: 'quickfix',
            isPreferred: true,
            edits: [{ start: assign.start, end: assign.end, newText: `if ($null -eq ${t}) { ${t} = ${v} }` }],
          });
        }
      }
      const tern = [...path].reverse().find(
        (n): n is TernaryExpr => n.kind === 'TernaryExpr' && n.start === p.start && n.end === p.end,
      );
      if (tern) {
        const c = text.slice(tern.condition.start, tern.condition.end).trim();
        const wt = text.slice(tern.whenTrue.start, tern.whenTrue.end).trim();
        const wf = text.slice(tern.whenFalse.start, tern.whenFalse.end).trim();
        actions.push({
          title: "Backport '? :' to PowerShell 5.1 if/else",
          kind: 'quickfix',
          isPreferred: true,
          edits: [{ start: tern.start, end: tern.end, newText: `$(if (${c}) { ${wt} } else { ${wf} })` }],
        });
      }
      const chainIdx = path.findIndex(
        (n): n is PipelineChainStmt => n.kind === 'PipelineChainStmt' && n.opSpan.start === p.start,
      );
      if (chainIdx > 0) {
        const chain = path[chainIdx] as PipelineChainStmt;
        const chainParent = path[chainIdx - 1];
        const isDirectStmt = (chainParent.kind === 'ScriptBlock' && hasStmtByBinarySearch(chainParent.statements, chain))
          || (chainParent.kind === 'NamedBlock' && hasStmtByBinarySearch(chainParent.statements, chain));
        if (isDirectStmt) {
          const l = text.slice(chain.left.start, chain.left.end).trim();
          const r = text.slice(chain.right.start, chain.right.end).trim();
          const cond = chain.operator === '&&' ? '$?' : '-not $?';
          actions.push({
            title: `Backport '${chain.operator}' to PowerShell 5.1 if ($?)`,
            kind: 'quickfix',
            isPreferred: true,
            edits: [{ start: chain.start, end: chain.end, newText: `${l}; if (${cond}) { ${r} }` }],
          });
        }
      }
    }

    // Ignore suppression (never for syntax/compile/ps-version or after backtick line continuation)
    if (p.code !== 'syntax' && p.code !== 'compile' && p.code !== 'ps-version') {
      const ls = lineStartOf(text, p.start);
      if (!prevLineEndsWithBacktick(text, ls)) {
        const ind = lineIndentOf(text, p.start);
        actions.push({
          title: `Suppress '${p.code}' with # openps-ignore-next-line`,
          kind: 'quickfix',
          edits: [{ start: ls, end: ls, newText: `${ind}# openps-ignore-next-line: ${p.code}${eol}` }],
        });
      }
    }
    for (let i = before; i < actions.length; i++) {
      actions[i].problem = p;
    }
  }

  // 2. Context Refactorings at cursor
  const path = pathAt(doc.root, range.start);
  const enclosingFn = [...path].reverse().find((n): n is FunctionDecl => n.kind === 'FunctionDecl');
  if (enclosingFn && range.start <= enclosingFn.body.start + 2) {
    const helpAct = buildCommentHelpAction(text, enclosingFn);
    if (helpAct) actions.push(helpAct);
    const advAct = buildConvertToAdvancedFunctionAction(doc, enclosingFn);
    if (advAct) actions.push(advAct);
  }

  const enclosingCmd = [...path].reverse().find((n): n is CommandExpr => n.kind === 'CommandExpr');
  if (enclosingCmd) {
    const splat = buildSplattingEdit(text, enclosingCmd, path, index);
    if (splat) actions.push(splat);
    const inlineSplat = buildInlineSplatEdit(doc, enclosingCmd, path);
    if (inlineSplat) actions.push(inlineSplat);
  }

  // Convert quoted double-quoted string <-> single-quoted string (including single-quoted strings containing `$var`)
  const lit = [...path].reverse().find((n): n is LiteralExpr => n.kind === 'LiteralExpr' && n.litKind === 'string' && !n.here);
  if (lit && lit.raw.length >= 2) {
    const isDoubleQuoted = /^["\u201c\u201d\u201e]/.test(lit.raw) && /["\u201c\u201d\u201e]$/.test(lit.raw);
    const isSingleQuoted = /^['\u2018\u2019\u201a\u201b]/.test(lit.raw) && /['\u2018\u2019\u201a\u201b]$/.test(lit.raw);
    if (isDoubleQuoted && lit.expandable && (!lit.parts || lit.parts.length === 0) && !lit.raw.includes('$') && !lit.raw.includes('`')) {
      const inner = lit.raw.slice(1, -1).replace(/["\u201c\u201d\u201e]{2}/g, '"').replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
      actions.push({
        title: 'Convert to single-quoted string',
        kind: 'refactor',
        edits: [{ start: lit.start, end: lit.end, newText: `'${inner}'` }],
      });
    } else if (isSingleQuoted && !lit.expandable && !lit.raw.includes('`')) {
      const inner = lit.raw.slice(1, -1).replace(/['\u2018\u2019\u201a\u201b]{2}/g, "'").replace(/["\u201c\u201d\u201e]/g, '`$&');
      const hasVarInterpolation = /\$(?:[A-Za-z0-9_][A-Za-z0-9_:]*|[?$^]|\{[^}]+\}|\()/.test(inner);
      actions.push({
        title: hasVarInterpolation ? 'Convert to expandable double-quoted string' : 'Convert to double-quoted string',
        kind: 'refactor',
        edits: [{ start: lit.start, end: lit.end, newText: `"${inner}"` }],
      });
    }
  }

  // Invert simple if/else statement
  const ifStmt = [...path].reverse().find((n): n is IfStmt => n.kind === 'IfStmt');
  if (ifStmt && ifStmt.branches.length === 1 && ifStmt.elseBody && range.start <= ifStmt.branches[0].body.start) {
    const cond = ifStmt.branches[0].condition;
    let invertedCond: string;
    if (cond.kind === 'BinaryExpr' && INVERT_OP[cond.operator]) {
      const l = text.slice(cond.left.start, cond.left.end);
      const r = text.slice(cond.right.start, cond.right.end);
      invertedCond = `${l} ${INVERT_OP[cond.operator]} ${r}`;
    } else if (cond.kind === 'UnaryExpr' && (cond.operator === '-not' || cond.operator === '!')) {
      invertedCond = text.slice(cond.operand.start, cond.operand.end).trim();
    } else {
      invertedCond = `-not (${text.slice(cond.start, cond.end)})`;
    }
    const thenBody = text.slice(ifStmt.branches[0].body.start, ifStmt.branches[0].body.end);
    const elseMid = text.slice(ifStmt.branches[0].body.end, ifStmt.elseBody.start);
    const elseBody = text.slice(ifStmt.elseBody.start, ifStmt.elseBody.end);
    actions.push({
      title: 'Invert if/else statement',
      kind: 'refactor',
      edits: [{
        start: ifStmt.start,
        end: ifStmt.end,
        newText: `if (${invertedCond}) ${elseBody}${elseMid}${thenBody}`,
      }],
    });
  }

  // Extract selected expression to local variable or multi-line statements to function (guarded to valid statement contexts)
  if (range.end > range.start) {
    let selStart = range.start;
    let selEnd = range.end;
    while (selStart < selEnd && /\s/.test(text[selStart])) selStart++;
    while (selEnd > selStart && /\s/.test(text[selEnd - 1])) selEnd--;
    const selected = text.slice(selStart, selEnd);
    const selPath = selStart !== range.start ? pathAt(doc.root, selStart) : path;
    const safeStmt = findSafeEnclosingStatement(selPath);
    const anyLit = [...selPath].reverse().find((n): n is LiteralExpr => n.kind === 'LiteralExpr');
    const insideLiteral = anyLit && selStart > anyLit.start && selEnd < anyLit.end;
    const insideComment = doc.comments.some((c) => selStart >= c.start && selEnd <= c.end);
    const insideHashKey = selPath.some((n) => n.kind === 'HashEntry' && selStart >= n.keySpan.start && selEnd <= n.keySpan.end);
    if (safeStmt && !insideLiteral && !insideComment && !insideHashKey && selected.length > 0) {
      const anchorStart = safeStmt.start;
      const ls = lineStartOf(text, anchorStart);
      if (!prevLineEndsWithBacktick(text, ls)) {
        const ind = lineIndentOf(text, anchorStart);
        const hasCodeBeforeOnLine = text.slice(ls, anchorStart).trim().length > 0;
        const hasHereString = /@['"]/.test(selected);

        if (!selected.includes('\n') && !selected.includes(';') && selStart >= safeStmt.start && selEnd <= safeStmt.end) {
          const insertAt = hasCodeBeforeOnLine ? anchorStart : ls;
          const insertText = hasCodeBeforeOnLine
            ? `$extracted = ${selected}; `
            : `${ind}$extracted = ${selected}${eol}`;
          actions.push({
            title: 'Extract to local variable ($extracted)',
            kind: 'refactor',
            edits: insertAt === selStart
              ? [{ start: selStart, end: selEnd, newText: `${insertText}$extracted` }]
              : [
                { start: insertAt, end: insertAt, newText: insertText },
                { start: selStart, end: selEnd, newText: '$extracted' },
              ],
          });
        } else if (selected.includes('\n') && !hasHereString && !hasCodeBeforeOnLine) {
          // Verify multi-line selection aligns with whole statements inside the same enclosing block
          const parentBlock = selPath[selPath.indexOf(safeStmt) - 1];
          const sameBlock = parentBlock
            && (parentBlock.kind === 'ScriptBlock' || parentBlock.kind === 'NamedBlock')
            && range.start >= ls
            && selStart <= safeStmt.start
            && selEnd <= parentBlock.end;
          if (sameBlock) {
            const endPath = pathAt(doc.root, Math.max(selStart, selEnd - 1));
            const endStmt = findSafeEnclosingStatement(endPath);
            const endParent = endStmt ? endPath[endPath.indexOf(endStmt) - 1] : undefined;
            if (endStmt && endParent === parentBlock && selEnd >= endStmt.end) {
              const dedented = dedentCommon(text.slice(range.start, range.end));
              const bodyLines = dedented.map((l) => (l ? `${ind}    ${l}` : '')).join(eol);
              const fnText = `${ind}function Invoke-Extracted {${eol}${bodyLines}${eol}${ind}}${eol}${eol}`;
              const replaceLead = range.start === lineStartOf(text, range.start) ? ind : '';
              actions.push({
                title: 'Extract selection to function (Invoke-Extracted)',
                kind: 'refactor',
                edits: ls === range.start
                  ? [{ start: ls, end: range.end, newText: `${fnText}${replaceLead}Invoke-Extracted` }]
                  : [
                    { start: ls, end: ls, newText: fnText },
                    { start: range.start, end: range.end, newText: `${replaceLead}Invoke-Extracted` },
                  ],
              });
            }
          }
        }
      }
    }
  }

  // 3. Source actions: Organize Usings & Fix All (Expand Aliases derived from active diagnostics to stay O(P) and honor suppressions)
  const usingEdits = organizeUsings(doc);
  if (usingEdits.length > 0) {
    actions.push({
      title: 'Organize using statements',
      kind: 'source.organizeImports',
      edits: usingEdits,
    });
  }

  const aliasFixAllEdits: TextEdit[] = [];
  for (const p of problems) {
    if (p.code === 'alias-usage' && p.suggestion) {
      aliasFixAllEdits.push({ start: p.start, end: p.end, newText: p.suggestion });
    }
  }
  if (aliasFixAllEdits.length > 0) {
    actions.push({
      title: `Expand all cmdlet aliases (${aliasFixAllEdits.length})`,
      kind: 'source.fixAll',
      edits: aliasFixAllEdits,
    });
  }

  return actions;
}
