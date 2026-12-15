/**
 * Token- and parser-verified PowerShell formatter supporting OTBS, Allman,
 * Stroustrup, and Keep brace styles plus optional hashtable `=` alignment.
 * Refuses to format code with syntax errors and verifies both token equivalence
 * and error-free re-parsing before returning edits.
 */
import type { AstNode, Comment, ScriptDoc, Token } from './ast';
import { walk } from './ast';
import { lex } from './lexer';
import { parse } from './parser';

export type BraceStyle = 'otbs' | 'allman' | 'stroustrup' | 'keep';

export interface FormatOptions {
  tabSize?: number;
  insertSpaces?: boolean;
  braces?: BraceStyle;
  alignProperties?: boolean;
}

export interface TextEdit {
  start: number;
  end: number;
  newText: string;
}

function findOpenBraceTokenOffset(tokens: readonly Token[], from: number, limit: number): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].start < from) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < tokens.length && tokens[i].start < limit; i++) {
    if (tokens[i].kind === 'op' && tokens[i].text === '{') return tokens[i].start;
  }
  return -1;
}

function findKeywordTokenOffsetBefore(tokens: readonly Token[], kw: string, from: number, limit: number): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].start < from) lo = mid + 1;
    else hi = mid;
  }
  let last = -1;
  for (let i = lo; i < tokens.length && tokens[i].start < limit; i++) {
    if (tokens[i].kind === 'keyword' && tokens[i].text.toLowerCase() === kw) {
      last = tokens[i].start;
    }
  }
  return last;
}

/**
 * Collects exact byte offsets of structural block `{` braces and line indices of
 * `elseif`/`else`/`catch`/`finally` continuation keywords directly from the parsed AST + tokens
 * so command-mode scriptblocks (`ForEach-Object {`, `Describe 'x' {`) are never mangled,
 * even when sharing a line with a structural `{`.
 */
function collectAstBraceInfo(
  doc: ScriptDoc,
  lineStarts: readonly number[],
): { openBraceOffsets: Set<number>; contKeywordLines: Set<number>; commentLines: Set<number> } {
  const openBraceOffsets = new Set<number>();
  const contKeywordLines = new Set<number>();
  const commentLines = new Set<number>();

  for (const c of doc.comments) {
    const sLine = lineOf(lineStarts, c.start);
    const eLine = lineOf(lineStarts, Math.max(c.start, c.end - 1));
    for (let l = sLine; l <= eLine; l++) commentLines.add(l);
  }

  const addBraceAt = (offset: number) => {
    if (offset >= 0 && doc.text.charCodeAt(offset) === 123) {
      openBraceOffsets.add(offset);
    }
  };

  walk(doc.root, (n: AstNode) => {
    switch (n.kind) {
      case 'FunctionDecl':
        addBraceAt(n.body.start);
        return;
      case 'ClassDecl':
      case 'EnumDecl':
        addBraceAt(findOpenBraceTokenOffset(doc.tokens, n.nameSpan.end, n.end));
        return;
      case 'ClassMethod':
        addBraceAt(n.body.start);
        return;
      case 'IfStmt':
        for (let i = 0; i < n.branches.length; i++) {
          const b = n.branches[i];
          if (i > 0) contKeywordLines.add(lineOf(lineStarts, b.start));
          addBraceAt(b.body.start);
        }
        if (n.elseBody) {
          const prevEnd = n.branches[n.branches.length - 1].end;
          const elseOff = findKeywordTokenOffsetBefore(doc.tokens, 'else', prevEnd, n.elseBody.start);
          if (elseOff >= 0) contKeywordLines.add(lineOf(lineStarts, elseOff));
          addBraceAt(n.elseBody.start);
        }
        return;
      case 'SwitchStmt':
        addBraceAt(findOpenBraceTokenOffset(doc.tokens, n.subject.end, n.end));
        for (const cl of n.clauses) addBraceAt(cl.body.start);
        return;
      case 'ForStmt':
      case 'ForEachStmt':
      case 'WhileStmt':
      case 'DoStmt':
      case 'TrapStmt':
      case 'DataStmt':
        addBraceAt(n.body.start);
        return;
      case 'TryStmt':
        addBraceAt(n.body.start);
        for (const c of n.catches) {
          contKeywordLines.add(lineOf(lineStarts, c.start));
          addBraceAt(c.body.start);
        }
        if (n.finallyBody) {
          const prevEnd = n.catches.length > 0 ? n.catches[n.catches.length - 1].end : n.body.end;
          const finOff = findKeywordTokenOffsetBefore(doc.tokens, 'finally', prevEnd, n.finallyBody.start);
          if (finOff >= 0) contKeywordLines.add(lineOf(lineStarts, finOff));
          addBraceAt(n.finallyBody.start);
        }
        return;
      case 'NamedBlock':
        addBraceAt(findOpenBraceTokenOffset(doc.tokens, n.start + n.blockKind.length, n.end));
        return;
    }
  });

  return { openBraceOffsets, contKeywordLines, commentLines };
}

