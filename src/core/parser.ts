/**
 * Tolerant, depth-guarded recursive-descent + precedence-climbing parser for
 * PowerShell 5.1 through 7.5. Handles both Expression Mode and Command Mode,
 * pipelines, control-flow expressions, classes/enums, attributes, param blocks,
 * dynamic members, generic method calls, and expandable string interpolation
 * sub-ASTs with exact document UTF-16 offsets.
 */
import type {
  AstNode,
  AttributeArg,
  AttributeNode,
  CatchClause,
  ClassDecl,
  ClassMethod,
  ClassProperty,
  CommandArg,
  CommandExpr,
  Comment,
  DoStmt,
  EnumDecl,
  EnumMember,
  Expr,
  ForEachStmt,
  ForStmt,
  FunctionDecl,
  HashEntry,
  HashtableExpr,
  IfBranch,
  IfStmt,
  LiteralExpr,
  NamedBlockNode,
  ParamBlockNode,
  ParameterNode,
  ParseError,
  ScriptBlockNode,
  ScriptDoc,
  Span,
  Stmt,
  SwitchClause,
  SwitchStmt,
  Token,
  TryStmt,
  TypeNode,
  UsingStmt,
  VarExpr,
  WhileStmt,
} from './ast';
import { eachChild } from './ast';
import { findHelpComment } from './helpdoc';
import { lex } from './lexer';

const MAX_DEPTH = 200;
const MAX_ERRORS = 128;

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '??=']);

const REDIR_OPS = new Set([
  '>', '>>', '2>', '2>>', '2>&1', '3>', '3>>', '3>&1',
  '4>', '4>>', '4>&1', '5>', '5>>', '5>&1', '6>', '6>>', '6>&1',
  '*>', '*>>', '*>&1', '1>', '1>>', '1>&1',
]);

const NAMED_BLOCKS = new Set(['begin', 'process', 'end', 'dynamicparam', 'clean']);

/** Keywords that can be invoked as commands when not taking statement form. */
const COMMANDABLE_KEYWORDS = new Set([
  'foreach', 'in', 'hidden', 'static', 'parallel', 'sequence', 'inlinescript',
  'define', 'from', 'var', 'begin', 'process', 'end', 'clean', 'dynamicparam',
  'configuration',
]);

/**
 * Binary operator precedence aligned with PowerShell `about_Operator_Precedence`:
 *   ?? (1, right-assoc) < -or/-xor (2) < -and (3) < bitwise (4) < comparisons (5)
 *   < string ops (6) < type ops (7) < shifts (8) < additive (9) < multiplicative (10)
 *   < -f (11) < binary comma (12, via parseArrayLiteral) < .. (13, via parseRangeExpr).
 */
const BINARY_PREC: Record<string, number> = {
  '??': 1,
  '-or': 2, '-xor': 2,
  '-and': 3,
  '-bor': 4, '-bxor': 4, '-band': 4,
  '-eq': 5, '-ieq': 5, '-ceq': 5,
  '-ne': 5, '-ine': 5, '-cne': 5,
  '-gt': 5, '-igt': 5, '-cgt': 5,
  '-ge': 5, '-ige': 5, '-cge': 5,
  '-lt': 5, '-ilt': 5, '-clt': 5,
  '-le': 5, '-ile': 5, '-cle': 5,
  '-like': 5, '-ilike': 5, '-clike': 5,
  '-notlike': 5, '-inotlike': 5, '-cnotlike': 5,
  '-match': 5, '-imatch': 5, '-cmatch': 5,
  '-notmatch': 5, '-inotmatch': 5, '-cnotmatch': 5,
  '-contains': 5, '-icontains': 5, '-ccontains': 5,
  '-notcontains': 5, '-inotcontains': 5, '-cnotcontains': 5,
  '-in': 5, '-iin': 5, '-cin': 5,
  '-notin': 5, '-inotin': 5, '-cnotin': 5,
  '-replace': 6, '-ireplace': 6, '-creplace': 6,
  '-split': 6, '-isplit': 6, '-csplit': 6,
  '-join': 6,
  '-is': 7, '-isnot': 7, '-as': 7,
  '-shl': 8, '-shr': 8,
  '+': 9, '-': 9,
  '*': 10, '/': 10, '%': 10,
  '-f': 11,
};

function firstHereNewlineEnd(raw: string): number {
  const firstLf = raw.indexOf('\n');
  const firstCr = raw.indexOf('\r');
  if (firstCr >= 0 && (firstLf < 0 || firstCr < firstLf)) {
    return firstCr + 1 === firstLf ? firstLf + 1 : firstCr + 1;
  }
  return firstLf >= 0 ? firstLf + 1 : -1;
}

function skipPsBacktickInString(raw: string, pos: number, limit: number): number {
  if (pos + 1 >= limit) return pos + 1;
  if (raw.charCodeAt(pos + 1) === 117 && pos + 2 < limit && raw.charCodeAt(pos + 2) === 123) {
    let q = pos + 3;
    const maxEnd = Math.min(limit, pos + 9);
    while (q < maxEnd) {
      const c = raw.charCodeAt(q);
      if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)) q++;
      else break;
    }
    if (q > pos + 3 && q < limit && raw.charCodeAt(q) === 125) return q + 1;
  }
  return pos + 2;
}

export function unquotePsString(raw: string, expandable?: boolean, here?: boolean): string {
  if (here) {
    const bodyStart = firstHereNewlineEnd(raw);
    const hasCloser = raw.length >= 2 && raw.endsWith('@') && (isPsSingleQuote(raw.charCodeAt(raw.length - 2)) || isPsDoubleQuote(raw.charCodeAt(raw.length - 2)));
    const endIdx = hasCloser ? raw.length - 2 : raw.length;
    if (bodyStart < 0 || bodyStart > endIdx) return '';
    let inner = raw.slice(bodyStart, endIdx);
    if (inner.endsWith('\r\n')) inner = inner.slice(0, -2);
    else if (inner.endsWith('\n') || inner.endsWith('\r')) inner = inner.slice(0, -1);
    return inner;
  }
  if (raw.length < 2) return raw;
  const open = raw.charCodeAt(0);
  const close = raw.charCodeAt(raw.length - 1);
  const isClosed = (isPsSingleQuote(open) && isPsSingleQuote(close)) || (isPsDoubleQuote(open) && isPsDoubleQuote(close));
  const inner = isClosed ? raw.slice(1, -1) : raw.slice(1);
  if (!expandable) {
    return inner.replace(/''/g, "'");
  }
  return inner
    .replace(/""/g, '"')
    .replace(/`([0abefnrtv`"$'])/g, (_, c: string) => {
      switch (c) {
        case '0': return '\0';
        case 'a': return '\x07';
        case 'b': return '\b';
        case 'e': return '\x1b';
        case 'f': return '\f';
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        case 'v': return '\v';
        default: return c;
      }
    });
}

export function parsePsNumber(raw: string): number {
  let s = raw.replace(/_/g, '');
  let mult = 1;
  const m = /(kb|mb|gb|tb|pb)$/i.exec(s);
  if (m) {
    s = s.slice(0, -m[0].length);
    const u = m[1].toLowerCase();
    if (u === 'kb') mult = 1024;
    else if (u === 'mb') mult = 1024 ** 2;
    else if (u === 'gb') mult = 1024 ** 3;
    else if (u === 'tb') mult = 1024 ** 4;
    else if (u === 'pb') mult = 1024 ** 5;
  }
  if (/^0x/i.test(s)) {
    // Do NOT strip 'd' from hex literals (0x0D is 13!)
    s = s.replace(/(?:ul|us|uy|l|u|n|y|s)$/i, '');
    const prod = Number.parseInt(s.slice(2), 16) * mult;
    return Number.isFinite(prod) ? prod : 0;
  }
  if (/^0b/i.test(s)) {
    s = s.replace(/(?:ul|us|uy|l|u|n|y|s)$/i, '');
    const prod = Number.parseInt(s.slice(2), 2) * mult;
    return Number.isFinite(prod) ? prod : 0;
  }
  s = s.replace(/(?:ul|us|uy|l|u|d|n|y|s)$/i, '');
  const prod = Number(s) * mult;
  return Number.isFinite(prod) ? prod : 0;
}

