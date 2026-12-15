/**
 * O(N + M log L) folding ranges, Smart Select (selection ranges), Document Links
 * (dot-source, using module, .LINK URLs), and TODO comment extraction.
 */
import type { CommandExpr, Expr, ScriptDoc, Span } from './ast';
import { pathAt, walk } from './ast';

export interface FoldRange {
  start: number;
  end: number;
  kind?: 'comment' | 'imports' | 'region';
}

export interface DocLink {
  start: number;
  end: number;
  target: string;
  kind: 'file' | 'url';
}

export interface TodoMatch extends Span {
  keyword: string;
  text: string;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineOf(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

export function foldingRanges(doc: ScriptDoc): FoldRange[] {
  const out: FoldRange[] = [];
  const starts = buildLineStarts(doc.text);
  const isMultiline = (start: number, end: number) => lineOf(starts, start) < lineOf(starts, Math.max(start, end - 1));

  // 1. #region / #endregion pairs + multi-line <# #> block comments + consecutive # lines
  const regionStack: number[] = [];
  let runStart = -1;
  let runEnd = -1;
  let runEndLine = -1;
  let runCount = 0;

  const flushRun = () => {
    if (runCount >= 2 && runStart >= 0 && runEnd > runStart) {
      out.push({ start: runStart, end: runEnd, kind: 'comment' });
    }
    runStart = -1;
    runEnd = -1;
    runEndLine = -1;
    runCount = 0;
  };

  for (let i = 0; i < doc.comments.length; i++) {
    const c = doc.comments[i];
    if (c.kind === 'block') {
      flushRun();
      if (isMultiline(c.start, c.end)) {
        out.push({ start: c.start, end: c.end, kind: 'comment' });
      }
      continue;
    }
    if (c.kind === 'line') {
      const cLine = lineOf(starts, c.start);
      // Do not fold inline trailing `#` comments (or inline `#region`) on code lines
      const lineStart = starts[cLine] ?? 0;
      let isStandalone = true;
      for (let k = lineStart; k < c.start; k++) {
        const ch = doc.text.charCodeAt(k);
        if (ch !== 32 && ch !== 9) {
          isStandalone = false;
          break;
        }
      }
      if (!isStandalone) {
        flushRun();
        continue;
      }
      if (/^#\s*region\b/i.test(c.text)) {
        flushRun();
        regionStack.push(c.start);
        continue;
      }
      if (/^#\s*endregion\b/i.test(c.text)) {
        flushRun();
        const rs = regionStack.pop();
        if (rs !== undefined && isMultiline(rs, c.end)) out.push({ start: rs, end: c.end, kind: 'region' });
        continue;
      }
      if (runCount === 0) {
        runStart = c.start;
        runEnd = c.end;
        runEndLine = cLine;
        runCount = 1;
      } else if (cLine === runEndLine + 1) {
        runEnd = c.end;
        runEndLine = cLine;
        runCount++;
      } else {
        flushRun();
        runStart = c.start;
        runEnd = c.end;
        runEndLine = cLine;
        runCount = 1;
      }
    } else {
      flushRun();
    }
  }
  flushRun();

  // 2. Consecutive leading `using` statements spanning multiple lines
  if (doc.root.usings.length >= 2) {
    const uStart = doc.root.usings[0].start;
    const uEnd = doc.root.usings[doc.root.usings.length - 1].end;
    if (isMultiline(uStart, uEnd)) {
      out.push({ start: uStart, end: uEnd, kind: 'imports' });
    }
  }

  // 3. Multi-line AST blocks, named blocks, switch statements, hashtables, arrays, param blocks, here-strings
  walk(doc.root, (n) => {
    if (
      n !== doc.root
      && (
        n.kind === 'ScriptBlock'
        || n.kind === 'NamedBlock'
        || n.kind === 'SwitchStmt'
        || n.kind === 'ParamBlock'
        || n.kind === 'HashtableExpr'
        || n.kind === 'ArrayExpr'
        || n.kind === 'ClassDecl'
        || n.kind === 'EnumDecl'
        || (n.kind === 'LiteralExpr' && n.here)
      )
      && isMultiline(n.start, n.end)
    ) {
      out.push({ start: n.start, end: n.end });
    }
  });

  return out;
}

export function selectionRanges(doc: ScriptDoc, offset: number): Span[] {
  const path = pathAt(doc.root, offset);
  const raw: Span[] = [];
  for (let i = path.length - 1; i >= 0; i--) {
    const n = path[i];
    // Include tight inner spans (nameSpan / memberSpan / paramSpan / keySpan / targetSpan) first
    const innerSpans: Array<Span | undefined> = [];
    if ('nameSpan' in n && n.nameSpan) innerSpans.push(n.nameSpan);
    if ('baseNameSpan' in n && n.baseNameSpan) innerSpans.push(n.baseNameSpan);
    if ('memberSpan' in n && n.memberSpan) innerSpans.push(n.memberSpan);
    if ('paramSpan' in n && n.paramSpan) innerSpans.push(n.paramSpan);
    if ('keySpan' in n && n.keySpan) innerSpans.push(n.keySpan);
    if ('targetSpan' in n && n.targetSpan) innerSpans.push(n.targetSpan);
    for (const sp of innerSpans) {
      if (sp && sp.end > sp.start && offset >= sp.start && offset <= sp.end) {
        raw.push({ start: sp.start, end: sp.end });
      }
    }
    raw.push({ start: n.start, end: n.end });
  }
  // Enforce monotonic containment and deduplicate so VS Code Smart Select is strictly nested
  const out: Span[] = [];
  for (const sp of raw) {
    const last = out[out.length - 1];
    if (!last) {
      out.push(sp);
    } else if (sp.start === last.start && sp.end === last.end) {
      continue;
    } else if (sp.start <= last.start && sp.end >= last.end) {
      out.push(sp);
    }
  }
  return out;
}

function normalizeScriptRootPath(raw: string): string {
  return raw.replace(/^\$(?:\{PSScriptRoot\}|PSScriptRoot)[\\/]/i, './');
}

function extractJoinPathScriptRoot(cmd: CommandExpr): { target: string; span: Span } | undefined {
  if (cmd.name.toLowerCase() !== 'join-path') return undefined;
  let pathSeg: string | 'SCRIPTROOT' | undefined;
  let childSeg: string | undefined;
  const additionalSegs: string[] = [];
  let posIdx = 0;
  let spanStart = Infinity;
  let spanEnd = -1;

  const extractLit = (v: Expr): string | undefined => {
    if (v.kind === 'LiteralExpr' && v.litKind === 'string' && typeof v.value === 'string' && (!v.parts || v.parts.length === 0)) {
      return v.value.replace(/^[\\/]+/, '');
    }
    return undefined;
  };

  for (const arg of cmd.args) {
    if (arg.isSplat) return undefined;
    if (arg.isRedirection) continue;
    const p = arg.paramName?.toLowerCase();
    if (p && p !== 'path' && p !== 'childpath' && p !== 'additionalchildpath') {
      // Switches like -Resolve don't affect path; unknown named args abort conservatively
      if (p === 'resolve') continue;
      return undefined;
    }
    const v = arg.value;
    if (!v) continue;
    spanStart = Math.min(spanStart, v.start);
    spanEnd = Math.max(spanEnd, v.end);

    const slot = p ?? (posIdx === 0 ? 'path' : posIdx === 1 ? 'childpath' : 'additionalchildpath');
    if (!p) posIdx++;

    if (slot === 'path') {
      if (v.kind === 'VarExpr' && v.name.toLowerCase() === 'psscriptroot') {
        pathSeg = 'SCRIPTROOT';
      } else {
        return undefined;
      }
    } else if (slot === 'childpath') {
      const lit = extractLit(v);
      if (lit === undefined) return undefined;
      childSeg = lit;
    } else {
      if (v.kind === 'ArrayExpr') {
        for (const el of v.elements) {
          const lit = extractLit(el);
          if (lit === undefined) return undefined;
          additionalSegs.push(lit);
        }
      } else {
        const lit = extractLit(v);
        if (lit === undefined) return undefined;
        additionalSegs.push(lit);
      }
    }
  }

  const parts = [...(childSeg !== undefined ? [childSeg] : []), ...additionalSegs].filter(Boolean);
  if (pathSeg !== 'SCRIPTROOT' || parts.length === 0 || !Number.isFinite(spanStart) || spanEnd < spanStart) return undefined;
  return { target: './' + parts.join('/'), span: { start: spanStart, end: spanEnd } };
}

function isStaticLinkTarget(rawTarget: string, nameExpr?: Expr): boolean {
  if (!rawTarget) return false;
  if (nameExpr) {
    if (nameExpr.kind === 'LiteralExpr' && nameExpr.parts && nameExpr.parts.length > 0) {
      // Allow ONLY `$PSScriptRoot` interpolation (reject `$PSScriptRoot\$file` or `$otherVar`)
      const onlyScriptRoot = nameExpr.parts.every(
        (p) => p.kind === 'VarExpr' && p.name.toLowerCase() === 'psscriptroot',
      );
      if (!onlyScriptRoot) return false;
    } else if (nameExpr.kind !== 'LiteralExpr') {
      return false;
    }
  }
  const clean = normalizeScriptRootPath(rawTarget);
  return !clean.includes('$');
}

export function documentLinks(doc: ScriptDoc): DocLink[] {
  const out: DocLink[] = [];

  for (const u of doc.root.usings) {
    if (u.usingKind === 'module' && (u.target.includes('/') || u.target.includes('\\') || /\.ps[dm]?1$/i.test(u.target))) {
      out.push({ start: u.targetSpan.start, end: u.targetSpan.end, target: u.target, kind: 'file' });
    }
  }

  walk(doc.root, (n) => {
    if (n.kind === 'CommandExpr') {
      if ((n.invocationOp === '.' || n.invocationOp === '&') && n.name && isStaticLinkTarget(n.name, n.nameExpr)) {
        const clean = normalizeScriptRootPath(n.name);
        if (n.invocationOp === '.' || clean.includes('/') || clean.includes('\\') || /\.ps[dm]?1$/i.test(clean)) {
          out.push({ start: n.nameSpan.start, end: n.nameSpan.end, target: clean, kind: 'file' });
        }
      } else if (!n.invocationOp && n.name && /^(?:\.\.?[\\/]|\$(?:\{psscriptroot\}|psscriptroot)[\\/])/i.test(n.name) && isStaticLinkTarget(n.name, n.nameExpr)) {
        const clean = normalizeScriptRootPath(n.name);
        if (/\.ps[dm]?1$/i.test(clean)) {
          out.push({ start: n.nameSpan.start, end: n.nameSpan.end, target: clean, kind: 'file' });
        }
      } else if (!n.invocationOp && n.name.toLowerCase() === 'import-module') {
        for (const arg of n.args) {
          const p = arg.paramName?.toLowerCase();
          if (p && p !== 'name') continue;
          const v = arg.value;
          if (v?.kind === 'LiteralExpr' && v.litKind === 'string' && typeof v.value === 'string' && isStaticLinkTarget(v.value, v)) {
            const clean = normalizeScriptRootPath(v.value);
            if (clean.includes('/') || clean.includes('\\') || /\.ps[dm]?1$/i.test(clean)) {
              out.push({ start: v.start, end: v.end, target: clean, kind: 'file' });
            }
          }
        }
      } else if (n.name.toLowerCase() === 'join-path') {
        const jp = extractJoinPathScriptRoot(n);
        if (jp) {
          out.push({ start: jp.span.start, end: jp.span.end, target: jp.target, kind: 'file' });
        }
      }
    }
  });

  const urlRe = /https?:\/\/[^\s<>'"`]+/g;
  for (const c of doc.comments) {
    urlRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(c.text)) !== null) {
      let end = m[0].length;
      let openParens = 0;
      let closeParens = 0;
      let openBrackets = 0;
      let closeBrackets = 0;
      for (let i = 0; i < end; i++) {
        const ch = m[0].charCodeAt(i);
        if (ch === 40) openParens++;
        else if (ch === 41) closeParens++;
        else if (ch === 91) openBrackets++;
        else if (ch === 93) closeBrackets++;
      }
      // Trim trailing sentence/enclosing punctuation not balanced within URL in O(N)
      while (end > 0) {
        const ch = m[0].charCodeAt(end - 1);
        if (ch === 41) { // ')'
          if (openParens >= closeParens) break;
          closeParens--;
          end--;
        } else if (ch === 93) { // ']'
          if (openBrackets >= closeBrackets) break;
          closeBrackets--;
          end--;
        } else if (ch === 46 || ch === 44 || ch === 59 || ch === 58 || ch === 33 || ch === 63 || ch === 125) {
          end--;
        } else {
          break;
        }
      }
      const url = end === m[0].length ? m[0] : m[0].slice(0, end);
      if (!url || url.length > 2048 || /^https?:\/\/\//i.test(url)) continue;
      out.push({
        start: c.start + m.index,
        end: c.start + m.index + url.length,
        target: url,
        kind: 'url',
      });
    }
  }

  return out;
}

export function todoMatches(doc: ScriptDoc, keywords: readonly string[]): TodoMatch[] {
  if (keywords.length === 0) return [];
  const escaped = keywords.filter((k) => /^\w+$/.test(k)).join('|');
  if (!escaped) return [];
  const re = new RegExp(`\\b(${escaped})\\b`, 'g');
  const out: TodoMatch[] = [];
  for (const c of doc.comments) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(c.text)) !== null) {
      const nl = c.text.indexOf('\n', m.index);
      const lineEnd = nl >= 0 ? (nl > m.index && c.text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl) : c.text.length;
      out.push({
        start: c.start + m.index,
        end: c.start + m.index + m[0].length,
        keyword: m[1],
        text: c.text.slice(m.index, lineEnd).trim(),
      });
    }
  }
  return out;
}