/** Collects line numbers of single-entry `HashtableExpr` `HashEntry` lines so alignment never touches CLI args or attributes. */
function collectHashtableEntryLines(doc: ScriptDoc, lineStarts: readonly number[]): Set<number> {
  const entryLines = new Set<number>();
  const lineCounts = new Map<number, number>();
  walk(doc.root, (n) => {
    if (n.kind === 'HashtableExpr') {
      const htOpenLine = lineOf(lineStarts, n.start);
      const htCloseLine = lineOf(lineStarts, Math.max(n.start, n.end - 1));
      for (const e of n.entries) {
        const kLine = lineOf(lineStarts, e.keySpan.start);
        const kEndLine = lineOf(lineStarts, Math.max(e.keySpan.start, e.keySpan.end - 1));
        if (kLine !== kEndLine || kLine === htOpenLine || kLine === htCloseLine) continue;
        lineCounts.set(kLine, (lineCounts.get(kLine) ?? 0) + 1);
      }
    }
  });
  for (const [ln, cnt] of lineCounts) {
    if (cnt === 1) entryLines.add(ln);
  }
  return entryLines;
}

function sameTokens(a: Token[], b: Token[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].kind !== b[i].kind || a[i].text !== b[i].text) return false;
  }
  return true;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOf(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

function computeProtectedLines(
  lineStarts: readonly number[],
  tokens: readonly Token[],
  comments: readonly Comment[],
): { protectedLines: Set<number>; multilineStringStartLines: Set<number> } {
  const protectedLines = new Set<number>();
  const multilineStringStartLines = new Set<number>();
  // Protect interior & closing lines of multi-line strings and here-strings (column-0 closing),
  // and mark opening lines so trailing whitespace inside multiline strings is never stripped.
  for (const t of tokens) {
    if (t.kind === 'string') {
      const sLine = lineOf(lineStarts, t.start);
      const eLine = lineOf(lineStarts, Math.max(t.start, t.end - 1));
      if (eLine > sLine) {
        multilineStringStartLines.add(sLine);
        for (let l = sLine + 1; l <= eLine; l++) protectedLines.add(l);
      }
    }
  }
  // Protect multi-line block comments `<# ... #>`
  for (const c of comments) {
    if (c.kind === 'block') {
      const sLine = lineOf(lineStarts, c.start);
      const eLine = lineOf(lineStarts, Math.max(c.start, c.end - 1));
      if (eLine > sLine) {
        for (let l = sLine; l <= eLine; l++) protectedLines.add(l);
      }
    }
  }
  return { protectedLines, multilineStringStartLines };
}

function applyBraceStyle(
  lines: string[],
  lineStarts: readonly number[],
  protectedLines: Set<number>,
  openBraceOffsets: Set<number>,
  contKeywordLines: Set<number>,
  commentLines: Set<number>,
  style: BraceStyle,
): { lines: string[]; changed: boolean } {
  if (style === 'keep') return { lines, changed: false };
  const out: string[] = [];
  let changed = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (protectedLines.has(i)) {
      out.push(raw);
      continue;
    }
    const trimmed = raw.trim();
    const lineBase = lineStarts[i] ?? 0;

    // OTBS / Stroustrup: pull lone structural `{` onto end of previous header line
    if (
      (style === 'otbs' || style === 'stroustrup')
      && trimmed === '{'
      && openBraceOffsets.has(lineBase + raw.indexOf('{'))
      && out.length > 0
      && !protectedLines.has(i - 1)
      && !commentLines.has(i - 1)
    ) {
      const prev = out[out.length - 1].trimEnd();
      if (prev.length > 0 && !prev.endsWith('{') && !prev.endsWith(';') && !prev.endsWith('`')) {
        out[out.length - 1] = `${prev} {`;
        changed = true;
        continue;
      }
    }

    // OTBS: pull structural `else`, `elseif`, `catch`, `finally` onto previous `}` line
    if (
      style === 'otbs'
      && contKeywordLines.has(i)
      && /^(?:else|elseif|catch|finally)(?:\s|\(|\{|$)/i.test(trimmed)
      && out.length > 0
      && !protectedLines.has(i - 1)
      && !commentLines.has(i - 1)
    ) {
      const prev = out[out.length - 1].trim();
      if (prev === '}') {
        out[out.length - 1] = `} ${trimmed}`;
        changed = true;
        continue;
      }
    }

    // Stroustrup / Allman: split structural `} else` / `} elseif` / `} catch` / `} finally` onto new line
    if (
      (style === 'allman' || style === 'stroustrup')
      && contKeywordLines.has(i)
      && /^\}\s*(?:else|elseif|catch|finally)(?:\s|\(|\{|$)/i.test(trimmed)
    ) {
      out.push('}');
      const rest = trimmed.replace(/^\}\s*/, '');
      const trailingBraceOff = lineBase + raw.lastIndexOf('{');
      if (style === 'allman' && rest.endsWith('{') && rest.length > 1 && openBraceOffsets.has(trailingBraceOff) && !commentLines.has(i)) {
        out.push(rest.slice(0, -1).trimEnd());
        out.push('{');
      } else {
        out.push(rest);
      }
      changed = true;
      continue;
    }

    // Allman: push trailing structural `{` onto next line (ONLY when that exact `{` offset is a structural block)
    if (
      style === 'allman'
      && trimmed.endsWith('{')
      && !trimmed.endsWith('@{')
      && trimmed.length > 1
      && openBraceOffsets.has(lineBase + raw.lastIndexOf('{'))
      && !commentLines.has(i)
    ) {
      const beforeBrace = trimmed.slice(0, -1).trimEnd();
      if (beforeBrace.length > 0) {
        out.push(beforeBrace);
        out.push('{');
        changed = true;
        continue;
      }
    }

    out.push(raw);
  }

  return { lines: out, changed };
}

function alignHashtableLines(lines: string[], protectedLines: Set<number>, hashtableEntryLines: Set<number>): string[] {
  if (hashtableEntryLines.size < 2) return lines;
  const out = [...lines];
  let i = 0;
  const entryRe = /^(\s*)((?:'(?:''|[^'])*'|"(?:""|[^"])*"|[A-Za-z0-9_.-]+))\s*=\s*(.+)$/;
  while (i < out.length) {
    const start = i;
    const group: { idx: number; indent: string; key: string; rhs: string }[] = [];
    while (i < out.length) {
      if (protectedLines.has(i) || !hashtableEntryLines.has(i)) break;
      const m = entryRe.exec(out[i]);
      if (!m || m[2].startsWith('$')) break;
      if (group.length > 0 && group[0].indent !== m[1]) break;
      group.push({ idx: i, indent: m[1], key: m[2], rhs: m[3] });
      i++;
    }
    if (group.length >= 2) {
      let maxKey = 0;
      for (const g of group) {
        if (g.key.length > maxKey) maxKey = g.key.length;
      }
      for (const g of group) {
        out[g.idx] = `${g.indent}${g.key.padEnd(maxKey)} = ${g.rhs}`;
      }
    }
    if (i === start) i++;
  }
  return out;
}

const CONTINUATION_END_OPS = new Set(['|', '&&', '||']);

function isOffsetInsideComment(comments: readonly Comment[], offset: number): boolean {
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid].start <= offset) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const c = comments[lo - 1];
    if (offset >= c.start && offset < c.end) return true;
  }
  return false;
}