export function parseVarToken(tok: Token): VarExpr {
  const raw = tok.text;
  const isSplat = tok.kind === 'splat';
  let body = raw.slice(1);
  if (body.startsWith('{') && body.endsWith('}')) {
    body = body.slice(1, -1).replace(/`}/g, '}');
  }
  let scope: string | undefined;
  let name = body;
  const colon = body.indexOf(':');
  if (colon > 0 && colon < body.length - 1) {
    scope = body.slice(0, colon);
    name = body.slice(colon + 1);
  }
  return {
    kind: 'VarExpr',
    start: tok.start,
    end: tok.end,
    name,
    scope,
    isSplat: isSplat || undefined,
    raw,
  };
}

function shiftAst(root: AstNode, delta: number): void {
  if (delta === 0) return;
  const stack: AstNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    n.start += delta;
    n.end += delta;
    if (n.kind === 'IfStmt') {
      for (const b of n.branches) {
        b.start += delta;
        b.end += delta;
      }
    }
    if ('nameSpan' in n && n.nameSpan) {
      n.nameSpan.start += delta;
      n.nameSpan.end += delta;
    }
    if ('baseNameSpan' in n && n.baseNameSpan) {
      n.baseNameSpan.start += delta;
      n.baseNameSpan.end += delta;
    }
    if ('memberSpan' in n && n.memberSpan) {
      n.memberSpan.start += delta;
      n.memberSpan.end += delta;
    }
    if ('targetSpan' in n && n.targetSpan) {
      n.targetSpan.start += delta;
      n.targetSpan.end += delta;
    }
    if ('paramSpan' in n && n.paramSpan) {
      n.paramSpan.start += delta;
      n.paramSpan.end += delta;
    }
    if ('opSpan' in n && n.opSpan) {
      n.opSpan.start += delta;
      n.opSpan.end += delta;
    }
    if ('backgroundOpSpan' in n && n.backgroundOpSpan) {
      n.backgroundOpSpan.start += delta;
      n.backgroundOpSpan.end += delta;
    }
    if ('paramKeywordSpan' in n && n.paramKeywordSpan) {
      n.paramKeywordSpan.start += delta;
      n.paramKeywordSpan.end += delta;
    }
    if ('trailingCommaSpan' in n && n.trailingCommaSpan) {
      n.trailingCommaSpan.start += delta;
      n.trailingCommaSpan.end += delta;
    }
    if ('keySpan' in n && n.keySpan) {
      n.keySpan.start += delta;
      n.keySpan.end += delta;
    }
    eachChild(n, (c) => stack.push(c));
  }
}

function isPsIdentStart(c: number): boolean {
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) return true;
  if (c < 0x80) return false;
  if (
    c === 0xa0
    || c === 0xfeff
    || c === 0x2028
    || c === 0x2029
    || c === 0x3000
    || (c >= 0x2000 && c <= 0x200f)
    || (c >= 0x2013 && c <= 0x2015)
    || (c >= 0x2018 && c <= 0x201f)
  ) {
    return false;
  }
  return true;
}

function isPsSingleQuote(c: number): boolean {
  return c === 39 || c === 0x2018 || c === 0x2019;
}

function isPsDoubleQuote(c: number): boolean {
  return c === 34 || c === 0x201c || c === 0x201d;
}

function isPsCommentBoundary(c: number): boolean {
  return c === 0 || c === 32 || c === 9 || c === 10 || c === 13 || c === 59 || c === 123 || c === 125 || c === 40 || c === 41 || c === 93 || c === 34 || c === 39 || c === 124 || c === 44;
}

class Parser {
  private readonly tokens: Token[];
  private readonly comments: Comment[];
  private readonly src: string;
  readonly errors: ParseError[];
  private pos = 0;
  private depth: number;
  tooDeep = false;
  private matchingParen: Int32Array | undefined;
  private matchingBracket: Int32Array | undefined;
  private lineBreakPrefix: Int32Array | undefined;
  private attrChainEnd: Map<number, number> | undefined;
  private nonTypeTokenPrefix: Int32Array | undefined;
  private lastFailedGenericToken = -1;

  constructor(src: string, tokens: Token[], comments: Comment[], lexErrors: ParseError[], initialDepth = 0) {
    this.src = src;
    this.tokens = tokens;
    this.comments = comments;
    this.errors = [...lexErrors];
    this.depth = initialDepth;
  }

  private cur(): Token {
    return this.tokens[this.pos] ?? this.tokens[this.tokens.length - 1];
  }

  private peek(offset = 1): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1];
  }

  private prev(): Token {
    return this.tokens[Math.max(0, this.pos - 1)];
  }

  private atEnd(): boolean {
    return this.cur().kind === 'eof';
  }

  private next(): Token {
    const t = this.cur();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  private atOp(op: string): boolean {
    const t = this.cur();
    return t.kind === 'op' && t.text === op;
  }

  private atKw(kw: string): boolean {
    const t = this.cur();
    return t.kind === 'keyword' && t.text.toLowerCase() === kw;
  }

  private eatOp(op: string): boolean {
    if (this.atOp(op)) {
      this.next();
      return true;
    }
    return false;
  }

  private eatKw(kw: string): boolean {
    if (this.atKw(kw)) {
      this.next();
      return true;
    }
    return false;
  }

  private err(start: number, end: number, message: string): void {
    if (this.errors.length < MAX_ERRORS) {
      this.errors.push({ start, end: Math.max(end, start), message });
    }
  }

  private expectOp(op: string, message?: string): boolean {
    if (this.eatOp(op)) return true;
    const t = this.cur();
    this.err(t.start, t.end, message ?? `Expected '${op}'.`);
    return false;
  }

  private enter(): boolean {
    this.depth++;
    if (this.depth > MAX_DEPTH) {
      this.tooDeep = true;
      return false;
    }
    return true;
  }

  private leave(): void {
    this.depth--;
  }

  private skipSeparators(): void {
    while (this.atOp(';')) this.next();
  }

  parseRoot(): ScriptBlockNode {
    return this.parseScriptBlockContents(0, this.src.length, false);
  }

  private parseBracedScriptBlock(): ScriptBlockNode {
    const start = this.cur().start;
    if (!this.expectOp('{')) {
      return { kind: 'ScriptBlock', start, end: start, usings: [], attributes: [], namedBlocks: [], statements: [] };
    }
    const body = this.parseScriptBlockContents(start, this.cur().end, true);
    const end = this.eatOp('}') ? this.prev().end : this.cur().start;
    body.start = start;
    body.end = end;
    return body;
  }

  private parseScriptBlockContents(start: number, endFallback: number, stopAtBrace: boolean): ScriptBlockNode {
    const usings: UsingStmt[] = [];
    const attributes: AttributeNode[] = [];
    let paramBlock: ParamBlockNode | undefined;
    const namedBlocks: NamedBlockNode[] = [];
    const statements: Stmt[] = [];

    if (!this.enter()) {
      return { kind: 'ScriptBlock', start, end: endFallback, usings, attributes, namedBlocks, statements };
    }

    try {
      this.skipSeparators();

      // Leading `using` statements
      while (!this.atEnd() && !(stopAtBrace && this.atOp('}')) && this.atKw('using')) {
        const u = this.parseUsingStmt();
        if (u) usings.push(u);
        this.skipSeparators();
      }

      // Optional leading attributes + param(...) block (zero-backtracking lookahead prevents O(3^D) on nested attributes)
      if (!this.atEnd() && !(stopAtBrace && this.atOp('}'))) {
        if (this.atKw('param') && !this.isFollowedByAssignEq()) {
          paramBlock = this.parseParamBlock([]);
          this.skipSeparators();
        } else if (this.atOp('[') && this.looksLikeLeadingAttrBefore('param')) {
          const attrs = this.tryParseLeadingAttributes();
          if (this.atKw('param') && !this.isFollowedByAssignEq()) {
            for (const a of attrs) attributes.push(a);
            paramBlock = this.parseParamBlock(attrs);
            this.skipSeparators();
          } else if (attrs.length > 0) {
            // Never rewind after parsing leading attributes (prevents O(2^D) backtracking on nested syntax errors)
            const aStart = attrs[0].start;
            const aEnd = attrs[attrs.length - 1].end;
            statements.push({
              kind: 'ExprStmt',
              start: aStart,
              end: aEnd,
              expr: { kind: 'LiteralExpr', start: aStart, end: aEnd, litKind: 'null', raw: '', value: null },
            });
          }
        }
      }

      // Body: either named blocks (begin/process/end/dynamicparam/clean) or statements
      while (!this.atEnd() && !(stopAtBrace && this.atOp('}'))) {
        this.skipSeparators();
        if (this.atEnd() || (stopAtBrace && this.atOp('}'))) break;

        const before = this.pos;
        const t = this.cur();
        if (t.kind === 'keyword' && NAMED_BLOCKS.has(t.text.toLowerCase()) && this.peek().kind === 'op' && this.peek().text === '{') {
          const blockKind = t.text.toLowerCase() as NamedBlockNode['blockKind'];
          this.next();
          const b = this.parseBracedScriptBlock();
          namedBlocks.push({
            kind: 'NamedBlock',
            blockKind,
            start: t.start,
            end: b.end,
            statements: b.usings.length > 0 ? [...b.usings, ...b.statements] : b.statements,
          });
        } else {
          const stmt = this.parseStmt();
          if (stmt) statements.push(stmt);
        }

        if (this.pos === before) {
          this.next();
        }
      }
    } finally {
      this.leave();
    }

    const end = this.pos > 0 ? Math.max(start, this.prev().end) : endFallback;
    return {
      kind: 'ScriptBlock',
      start,
      end,
      usings,
      attributes,
      paramBlock,
      namedBlocks,
      statements,
    };
  }

  private getMatchingParenTable(): Int32Array {
    if (this.matchingParen) return this.matchingParen;
    const n = this.tokens.length;
    const table = new Int32Array(n).fill(-1);
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      const tk = this.tokens[i];
      if (tk.kind === 'op') {
        if (tk.text === '(' || tk.text === '@(' || tk.text === '$(') {
          stack.push(i);
        } else if (tk.text === ')' && stack.length > 0) {
          table[stack.pop()!] = i;
        }
      }
    }
    this.matchingParen = table;
    return table;
  }

  private getMatchingBracketTable(): Int32Array {
    if (this.matchingBracket) return this.matchingBracket;
    const n = this.tokens.length;
    const table = new Int32Array(n).fill(-1);
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      const tk = this.tokens[i];
      if (tk.kind === 'op') {
        if (tk.text === '[' || tk.text === '?[') {
          stack.push(i);
        } else if (tk.text === ']' && stack.length > 0) {
          table[stack.pop()!] = i;
        }
      }
    }
    this.matchingBracket = table;
    return table;
  }

  private getLineBreakPrefix(): Int32Array {
    if (this.lineBreakPrefix) return this.lineBreakPrefix;
    const n = this.tokens.length;
    const prefix = new Int32Array(n);
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (this.tokens[i].lineBreakBefore) count++;
      prefix[i] = count;
    }
    this.lineBreakPrefix = prefix;
    return prefix;
  }

  /**
   * Zero-parse token lookahead checking whether consecutive `[Attr(...)]` tokens immediately precede
   * `param` or `class`/`enum`, preventing exponential O(3^D) speculative parsing of nested scriptblocks.
   * Memoizes scanned `[Attr(...)]` chains so malformed consecutive chains stay strictly O(N).
   */
  private looksLikeLeadingAttrBefore(target: 'param' | 'typeDecl'): boolean {
    const startPos = this.pos;
    const n = this.tokens.length;
    let idx = startPos;
    let cachedEnd = this.attrChainEnd?.get(startPos);

    if (cachedEnd === undefined) {
      let count = 0;
      const visited: number[] = [];
      let broken = false;
      while (idx < n && this.tokens[idx].kind === 'op' && this.tokens[idx].text === '[') {
        const hit = this.attrChainEnd?.get(idx);
        if (hit !== undefined) {
          if (hit < 0) broken = true;
          else idx = hit;
          break;
        }
        visited.push(idx);
        idx++;
        if (idx >= n || (this.tokens[idx].kind !== 'ident' && this.tokens[idx].kind !== 'keyword')) { broken = true; break; }
        idx++;
        while (idx + 1 < n && this.tokens[idx].kind === 'op' && this.tokens[idx].text === '.'
          && (this.tokens[idx + 1].kind === 'ident' || this.tokens[idx + 1].kind === 'keyword')) {
          idx += 2;
        }
        if (idx >= n || this.tokens[idx].kind !== 'op' || this.tokens[idx].text !== '(') { broken = true; break; }
        if (this.matchingParen) {
          const close = this.matchingParen[idx];
          if (close < 0) { broken = true; break; }
          idx = close + 1;
        } else {
          const openIdx = idx;
          idx++;
          let parenDepth = 1;
          let steps = 0;
          while (idx < n && parenDepth > 0) {
            if (++steps > 128) {
              const close = this.getMatchingParenTable()[openIdx];
              if (close < 0) { parenDepth = 1; break; }
              idx = close + 1;
              parenDepth = 0;
              break;
            }
            const tk = this.tokens[idx];
            if (tk.kind === 'op') {
              if (tk.text === '(' || tk.text === '@(' || tk.text === '$(') parenDepth++;
              else if (tk.text === ')') parenDepth--;
            }
            idx++;
          }
          if (parenDepth !== 0) { broken = true; break; }
        }
        if (idx >= n || this.tokens[idx].kind !== 'op' || this.tokens[idx].text !== ']') { broken = true; break; }
        idx++;
        count++;
      }
      cachedEnd = broken || (count === 0 && visited.length === 0) ? -1 : idx;
      if (visited.length > 1 || broken) {
        if (!this.attrChainEnd) this.attrChainEnd = new Map();
        for (const v of visited) this.attrChainEnd.set(v, cachedEnd);
      }
    }

    if (cachedEnd < 0 || cachedEnd >= n) return false;
    const next = this.tokens[cachedEnd];
    if (next.kind !== 'keyword') return false;
    const kw = next.text.toLowerCase();
    if (target === 'param') {
      if (kw !== 'param') return false;
      const after = this.tokens[cachedEnd + 1];
      return !(after && !after.lineBreakBefore && after.kind === 'op' && after.text === '=');
    }
    return kw === 'class' || kw === 'enum';
  }

  private getNonTypeTokenPrefix(): Int32Array {
    if (this.nonTypeTokenPrefix) return this.nonTypeTokenPrefix;
    const n = this.tokens.length;
    const pref = new Int32Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      const t = this.tokens[i];
      const prev = i > 0 ? this.tokens[i - 1] : undefined;
      const next = i + 1 < n ? this.tokens[i + 1] : undefined;
      let valid = false;
      if (t.kind === 'ident' || t.kind === 'keyword') {
        // Adjacent ident/keyword tokens without `.`/`+`/`,`/`[`/`]` are invalid unless CLR arity `` `1 ``
        const prevWord = prev && (prev.kind === 'ident' || prev.kind === 'keyword');
        valid = !prevWord || (t.kind === 'ident' && t.text.startsWith('`') && t.start === prev.end);
      } else if (t.kind === 'op') {
        if (t.text === '.' || t.text === ',' || t.text === '[' || t.text === ']') {
          valid = true;
        } else if (t.text === '+' && next && (next.kind === 'ident' || next.kind === 'keyword')) {
          valid = true;
        } else if (t.text === '=' && prev && (prev.kind === 'ident' || prev.kind === 'keyword') && i >= 2 && this.tokens[i - 2].kind === 'op' && this.tokens[i - 2].text === ',') {
          valid = true;
        } else if (t.text === '-' && prev && (prev.kind === 'ident' || prev.kind === 'keyword') && next && (next.kind === 'ident' || next.kind === 'keyword')) {
          valid = true;
        }
      } else if (t.kind === 'number' && prev) {
        if (
          (prev.kind === 'ident' && prev.text.startsWith('`') && t.start === prev.end)
          || (prev.kind === 'op' && prev.text === '=')
          || (prev.kind === 'op' && prev.text === '.' && t.start === prev.end)
        ) {
          valid = true;
        }
      }
      if (!valid) acc++;
      pref[i + 1] = acc;
    }
    this.nonTypeTokenPrefix = pref;
    return pref;
  }

  private tryParseLeadingAttributes(): AttributeNode[] {
    const attrs: AttributeNode[] = [];
    while (this.atOp('[')) {
      const a = this.tryParseAttribute();
      if (!a) break;
      attrs.push(a);
    }
    return attrs;
  }

  private tryParseAttribute(): AttributeNode | undefined {
    if (!this.atOp('[')) return undefined;
    const saved = this.pos;
    const savedErrs = this.errors.length;
    const start = this.cur().start;
    this.next(); // consume '['

    const nameStart = this.cur().start;
    const nameParts: string[] = [];
    if (this.cur().kind !== 'ident' && this.cur().kind !== 'keyword') {
      this.pos = saved;
      this.errors.length = savedErrs;
      return undefined;
    }
    nameParts.push(this.next().text);
    while (this.atOp('.') && (this.peek().kind === 'ident' || this.peek().kind === 'keyword')) {
      this.next();
      nameParts.push(this.next().text);
    }
    const nameEnd = this.prev().end;
    const name = nameParts.join('.');

    // Attributes have (...) immediately after name; plain [Type] without () is a type annotation
    if (!this.atOp('(')) {
      this.pos = saved;
      this.errors.length = savedErrs;
      return undefined;
    }

    this.next(); // consume '('
    const args: AttributeArg[] = [];
    while (!this.atEnd() && !this.atOp(')') && !this.atOp(']')) {
      const before = this.pos;
      const argStart = this.cur().start;
      if (
        (this.cur().kind === 'ident' || this.cur().kind === 'keyword')
        && this.peek().kind === 'op'
        && this.peek().text === '='
      ) {
        const argName = this.next().text;
        this.next(); // '='
        const val = this.parseExpression(false);
        args.push({ kind: 'AttributeArg', start: argStart, end: val.end, name: argName, value: val });
      } else if (
        (this.cur().kind === 'ident' || this.cur().kind === 'keyword')
        && (this.peek().kind === 'op' && (this.peek().text === ',' || this.peek().text === ')'))
      ) {
        // Bare boolean named flag like [Parameter(Mandatory, ValueFromPipeline)]
        const argName = this.next().text;
        args.push({ kind: 'AttributeArg', start: argStart, end: this.prev().end, name: argName });
      } else {
        const val = this.parseExpression(false);
        args.push({ kind: 'AttributeArg', start: argStart, end: val.end, value: val });
      }
      if (!this.eatOp(',')) break;
      if (this.pos === before) this.next();
    }
    this.expectOp(')', "Expected ')' in attribute arguments.");
    if (!this.eatOp(']')) {
      // Once `[Ident(` matched, commit to the attribute to prevent exponential O(2^D) backtracking
      this.err(this.cur().start, this.cur().end, "Expected ']' to close attribute.");
    }
    return {
      kind: 'Attribute',
      start,
      end: Math.max(start, this.prev().end),
      name,
      nameSpan: { start: nameStart, end: nameEnd },
      args,
    };
  }

  private parseTypeLiteral(): TypeNode | undefined {
    if (!this.atOp('[')) return undefined;
    const start = this.cur().start;
    this.next(); // '['
    const inner = this.parseTypeInner();
    // Assembly-qualified type suffix: `[System.Text.Json.JsonSerializer, System.Text.Json]`
    if (this.atOp(',')) {
      let depth = 0;
      while (!this.atEnd()) {
        if (this.atOp('[')) {
          depth++;
          this.next();
        } else if (this.atOp(']')) {
          if (depth === 0) break;
          depth--;
          this.next();
        } else if (this.cur().lineBreakBefore) {
          break;
        } else {
          this.next();
        }
      }
    }
    let end: number;
    let textEnd: number;
    if (this.eatOp(']')) {
      end = this.prev().end;
      textEnd = Math.max(start + 1, end - 1);
    } else {
      end = Math.max(start + 1, this.prev().end);
      textEnd = end;
      this.err(end, end, "Expected ']' in type literal.");
    }
    return {
      kind: 'TypeNode',
      start,
      end,
      text: this.src.slice(start + 1, textEnd).trim(),
      baseName: inner.baseName,
      baseNameSpan: inner.baseNameSpan,
      typeArgs: inner.typeArgs,
      isArray: inner.isArray,
    };
  }

  private parseBareTypeNode(): TypeNode | undefined {
    const start = this.cur().start;
    const inner = this.parseTypeInner();
    if (!inner.baseName) return undefined;
    const end = Math.max(start, this.prev().end);
    return {
      kind: 'TypeNode',
      start,
      end,
      text: this.src.slice(start, end).trim(),
      baseName: inner.baseName,
      baseNameSpan: inner.baseNameSpan,
      typeArgs: inner.typeArgs,
      isArray: inner.isArray,
    };
  }

  private parseTypeInner(): { baseName: string; baseNameSpan: Span; typeArgs: TypeNode[]; isArray: boolean } {
    const baseStart = this.cur().start;
    if (!this.enter()) {
      return { baseName: '', baseNameSpan: { start: baseStart, end: baseStart }, typeArgs: [], isArray: false };
    }
    try {
      let baseEnd = baseStart;
      const parts: string[] = [];
      if (this.cur().kind === 'ident' || this.cur().kind === 'keyword') {
        const first = this.next();
        parts.push(first.text);
        baseEnd = first.end;
        while (!this.atEnd()) {
          if (
            (this.atOp('.') || this.atOp('+'))
            && (this.peek().kind === 'ident' || this.peek().kind === 'keyword')
          ) {
            const sep = this.next().text;
            const seg = this.next();
            parts.push(sep + seg.text);
            baseEnd = seg.end;
          } else if (this.cur().kind === 'ident' && this.cur().text.startsWith('`') && this.cur().start === baseEnd) {
            // CLR generic arity suffix e.g. List`1, Dictionary`2
            const arity = this.next();
            parts.push(arity.text);
            baseEnd = arity.end;
            if (this.cur().kind === 'number' && this.cur().start === baseEnd) {
              const more = this.next();
              parts.push(more.text);
              baseEnd = more.end;
            }
          } else {
            break;
          }
        }
      }
      const baseName = parts.join('');
      const baseNameSpan: Span = { start: baseStart, end: baseEnd };
      const typeArgs: TypeNode[] = [];
      let isArray = false;

      while (this.atOp('[')) {
        if (this.peek().kind === 'op' && (this.peek().text === ']' || this.peek().text === ',')) {
          // Array rank [] or [,]
          isArray = true;
          this.next();
          while (this.eatOp(',')) {
            // multi-dim rank
          }
          this.eatOp(']');
        } else {
          // Generic type args `[string, int]` or assembly-qualified `[[System.String, mscorlib]]`
          this.next(); // '['
          while (!this.atEnd() && !this.atOp(']')) {
            const before = this.pos;
            if (this.atOp('[')) {
              const subNode = this.parseTypeLiteral();
              if (subNode) typeArgs.push(subNode);
            } else {
              const argStart = this.cur().start;
              const sub = this.parseTypeInner();
              const argEnd = Math.max(argStart, this.prev().end);
              typeArgs.push({
                kind: 'TypeNode',
                start: argStart,
                end: argEnd,
                text: this.src.slice(argStart, argEnd).trim(),
                baseName: sub.baseName,
                baseNameSpan: sub.baseNameSpan,
                typeArgs: sub.typeArgs,
                isArray: sub.isArray,
              });
            }
            if (!this.eatOp(',')) break;
            if (this.pos === before) this.next();
          }
          this.eatOp(']');
        }
      }
      // Nested CLR types after generic args (e.g. `[Dictionary[string, int]+KeyCollection]` or `+Enumerator[]`)
      while (!this.atEnd() && (this.atOp('+') || this.atOp('.')) && (this.peek().kind === 'ident' || this.peek().kind === 'keyword')) {
        this.next(); // '+' or '.'
        this.next(); // nested type segment
        while (this.atOp('[')) {
          if (this.peek().kind === 'op' && (this.peek().text === ']' || this.peek().text === ',')) {
            isArray = true;
            this.next();
            while (this.eatOp(',')) { /* multi-dim rank */ }
            this.eatOp(']');
          } else {
            break;
          }
        }
      }
      return { baseName, baseNameSpan, typeArgs, isArray };
    } finally {
      this.leave();
    }
  }

  private parseParamBlock(leadingAttrs: AttributeNode[]): ParamBlockNode {
    const start = leadingAttrs.length > 0 ? leadingAttrs[0].start : this.cur().start;
    const kwTok = this.next(); // 'param'
    const { params, trailingCommaSpan } = this.parseParamListWithMeta();
    return {
      kind: 'ParamBlock',
      start,
      end: this.prev().end,
      paramKeywordSpan: { start: kwTok.start, end: kwTok.end },
      trailingCommaSpan,
      attributes: leadingAttrs,
      params,
    };
  }

  private parseParamList(): ParameterNode[] {
    return this.parseParamListWithMeta().params;
  }

  private parseParamListWithMeta(): { params: ParameterNode[]; trailingCommaSpan?: Span } {
    const params: ParameterNode[] = [];
    let trailingCommaSpan: Span | undefined;
    if (!this.expectOp('(')) return { params };

    while (!this.atEnd() && !this.atOp(')')) {
      const before = this.pos;
      const pStart = this.cur().start;
      const attrs: AttributeNode[] = [];
      let type: TypeNode | undefined;

      while (this.atOp('[')) {
        const attr = this.tryParseAttribute();
        if (attr) {
          attrs.push(attr);
        } else {
          const t = this.parseTypeLiteral();
          if (t) type = t;
          else break;
        }
      }

      if (this.cur().kind === 'variable') {
        const vTok = this.next();
        const v = parseVarToken(vTok);
        let defaultValue: Expr | undefined;
        if (this.eatOp('=')) {
          defaultValue = this.parseExpression(false);
        }
        params.push({
          kind: 'Parameter',
          start: pStart,
          end: defaultValue ? defaultValue.end : vTok.end,
          name: v.name,
          nameSpan: { start: vTok.start, end: vTok.end },
          type,
          attributes: attrs,
          defaultValue,
        });
      } else if (!this.atOp(')') && !this.atOp(',')) {
        this.err(this.cur().start, this.cur().end, 'Expected parameter variable.');
        this.next();
      }

      if (this.atOp(',')) {
        const commaTok = this.next();
        if (this.atOp(')')) {
          trailingCommaSpan = { start: commaTok.start, end: commaTok.end };
          break;
        }
      } else {
        break;
      }
      if (this.pos === before) this.next();
    }
    this.expectOp(')');
    return { params, trailingCommaSpan };
  }

  private parseUsingStmt(): UsingStmt | undefined {
    const start = this.cur().start;
    this.next(); // 'using'
    const kindTok = this.cur();
    const kLower = kindTok.text.toLowerCase();
    if (kLower !== 'module' && kLower !== 'namespace' && kLower !== 'assembly' && kLower !== 'command') {
      this.err(kindTok.start, kindTok.end, "Expected 'module', 'namespace', or 'assembly' after 'using'.");
      return undefined;
    }
    this.next();
    const targetStart = this.cur().start;
    let target = '';
    if (this.cur().kind === 'string') {
      const st = this.next();
      target = unquotePsString(st.text, st.expandable, st.here);
    } else if (this.atOp('@{')) {
      const ht = this.parseHashtable();
      const modEntry = ht.entries.find((e) => e.key.toLowerCase() === 'modulename');
      target = modEntry && modEntry.value.kind === 'LiteralExpr' && typeof modEntry.value.value === 'string'
        ? modEntry.value.value
        : this.src.slice(ht.start, ht.end);
    } else {
      while (!this.atEnd() && !this.cur().lineBreakBefore && !this.atOp(';') && !this.atOp('}')) {
        target += this.next().text;
      }
    }
    const targetEnd = Math.max(targetStart, this.prev().end);
    return {
      kind: 'UsingStmt',
      start,
      end: targetEnd,
      usingKind: kLower as UsingStmt['usingKind'],
      target,
      targetSpan: { start: targetStart, end: targetEnd },
    };
  }

  /**
   * True when `foreach` introduces a `foreach (...) { ... }` loop rather than the
   * `foreach` alias for `ForEach-Object` (e.g. `1..5 | foreach { $_ }` or `foreach -Parallel { $_ }`).
   */
  private isForEachLoop(): boolean {
    if (!this.atKw('foreach')) return false;
    let off = 1;
    while (true) {
      const t = this.peek(off);
      if (t.kind === 'eof') return false;
      if (t.kind === 'op' && t.text === '(') {
        const pVar = this.peek(off + 1);
        const pIn = this.peek(off + 2);
        return pVar.kind === 'variable' && pIn.kind === 'keyword' && pIn.text.toLowerCase() === 'in';
      }
      if (t.kind === 'op' && t.text === '{') return false;
      if (t.kind === 'param') {
        const lower = t.text.toLowerCase();
        if (lower === '-parallel') {
          off++;
          continue;
        }
        if (lower === '-throttlelimit') {
          off++;
          const val = this.peek(off);
          if (val.kind === 'number' || val.kind === 'variable') off++;
          continue;
        }
        return false;
      }
      return false;
    }
  }

  /** True when the current token is immediately followed on the same line by `=` (for example DSC resource properties like `Filter = '...'`). */
  private isFollowedByAssignEq(): boolean {
    const p = this.peek();
    return !p.lineBreakBefore && p.kind === 'op' && p.text === '=';
  }

  /** True when `configuration Name { ... }` introduces a DSC Configuration declaration. */
  private isConfigurationDecl(): boolean {
    if (!this.atKw('configuration')) return false;
    const p1 = this.peek(1);
    if (p1.kind !== 'ident' && p1.kind !== 'keyword') return false;
    const p2 = this.peek(2);
    return p2.kind === 'op' && (p2.text === '{' || p2.text === '(');
  }

  private tryParseControlFlowStmt(): Stmt | undefined {
    if (this.atKw('if')) return this.parseIfStmt();
    if (this.atKw('switch')) return this.parseSwitchStmt();
    if (this.atKw('for')) return this.parseForStmt();
    if (this.atKw('foreach') && this.isForEachLoop()) return this.parseForEachStmt();
    if (this.atKw('while')) return this.parseWhileStmt();
    if (this.atKw('do')) return this.parseDoStmt();
    if (this.atKw('try')) return this.parseTryStmt();
    if (this.atKw('data')) return this.parseDataStmt();
    return undefined;
  }

  private parseStmt(): Stmt | undefined {
    if (!this.enter()) return undefined;
    try {
      // Optional loop label `:label` (may be a keyword like `:end` or `:default`)
      if (this.atOp(':') && (this.peek().kind === 'ident' || this.peek().kind === 'keyword') && !this.peek().lineBreakBefore) {
        this.next();
        this.next();
      }

      // DSC resource property assignments whose name collides with a keyword (e.g. `Filter = '...'`, `Class = '...'`, `Data = '...'`)
      if (this.cur().kind === 'keyword' && this.isFollowedByAssignEq()) {
        return this.parsePipelineChainOrAssignment();
      }

      if (this.atKw('using')) return this.parseUsingStmt();
      if (this.atKw('function') || this.atKw('filter') || this.atKw('workflow') || this.isConfigurationDecl()) {
        return this.parseFunctionDecl();
      }
      if (this.atKw('class')) return this.parseClassDecl([]);
      if (this.atKw('enum')) return this.parseEnumDecl([]);
      // Leading attribute on class or enum, e.g. `[Flags()] enum Foo {}` or `[DscResource()] class Bar {}`
      if (this.atOp('[') && this.looksLikeLeadingAttrBefore('typeDecl')) {
        const attrs = this.tryParseLeadingAttributes();
        if (attrs.length > 0 && this.atKw('class')) return this.parseClassDecl(attrs);
        if (attrs.length > 0 && this.atKw('enum')) return this.parseEnumDecl(attrs);
        if (attrs.length > 0) {
          const aStart = attrs[0].start;
          const aEnd = attrs[attrs.length - 1].end;
          return {
            kind: 'ExprStmt',
            start: aStart,
            end: aEnd,
            expr: { kind: 'LiteralExpr', start: aStart, end: aEnd, litKind: 'null', raw: '', value: null },
          };
        }
      }

      const cf = this.tryParseControlFlowStmt();
      if (cf) return cf;

      if (this.atKw('trap')) return this.parseTrapStmt();
      if (this.atKw('return')) return this.parseReturnStmt();
      if (this.atKw('throw')) return this.parseThrowStmt();
      if (this.atKw('break') || this.atKw('continue') || this.atKw('exit')) return this.parseFlowStmt();

      return this.parsePipelineChainOrAssignment();
    } finally {
      this.leave();
    }
  }

  private parsePipelineChainOrAssignment(): Stmt {
    let left = this.parsePipelineOrAssignment();
    while (!this.atEnd() && (this.atOp('&&') || this.atOp('||'))) {
      const opTok = this.next();
      const right = this.parsePipelineOrAssignment();
      left = {
        kind: 'PipelineChainStmt',
        start: left.start,
        end: right.end,
        operator: opTok.text as '&&' | '||',
        opSpan: { start: opTok.start, end: opTok.end },
        left,
        right,
      };
    }
    return left;
  }

  private parseFunctionDecl(): FunctionDecl {
    const start = this.cur().start;
    const declKind = this.next().text.toLowerCase() as FunctionDecl['declKind'];

    const isFuncNameTok = (tok: Token): boolean => {
      if (tok.kind === 'ident' || tok.kind === 'keyword' || tok.kind === 'number' || tok.kind === 'param' || tok.kind === 'dashOp') {
        return true;
      }
      if (tok.kind === 'op') {
        return tok.text !== '{' && tok.text !== '}' && tok.text !== '(' && tok.text !== ')'
          && tok.text !== ';' && tok.text !== ',' && tok.text !== '|' && tok.text !== '&'
          && tok.text !== '&&' && tok.text !== '||' && !REDIR_OPS.has(tok.text);
      }
      return false;
    };

    let nameStart = this.cur().start;
    let scope: string | undefined;
    let name = '';
    if (isFuncNameTok(this.cur())) {
      const first = this.next();
      name = first.text;
      // Optional scope prefix `script:Get-Foo` / `global:01c1...` OR drive function `function C: { ... }`
      if (
        (first.kind === 'ident' || first.kind === 'keyword')
        && this.atOp(':')
        && !this.cur().lineBreakBefore
        && this.cur().start === first.end
      ) {
        const colon = this.cur();
        const after = this.peek();
        if (!after.lineBreakBefore && after.start === colon.end && isFuncNameTok(after)) {
          scope = name;
          this.next(); // ':'
          nameStart = this.cur().start;
          name = this.next().text;
        } else {
          this.next(); // ':'
          name += ':';
        }
      }
      // Consume any remaining adjacent function-name characters (dots, digits, *, #, -, etc.)
      while (!this.atEnd() && !this.cur().lineBreakBefore && this.cur().start === this.prev().end && isFuncNameTok(this.cur())) {
        name += this.next().text;
      }
    } else {
      this.err(this.cur().start, this.cur().end, 'Expected function name.');
    }
    const nameEnd = Math.max(nameStart, this.prev().end);

    let headerParams: ParameterNode[] = [];
    if (this.atOp('(')) {
      headerParams = this.parseParamList();
    }

    const body = this.parseBracedScriptBlock();
    const helpComment = findHelpComment(this.comments, this.src, start, body.start, body.end);
    return {
      kind: 'FunctionDecl',
      start,
      end: body.end,
      declKind,
      scope,
      name,
      nameSpan: { start: nameStart, end: nameEnd },
      headerParams,
      body,
      helpComment,
    };
  }

  private parseClassDecl(attributes: AttributeNode[]): ClassDecl {
    const start = attributes.length > 0 ? attributes[0].start : this.cur().start;
    this.next(); // 'class'
    const nameTok = this.cur();
    const name = nameTok.kind === 'ident' || nameTok.kind === 'keyword' ? this.next().text : '';
    const nameSpan: Span = { start: nameTok.start, end: name ? nameTok.end : nameTok.start };
    if (!name) this.err(nameTok.start, nameTok.end, 'Expected class name.');

    const bases: TypeNode[] = [];
    if (this.eatOp(':')) {
      while (!this.atEnd() && !this.atOp('{')) {
        const before = this.pos;
        const base = this.parseBareTypeNode();
        if (base) bases.push(base);
        if (!this.eatOp(',')) break;
        if (this.pos === before) this.next();
      }
    }

    const properties: ClassProperty[] = [];
    const methods: ClassMethod[] = [];

    if (this.expectOp('{')) {
      while (!this.atEnd() && !this.atOp('}')) {
        this.skipSeparators();
        if (this.atEnd() || this.atOp('}')) break;
        const before = this.pos;
        const mStart = this.cur().start;
        const mAttrs: AttributeNode[] = [];
        let isStatic = false;
        let isHidden = false;
        let type: TypeNode | undefined;

        while (!this.atEnd() && !this.atOp('}')) {
          if (this.atKw('static') && !(this.peek().kind === 'op' && this.peek().text === '(')) {
            isStatic = true;
            this.next();
          } else if (this.atKw('hidden') && !(this.peek().kind === 'op' && this.peek().text === '(')) {
            isHidden = true;
            this.next();
          } else if (this.atOp('[')) {
            const attr = this.tryParseAttribute();
            if (attr) {
              mAttrs.push(attr);
            } else {
              type = this.parseTypeLiteral();
            }
          } else {
            break;
          }
        }

        if (this.cur().kind === 'variable') {
          const vTok = this.next();
          const v = parseVarToken(vTok);
          let defaultValue: Expr | undefined;
          if (this.eatOp('=')) {
            defaultValue = this.parseRhsValue();
          }
          properties.push({
            kind: 'ClassProperty',
            start: mStart,
            end: defaultValue ? defaultValue.end : vTok.end,
            name: v.name,
            nameSpan: { start: vTok.start, end: vTok.end },
            type,
            attributes: mAttrs,
            isStatic,
            isHidden,
            defaultValue,
          });
        } else if ((this.cur().kind === 'ident' || this.cur().kind === 'keyword') && this.peek().kind === 'op' && this.peek().text === '(') {
          const mTok = this.next();
          const params = this.parseParamList();
          // Optional `: base(...)` constructor initializer
          let baseArgs: Expr[] | undefined;
          if (this.eatOp(':')) {
            if (this.cur().kind === 'ident' || this.cur().kind === 'keyword') this.next();
            if (this.atOp('(')) baseArgs = this.parseCallArgList();
          }
          const body = this.parseBracedScriptBlock();
          const isConstructor = !type && mTok.text.toLowerCase() === name.toLowerCase();
          methods.push({
            kind: 'ClassMethod',
            start: mStart,
            end: body.end,
            name: mTok.text,
            nameSpan: { start: mTok.start, end: mTok.end },
            returnType: type,
            params,
            attributes: mAttrs,
            isStatic,
            isHidden,
            isConstructor,
            baseArgs,
            body,
          });
        } else {
          this.err(this.cur().start, this.cur().end, 'Expected class property or method.');
          this.next();
        }
        if (this.pos === before) this.next();
      }
      this.expectOp('}');
    }

    return {
      kind: 'ClassDecl',
      start,
      end: this.prev().end,
      name,
      nameSpan,
      bases,
      attributes,
      properties,
      methods,
    };
  }

  private parseEnumDecl(attributes: AttributeNode[]): EnumDecl {
    const start = attributes.length > 0 ? attributes[0].start : this.cur().start;
    this.next(); // 'enum'
    const nameTok = this.cur();
    const name = nameTok.kind === 'ident' || nameTok.kind === 'keyword' ? this.next().text : '';
    const nameSpan: Span = { start: nameTok.start, end: name ? nameTok.end : nameTok.start };
    if (!name) this.err(nameTok.start, nameTok.end, 'Expected enum name.');

    // PowerShell 6.2+ typed enums: `enum Flags : uint32 { ... }`
    let underlyingType: TypeNode | undefined;
    if (this.eatOp(':')) {
      underlyingType = this.parseBareTypeNode();
    }

    const members: EnumMember[] = [];
    if (this.expectOp('{')) {
      while (!this.atEnd() && !this.atOp('}')) {
        this.skipSeparators();
        if (this.atOp('}')) break;
        const before = this.pos;
        if (this.cur().kind === 'ident' || this.cur().kind === 'keyword') {
          const mTok = this.next();
          let value: Expr | undefined;
          if (this.eatOp('=')) {
            value = this.parseExpression(true);
          }
          members.push({
            kind: 'EnumMember',
            start: mTok.start,
            end: value ? value.end : mTok.end,
            name: mTok.text,
            nameSpan: { start: mTok.start, end: mTok.end },
            value,
          });
        } else {
          this.err(this.cur().start, this.cur().end, 'Expected enum member name.');
          this.next();
        }
        this.eatOp(';');
        if (this.pos === before) this.next();
      }
      this.expectOp('}');
    }
    return { kind: 'EnumDecl', start, end: this.prev().end, name, nameSpan, underlyingType, attributes, members };
  }

  private parseCondition(): Expr {
    this.expectOp('(');
    const stmt = this.parsePipelineChainOrAssignment();
    this.expectOp(')');
    if (stmt.kind === 'ExprStmt') return stmt.expr;
    if (stmt.kind === 'PipelineStmt') {
      return { kind: 'PipelineExpr', start: stmt.start, end: stmt.end, elements: stmt.elements };
    }
    return { kind: 'StmtExpr', start: stmt.start, end: stmt.end, stmt };
  }

  private parseIfStmt(): IfStmt {
    const start = this.cur().start;
    const branches: IfBranch[] = [];
    this.next(); // 'if'
    const cond = this.parseCondition();
    const body = this.parseBracedScriptBlock();
    branches.push({ start, end: body.end, condition: cond, body });

    while (this.atKw('elseif')) {
      const bStart = this.cur().start;
      this.next();
      const c = this.parseCondition();
      const b = this.parseBracedScriptBlock();
      branches.push({ start: bStart, end: b.end, condition: c, body: b });
    }

    let elseBody: ScriptBlockNode | undefined;
    if (this.eatKw('else')) {
      elseBody = this.parseBracedScriptBlock();
    }

    return {
      kind: 'IfStmt',
      start,
      end: elseBody ? elseBody.end : branches[branches.length - 1].end,
      branches,
      elseBody,
    };
  }

  private parseSwitchStmt(): SwitchStmt {
    const start = this.cur().start;
    this.next(); // 'switch'
    const flags: string[] = [];
    let fileArg: Expr | undefined;
    while (this.cur().kind === 'param' || this.cur().kind === 'dashOp') {
      const f = this.next().text.toLowerCase();
      flags.push(f);
      if (f.length >= 2 && '-file'.startsWith(f) && !this.atOp('(') && !this.atOp('{')) {
        fileArg = this.parseCommandArgExpr();
      }
    }
    const subject: Expr = fileArg ?? this.parseCondition();

    const clauses: SwitchClause[] = [];
    if (this.expectOp('{')) {
      while (!this.atEnd() && !this.atOp('}')) {
        this.skipSeparators();
        if (this.atOp('}')) break;
        const before = this.pos;
        const cStart = this.cur().start;
        let isDefault = false;
        let condition: Expr | undefined;
        if (this.cur().kind === 'ident' && this.cur().text.toLowerCase() === 'default' && this.peek().kind === 'op' && this.peek().text === '{') {
          isDefault = true;
          this.next();
        } else {
          condition = this.parseSwitchCondition();
        }
        const body = this.parseBracedScriptBlock();
        clauses.push({ kind: 'SwitchClause', start: cStart, end: body.end, isDefault, condition, body });
        if (this.pos === before) this.next();
      }
      this.expectOp('}');
    }
    return { kind: 'SwitchStmt', start, end: this.prev().end, flags, subject, clauses };
  }

  private looksLikeStaticMemberType(): boolean {
    if (!this.atOp('[')) return false;
    if (this.matchingBracket) {
      const close = this.matchingBracket[this.pos];
      if (close < 0) return false;
      const lb = this.getLineBreakPrefix();
      if (lb[close] !== lb[this.pos]) return false;
      const after = this.tokens[close + 1];
      return Boolean(after && !after.lineBreakBefore && after.kind === 'op' && after.text === '::');
    }
    let depth = 0;
    let off = 0;
    while (true) {
      if (off > 64) {
        const close = this.getMatchingBracketTable()[this.pos];
        if (close < 0) return false;
        const lb = this.getLineBreakPrefix();
        if (lb[close] !== lb[this.pos]) return false;
        const after = this.tokens[close + 1];
        return Boolean(after && !after.lineBreakBefore && after.kind === 'op' && after.text === '::');
      }
      const t = this.peek(off);
      if (t.kind === 'eof' || (off > 0 && t.lineBreakBefore)) return false;
      if (t.kind === 'op' && (t.text === '[' || t.text === '?[')) depth++;
      else if (t.kind === 'op' && t.text === ']') {
        depth--;
        if (depth === 0) {
          const after = this.peek(off + 1);
          return !after.lineBreakBefore && after.kind === 'op' && after.text === '::';
        }
      }
      off++;
    }
  }

  private parseSwitchCondition(): Expr {
    if (this.isExpandableBarewordHead()) {
      return this.parseExpandableBareword();
    }
    const c = this.cur();
    // Standard expression forms: string, number, variable, scriptblock `{ ... }`, paren `(...)`, subexpr `$(...)`,
    // signed numeric literal `-1` / `+1`, or `[Enum]::Member`
    if (
      c.kind === 'string'
      || c.kind === 'variable'
      || (c.kind === 'op' && (c.text === '{' || c.text === '(' || c.text === '$('))
      || (c.kind === 'op' && (c.text === '-' || c.text === '+') && this.peek().kind === 'number' && this.peek().start === c.end)
      || (c.kind === 'op' && c.text === '[' && this.looksLikeStaticMemberType())
    ) {
      return this.parseExpression(true);
    }
    // Pure number (not version/IP bareword)
    if (c.kind === 'number' && !this.isNumericBareword()) {
      return this.parseExpression(true);
    }
    // Bareword switch pattern: e.g. `foo`, `*.txt`, `^err.*$`, `5.0.0`, `[a-z]+`, `+`, `-`
    const start = c.start;
    let text = '';
    while (!this.atEnd() && (text.length === 0 || !this.cur().lineBreakBefore)) {
      const cur = this.cur();
      if (cur.kind === 'op' && (cur.text === '{' || cur.text === '}' || cur.text === ';')) break;
      if (text.length > 0 && cur.start > this.prev().end) break;
      text += this.next().text;
    }
    const end = Math.max(start, this.prev().end);
    return { kind: 'LiteralExpr', start, end, litKind: 'string', raw: text, value: text };
  }

  private parseForStmt(): ForStmt {
    const start = this.cur().start;
    this.next(); // 'for'
    let init: Expr | undefined;
    let condition: Expr | undefined;
    let iterator: Expr | undefined;
    if (this.expectOp('(')) {
      if (!this.atOp(';') && !this.atOp(')')) init = this.parseForClauseExpr();
      this.eatOp(';');
      if (!this.atOp(';') && !this.atOp(')')) {
        const condStmt = this.parsePipelineChainOrAssignment();
        condition = condStmt.kind === 'ExprStmt'
          ? condStmt.expr
          : condStmt.kind === 'PipelineStmt'
            ? { kind: 'PipelineExpr', start: condStmt.start, end: condStmt.end, elements: condStmt.elements }
            : { kind: 'StmtExpr', start: condStmt.start, end: condStmt.end, stmt: condStmt };
      }
      this.eatOp(';');
      if (!this.atOp(')')) iterator = this.parseForClauseExpr();
      this.expectOp(')');
    }
    const body = this.parseBracedScriptBlock();
    return { kind: 'ForStmt', start, end: body.end, init, condition, iterator, body };
  }

  private parseForClauseExpr(): Expr {
    const first = this.parseForSingleExpr();
    if (!this.atOp(',')) return first;
    const elements: Expr[] = [first];
    while (this.eatOp(',')) {
      if (this.atOp(';') || this.atOp(')') || this.atEnd()) break;
      elements.push(this.parseForSingleExpr());
    }
    return { kind: 'ArrayExpr', start: elements[0].start, end: elements[elements.length - 1].end, elements, explicit: false };
  }

  private parseForSingleExpr(): Expr {
    if (this.startsCommandMode()) {
      return this.parseCommandExpr();
    }
    return this.parseAssignOrExpr();
  }

  private parseForEachStmt(): ForEachStmt {
    const start = this.cur().start;
    this.next(); // 'foreach'
    let isParallel = false;
    while (this.cur().kind === 'param') {
      const flag = this.next().text.toLowerCase();
      if (flag === '-parallel') isParallel = true;
      else if (flag === '-throttlelimit' && (this.cur().kind === 'number' || this.cur().kind === 'variable')) {
        this.next();
      }
    }
    let variable: VarExpr = { kind: 'VarExpr', start, end: start, name: '', raw: '$' };
    let collection: Expr = { kind: 'LiteralExpr', start, end: start, litKind: 'null', raw: '$null', value: null };
    if (this.expectOp('(')) {
      if (this.cur().kind === 'variable') {
        variable = parseVarToken(this.next());
      } else {
        this.err(this.cur().start, this.cur().end, 'Expected loop variable in foreach.');
      }
      if (!this.eatKw('in')) {
        this.err(this.cur().start, this.cur().end, "Expected 'in' in foreach.");
      }
      collection = this.parsePipelineAsExpr();
      this.expectOp(')');
    }
    const body = this.parseBracedScriptBlock();
    return { kind: 'ForEachStmt', start, end: body.end, variable, collection, isParallel, body };
  }

  private parseWhileStmt(): WhileStmt {
    const start = this.cur().start;
    this.next(); // 'while'
    const condition = this.parseCondition();
    const body = this.parseBracedScriptBlock();
    return { kind: 'WhileStmt', start, end: body.end, condition, body };
  }

  private parseDoStmt(): DoStmt {
    const start = this.cur().start;
    this.next(); // 'do'
    const body = this.parseBracedScriptBlock();
    let isUntil = false;
    if (this.eatKw('until')) {
      isUntil = true;
    } else if (!this.eatKw('while')) {
      this.err(this.cur().start, this.cur().end, "Expected 'while' or 'until' after 'do' block.");
    }
    let condition: Expr;
    if (this.atOp('(')) {
      condition = this.parseCondition();
    } else {
      this.err(this.cur().start, this.cur().end, "Expected '(' for do-loop condition.");
      condition = { kind: 'LiteralExpr' as const, start: this.cur().start, end: this.cur().start, litKind: 'bool' as const, raw: '$false', value: false };
    }
    return { kind: 'DoStmt', start, end: this.prev().end, isUntil, body, condition };
  }

  private parseTryStmt(): TryStmt {
    const start = this.cur().start;
    this.next(); // 'try'
    const body = this.parseBracedScriptBlock();
    const catches: CatchClause[] = [];
    while (this.atKw('catch')) {
      const cStart = this.cur().start;
      this.next();
      const types: TypeNode[] = [];
      while (this.atOp('[')) {
        const ty = this.parseTypeLiteral();
        if (ty) types.push(ty);
        if (!this.eatOp(',')) break;
      }
      const cBody = this.parseBracedScriptBlock();
      catches.push({ kind: 'CatchClause', start: cStart, end: cBody.end, types, body: cBody });
    }
    let finallyBody: ScriptBlockNode | undefined;
    if (this.eatKw('finally')) {
      finallyBody = this.parseBracedScriptBlock();
    }
    const end = finallyBody ? finallyBody.end : catches.length > 0 ? catches[catches.length - 1].end : body.end;
    return { kind: 'TryStmt', start, end, body, catches, finallyBody };
  }

  private parseTrapStmt(): Stmt {
    const start = this.cur().start;
    this.next(); // 'trap'
    const type = this.atOp('[') ? this.parseTypeLiteral() : undefined;
    const body = this.parseBracedScriptBlock();
    return { kind: 'TrapStmt', start, end: body.end, type, body };
  }

  private parseDataStmt(): Stmt {
    const start = this.cur().start;
    this.next(); // 'data'
    let name: string | undefined;
    if (this.cur().kind === 'ident') name = this.next().text;
    while (this.cur().kind === 'param') {
      this.next();
      while (!this.atEnd() && !this.atOp('{')) {
        const before = this.pos;
        this.parseCommandArgExpr();
        if (!this.eatOp(',')) break;
        if (this.pos === before) this.next();
      }
    }
    const body = this.parseBracedScriptBlock();
    return { kind: 'DataStmt', start, end: body.end, name, body };
  }

  private parseReturnStmt(): Stmt {
    const start = this.cur().start;
    const tok = this.next(); // 'return'
    let value: Expr | undefined;
    if (!this.isStmtEnd()) {
      value = this.parseRhsValue();
    }
    return { kind: 'ReturnStmt', start, end: value ? value.end : tok.end, value };
  }

  private parseThrowStmt(): Stmt {
    const start = this.cur().start;
    const tok = this.next(); // 'throw'
    let value: Expr | undefined;
    if (!this.isStmtEnd()) {
      value = this.parseRhsValue();
    }
    return { kind: 'ThrowStmt', start, end: value ? value.end : tok.end, value };
  }

  private parseFlowStmt(): Stmt {
    const start = this.cur().start;
    const tok = this.next();
    const flowKind = tok.text.toLowerCase() as 'break' | 'continue' | 'exit';
    let label: Expr | undefined;
    if (!this.isStmtEnd()) {
      label = flowKind === 'exit' ? this.parseRhsValue() : this.parseExpression(true);
    }
    return { kind: 'FlowStmt', start, end: label ? label.end : tok.end, flowKind, label };
  }

  /** True when the current `&` token is a PowerShell 6.0+ trailing background job operator. */
  private isBackgroundOpHere(): boolean {
    const c = this.cur();
    if (c.kind !== 'op' || c.text !== '&' || c.lineBreakBefore) return false;
    const next = this.peek();
    return next.kind === 'eof'
      || next.lineBreakBefore
      || (next.kind === 'op' && (next.text === ';' || next.text === '}' || next.text === ')' || next.text === '&&' || next.text === '||'));
  }

  private isStmtEnd(): boolean {
    const t = this.cur();
    return t.kind === 'eof'
      || t.lineBreakBefore
      || (t.kind === 'op' && (t.text === ';' || t.text === '}' || t.text === ')' || t.text === '&&' || t.text === '||'))
      || this.isBackgroundOpHere();
  }

  /**
   * Parses the right-hand side of an assignment, hashtable entry, `return`, `throw`, or `exit`.
   * Supports labeled/unlabeled control-flow statements (`$x = if (...) { 1 } else { 2 }`), pipelines,
   * and right-associative chained assignments (`$a = $b = 0`).
   */
  private parseRhsValue(): Expr {
    if (!this.enter()) {
      const t = this.cur();
      return { kind: 'LiteralExpr', start: t.start, end: t.start, litKind: 'null', raw: '', value: null };
    }
    try {
      if (this.atOp(':') && (this.peek().kind === 'ident' || this.peek().kind === 'keyword') && !this.peek().lineBreakBefore) {
        this.next();
        this.next();
      }
      const cf = this.tryParseControlFlowStmt();
      if (cf) {
        let expr: Expr = { kind: 'StmtExpr', start: cf.start, end: cf.end, stmt: cf };
        if (this.atOp('|')) {
          const elements: Expr[] = [expr];
          while (this.eatOp('|')) {
            if (this.atEnd() || this.atOp('}') || this.atOp(')') || this.atOp(';')) break;
            elements.push(this.parsePipelineElement());
          }
          expr = { kind: 'PipelineExpr', start: elements[0].start, end: elements[elements.length - 1].end, elements };
        }
        return expr;
      }

      const first = this.parsePipelineElement();

      // Chained assignment: `$a = $b = 0`
      if (!this.cur().lineBreakBefore && this.cur().kind === 'op' && ASSIGN_OPS.has(this.cur().text)) {
        const opTok = this.next();
        const val = this.parseRhsValue();
        const assign: Stmt = {
          kind: 'AssignStmt',
          start: first.start,
          end: val.end,
          operator: opTok.text,
          opSpan: { start: opTok.start, end: opTok.end },
          target: first,
          value: val,
        };
        return { kind: 'StmtExpr', start: assign.start, end: assign.end, stmt: assign };
      }

      if (this.atOp('|')) {
        const elements: Expr[] = [first];
        while (this.eatOp('|')) {
          if (this.atEnd() || this.atOp('}') || this.atOp(')') || this.atOp(';')) break;
          elements.push(this.parsePipelineElement());
        }
        return {
          kind: 'PipelineExpr',
          start: elements[0].start,
          end: elements[elements.length - 1].end,
          elements,
        };
      }

      return first;
    } finally {
      this.leave();
    }
  }

  private parsePipelineOrAssignment(): Stmt {
    const first = this.parsePipelineElement();

    // Assignment operator on the same line (e.g., `$x = Get-Process | Sort-Object CPU &`, `$x = if (...) { 1 }`)
    if (!this.cur().lineBreakBefore && this.cur().kind === 'op' && ASSIGN_OPS.has(this.cur().text)) {
      const opTok = this.next();
      const value = this.parseRhsValue();
      let backgroundOpSpan: Span | undefined;
      if (this.isBackgroundOpHere()) {
        const bg = this.next();
        backgroundOpSpan = { start: bg.start, end: bg.end };
      }
      return {
        kind: 'AssignStmt',
        start: first.start,
        end: backgroundOpSpan ? backgroundOpSpan.end : value.end,
        operator: opTok.text,
        opSpan: { start: opTok.start, end: opTok.end },
        target: first,
        value,
        backgroundOpSpan,
      };
    }

    // Pipeline `a | b | c` (with optional PS 6.0+ trailing `&` background operator)
    if (this.atOp('|')) {
      const elements: Expr[] = [first];
      while (this.eatOp('|')) {
        if (this.atEnd() || this.atOp('}') || this.atOp(')') || this.atOp(';')) break;
        elements.push(this.parsePipelineElement());
      }
      let backgroundOpSpan: Span | undefined;
      if (this.isBackgroundOpHere()) {
        const bg = this.next();
        backgroundOpSpan = { start: bg.start, end: bg.end };
      }
      return {
        kind: 'PipelineStmt',
        start: elements[0].start,
        end: backgroundOpSpan ? backgroundOpSpan.end : elements[elements.length - 1].end,
        elements,
        backgroundOpSpan,
      };
    }

    let backgroundOpSpan: Span | undefined;
    if (this.isBackgroundOpHere()) {
      const bg = this.next();
      backgroundOpSpan = { start: bg.start, end: bg.end };
    }
    return {
      kind: 'ExprStmt',
      start: first.start,
      end: backgroundOpSpan ? backgroundOpSpan.end : first.end,
      expr: first,
      backgroundOpSpan,
    };
  }

  private parsePipelineAsExpr(): Expr {
    const first = this.parsePipelineElement();
    if (!this.atOp('|')) return first;
    const elements: Expr[] = [first];
    while (this.eatOp('|')) {
      if (this.atEnd() || this.atOp('}') || this.atOp(')') || this.atOp(';')) break;
      elements.push(this.parsePipelineElement());
    }
    return {
      kind: 'PipelineExpr',
      start: elements[0].start,
      end: elements[elements.length - 1].end,
      elements,
    };
  }

  private parseAssignOrExpr(): Expr {
    if (!this.enter()) {
      const t = this.cur();
      return { kind: 'LiteralExpr', start: t.start, end: t.start, litKind: 'null', raw: '', value: null };
    }
    try {
      const left = this.parseExpression(false);
      if (!this.cur().lineBreakBefore && this.cur().kind === 'op' && ASSIGN_OPS.has(this.cur().text)) {
        const opTok = this.next();
        const right = this.startsCommandMode() ? this.parseCommandExpr() : this.parseAssignOrExpr();
        const assign: Stmt = {
          kind: 'AssignStmt',
          start: left.start,
          end: right.end,
          operator: opTok.text,
          opSpan: { start: opTok.start, end: opTok.end },
          target: left,
          value: right,
        };
        return { kind: 'StmtExpr', start: assign.start, end: assign.end, stmt: assign };
      }
      return left;
    } finally {
      this.leave();
    }
  }

  /**
   * Decides whether the current pipeline element starts in Command Mode or Expression Mode.
   */
  private startsCommandMode(): boolean {
    const t = this.cur();
    if (t.kind === 'op' && (t.text === '&' || t.text === '.')) {
      const p = this.peek();
      if (p.kind !== 'eof' && !p.lineBreakBefore) return true;
    }
    if (t.kind === 'op' && (t.text === '?' || t.text === '%')) {
      // Built-in `?` (Where-Object) and `%` (ForEach-Object) aliases
      return true;
    }
    if (t.kind === 'ident') {
      return true;
    }
    if (t.kind === 'keyword') {
      if (this.isFollowedByAssignEq()) return false;
      const k = t.text.toLowerCase();
      if (k === 'foreach' && !this.isForEachLoop()) return true;
      if (k !== 'foreach' && COMMANDABLE_KEYWORDS.has(k)) {
        return true;
      }
    }
    if (t.kind === 'op' && (t.text === '/' || t.text === '\\' || t.text === '~')) {
      return true;
    }
    if (t.kind === 'op' && t.text === '*') {
      // Star-prefixed PowerShell command names (for example `*Die`, `*Path`, `*Run`)
      const p = this.peek();
      if (!p.lineBreakBefore && p.start === t.end && (p.kind === 'ident' || p.kind === 'keyword')) return true;
    }
    if (t.kind === 'op' && t.text === '..') {
      const p = this.peek();
      if (p.kind === 'op' && (p.text === '/' || p.text === '\\' || p.text === '.') && p.start === t.end) return true;
    }
    return false;
  }

  private parsePipelineElement(): Expr {
    let expr: Expr = this.startsCommandMode()
      ? this.parseCommandExpr()
      : this.parseExpression(true);

    // Trailing redirections on expression-mode pipeline elements (e.g. `$x > out.txt`, `$(f) 2>&1`)
    while (!this.atEnd() && !this.cur().lineBreakBefore && this.cur().kind === 'op' && REDIR_OPS.has(this.cur().text)) {
      const opTok = this.next();
      if (!opTok.text.endsWith('&1') && !this.atEnd() && !this.cur().lineBreakBefore && !this.isCommandTerminator()) {
        const target = this.parseCommandArgExpr();
        expr = {
          kind: 'BinaryExpr',
          start: expr.start,
          end: target.end,
          operator: opTok.text,
          opSpan: { start: opTok.start, end: opTok.end },
          left: expr,
          right: target,
        };
      } else {
        expr = {
          kind: 'UnaryExpr',
          start: expr.start,
          end: opTok.end,
          operator: opTok.text,
          opSpan: { start: opTok.start, end: opTok.end },
          prefix: false,
          operand: expr,
        };
      }
    }
    return expr;
  }

  /** True when the current variable token is immediately glued to non-postfix bareword characters (e.g. `$PSScriptRoot\lib.ps1`, `$name-backup`). */
  private isExpandableBarewordHead(): boolean {
    const cur = this.cur();
    if (cur.kind !== 'variable') return false;
    const p = this.peek();
    if (p.kind === 'eof' || p.lineBreakBefore || p.start > cur.end) return false;
    if (p.kind === 'op') {
      if (
        p.text === '.' || p.text === '?.' || p.text === '::' || p.text === '[' || p.text === '?['
        || p.text === '++' || p.text === '--'
        || p.text === ',' || p.text === '|' || p.text === ';' || p.text === '}' || p.text === ')'
        || p.text === '&&' || p.text === '||' || REDIR_OPS.has(p.text)
      ) {
        return false;
      }
      if (p.text === '&') {
        const after = this.peek(2);
        if (after.kind === 'eof' || after.lineBreakBefore || (after.kind === 'op' && (after.text === ';' || after.text === '}' || after.text === ')'))) {
          return false;
        }
      }
    }
    return true;
  }

  /** Parses an unquoted expandable bareword like `$PSScriptRoot\lib.ps1`, `$name-backup`, `root\$($ns.Name)`, or `--msg="fix $bug"`. */
  private parseExpandableBareword(): LiteralExpr {
    const start = this.cur().start;
    let raw = '';
    const parts: Expr[] = [];
    while (!this.atEnd() && (raw.length === 0 || !this.cur().lineBreakBefore)) {
      const cur = this.cur();
      if (cur.kind === 'op' && (cur.text === ',' || cur.text === '|' || cur.text === ';' || cur.text === '}' || cur.text === ')' || cur.text === '&&' || cur.text === '||' || REDIR_OPS.has(cur.text))) {
        break;
      }
      // In PowerShell command mode, `(` / `@(` / `@{` / `{` after a bareword splits into a separate argument
      // (for example `New-Object System.IO.FileInfo($target)` -> `System.IO.FileInfo` + `($target)`).
      if (raw.length > 0 && cur.kind === 'op' && (cur.text === '(' || cur.text === '@(' || cur.text === '@{' || cur.text === '{')) {
        break;
      }
      if (this.isBackgroundOpHere()) break;
      if (raw.length > 0 && cur.start > this.prev().end) break;
      // Embedded `$(...)` sub-expression inside an unquoted bareword argument (`root\SQL\$($ns.Name)`)
      if (cur.kind === 'op' && cur.text === '$(') {
        const sub = this.parsePrimaryExpr();
        raw += this.src.slice(sub.start, sub.end);
        parts.push(sub);
        continue;
      }
      const tok = this.next();
      raw += tok.text;
      if (tok.kind === 'variable') {
        parts.push(parseVarToken(tok));
      } else if (tok.kind === 'string' && tok.expandable && tok.text.includes('$')) {
        for (const ep of this.parseExpandableParts(tok)) parts.push(ep);
      }
    }
    const end = Math.max(start, this.prev().end);
    return {
      kind: 'LiteralExpr',
      start,
      end,
      litKind: 'string',
      raw,
      value: raw,
      expandable: true,
      parts: parts.length > 0 ? parts : undefined,
    };
  }

  private parseCommandExpr(): CommandExpr {
    const start = this.cur().start;
    let invocationOp: '&' | '.' | undefined;
    if (this.atOp('&')) {
      invocationOp = this.next().text as '&';
    } else if (this.atOp('.')) {
      const p = this.peek();
      // `./script.ps1`, `.\script.ps1`, `../script.ps1` are direct path invocations, NOT dot-sourcing
      const isRelativePath = p.start === this.cur().end && p.kind === 'op' && (p.text === '/' || p.text === '\\' || p.text === '.');
      if (!isRelativePath) {
        invocationOp = this.next().text as '.';
      }
    }

    const nameStart = this.cur().start;
    let name = '';
    let nameExpr: Expr | undefined;

    if (invocationOp && this.isExpandableBarewordHead()) {
      const lit = this.parseExpandableBareword();
      nameExpr = lit;
      name = lit.raw;
    } else if (
      invocationOp
      && (this.cur().kind === 'variable' || this.cur().kind === 'string' || this.atOp('(') || this.atOp('$(') || this.atOp('{') || this.atOp('['))
    ) {
      nameExpr = this.atOp('[') ? this.parseUnaryExpr() : this.parsePostfixExpr();
      if (nameExpr.kind === 'LiteralExpr' && typeof nameExpr.value === 'string') {
        name = nameExpr.value;
      } else if (nameExpr.kind === 'VarExpr') {
        name = nameExpr.raw;
      }
    } else if (this.atOp('?') || this.atOp('%')) {
      name = this.next().text;
    } else {
      // Read command name including path separators (./foo.ps1, ..\bin\tool.exe, Module\Get-Foo)
      while (!this.atEnd() && (name.length === 0 || !this.cur().lineBreakBefore)) {
        const cur = this.cur();
        if (
          (cur.kind === 'ident' || cur.kind === 'keyword' || cur.kind === 'number' || (name.length > 0 && (cur.kind === 'param' || cur.kind === 'dashOp')))
          || (cur.kind === 'op' && (cur.text === '.' || cur.text === '..' || cur.text === '/' || cur.text === '\\' || cur.text === ':' || cur.text === '~' || cur.text === '-' || cur.text === '*'))
        ) {
          if (name.length > 0 && cur.start > this.prev().end) break;
          name += this.next().text;
        } else {
          break;
        }
      }
    }
    const nameEnd = Math.max(nameStart, this.prev().end);

    const args: CommandArg[] = [];
    while (!this.atEnd() && !this.cur().lineBreakBefore) {
      const c = this.cur();
      if (c.kind === 'op' && (c.text === '|' || c.text === ';' || c.text === '}' || c.text === ')' || c.text === '&&' || c.text === '||')) {
        break;
      }
      if (this.isBackgroundOpHere()) break;

      const before = this.pos;

      // Stop-parsing token `--%` consumes rest of line
      if (this.atOp('--%')) {
        const spStart = this.next().start;
        while (!this.atEnd() && !this.cur().lineBreakBefore && !this.atOp('|') && !this.atOp(';')) {
          this.next();
        }
        args.push({ kind: 'CommandArg', start: spStart, end: this.prev().end });
        break;
      }

      // Redirections: `2>&1`, `> out.txt`, `*>$null`
      if (c.kind === 'op' && REDIR_OPS.has(c.text)) {
        const rStart = this.next().start;
        let val: Expr | undefined;
        if (!c.text.endsWith('&1') && !this.atEnd() && !this.cur().lineBreakBefore && !this.isCommandTerminator()) {
          val = this.parseCommandArgExpr();
        }
        args.push({ kind: 'CommandArg', start: rStart, end: val ? val.end : this.prev().end, value: val, isRedirection: true });
        continue;
      }

      // Splat `@params`
      if (c.kind === 'splat') {
        const v = parseVarToken(this.next());
        args.push({ kind: 'CommandArg', start: v.start, end: v.end, value: v, isSplat: true });
        continue;
      }

      // Named parameter `-Path`, `-Force`, `-Not` (dashOp acts as param in command mode), or `-Confirm:$false`
      if (c.kind === 'param' || c.kind === 'dashOp') {
        const pTok = this.next();
        const paramName = pTok.text.slice(1);
        const paramSpan: Span = { start: pTok.start, end: pTok.end };
        let value: Expr | undefined;

        if (!this.cur().lineBreakBefore && this.atOp(':') && this.cur().start === pTok.end) {
          this.next(); // ':'
          if (!this.isCommandTerminator() && !this.cur().lineBreakBefore) {
            value = this.parseCommandArgExpr();
          }
        } else if (
          !this.atEnd()
          && !this.cur().lineBreakBefore
          && !this.isCommandTerminator()
          && this.cur().kind !== 'param'
          && this.cur().kind !== 'dashOp'
          && this.cur().kind !== 'splat'
          && !(this.cur().kind === 'op' && REDIR_OPS.has(this.cur().text))
        ) {
          value = this.parseCommandArgExpr();
        }
        args.push({
          kind: 'CommandArg',
          start: pTok.start,
          end: value ? value.end : pTok.end,
          paramName,
          paramSpan,
          value,
        });
        continue;
      }

      // Bare `-` (incomplete parameter while typing: `Get-ChildItem -`)
      if (this.atOp('-') && (this.peek().lineBreakBefore || this.peek().kind === 'eof' || this.peek().start > c.end)) {
        const dashTok = this.next();
        args.push({
          kind: 'CommandArg',
          start: dashTok.start,
          end: dashTok.end,
          paramName: '',
          paramSpan: { start: dashTok.start, end: dashTok.end },
        });
        continue;
      }

      // Positional argument
      const val = this.parseCommandArgExpr();
      args.push({ kind: 'CommandArg', start: val.start, end: val.end, value: val });

      if (this.pos === before) this.next();
    }

    const end = args.length > 0 ? args[args.length - 1].end : nameEnd;
    return {
      kind: 'CommandExpr',
      start,
      end,
      invocationOp,
      name,
      nameSpan: { start: nameStart, end: nameEnd },
      nameExpr,
      args,
    };
  }

  private isCommandTerminator(): boolean {
    const c = this.cur();
    return c.kind === 'eof'
      || (c.kind === 'op' && (c.text === '|' || c.text === ';' || c.text === '}' || c.text === ')' || c.text === '&&' || c.text === '||'))
      || this.isBackgroundOpHere();
  }

  /** True when a number token is immediately glued to non-terminator chars like `5.0.0`, `10.0.0.1`, `2024-01-15`. */
  private isNumericBareword(): boolean {
    const c = this.cur();
    if (c.kind !== 'number') return false;
    const p = this.peek();
    if (p.kind === 'eof' || p.lineBreakBefore || p.start > c.end) return false;
    if (p.kind === 'op') {
      return p.text === '.' || p.text === '-' || p.text === '/' || p.text === '\\' || p.text === ':';
    }
    return p.kind === 'ident' || p.kind === 'param' || p.kind === 'dashOp';
  }

  private parseCommandArgExpr(): Expr {
    const first = this.parseCommandArgSingle();
    // Comma-separated array argument: `Get-Process -Name pwsh, code`
    if (!this.cur().lineBreakBefore && this.atOp(',')) {
      const elements: Expr[] = [first];
      while (!this.cur().lineBreakBefore && this.eatOp(',')) {
        if (this.isCommandTerminator()) break;
        elements.push(this.parseCommandArgSingle());
      }
      return {
        kind: 'ArrayExpr',
        start: elements[0].start,
        end: elements[elements.length - 1].end,
        elements,
        explicit: false,
      };
    }
    return first;
  }

  private parseCommandArgSingle(): Expr {
    // Iterative unary array wrapper in command mode: `Write-Output ,$arr`, `Write-Output ,@()`
    const commaOps: Token[] = [];
    while (this.atOp(',')) {
      commaOps.push(this.next());
    }
    const c = this.cur();
    let result: Expr;
    // Variable-prefixed expandable bareword (e.g. `$env:TEMP\app.log`, `$PSScriptRoot/lib.ps1`, `$name-backup`)
    if (this.isExpandableBarewordHead()) {
      result = this.parseExpandableBareword();
    } else if (
      // Structured expressions in command argument position (NOT `[`, which starts wildcards `[a-z]*` in command mode)
      c.kind === 'variable'
      || c.kind === 'string'
      || (c.kind === 'number' && !this.isNumericBareword())
      || (c.kind === 'op' && (c.text === '(' || c.text === '@(' || c.text === '@{' || c.text === '$(' || c.text === '{'))
    ) {
      result = this.parsePostfixExpr();
    } else if (this.atOp('-') && this.peek().kind === 'number' && this.peek().start === c.end) {
      // Negative number `-1`
      const op = this.next();
      const num = this.parsePrimaryExpr();
      result = { kind: 'UnaryExpr', start: op.start, end: num.end, operator: '-', opSpan: { start: op.start, end: op.end }, prefix: true, operand: num };
    } else {
      // Bareword argument (`./src/app.ps1`, `[a-z]*.json`, `5.0.0`, `10.0.0.1`, `Stop`, `UTF8`, `https://...`, `--msg="fix $bug"`)
      result = this.parseExpandableBareword();
    }
    for (let i = commaOps.length - 1; i >= 0; i--) {
      const op = commaOps[i];
      result = {
        kind: 'UnaryExpr',
        start: op.start,
        end: result.end,
        operator: ',',
        opSpan: { start: op.start, end: op.end },
        prefix: true,
        operand: result,
      };
    }
    return result;
  }

  private parseExpression(allowComma: boolean): Expr {
    if (!this.enter()) {
      const t = this.cur();
      return { kind: 'LiteralExpr', start: t.start, end: t.start, litKind: 'null', raw: '', value: null };
    }
    try {
      let left = this.parseBinaryExpr(1, allowComma);

      // PowerShell 7.0+ ternary: `cond ? whenTrue : whenFalse`
      if (!this.cur().lineBreakBefore && this.atOp('?')) {
        this.next();
        const whenTrue = this.parseExpression(allowComma);
        this.expectOp(':', "Expected ':' in ternary expression.");
        const whenFalse = this.parseExpression(allowComma);
        left = { kind: 'TernaryExpr', start: left.start, end: whenFalse.end, condition: left, whenTrue, whenFalse };
      }

      return left;
    } finally {
      this.leave();
    }
  }

  private parseBinaryExpr(minPrec: number, allowComma: boolean): Expr {
    let left = allowComma && minPrec <= 12 ? this.parseArrayLiteral() : this.parseRangeExpr();

    while (!this.atEnd()) {
      const t = this.cur();
      if (t.lineBreakBefore) break;
      const key = t.kind === 'dashOp' ? t.text.toLowerCase() : t.kind === 'op' ? t.text : '';
      const prec = BINARY_PREC[key];
      if (prec === undefined || prec < minPrec) break;

      const opTok = this.next();
      // `??` is right-associative (parsed iteratively to avoid stack overflow on long `??` chains)
      if (key === '??') {
        const operands: Expr[] = [left];
        const opToks: Token[] = [opTok];
        operands.push(this.parseBinaryExpr(prec + 1, allowComma));
        while (!this.atEnd() && !this.cur().lineBreakBefore && this.atOp('??')) {
          opToks.push(this.next());
          operands.push(this.parseBinaryExpr(prec + 1, allowComma));
        }
        let acc = operands[operands.length - 1];
        for (let i = opToks.length - 1; i >= 0; i--) {
          const lhs = operands[i];
          const ot = opToks[i];
          acc = {
            kind: 'BinaryExpr',
            start: lhs.start,
            end: acc.end,
            operator: '??',
            opSpan: { start: ot.start, end: ot.end },
            left: lhs,
            right: acc,
          };
        }
        left = acc;
        continue;
      }
      const right = this.parseBinaryExpr(prec + 1, allowComma);
      left = {
        kind: 'BinaryExpr',
        start: left.start,
        end: right.end,
        operator: key,
        opSpan: { start: opTok.start, end: opTok.end },
        left,
        right,
      };
    }

    return left;
  }

  private parseArrayLiteral(): Expr {
    const first = this.parseRangeExpr();
    if (!this.cur().lineBreakBefore && this.atOp(',')) {
      const elements: Expr[] = [first];
      while (!this.cur().lineBreakBefore && this.eatOp(',')) {
        if (this.atEnd() || this.atOp(';') || this.atOp(')') || this.atOp(']') || this.atOp('}') || this.atOp('|') || this.atOp('&&') || this.atOp('||')) {
          break;
        }
        elements.push(this.parseRangeExpr());
      }
      return {
        kind: 'ArrayExpr',
        start: elements[0].start,
        end: elements[elements.length - 1].end,
        elements,
        explicit: false,
      };
    }
    return first;
  }

  private parseRangeExpr(): Expr {
    let left = this.parseUnaryExpr();
    while (!this.atEnd() && !this.cur().lineBreakBefore && this.atOp('..')) {
      const opTok = this.next();
      const right = this.parseUnaryExpr();
      left = {
        kind: 'BinaryExpr',
        start: left.start,
        end: right.end,
        operator: '..',
        opSpan: { start: opTok.start, end: opTok.end },
        left,
        right,
      };
    }
    return left;
  }

  private parseUnaryExpr(): Expr {
    if (!this.enter()) {
      const t = this.cur();
      return { kind: 'LiteralExpr', start: t.start, end: t.start, litKind: 'null', raw: '', value: null };
    }
    try {
      const t = this.cur();
      const tLower = t.kind === 'dashOp' ? t.text.toLowerCase() : '';
      if (
        (t.kind === 'op' && (t.text === '!' || t.text === '-' || t.text === '+' || t.text === '++' || t.text === '--' || t.text === ','))
        || (t.kind === 'dashOp' && (tLower === '-not' || tLower === '-bnot' || tLower === '-split' || tLower === '-isplit' || tLower === '-csplit' || tLower === '-join'))
      ) {
        const op = this.next();
        const operand = this.parseUnaryExpr();
        return {
          kind: 'UnaryExpr',
          start: op.start,
          end: operand.end,
          operator: op.text.toLowerCase(),
          opSpan: { start: op.start, end: op.end },
          prefix: true,
          operand,
        };
      }

      // Attribute-constrained variable or type literal / cast:
      // `[ValidateSet('a', 'b')][string]$mode = 'a'`, `[PSCustomObject]@{...}`, `[Math]::PI`
      if (this.atOp('[')) {
        const attr = this.tryParseAttribute();
        if (attr) {
          const attrs: AttributeNode[] = [attr];
          while (this.atOp('[')) {
            const nextAttr = this.tryParseAttribute();
            if (!nextAttr) break;
            attrs.push(nextAttr);
          }
          const canContinueAttr = !this.atEnd()
            && !this.atOp(')')
            && !this.atOp(',')
            && !this.atOp('}')
            && !this.atOp(';')
            && (!this.cur().lineBreakBefore || this.cur().kind === 'variable' || this.atOp('['));
          if (canContinueAttr) {
            const inner = this.parseUnaryExpr();
            return {
              kind: 'AttributedExpr',
              start: attrs[0].start,
              end: inner.end,
              attributes: attrs,
              expr: inner,
            };
          }
          return { kind: 'LiteralExpr', start: attr.start, end: attrs[attrs.length - 1].end, litKind: 'null', raw: '', value: null };
        }

        const typeNode = this.parseTypeLiteral()!;
        // Static member access `[Type]::Member` -> let postfix loop handle `::`
        if (!this.cur().lineBreakBefore && this.atOp('::')) {
          return this.parsePostfixRest(typeNode);
        }
        // Cast if immediately followed on same line by an operand
        const n = this.cur();
        const nDash = n.kind === 'dashOp' ? n.text.toLowerCase() : '';
        if (
          !n.lineBreakBefore
          && (
            n.kind === 'variable'
            || n.kind === 'string'
            || n.kind === 'number'
            || (n.kind === 'op' && (n.text === '(' || n.text === '@{' || n.text === '@(' || n.text === '$(' || n.text === '[' || n.text === '{' || n.text === '-' || n.text === '+' || n.text === '!' || n.text === '++' || n.text === '--'))
            || (n.kind === 'dashOp' && (nDash === '-not' || nDash === '-bnot' || nDash === '-split' || nDash === '-isplit' || nDash === '-csplit' || nDash === '-join'))
          )
        ) {
          const inner = this.parseUnaryExpr();
          return { kind: 'CastExpr', start: typeNode.start, end: inner.end, type: typeNode, expr: inner };
        }
        return this.parsePostfixRest(typeNode);
      }

      return this.parsePostfixExpr();
    } finally {
      this.leave();
    }
  }

  private parsePostfixExpr(): Expr {
    const base = this.parsePrimaryExpr();
    return this.parsePostfixRest(base);
  }

  /**
   * Lookahead to distinguish PS 7.3+ generic method calls (`[Array]::Empty[byte]()`)
   * from property indexing (`$obj.Items[0]`). Returns parsed typeArgs iff `[...]` is
   * immediately followed by `(`.
   */
  private tryParseGenericMethodTypeArgs(afterEnd: number): TypeNode[] | undefined {
    if (this.cur().lineBreakBefore || !this.atOp('[') || this.cur().start !== afterEnd) return undefined;
    // O(1) pre-check: matching `]` must be immediately followed by `(` on the same line (avoids O(D*N) speculative re-parses on nested indexing)
    let closeIdx = -1;
    if (this.matchingBracket) {
      closeIdx = this.matchingBracket[this.pos];
    } else {
      let depth = 0;
      for (let off = 0; ; off++) {
        if (off > 64) {
          closeIdx = this.getMatchingBracketTable()[this.pos];
          break;
        }
        const tk = this.peek(off);
        if (tk.kind === 'eof') break;
        if (tk.kind === 'op' && (tk.text === '[' || tk.text === '?[')) depth++;
        else if (tk.kind === 'op' && tk.text === ']') {
          depth--;
          if (depth === 0) {
            closeIdx = this.pos + off;
            break;
          }
        }
      }
    }
    if (closeIdx <= this.pos) return undefined;
    const afterClose = this.tokens[closeIdx + 1];
    if (!afterClose || afterClose.lineBreakBefore || afterClose.kind !== 'op' || afterClose.text !== '(' || afterClose.start !== this.tokens[closeIdx].end) {
      return undefined;
    }
    // Reject spans containing any non-type token in O(1) to prevent O(D*N) speculative backtracking
    if (this.nonTypeTokenPrefix || closeIdx - this.pos > 32) {
      const pref = this.getNonTypeTokenPrefix();
      if (pref[closeIdx] - pref[this.pos + 1] > 0) return undefined;
    }
    if (this.lastFailedGenericToken > this.pos && this.lastFailedGenericToken < closeIdx) {
      return undefined;
    }

    const saved = this.pos;
    const savedErrs = this.errors.length;
    this.next(); // '['
    const args: TypeNode[] = [];
    while (!this.atEnd() && !this.atOp(']')) {
      const before = this.pos;
      const arg = this.parseBareTypeNode();
      if (!arg) {
        if (this.pos > saved + 1 && this.pos < closeIdx) this.lastFailedGenericToken = this.pos;
        this.pos = saved;
        this.errors.length = savedErrs;
        return undefined;
      }
      args.push(arg);
      if (!this.eatOp(',')) break;
      if (this.pos === before) break;
    }
    if (args.length === 0 || !this.eatOp(']')) {
      if (this.pos > saved + 1 && this.pos < closeIdx) this.lastFailedGenericToken = this.pos;
      this.pos = saved;
      this.errors.length = savedErrs;
      return undefined;
    }
    const closeEnd = this.prev().end;
    if (!this.cur().lineBreakBefore && this.atOp('(') && this.cur().start === closeEnd) {
      return args;
    }
    this.pos = saved;
    this.errors.length = savedErrs;
    return undefined;
  }

  private parsePostfixRest(expr: Expr): Expr {
    let curExpr = expr;
    while (!this.atEnd()) {
      const t = this.cur();
      if (t.lineBreakBefore) break;

      // Member access `.prop`, `::StaticProp`, `?.prop`, dynamic `.$prop`, `.($expr)`, `."p_$i"`, generic `.Method[T]()`
      if (t.kind === 'op' && (t.text === '.' || t.text === '::' || t.text === '?.')) {
        const isStatic = t.text === '::';
        const isNullCond = t.text === '?.';
        const opTok = this.next();
        const mStart = this.cur().start;
        let member = '';
        let memberEnd = opTok.end;
        let memberExpr: Expr | undefined;

        const nextTok = this.cur();
        if (nextTok.kind === 'ident' || nextTok.kind === 'keyword' || nextTok.kind === 'number') {
          const mTok = this.next();
          member = mTok.text;
          memberEnd = mTok.end;
        } else if (nextTok.kind === 'string') {
          const lit = this.parsePrimaryExpr() as LiteralExpr;
          memberEnd = lit.end;
          if (lit.parts && lit.parts.length > 0) {
            memberExpr = lit;
          } else {
            member = typeof lit.value === 'string' ? lit.value : '';
          }
        } else if (!nextTok.lineBreakBefore && nextTok.kind === 'variable') {
          const v = this.parsePrimaryExpr();
          memberExpr = v;
          memberEnd = v.end;
        } else if (!nextTok.lineBreakBefore && (this.atOp('(') || this.atOp('$('))) {
          const dyn = this.parsePrimaryExpr();
          memberExpr = dyn;
          memberEnd = dyn.end;
        }

        const hasTarget = member.length > 0 || memberExpr !== undefined;
        let typeArgs: TypeNode[] | undefined;
        let callAnchorEnd = memberEnd;
        if (hasTarget) {
          const parsedTypeArgs = this.tryParseGenericMethodTypeArgs(memberEnd);
          if (parsedTypeArgs) {
            typeArgs = parsedTypeArgs;
            callAnchorEnd = this.prev().end;
          }
        }

        let isCall = false;
        let args: Expr[] = [];
        if (hasTarget && !this.cur().lineBreakBefore && this.atOp('(') && this.cur().start === callAnchorEnd) {
          isCall = true;
          args = this.parseCallArgList();
        } else if (
          !isStatic
          && !typeArgs
          && (member.toLowerCase() === 'foreach' || member.toLowerCase() === 'where')
          && !this.cur().lineBreakBefore
          && this.atOp('{')
        ) {
          // PowerShell 4+ intrinsic scriptblock call shorthand: `$items.ForEach{ $_ }`, `$items.Where{ $_ -gt 0 }`
          isCall = true;
          const body = this.parseBracedScriptBlock();
          args = [{ kind: 'ScriptBlockExpr', start: body.start, end: body.end, body }];
        }
        const end = isCall ? this.prev().end : callAnchorEnd;
        curExpr = {
          kind: 'MemberExpr',
          start: curExpr.start,
          end,
          object: curExpr,
          member,
          memberSpan: { start: hasTarget ? mStart : opTok.end, end: memberEnd },
          memberExpr,
          typeArgs,
          opSpan: { start: opTok.start, end: opTok.end },
          isStatic,
          isNullConditional: isNullCond,
          isCall,
          args,
        };
        continue;
      }

      // Indexing `$a[0]` or `$a?[0]`
      if (t.kind === 'op' && (t.text === '[' || t.text === '?[')) {
        const isNullCond = t.text === '?[';
        const opTok = this.next();
        const index = this.parseExpression(true);
        const end = this.expectOp(']') ? this.prev().end : index.end;
        curExpr = {
          kind: 'IndexExpr',
          start: curExpr.start,
          end,
          object: curExpr,
          index,
          opSpan: { start: opTok.start, end: opTok.end },
          isNullConditional: isNullCond,
        };
        continue;
      }

      // Postfix `++` / `--`
      if (t.kind === 'op' && (t.text === '++' || t.text === '--')) {
        const op = this.next();
        curExpr = {
          kind: 'UnaryExpr',
          start: curExpr.start,
          end: op.end,
          operator: op.text,
          opSpan: { start: op.start, end: op.end },
          prefix: false,
          operand: curExpr,
        };
        continue;
      }

      break;
    }
    return curExpr;
  }

  private parseCallArgList(): Expr[] {
    const args: Expr[] = [];
    if (!this.expectOp('(')) return args;
    while (!this.atEnd() && !this.atOp(')')) {
      const before = this.pos;
      args.push(this.parseExpression(false));
      if (!this.eatOp(',')) break;
      if (this.pos === before) this.next();
    }
    this.expectOp(')');
    return args;
  }

  private parsePrimaryExpr(): Expr {
    const t = this.cur();

    if (t.kind === 'variable' || t.kind === 'splat') {
      const tok = this.next();
      const lower = tok.text.toLowerCase();
      if (lower === '$true' || lower === '$false') {
        return { kind: 'LiteralExpr', start: tok.start, end: tok.end, litKind: 'bool', raw: tok.text, value: lower === '$true' };
      }
      if (lower === '$null') {
        return { kind: 'LiteralExpr', start: tok.start, end: tok.end, litKind: 'null', raw: tok.text, value: null };
      }
      return parseVarToken(tok);
    }

    if (t.kind === 'number') {
      const tok = this.next();
      return { kind: 'LiteralExpr', start: tok.start, end: tok.end, litKind: 'number', raw: tok.text, value: parsePsNumber(tok.text) };
    }

    if (t.kind === 'string') {
      const tok = this.next();
      const lit: LiteralExpr = {
        kind: 'LiteralExpr',
        start: tok.start,
        end: tok.end,
        litKind: 'string',
        raw: tok.text,
        value: unquotePsString(tok.text, tok.expandable, tok.here),
        expandable: tok.expandable,
        here: tok.here,
      };
      if (tok.expandable && tok.text.includes('$')) {
        const parts = this.parseExpandableParts(tok);
        if (parts.length > 0) lit.parts = parts;
      }
      return lit;
    }

    if (this.atOp('@{')) {
      return this.parseHashtable();
    }

    if (this.atOp('@(')) {
      const start = this.next().start;
      const elements: Expr[] = [];
      while (!this.atEnd() && !this.atOp(')')) {
        this.skipSeparators();
        if (this.atOp(')')) break;
        const before = this.pos;
        const stmt = this.parseStmt();
        if (stmt) {
          if (stmt.kind === 'ExprStmt') {
            // Flatten implicit comma ArrayExpr inside `@('a', 'b')`
            if (stmt.expr.kind === 'ArrayExpr' && !stmt.expr.explicit) {
              for (const el of stmt.expr.elements) elements.push(el);
            } else {
              elements.push(stmt.expr);
            }
          } else if (stmt.kind === 'PipelineStmt') {
            elements.push({ kind: 'PipelineExpr', start: stmt.start, end: stmt.end, elements: stmt.elements });
          } else {
            elements.push({ kind: 'StmtExpr', start: stmt.start, end: stmt.end, stmt });
          }
        }
        this.eatOp(',');
        this.skipSeparators();
        if (this.pos === before) this.next();
      }
      const end = this.expectOp(')') ? this.prev().end : this.cur().start;
      return { kind: 'ArrayExpr', start, end, elements, explicit: true };
    }

    if (this.atOp('$(')) {
      const start = this.next().start;
      const body = this.parseSubExprBody(start);
      const end = this.expectOp(')') ? this.prev().end : this.cur().start;
      body.end = end;
      return { kind: 'SubExpr', start, end, body };
    }

    if (this.atOp('(')) {
      const start = this.next().start;
      let expr: Expr | undefined;
      let pipeline: Stmt | undefined;
      if (!this.atOp(')')) {
        const stmt = this.parseStmt();
        if (stmt?.kind === 'ExprStmt') expr = stmt.expr;
        else if (stmt) pipeline = stmt;
      }
      const end = this.expectOp(')') ? this.prev().end : this.cur().start;
      return { kind: 'ParenExpr', start, end, expr, pipeline };
    }

    if (this.atOp('{')) {
      const body = this.parseBracedScriptBlock();
      return { kind: 'ScriptBlockExpr', start: body.start, end: body.end, body };
    }

    if (t.kind === 'ident' || t.kind === 'keyword') {
      const tok = this.next();
      return { kind: 'IdentExpr', start: tok.start, end: tok.end, name: tok.text };
    }

    // Recovery on unexpected token
    const tok = this.cur();
    this.err(tok.start, tok.end, `Unexpected token '${tok.text || 'EOF'}'.`);
    if (!this.atEnd() && !this.atOp('}') && !this.atOp(')') && !this.atOp(']')) {
      this.next();
    }
    return { kind: 'LiteralExpr', start: tok.start, end: tok.end, litKind: 'null', raw: '', value: null };
  }

  private parseSubExprBody(start: number): ScriptBlockNode {
    const statements: Stmt[] = [];
    if (this.enter()) {
      try {
        while (!this.atEnd() && !this.atOp(')')) {
          this.skipSeparators();
          if (this.atOp(')')) break;
          const before = this.pos;
          const s = this.parseStmt();
          if (s) statements.push(s);
          if (this.pos === before) this.next();
        }
      } finally {
        this.leave();
      }
    }
    return {
      kind: 'ScriptBlock',
      start,
      end: this.cur().start,
      usings: [],
      attributes: [],
      namedBlocks: [],
      statements,
    };
  }

  private parseHashtable(): HashtableExpr {
    const start = this.next().start; // '@{'
    const entries: HashEntry[] = [];
    if (!this.enter()) {
      return { kind: 'HashtableExpr', start, end: this.prev().end, entries };
    }
    try {
      while (!this.atEnd() && !this.atOp('}')) {
        this.skipSeparators();
        if (this.atOp('}')) break;
        const before = this.pos;
        const kTok = this.cur();
        let key = '';
        let keySpan: Span = { start: kTok.start, end: kTok.end };
        let keyExpr: Expr | undefined;
        let keyIsStatic = true;
        let keyLitKind: 'string' | 'number' | undefined;

        if (kTok.kind === 'string') {
          const lit = this.parsePrimaryExpr() as LiteralExpr;
          keySpan = { start: lit.start, end: lit.end };
          if (lit.parts && lit.parts.length > 0) {
            keyExpr = lit;
            keyIsStatic = false;
            key = lit.raw;
          } else {
            key = typeof lit.value === 'string' ? lit.value : '';
            keyLitKind = 'string';
          }
        } else if (kTok.kind === 'ident' || kTok.kind === 'keyword' || kTok.kind === 'number') {
          key = this.next().text;
          keyLitKind = kTok.kind === 'number' ? 'number' : 'string';
          // Absorb contiguous unquoted key segments like `a.b-c`, `7.4.0`, `2fa`, `2024-01-15`
          while (
            !this.atEnd()
            && !this.cur().lineBreakBefore
            && this.cur().start === this.prev().end
          ) {
            const nxt = this.cur();
            if (
              nxt.kind === 'ident'
              || nxt.kind === 'keyword'
              || nxt.kind === 'number'
              || nxt.kind === 'param'
              || nxt.kind === 'dashOp'
              || (nxt.kind === 'op' && (nxt.text === '.' || nxt.text === '-'))
            ) {
              key += this.next().text;
              keyLitKind = 'string';
            } else {
              break;
            }
          }
          keySpan = { start: kTok.start, end: this.prev().end };
        } else if (kTok.kind === 'param' || kTok.kind === 'dashOp') {
          key = this.next().text;
          keySpan = { start: kTok.start, end: kTok.end };
          keyLitKind = 'string';
        } else if (this.atOp('-') && this.peek().kind === 'number' && this.peek().start === kTok.end) {
          this.next(); // '-'
          const numTok = this.next();
          key = '-' + numTok.text;
          keySpan = { start: kTok.start, end: numTok.end };
          keyLitKind = 'number';
        } else if (kTok.kind === 'variable' || this.atOp('(') || this.atOp('$(') || this.atOp('[')) {
          keyExpr = this.atOp('[') ? this.parseUnaryExpr() : this.parsePostfixExpr();
          keySpan = { start: keyExpr.start, end: keyExpr.end };
          keyIsStatic = false;
          key = this.src.slice(keyExpr.start, keyExpr.end);
        } else {
          this.err(kTok.start, kTok.end, 'Expected hashtable key.');
          this.next();
          continue;
        }

        if (!this.eatOp('=')) {
          this.err(this.cur().start, this.cur().end, "Expected '=' after hashtable key.");
          if (this.pos === before) this.next();
          continue;
        }
        const value = this.parseRhsValue();
        entries.push({
          kind: 'HashEntry',
          start: keySpan.start,
          end: value.end,
          key,
          keySpan,
          keyExpr,
          keyIsStatic,
          keyLitKind,
          value,
        });
        this.skipSeparators();
        if (this.pos === before) this.next();
      }
      const end = this.expectOp('}') ? this.prev().end : this.cur().start;
      return { kind: 'HashtableExpr', start, end, entries };
    } finally {
      this.leave();
    }
  }

  /**
   * Extracts embedded `$var` and `$(...)` subexpressions inside expandable double-quoted strings,
   * preserving exact document offsets so hover, definition, references, and rename work inside strings.
   */
  private parseExpandableParts(tok: Token): Expr[] {
    if (this.depth >= MAX_DEPTH - 4) {
      this.tooDeep = true;
      return [];
    }
    const parts: Expr[] = [];
    const raw = tok.text;
    const baseOffset = tok.start;
    const hereBody = firstHereNewlineEnd(raw);
    const hereStart = hereBody >= 0 ? hereBody : 0;
    let i = tok.here ? hereStart : 1;
    const isHereClosed = tok.here && raw.length >= 2 && raw.endsWith('@') && isPsDoubleQuote(raw.charCodeAt(raw.length - 2));
    const isStrClosed = !tok.here && raw.length >= 2 && isPsDoubleQuote(raw.charCodeAt(raw.length - 1));
    const limit = tok.here
      ? Math.max(i, isHereClosed ? raw.length - 2 : raw.length)
      : Math.max(i, isStrClosed ? raw.length - 1 : raw.length);

    while (i < limit) {
      const ch = raw.charCodeAt(i);
      if (ch === 96) {
        i += 2;
        continue;
      }
      if (ch !== 36) {
        i++;
        continue;
      }
      // Subexpression $(...) using a state stack for nested quotes and $(...)
      if (i + 1 < limit && raw.charCodeAt(i + 1) === 40) {
        const subStart = i;
        type Frame = { kind: 'sub'; parens: number } | { kind: 'double'; quote: number } | { kind: 'single'; quote: number };
        const stack: Frame[] = [{ kind: 'sub', parens: 1 }];
        let p = i + 2;
        while (p < limit && stack.length > 0) {
          const top = stack[stack.length - 1];
          const c = raw.charCodeAt(p);
          if (top.kind === 'single') {
            if (isPsSingleQuote(c)) {
              if (p + 1 < limit && isPsSingleQuote(raw.charCodeAt(p + 1))) { p += 2; continue; }
              stack.pop();
            }
            p++;
            continue;
          }
          if (top.kind === 'double') {
            if (c === 96) { p += p + 1 < limit ? 2 : 1; continue; }
            if (c === 36 && p + 1 < limit && raw.charCodeAt(p + 1) === 40) {
              stack.push({ kind: 'sub', parens: 1 });
              p += 2;
              continue;
            }
            if (c === 36 && p + 1 < limit && raw.charCodeAt(p + 1) === 123) {
              p += 2;
              while (p < limit) {
                const vc = raw.charCodeAt(p);
                if (vc === 96 && p + 1 < limit) { p = skipPsBacktickInString(raw, p, limit); continue; }
                p++;
                if (vc === 125) break;
              }
              continue;
            }
            if (isPsDoubleQuote(c)) {
              if (p + 1 < limit && isPsDoubleQuote(raw.charCodeAt(p + 1))) { p += 2; continue; }
              stack.pop();
            }
            p++;
            continue;
          }
          // top.kind === 'sub'
          if (c === 96) { p += p + 1 < limit ? 2 : 1; continue; }
          if (c === 36 && p + 1 < limit && raw.charCodeAt(p + 1) === 123) {
            p += 2;
            while (p < limit) {
              const vc = raw.charCodeAt(p);
              if (vc === 96 && p + 1 < limit) { p = skipPsBacktickInString(raw, p, limit); continue; }
              p++;
              if (vc === 125) break;
            }
            continue;
          }
          // Here-string inside $(...)
          if (c === 64 && p + 1 < limit) {
            const q = raw.charCodeAt(p + 1);
            if (isPsSingleQuote(q) || isPsDoubleQuote(q)) {
              let hp = p + 2;
              while (hp < limit && (raw.charCodeAt(hp) === 32 || raw.charCodeAt(hp) === 9)) hp++;
              if (hp < limit && (raw.charCodeAt(hp) === 10 || raw.charCodeAt(hp) === 13)) {
                hp += (raw.charCodeAt(hp) === 13 && hp + 1 < limit && raw.charCodeAt(hp + 1) === 10) ? 2 : 1;
                const matchClose = isPsSingleQuote(q) ? isPsSingleQuote : isPsDoubleQuote;
                while (hp < limit) {
                  if (matchClose(raw.charCodeAt(hp)) && hp + 1 < limit && raw.charCodeAt(hp + 1) === 64) {
                    hp += 2;
                    break;
                  }
                  while (hp < limit && raw.charCodeAt(hp) !== 10 && raw.charCodeAt(hp) !== 13) hp++;
                  if (hp < limit) hp += (raw.charCodeAt(hp) === 13 && hp + 1 < limit && raw.charCodeAt(hp + 1) === 10) ? 2 : 1;
                }
                p = hp;
                continue;
              }
            }
          }
          if (c === 35 && isPsCommentBoundary(p > 0 ? raw.charCodeAt(p - 1) : 0)) {
            while (p < limit && raw.charCodeAt(p) !== 10 && raw.charCodeAt(p) !== 13) p++;
            continue;
          }
          if (c === 60 && p + 1 < limit && raw.charCodeAt(p + 1) === 35) {
            p += 2;
            while (p < limit) {
              if (raw.charCodeAt(p) === 35 && p + 1 < limit && raw.charCodeAt(p + 1) === 62) { p += 2; break; }
              p++;
            }
            continue;
          }
          if (isPsSingleQuote(c)) { stack.push({ kind: 'single', quote: c }); p++; continue; }
          if (isPsDoubleQuote(c)) { stack.push({ kind: 'double', quote: c }); p++; continue; }
          if (c === 40) top.parens++;
          else if (c === 41) {
            top.parens--;
            if (top.parens === 0) stack.pop();
          }
          p++;
        }
        const closed = stack.length === 0;
        const innerSrc = raw.slice(subStart + 2, closed ? p - 1 : p);
        if (innerSrc.trim().length > 0) {
          const sub = parseWithDepth(innerSrc, '', this.depth + 1);
          if (sub.tooDeep) this.tooDeep = true;
          const shift = baseOffset + subStart + 2;
          shiftAst(sub.root, shift);
          for (const se of sub.errors) {
            this.err(se.start + shift, se.end + shift, se.message);
          }
          parts.push({
            kind: 'SubExpr',
            start: baseOffset + subStart,
            end: baseOffset + Math.min(limit, p),
            body: sub.root,
          });
        }
        i = p;
        continue;
      }
      // Braced variable ${...}
      if (i + 1 < limit && raw.charCodeAt(i + 1) === 123) {
        const vStart = i;
        let p = i + 2;
        while (p < limit && raw.charCodeAt(p) !== 125) {
          if (raw.charCodeAt(p) === 96) p = skipPsBacktickInString(raw, p, limit);
          else p++;
        }
        p = Math.min(limit, p < limit ? p + 1 : p);
        const vTok: Token = {
          kind: 'variable',
          text: raw.slice(vStart, p),
          start: baseOffset + vStart,
          end: baseOffset + p,
          lineBreakBefore: false,
        };
        parts.push(parseVarToken(vTok));
        i = p;
        continue;
      }
      // Simple variable $name, $scope:name, $_, $?, $^, $$, or $0-$9 (Unicode-aware)
      if (i + 1 < limit) {
        const n = raw.charCodeAt(i + 1);
        if (n === 63 || n === 94 || n === 36) {
          const vStart = i;
          const p = i + 2;
          const vTok: Token = {
            kind: 'variable',
            text: raw.slice(vStart, p),
            start: baseOffset + vStart,
            end: baseOffset + p,
            lineBreakBefore: false,
          };
          parts.push(parseVarToken(vTok));
          i = p;
          continue;
        }
        if (isPsIdentStart(n) || (n >= 48 && n <= 57)) {
          const vStart = i;
          let p = i + 2;
          let seenColon = false;
          while (p < limit) {
            const c = raw.charCodeAt(p);
            if (isPsIdentStart(c) || (c >= 48 && c <= 57)) {
              p++;
            } else if (!seenColon && c === 58 && p + 1 < limit && (isPsIdentStart(raw.charCodeAt(p + 1)) || (raw.charCodeAt(p + 1) >= 48 && raw.charCodeAt(p + 1) <= 57))) {
              seenColon = true;
              p++;
            } else {
              break;
            }
          }
          const vTok: Token = {
            kind: 'variable',
            text: raw.slice(vStart, p),
            start: baseOffset + vStart,
            end: baseOffset + p,
            lineBreakBefore: false,
          };
          parts.push(parseVarToken(vTok));
          i = p;
          continue;
        }
      }
      i++;
    }
    return parts;
  }
}

function parseWithDepth(text: string, uri: string, initialDepth: number): ScriptDoc {
  const { tokens, comments, errors: lexErrors } = lex(text);
  const parser = new Parser(text, tokens, comments, lexErrors, initialDepth);
  const root = parser.parseRoot();
  return {
    uri,
    text,
    root,
    tokens,
    comments,
    errors: parser.errors,
    tooDeep: parser.tooDeep,
  };
}

export function parse(text: string, uri = 'file:///untitled.ps1'): ScriptDoc {
  return parseWithDepth(text, uri, 0);
}
