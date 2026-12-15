/**
 * Conservative, high-confidence PowerShell static diagnostics aligned with
 * PSScriptAnalyzer best practices and OpenPS's zero-false-positive philosophy.
 */
import type { AstNode, AttributeNode, Comment, Expr, ParamBlockNode, ParameterNode, ScriptBlockNode, ScriptDoc, Span, VarExpr } from './ast';
import { eachChild, walk } from './ast';
import type { Index } from './index';
import { APPROVED_VERBS, AUTOMATIC_VAR_MAP, normalizeAttributeName, normalizeTypeName, VERB_SYNONYMS } from './symbols';

export const DIAGNOSTIC_CODES = [
  'unapproved-verb',
  'alias-usage',
  'unused-variable',
  'unreachable',
  'duplicate-key',
  'self-compare',
  'null-on-right',
  'empty-catch',
  'plaintext-password',
  'obsolete',
  'missing-cmdletbinding',
  'array-addition-in-loop',
] as const;

export type ProblemCode = (typeof DIAGNOSTIC_CODES)[number];
export type ProblemSeverity = 'error' | 'warning' | 'information' | 'hint' | 'off';

export interface Problem extends Span {
  code: ProblemCode | 'syntax' | 'compile' | 'ps-version';
  severity: Exclude<ProblemSeverity, 'off'>;
  message: string;
  suggestion?: string;
}

const DEFAULT_SEVERITY: Record<ProblemCode, Exclude<ProblemSeverity, 'off'>> = {
  'unapproved-verb': 'warning',
  'alias-usage': 'information',
  'unused-variable': 'hint',
  'unreachable': 'warning',
  'duplicate-key': 'error',
  'self-compare': 'warning',
  'null-on-right': 'warning',
  'empty-catch': 'warning',
  'plaintext-password': 'warning',
  'obsolete': 'hint',
  'missing-cmdletbinding': 'information',
  'array-addition-in-loop': 'warning',
};

const COMPARE_OPS = new Set([
  '-eq', '-ieq', '-ceq', '-ne', '-ine', '-cne',
  '-lt', '-ilt', '-clt', '-le', '-ile', '-cle',
  '-gt', '-igt', '-cgt', '-ge', '-ige', '-cge',
]);

const NULL_COMPARE_OPS = new Set(['-eq', '-ieq', '-ceq', '-ne', '-ine', '-cne']);

const PASSWORD_NAME_RE = /password|passwd/i;
const PASSWORD_EXEMPT_RE = /(?:(?:hashed|encrypted|encoded|masked|redacted|mock|test|dummy|fake|sample|placeholder)[_-]?(?:password|passwd)|(?:password|passwd)(?:path|file|dir|url|uri|policy|hash|salt|len|length|min|max|age|expir|prompt|hint|regex|pattern|format|header|field|column|param|name|key|type|mode|count|retry|attempt|id|guid|link|msg|message|title|label|rule|check|strength|complexity|history|reset|change|req))/i;

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

/** O(log C) binary search checking if any comment lies within `[start, end]`. */
function hasCommentInRange(comments: readonly Comment[], start: number, end: number): boolean {
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid].start < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < comments.length && comments[lo].end <= end;
}