function lineEndsWithContinuation(
  rawLine: string,
  lineStart: number,
  lastTokOnLine: Token | undefined,
  comments: readonly Comment[],
): boolean {
  const trimmedEnd = rawLine.trimEnd();
  if (trimmedEnd.endsWith('`')) {
    const tickOff = lineStart + trimmedEnd.length - 1;
    if (!isOffsetInsideComment(comments, tickOff)) return true;
  }
  if (lastTokOnLine && lastTokOnLine.kind === 'op' && CONTINUATION_END_OPS.has(lastTokOnLine.text)) return true;
  return false;
}

export function formatPowerShell(text: string, opts: FormatOptions = {}): string | undefined {
  return formatPowerShellInternal(text, opts, false);
}

function formatPowerShellInternal(
  text: string,
  opts: FormatOptions,
  preserveLineCount: boolean,
): string | undefined {
  if (!text.trim()) return undefined;
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  const parsed = parse(body, 'format.ps1');
  if (parsed.errors.length > 0 || parsed.tooDeep) return undefined;

  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const rawTab = opts.tabSize ?? 4;
  const tabSize = Math.min(16, Math.max(1, Number.isFinite(rawTab) ? Math.floor(rawTab) : 4));
  const unit = opts.insertSpaces === false ? '\t' : ' '.repeat(tabSize);
  const braces: BraceStyle = opts.braces ?? 'otbs';

  const rawLines = body.split(/\r?\n/);
  const origStarts = buildLineStarts(body);
  const { protectedLines: protectedOrig, multilineStringStartLines: strStartsOrig } = computeProtectedLines(origStarts, parsed.tokens, parsed.comments);

  // Step 1: AST-driven brace placement (skip redundant lex when braces unchanged)
  let workDoc = parsed;
  let workLines = rawLines;
  let workStarts = origStarts;
  let workTokens = parsed.tokens;
  let workComments = parsed.comments;
  let workProtected = protectedOrig;
  let workStrStarts = strStartsOrig;

  let hasSwitchStmt = false;
  walk(parsed.root, (n) => {
    if (n.kind === 'SwitchStmt') hasSwitchStmt = true;
  });

  if (braces !== 'keep') {
    const { openBraceOffsets, contKeywordLines, commentLines } = collectAstBraceInfo(parsed, origStarts);
    const braced = applyBraceStyle(rawLines, origStarts, protectedOrig, openBraceOffsets, contKeywordLines, commentLines, braces);
    if (braced.changed) {
      const intermediateText = braced.lines.join(eol);
      const midLex = lex(intermediateText);
      if (midLex.errors.length === 0 && sameTokens(parsed.tokens, midLex.tokens)) {
        workLines = braced.lines;
        workStarts = buildLineStarts(intermediateText);
        workTokens = midLex.tokens;
        workComments = midLex.comments;
        const pInfo = computeProtectedLines(workStarts, midLex.tokens, midLex.comments);
        workProtected = pInfo.protectedLines;
        workStrStarts = pInfo.multilineStringStartLines;
        if (opts.alignProperties || hasSwitchStmt) {
          workDoc = parse(intermediateText, 'format.ps1');
        }
      }
    }
  }

  const ignoredBraceSpans: Array<{ start: number; end: number }> = [];
  if (hasSwitchStmt) {
    walk(workDoc.root, (n) => {
      if (n.kind === 'SwitchStmt') {
        for (const c of n.clauses) {
          if (
            c.condition
            && c.condition.kind === 'LiteralExpr'
            && c.condition.litKind === 'string'
            && !c.condition.raw.startsWith("'")
            && !c.condition.raw.startsWith('"')
          ) {
            ignoredBraceSpans.push({ start: c.condition.start, end: c.condition.end });
          }
        }
      }
    });
    ignoredBraceSpans.sort((a, b) => a.start - b.start);
  }

  const hashtableEntryLines = opts.alignProperties
    ? collectHashtableEntryLines(workDoc, workStarts)
    : new Set<number>();

  const formattedBody = formatLinesIndentOnly(
    body,
    workLines,
    workStarts,
    workTokens,
    workComments,
    workProtected,
    workStrStarts,
    hashtableEntryLines,
    ignoredBraceSpans,
    parsed.tokens,
    unit,
    eol,
    Boolean(opts.alignProperties),
    preserveLineCount,
  );
  if (formattedBody === undefined) return undefined;
  const finalResult = hasBom ? `\uFEFF${formattedBody}` : formattedBody;
  return finalResult === text ? undefined : finalResult;
}

function formatLinesIndentOnly(
  originalText: string,
  lines: string[],
  lineStarts: readonly number[],
  tokens: readonly Token[],
  comments: readonly Comment[],
  protectedLines: Set<number>,
  multilineStringStartLines: Set<number>,
  hashtableEntryLines: Set<number>,
  ignoredBraceSpans: ReadonlyArray<{ start: number; end: number }>,
  origTokens: Token[],
  unit: string,
  eol: string,
  alignProperties: boolean,
  preserveLineCount: boolean,
): string | undefined {
  // Precompute per-line brace/paren deltas and last token from the full-file token stream (O(N), zero re-lexing)
  const lineDeltas = new Int32Array(lines.length);
  const lineLeadClose = new Int32Array(lines.length);
  const seenNonCloseOnLine = new Uint8Array(lines.length);
  const lastTokByLine: Array<Token | undefined> = new Array(lines.length);

  let igIdx = 0;
  for (const t of tokens) {
    if (t.kind === 'eof') break;
    const ln = lineOf(lineStarts, t.start);
    lastTokByLine[ln] = t;
    while (igIdx < ignoredBraceSpans.length && ignoredBraceSpans[igIdx].end <= t.start) igIdx++;
    const inIgnoredSpan = igIdx < ignoredBraceSpans.length && t.start >= ignoredBraceSpans[igIdx].start;
    if (t.kind === 'op' && !inIgnoredSpan) {
      if (t.text === '}' || t.text === ')') {
        lineDeltas[ln]--;
        if (!seenNonCloseOnLine[ln]) lineLeadClose[ln]++;
        continue;
      }
      if (t.text === '{' || t.text === '@{' || t.text === '(' || t.text === '@(' || t.text === '$(') {
        lineDeltas[ln]++;
        seenNonCloseOnLine[ln] = 1;
        continue;
      }
    }
    seenNonCloseOnLine[ln] = 1;
  }

  const out: string[] = [];
  const outProtected = new Set<number>();
  const outHashtableLines = new Set<number>();
  let depth = 0;
  let blankRun = 0;
  let prevContinued = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (protectedLines.has(i)) {
      outProtected.add(out.length);
      out.push(raw);
      blankRun = 0;
      depth = Math.max(0, depth + lineDeltas[i]);
      prevContinued = false;
      continue;
    }

    const trimmed = multilineStringStartLines.has(i) ? raw.trimStart() : raw.trim();
    if (trimmed.length === 0) {
      blankRun++;
      if (preserveLineCount || blankRun <= 2) out.push('');
      continue;
    }
    blankRun = 0;

    const lineDepth = Math.min(64, Math.max(0, depth - lineLeadClose[i]) + (prevContinued && lineLeadClose[i] === 0 ? 1 : 0));
    if (hashtableEntryLines.has(i)) outHashtableLines.add(out.length);
    out.push(`${unit.repeat(lineDepth)}${trimmed}`);
    depth = Math.max(0, depth + lineDeltas[i]);
    if (lastTokByLine[i] !== undefined || !trimmed.startsWith('#')) {
      prevContinued = lineDeltas[i] === 0 && lineEndsWithContinuation(raw, lineStarts[i] ?? 0, lastTokByLine[i], comments);
    }
  }

  const finalLines = alignProperties ? alignHashtableLines(out, outProtected, outHashtableLines) : out;
  let result: string;
  if (preserveLineCount) {
    result = finalLines.join(eol);
  } else {
    const joined = finalLines.join(eol);
    let end = joined.length;
    while (end > 0 && (joined.charCodeAt(end - 1) === 10 || joined.charCodeAt(end - 1) === 13)) end--;
    result = (end === joined.length ? joined : joined.slice(0, end)) + (originalText.endsWith('\n') ? eol : '');
  }
  if (result === originalText) return undefined;

  // Final safety proof: formatted output MUST lex identically AND parse cleanly with 0 errors
  const check = parse(result, 'format.ps1');
  if (check.errors.length > 0 || check.tooDeep || !sameTokens(origTokens, check.tokens)) {
    return undefined;
  }
  return result;
}