function buildSuppressionTable(doc: ScriptDoc, lineStarts: number[]): Map<number, Set<string> | '*'> {
  const map = new Map<number, Set<string> | '*'>();
  const add = (line: number, codesRaw: string) => {
    const trimmed = codesRaw.trim();
    if (!trimmed) {
      map.set(line, '*');
      return;
    }
    const existing = map.get(line);
    if (existing === '*') return;
    const set = existing ?? new Set<string>();
    for (const part of trimmed.split(/[,\s]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean) set.add(clean);
    }
    map.set(line, set);
  };

  for (const c of doc.comments) {
    const line = lineOf(lineStarts, c.start);
    const next = /openps-ignore-next-line(?::|\s+)?([^\r\n#]*)/i.exec(c.text);
    if (next) {
      add(line + 1, next[1] ?? '');
      continue;
    }
    const same = /openps-ignore(?::|\s+)?([^\r\n#]*)/i.exec(c.text);
    if (same) {
      add(line, same[1] ?? '');
    }
  }
  return map;
}

const PSSA_RULE_MAP: Record<string, ProblemCode> = Object.assign(Object.create(null) as Record<string, ProblemCode>, {
  psuseapprovedverbs: 'unapproved-verb',
  psavoidusingcmdletaliases: 'alias-usage',
  psusedeclaredvarsmorethanassignments: 'unused-variable',
  pspossibleincorrectcomparisonwithnull: 'null-on-right',
  psavoidusingemptycatchblock: 'empty-catch',
  psavoidusingplaintextforpassword: 'plaintext-password',
});

interface ScopedSuppression {
  code: ProblemCode;
  start: number;
  end: number;
}

function collectAttributeSuppressions(doc: ScriptDoc): ScopedSuppression[] {
  const out: ScopedSuppression[] = [];
  const checkAttrs = (attrs: readonly { name: string; args: readonly { value?: Expr }[] }[], scopeStart: number, scopeEnd: number) => {
    for (const attr of attrs) {
      if (normalizeAttributeName(attr.name) !== 'suppressmessage') continue;
      const first = attr.args[0]?.value;
      if (first?.kind === 'LiteralExpr' && typeof first.value === 'string') {
        const ruleKey = first.value.toLowerCase();
        const mapped = Object.hasOwn(PSSA_RULE_MAP, ruleKey) ? PSSA_RULE_MAP[ruleKey] : undefined;
        if (mapped) out.push({ code: mapped, start: scopeStart, end: scopeEnd });
      }
    }
  };

  // File-level suppressions on root attributes apply to entire file
  checkAttrs(doc.root.attributes, 0, doc.text.length);

  walk(doc.root, (node, parent) => {
    if (node.kind === 'FunctionDecl') {
      checkAttrs(node.body.attributes, node.start, node.end);
    } else if (node.kind === 'ScriptBlock') {
      if (node !== doc.root && parent?.kind !== 'FunctionDecl') {
        checkAttrs(node.attributes, node.start, node.end);
      }
    } else if (node.kind === 'AttributedExpr') {
      if (parent?.kind === 'AssignStmt' && parent.target === node) {
        checkAttrs(node.attributes, parent.start, parent.end);
      } else {
        checkAttrs(node.attributes, node.start, node.end);
      }
    } else if (
      node.kind === 'ClassDecl'
      || node.kind === 'EnumDecl'
      || node.kind === 'ClassMethod'
      || node.kind === 'ClassProperty'
      || node.kind === 'Parameter'
    ) {
      checkAttrs(node.attributes, node.start, node.end);
    }
  });
  return out;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

export function suggestApprovedVerb(verb: string): string | undefined {
  const lower = verb.toLowerCase();
  if (Object.hasOwn(VERB_SYNONYMS, lower)) return VERB_SYNONYMS[lower];
  let best: string | undefined;
  let bestDist = 3;
  for (const v of APPROVED_VERBS) {
    if (Math.abs(lower.length - v.length) >= bestDist) continue;
    const d = editDistance(lower, v);
    if (d < bestDist) {
      bestDist = d;
      best = v.charAt(0).toUpperCase() + v.slice(1);
    }
  }
  return best;
}

function isScalarLiteral(expr: Expr): boolean {
  return expr.kind === 'LiteralExpr' && (!expr.parts || expr.parts.length === 0);
}

function isTerminatingStmt(stmt: AstNode): boolean {
  return stmt.kind === 'ReturnStmt' || stmt.kind === 'ThrowStmt' || stmt.kind === 'FlowStmt';
}

function unwrapAssignTarget(expr: Expr): { varExpr: VarExpr; isArrayTyped: boolean } | undefined {
  let cur: Expr = expr;
  let isArrayTyped = false;
  while (cur.kind === 'CastExpr' || cur.kind === 'AttributedExpr') {
    if (cur.kind === 'CastExpr') {
      if (cur.type.isArray || normalizeTypeName(cur.type.text).toLowerCase() === 'array') {
        isArrayTyped = true;
      }
      cur = cur.expr;
    } else {
      cur = cur.expr;
    }
  }
  return cur.kind === 'VarExpr' ? { varExpr: cur, isArrayTyped } : undefined;
}

function isArrayInitExpr(expr: Expr): boolean {
  let cur: Expr = expr;
  while (cur.kind === 'ParenExpr' || cur.kind === 'CastExpr') {
    if (cur.kind === 'CastExpr') {
      if (cur.type.isArray || normalizeTypeName(cur.type.text).toLowerCase() === 'array') return true;
      cur = cur.expr;
    } else if (cur.expr) {
      cur = cur.expr;
    } else {
      return false;
    }
  }
  return cur.kind === 'ArrayExpr' || (cur.kind === 'UnaryExpr' && cur.operator === ',');
}

function isPlaintextPasswordParam(p: ParameterNode): boolean {
  if (!p.type) return false;
  if (normalizeTypeName(p.type.text).toLowerCase() !== 'string') return false;
  if (!PASSWORD_NAME_RE.test(p.name)) return false;
  if (PASSWORD_EXEMPT_RE.test(p.name)) return false;
  return true;
}

export function checkDoc(
  doc: ScriptDoc,
  index: Index,
  severityOverrides?: Partial<Record<string, ProblemSeverity>>,
): Problem[] {
  if (doc.errors.length > 0 || doc.tooDeep) return [];

  const lineStarts = buildLineStarts(doc.text);
  const suppressedLines = buildSuppressionTable(doc, lineStarts);
  const attrSuppressions = collectAttributeSuppressions(doc);
  const attrBuckets = new Map<ProblemCode, { intervals: ScopedSuppression[]; prefixMaxEnd: number[] }>();
  for (const s of attrSuppressions) {
    let b = attrBuckets.get(s.code);
    if (!b) {
      b = { intervals: [], prefixMaxEnd: [] };
      attrBuckets.set(s.code, b);
    }
    b.intervals.push(s);
  }
  for (const b of attrBuckets.values()) {
    b.intervals.sort((x, y) => x.start - y.start || x.end - y.end);
    let maxEnd = -1;
    for (const iv of b.intervals) {
      if (iv.end > maxEnd) maxEnd = iv.end;
      b.prefixMaxEnd.push(maxEnd);
    }
  }
  const out: Problem[] = [];

  const resolveSeverity = (code: ProblemCode): Exclude<ProblemSeverity, 'off'> | undefined => {
    const ov = severityOverrides?.[code];
    if (ov === 'off') return undefined;
    return ov ?? DEFAULT_SEVERITY[code];
  };

  const isSuppressedByAttr = (code: ProblemCode, start: number): boolean => {
    const b = attrBuckets.get(code);
    if (!b) return false;
    const { intervals, prefixMaxEnd } = b;
    let lo = 0;
    let hi = intervals.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (intervals[mid].start <= start) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return idx >= 0 && prefixMaxEnd[idx] >= start;
  };

  const report = (code: ProblemCode, start: number, end: number, message: string, suggestion?: string) => {
    const severity = resolveSeverity(code);
    if (!severity) return;
    if (isSuppressedByAttr(code, start)) return;
    const line = lineOf(lineStarts, start);
    const sup = suppressedLines.get(line);
    if (sup === '*' || (sup && sup.has(code))) return;
    out.push({ code, severity, start, end, message, suggestion });
  };

  // Check unreachable statements inside statement arrays
  const checkStatementList = (stmts: readonly AstNode[]) => {
    for (let i = 0; i < stmts.length - 1; i++) {
      if (isTerminatingStmt(stmts[i])) {
        const next = stmts[i + 1];
        if (
          next.kind !== 'FunctionDecl'
          && next.kind !== 'ClassDecl'
          && next.kind !== 'EnumDecl'
          && next.kind !== 'TrapStmt'
        ) {
          report('unreachable', next.start, next.end, 'Unreachable statement after terminating control flow.');
          break;
        }
      }
    }
  };

  // Memoized descendant variable read collector so nested functions are scanned at most once (O(N) total)
  const nestedReadsCache = new Map<AstNode, Set<string>>();
  const getDescendantReads = (sub: AstNode): Set<string> => {
    const cached = nestedReadsCache.get(sub);
    if (cached) return cached;
    const set = new Set<string>();
    const stack: AstNode[] = [sub];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur !== sub && (cur.kind === 'FunctionDecl' || cur.kind === 'ClassDecl')) {
        for (const r of getDescendantReads(cur)) set.add(r);
        continue;
      }
      if (cur.kind === 'VarExpr') {
        const sc = cur.scope?.toLowerCase();
        if (!sc || sc === 'using' || sc === 'local' || sc === 'variable') {
          set.add(cur.name.toLowerCase());
        }
      }
      eachChild(cur, (c) => stack.push(c));
    }
    nestedReadsCache.set(sub, set);
    return set;
  };

  // Check unused locals, $PSCmdlet usage, + O(N^2) `$arr += ...` in loops inside a script/function/method scope
  const checkScopeLocals = (body: ScriptBlockNode, extraParams: readonly ParameterNode[], checkUnused: boolean): boolean => {
    const assigned = new Map<string, { start: number; end: number; name: string; scalarOnly: boolean; count: number }>();
    const read = new Set<string>();
    const arrayInitOffsets = new Map<string, number>();
    const nonArrayAssigned = new Set<string>();
    const paramNames = new Set<string>();
    let usesPsCmdlet = false;
    for (const p of extraParams) {
      const pk = p.name.toLowerCase();
      paramNames.add(pk);
      if (p.type && (p.type.isArray || normalizeTypeName(p.type.text).toLowerCase() === 'array')) {
        arrayInitOffsets.set(pk, p.start);
      }
    }
    if (body.paramBlock) {
      for (const p of body.paramBlock.params) {
        const pk = p.name.toLowerCase();
        paramNames.add(pk);
        if (p.type && (p.type.isArray || normalizeTypeName(p.type.text).toLowerCase() === 'array')) {
          arrayInitOffsets.set(pk, p.start);
        }
      }
    }

    const assignTargetVars = new Set<AstNode>();
    const loopAdditions: Array<{ varName: string; key: string; start: number; end: number }> = [];

    const stack: Array<{ node: AstNode; parent: AstNode | undefined; inLoop: boolean }> = [
      { node: body, parent: undefined, inLoop: false },
    ];
    const scratch: AstNode[] = [];

    while (stack.length > 0) {
      const { node, parent, inLoop } = stack.pop()!;
      if (node !== body && (node.kind === 'FunctionDecl' || node.kind === 'ClassDecl')) {
        if (checkUnused) {
          for (const r of getDescendantReads(node)) read.add(r);
        }
        continue;
      }

      if (node.kind === 'AssignStmt') {
        const unwrapped = unwrapAssignTarget(node.target);
        if (unwrapped && (!unwrapped.varExpr.scope || unwrapped.varExpr.scope.toLowerCase() === 'local')) {
          const v = unwrapped.varExpr;
          const vk = v.name.toLowerCase();
          if (node.operator === '=') {
            assignTargetVars.add(v);
            if (unwrapped.isArrayTyped || isArrayInitExpr(node.value)) {
              const prevOff = arrayInitOffsets.get(vk);
              if (prevOff === undefined || node.start < prevOff) {
                arrayInitOffsets.set(vk, node.start);
              }
            } else {
              nonArrayAssigned.add(vk);
            }
          } else if (node.operator === '+=' && inLoop) {
            loopAdditions.push({ varName: v.name, key: vk, start: node.start, end: node.end });
          }

          if (checkUnused && !vk.startsWith('_') && !AUTOMATIC_VAR_MAP.has(vk) && !paramNames.has(vk)) {
            const valueConsumed = parent?.kind === 'ParenExpr' || parent?.kind === 'StmtExpr';
            if (valueConsumed) {
              read.add(vk);
            } else {
              const prev = assigned.get(vk);
              if (prev) {
                prev.count++;
                prev.scalarOnly = false;
              } else {
                assigned.set(vk, {
                  start: v.start,
                  end: v.end,
                  name: v.name,
                  scalarOnly: node.operator === '=' && isScalarLiteral(node.value),
                  count: 1,
                });
              }
            }
          }
        }
      } else if (node.kind === 'VarExpr') {
        const sc = node.scope?.toLowerCase();
        const vk = node.name.toLowerCase();
        if (!sc && vk === 'pscmdlet') usesPsCmdlet = true;
        if (checkUnused && (!sc || sc === 'local' || sc === 'using' || sc === 'variable') && !assignTargetVars.has(node)) {
          if (!(parent?.kind === 'ForEachStmt' && parent.variable === node)) {
            read.add(vk);
          }
        }
      }

      const isForEachCmd = node.kind === 'CommandExpr' && (
        node.name.toLowerCase() === 'foreach-object'
        || node.name === '%'
        || node.name.toLowerCase() === 'foreach'
      );
      const nextInLoop = inLoop
        || node.kind === 'ForStmt'
        || node.kind === 'ForEachStmt'
        || node.kind === 'WhileStmt'
        || node.kind === 'DoStmt';

      scratch.length = 0;
      eachChild(node, (child) => scratch.push(child));
      for (let i = scratch.length - 1; i >= 0; i--) {
        const child = scratch[i];
        let childInLoop = nextInLoop;
        if (isForEachCmd && child.kind === 'CommandArg') {
          const pLower = child.paramName?.toLowerCase();
          // Only `-Process` or positional scriptblocks execute per pipeline item (not `-Begin`/`-End`)
          if (pLower !== 'begin' && pLower !== 'end') {
            childInLoop = true;
          }
        }
        stack.push({ node: child, parent: node, inLoop: childInLoop });
      }
    }

    if (checkUnused) {
      for (const [vk, info] of assigned) {
        if (info.scalarOnly && info.count === 1 && !read.has(vk)) {
          report('unused-variable', info.start, info.end, `Variable '$${info.name}' is assigned a literal value but never used.`);
        }
      }
    }

    for (const add of loopAdditions) {
      const initOff = arrayInitOffsets.get(add.key);
      if (initOff !== undefined && initOff < add.start && !nonArrayAssigned.has(add.key)) {
        report(
          'array-addition-in-loop',
          add.start,
          add.end,
          `Repeated '+=' on array '$${add.varName}' inside a loop copies the entire array on every iteration. Collect pipeline output directly or use [System.Collections.Generic.List[object]]::new().`,
          add.varName,
        );
      }
    }
    return usesPsCmdlet;
  };

  // Check script-level param block + top-level array-addition-in-loop
  const checkParamBlockDiagnostics = (
    pb: ParamBlockNode,
    leadingAttrs: readonly AttributeNode[],
    ownerSpan: Span,
    ownerLabel: string,
    usesPsCmdlet: boolean,
  ) => {
    const allAttrs = [...leadingAttrs, ...pb.attributes];
    const hasCmdletBinding = allAttrs.some((a) => normalizeAttributeName(a.name) === 'cmdletbinding');
    const hasParamAttr = pb.params.some((p) => p.attributes.some((a) => normalizeAttributeName(a.name) === 'parameter'));
    if (!hasCmdletBinding && (hasParamAttr || usesPsCmdlet)) {
      report(
        'missing-cmdletbinding',
        ownerSpan.start,
        ownerSpan.end,
        hasParamAttr
          ? `${ownerLabel} uses [Parameter()] without [CmdletBinding()].`
          : `${ownerLabel} references '$PSCmdlet' without [CmdletBinding()].`,
      );
    }
    for (const p of pb.params) {
      if (isPlaintextPasswordParam(p)) {
        report(
          'plaintext-password',
          p.nameSpan.start,
          p.nameSpan.end,
          `Parameter '$${p.name}' uses plain [string]; consider [SecureString] or [PSCredential].`,
        );
      }
    }
  };

  const rootUsesPsCmdlet = checkScopeLocals(doc.root, [], false);
  if (doc.root.paramBlock) {
    const kwSpan = doc.root.paramBlock.paramKeywordSpan ?? {
      start: doc.root.paramBlock.start,
      end: Math.min(doc.root.paramBlock.end, doc.root.paramBlock.start + 5),
    };
    checkParamBlockDiagnostics(doc.root.paramBlock, doc.root.attributes, kwSpan, 'Script', rootUsesPsCmdlet);
  }

  walk(doc.root, (node) => {
    if (node.kind === 'ScriptBlock') {
      checkStatementList(node.statements);
      for (const nb of node.namedBlocks) checkStatementList(nb.statements);
      return;
    }

    // 1. Unapproved Verb + Missing [CmdletBinding()] + Plaintext password params + Unused locals
    if (node.kind === 'FunctionDecl') {
      const isCmdletLike = node.declKind === 'function' || node.declKind === 'filter';
      if (isCmdletLike) {
        const dash = node.name.indexOf('-');
        if (dash > 0 && dash < node.name.length - 1) {
          const verb = node.name.slice(0, dash);
          if (!APPROVED_VERBS.has(verb.toLowerCase())) {
            const sug = suggestApprovedVerb(verb);
            const noun = node.name.slice(dash + 1);
            const msg = sug
              ? `The verb '${verb}' in '${node.name}' is not an approved PowerShell verb (consider '${sug}-${noun}').`
              : `The verb '${verb}' in '${node.name}' is not an approved PowerShell verb.`;
            report('unapproved-verb', node.nameSpan.start, node.nameSpan.end, msg, sug ? `${sug}-${noun}` : undefined);
          }
        }
      }

      const fnUsesPsCmdlet = checkScopeLocals(node.body, node.headerParams, true);

      const pb = node.body.paramBlock;
      if (pb) {
        if (isCmdletLike) {
          checkParamBlockDiagnostics(pb, node.body.attributes, node.nameSpan, `Function '${node.name}'`, fnUsesPsCmdlet);
        } else {
          for (const p of pb.params) {
            if (isPlaintextPasswordParam(p)) {
              report(
                'plaintext-password',
                p.nameSpan.start,
                p.nameSpan.end,
                `Parameter '$${p.name}' uses plain [string]; consider [SecureString] or [PSCredential].`,
              );
            }
          }
        }
      } else if (isCmdletLike && fnUsesPsCmdlet) {
        const hasCmdletBinding = node.body.attributes.some((a) => normalizeAttributeName(a.name) === 'cmdletbinding');
        if (!hasCmdletBinding) {
          report(
            'missing-cmdletbinding',
            node.nameSpan.start,
            node.nameSpan.end,
            `Function '${node.name}' references '$PSCmdlet' without [CmdletBinding()].`,
          );
        }
      }

      for (const p of node.headerParams) {
        if (isPlaintextPasswordParam(p)) {
          report(
            'plaintext-password',
            p.nameSpan.start,
            p.nameSpan.end,
            `Parameter '$${p.name}' uses plain [string]; consider [SecureString] or [PSCredential].`,
          );
        }
      }
      return;
    }

    if (node.kind === 'ClassMethod') {
      for (const p of node.params) {
        if (isPlaintextPasswordParam(p)) {
          report(
            'plaintext-password',
            p.nameSpan.start,
            p.nameSpan.end,
            `Parameter '$${p.name}' uses plain [string]; consider [SecureString] or [PSCredential].`,
          );
        }
      }
      checkScopeLocals(node.body, node.params, true);
      return;
    }

    // 2. Hashtable duplicate static keys (case-insensitive, preserving string vs numeric distinction)
    if (node.kind === 'HashtableExpr') {
      const seen = new Set<string>();
      for (const e of node.entries) {
        if (!e.keyIsStatic) continue;
        const k = `${e.keyLitKind ?? 'string'}:${e.key.toLowerCase()}`;
        if (seen.has(k)) {
          report('duplicate-key', e.keySpan.start, e.keySpan.end, `Duplicate hashtable key '${e.key}'.`);
        } else {
          seen.add(k);
        }
      }
      return;
    }

    // 3. Binary comparisons: $x -eq $null (null-on-right) & $x -eq $x (self-compare)
    if (node.kind === 'BinaryExpr') {
      if (NULL_COMPARE_OPS.has(node.operator)) {
        const rightIsNull = node.right.kind === 'LiteralExpr' && node.right.litKind === 'null';
        const leftIsNull = node.left.kind === 'LiteralExpr' && node.left.litKind === 'null';
        let leftCore: Expr = node.left;
        while (leftCore.kind === 'ParenExpr' && leftCore.expr) leftCore = leftCore.expr;
        const leftIsExplicitArrayFilter = leftCore.kind === 'ArrayExpr';
        if (rightIsNull && !leftIsNull && !leftIsExplicitArrayFilter) {
          report(
            'null-on-right',
            node.start,
            node.end,
            `Place '$null' on the left side of '${node.operator}' so array operands do not filter instead of comparing.`,
          );
        }
      }
      if (COMPARE_OPS.has(node.operator) && node.left.kind === 'VarExpr' && node.right.kind === 'VarExpr') {
        if (node.left.raw.toLowerCase() === node.right.raw.toLowerCase()) {
          report('self-compare', node.start, node.end, `Comparing '${node.left.raw}' to itself is redundant.`);
        }
      }
      return;
    }

    // 4. Empty catch block (O(log C) comment check)
    if (node.kind === 'CatchClause') {
      if (node.body.statements.length === 0 && node.body.namedBlocks.length === 0) {
        if (!hasCommentInRange(doc.comments, node.body.start, node.body.end)) {
          report('empty-catch', node.start, node.end, 'Empty catch block silently swallows errors.');
        }
      }
      return;
    }

    // 5. Cmdlet alias usage + O(1) obsolete symbol check
    if (node.kind === 'CommandExpr' && node.name && !node.invocationOp) {
      const lower = node.name.toLowerCase();
      const directFunc = index.byName.get(lower)?.some((s) => s.kind === 'function' || s.kind === 'filter');
      if (!directFunc) {
        const al = index.resolveAlias(lower);
        if (al && al.isStub && al.target.toLowerCase() !== lower) {
          report(
            'alias-usage',
            node.nameSpan.start,
            node.nameSpan.end,
            `'${node.name}' is an alias for '${al.target}'. Prefer the full cmdlet name in scripts.`,
            al.target,
          );
        }
      }

      if (index.hasDeprecatedName(lower)) {
        const resolved = index.resolveCommand(lower);
        if (resolved?.sym.isDeprecated) {
          report(
            'obsolete',
            node.nameSpan.start,
            node.nameSpan.end,
            `'${resolved.sym.name}' is deprecated.${resolved.sym.help?.deprecated ? ` ${resolved.sym.help.deprecated}` : ''}`,
          );
        }
      }
    }
  });

  return out;
}