/** O(log T + log C) check for whether `offset` lies inside a multi-line string or block comment. */
function isOffsetInsideMultilineLiteralOrBlockComment(doc: ScriptDoc, lineStart: number): boolean {
  // Binary-search last token starting strictly before `lineStart`
  const toks = doc.tokens;
  let lo = 0;
  let hi = toks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (toks[mid].start < lineStart) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const prev = toks[lo - 1];
    if (prev.kind === 'string' && prev.end > lineStart) return true;
  }
  const comments = doc.comments;
  lo = 0;
  hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid].start <= lineStart) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const c = comments[lo - 1];
    if (c.kind === 'block' && c.end > lineStart && c.text.includes('\n')) return true;
  }
  return false;
}

/**
 * Ultra-fast single-line indentation for on-type formatting (`\n`, `}`).
 * Locates target line directly and checks multi-line protection in O(log T + log C)
 * without allocating a full-file line-start table.
 */
export function formatOnTypeLine(
  doc: ScriptDoc,
  lineIndex: number,
  opts: FormatOptions = {},
): TextEdit | undefined {
  if (lineIndex < 0) return undefined;
  const text = doc.text;

  // Jump directly to `lineIndex` with zero intermediate substring allocations
  let lineStart = 0;
  let curLine = 0;
  while (curLine < lineIndex) {
    const nl = text.indexOf('\n', lineStart);
    if (nl < 0) return undefined;
    lineStart = nl + 1;
    curLine++;
  }
  // Scan backwards from `lineStart` to locate the nearest non-blank previous line
  let prevLineStart = -1;
  let prevLineEnd = -1;
  let scanEnd = lineStart;
  while (scanEnd > 0) {
    const prevNl = scanEnd - 1; // '\n'
    const pEnd = prevNl > 0 && text.charCodeAt(prevNl - 1) === 13 ? prevNl - 1 : prevNl;
    const prevPrevNl = prevNl > 0 ? text.lastIndexOf('\n', prevNl - 1) : -1;
    const pStart = prevPrevNl + 1;
    let hasContent = false;
    for (let k = pStart; k < pEnd; k++) {
      const ch = text.charCodeAt(k);
      if (ch !== 32 && ch !== 9 && ch !== 13) {
        hasContent = true;
        break;
      }
    }
    if (hasContent) {
      prevLineStart = pStart;
      prevLineEnd = pEnd;
      break;
    }
    scanEnd = pStart;
  }
  const nextNl = text.indexOf('\n', lineStart);
  const lineEnd = nextNl >= 0
    ? (nextNl > lineStart && text.charCodeAt(nextNl - 1) === 13 ? nextNl - 1 : nextNl)
    : text.length;
  const rawLine = text.slice(lineStart, lineEnd);

  const hasBomOnLine = lineIndex === 0 && rawLine.charCodeAt(0) === 0xfeff;
  const lineBody = hasBomOnLine ? rawLine.slice(1) : rawLine;
  const trimmed = lineBody.trim();
  if (!trimmed) return undefined;

  if (doc.tooDeep) return undefined;
  if (isOffsetInsideMultilineLiteralOrBlockComment(doc, lineStart)) return undefined;

  let depth = 0;
  let leadClose = 0;
  let seenNonCloseOnTarget = false;
  let prevLineDelta = 0;
  let lastTokOnPrevLine: Token | undefined;

  for (const t of doc.tokens) {
    if (t.kind === 'eof' || t.start >= lineEnd) break;
    const isTargetLine = t.start >= lineStart;
    const isPrevLine = prevLineStart >= 0 && t.start >= prevLineStart && t.start < prevLineEnd;
    if (isPrevLine) lastTokOnPrevLine = t;
    if (t.kind === 'op') {
      if (t.text === '}' || t.text === ')') {
        if (isTargetLine) {
          if (!seenNonCloseOnTarget) leadClose++;
        } else {
          depth = Math.max(0, depth - 1);
          if (isPrevLine) prevLineDelta--;
        }
        continue;
      }
      if (t.text === '{' || t.text === '@{' || t.text === '(' || t.text === '@(' || t.text === '$(') {
        if (isTargetLine) seenNonCloseOnTarget = true;
        else {
          depth++;
          if (isPrevLine) prevLineDelta++;
        }
        continue;
      }
    }
    if (isTargetLine) seenNonCloseOnTarget = true;
  }

  const prevContinued = prevLineStart >= 0
    && prevLineDelta === 0
    && leadClose === 0
    && lineEndsWithContinuation(text.slice(prevLineStart, prevLineEnd), prevLineStart, lastTokOnPrevLine, doc.comments);

  const tabSize = Math.min(16, Math.max(1, opts.tabSize ?? 4));
  const unit = opts.insertSpaces === false ? '\t' : ' '.repeat(tabSize);
  const indentLevels = Math.min(64, Math.max(0, depth - leadClose) + (prevContinued ? 1 : 0));
  const desiredIndent = unit.repeat(indentLevels);
  const currentIndentMatch = /^[ \t]*/.exec(lineBody);
  const currentIndent = currentIndentMatch ? currentIndentMatch[0] : '';
  if (currentIndent === desiredIndent) return undefined;

  const editStart = hasBomOnLine ? lineStart + 1 : lineStart;
  return {
    start: editStart,
    end: editStart + currentIndent.length,
    newText: desiredIndent,
  };
}

export function formatPowerShellRange(
  text: string,
  startLine: number,
  endLine: number,
  opts: FormatOptions = {},
): TextEdit[] | undefined {
  const formatted = formatPowerShellInternal(text, { ...opts, braces: 'keep' }, true);
  if (!formatted) return undefined;

  // Compute exact line [start, contentEnd] offsets supporting mixed CRLF/LF files
  const lineSpans: { start: number; end: number; text: string }[] = [];
  let lineStart = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      const contentEnd = i > lineStart && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      lineSpans.push({ start: lineStart, end: contentEnd, text: text.slice(lineStart, contentEnd) });
      lineStart = i + 1;
    }
  }

  const fmtLines = formatted.split(/\r?\n/);
  if (lineSpans.length !== fmtLines.length) return undefined;

  const s = Math.max(0, startLine);
  const e = Math.min(lineSpans.length - 1, endLine);
  const edits: TextEdit[] = [];
  for (let i = s; i <= e; i++) {
    if (lineSpans[i].text !== fmtLines[i]) {
      edits.push({ start: lineSpans[i].start, end: lineSpans[i].end, newText: fmtLines[i] });
    }
  }
  return edits.length > 0 ? edits : undefined;
}
