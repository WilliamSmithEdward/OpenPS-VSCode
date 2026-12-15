/**
 * PowerShell Comment-Based Help parser.
 * Uses O(log N) binary search over comments and preserves `#` inside `<# ... #>`
 * examples as well as common indentation.
 */
import { detachString, type Comment } from './ast';

export interface HelpDoc {
  synopsis?: string;
  description?: string;
  params: Map<string, string>;
  examples: string[];
  inputs?: string;
  outputs?: string;
  notes?: string;
  links: string[];
  deprecated?: string;
}

const SECTION_RE = /^[ \t]*\.(SYNOPSIS|DESCRIPTION|PARAMETER|EXAMPLE|INPUTS|OUTPUTS|NOTES|LINK|COMPONENT|ROLE|FUNCTIONALITY|EXTERNALHELP|FORWARDHELPTARGETNAME|FORWARDHELPCATEGORY|REMOTEHELPRUNSPACE)\b(.*)$/i;
const HAS_SECTION_RE = /^[ \t]*\.(?:SYNOPSIS|DESCRIPTION|PARAMETER|EXAMPLE|INPUTS|OUTPUTS|NOTES|LINK|COMPONENT|ROLE|FUNCTIONALITY|EXTERNALHELP|FORWARDHELPTARGETNAME|FORWARDHELPCATEGORY|REMOTEHELPRUNSPACE)\b/im;

function stripCommentLines(raw: string): string[] {
  const isBlock = raw.startsWith('<#');
  let body = raw;
  if (isBlock) {
    body = body.slice(2);
    if (body.endsWith('#>')) body = body.slice(0, -2);
    return body.split(/\r?\n/);
  }
  return body.split(/\r?\n/).map((line) => line.replace(/^\s*#\s?/, ''));
}

function dedentLines(lines: string[]): string {
  // Trim leading/trailing empty lines
  let first = 0;
  while (first < lines.length && lines[first].trim() === '') first++;
  let last = lines.length - 1;
  while (last >= first && lines[last].trim() === '') last--;
  if (first > last) return '';
  const slice = lines.slice(first, last + 1);
  let minIndent = Infinity;
  for (const l of slice) {
    if (l.trim() === '') continue;
    const m = /^[ \t]*/.exec(l);
    if (m && m[0].length < minIndent) minIndent = m[0].length;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  return slice.map((l) => l.slice(minIndent).trimEnd()).join('\n');
}

/** Linearly trims leading and trailing `\n` characters without regex backtracking. */
function trimNewlines(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) === 10) start++;
  while (end > start && s.charCodeAt(end - 1) === 10) end--;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

/** Zero-slice O(N) check that `text[start..end)` holds only whitespace and at most one `optChar`. */
function isWhitespaceWithOptionalChar(text: string, start: number, end: number, optChar: number): boolean {
  let seenOpt = false;
  for (let i = start; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 11 || ch === 12 || ch === 0xa0 || ch === 0xfeff) {
      continue;
    }
    if (optChar !== 0 && ch === optChar && !seenOpt) {
      seenOpt = true;
      continue;
    }
    return false;
  }
  return true;
}

export function parseHelpComment(raw: string): HelpDoc | undefined {
  const lines = stripCommentLines(raw);
  const doc: HelpDoc = {
    params: new Map(),
    examples: [],
    links: [],
  };

  let section = '';
  let paramName = '';
  let buf: string[] = [];
  let foundAny = false;

  const flush = () => {
    const rawText = section === 'EXAMPLE'
      ? dedentLines(buf)
      : trimNewlines(buf.join('\n')).replace(/^[ \t]+/gm, '').trim();
    const text = detachString(rawText);
    buf = [];
    if (!text) {
      if (section === 'PARAMETER' && paramName) {
        doc.params.set(detachString(paramName.toLowerCase()), '');
      }
      return;
    }
    switch (section) {
      case 'SYNOPSIS':
        doc.synopsis = text;
        break;
      case 'DESCRIPTION':
        doc.description = text;
        break;
      case 'PARAMETER':
        if (paramName) doc.params.set(detachString(paramName.toLowerCase()), text);
        break;
      case 'EXAMPLE':
        doc.examples.push(text);
        break;
      case 'INPUTS':
        doc.inputs = text;
        break;
      case 'OUTPUTS':
        doc.outputs = text;
        break;
      case 'NOTES':
        doc.notes = text;
        if (/^(?:deprecated|obsolete)\b/im.test(text) || /\bthis\s+(?:function|cmdlet|command|script)\s+is\s+(?:deprecated|obsolete)\b/i.test(text)) {
          doc.deprecated = detachString(text.split(/\r?\n/).find(
            (l) => /^(?:deprecated|obsolete)\b/i.test(l.trim()) || /\bthis\s+(?:function|cmdlet|command|script)\s+is\s+(?:deprecated|obsolete)\b/i.test(l),
          )?.trim() ?? text);
        }
        break;
      case 'LINK':
        for (const l of text.split(/\r?\n/)) {
          const t = l.trim();
          if (t) doc.links.push(detachString(t));
        }
        break;
    }
  };

  for (const line of lines) {
    const m = SECTION_RE.exec(line);
    if (m) {
      flush();
      foundAny = true;
      section = m[1].toUpperCase();
      paramName = section === 'PARAMETER' ? m[2].trim().replace(/^\$/, '') : '';
      const rest = section !== 'PARAMETER' ? m[2].trim() : '';
      if (rest) buf.push(rest);
    } else if (section) {
      buf.push(line);
    }
  }
  flush();

  if (!foundAny) {
    const plain = lines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^requires\b/i.test(l) && !/^openps-ignore/i.test(l) && !/^#?region\b/i.test(l) && !/^#?endregion\b/i.test(l))
      .join(' ');
    if (plain.length > 0 && plain.length <= 400) {
      doc.synopsis = detachString(plain);
      return doc;
    }
    return undefined;
  }
  return doc;
}

/** First index in sorted `comments` with `c.start >= offset`. */
function lowerBoundComment(comments: readonly Comment[], offset: number): number {
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid].start < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Finds the help comment before `declStart`, at the start of `bodyStart`,
 * or at the end of `bodyEnd` (PowerShell allows all three placements), in O(log N).
 */
export function findHelpComment(
  comments: readonly Comment[],
  text: string,
  declStart: number,
  bodyStart?: number,
  bodyEnd?: number,
): Comment | undefined {
  if (comments.length === 0) return undefined;

  let fallbackInBody: Comment | undefined;

  const isDirectiveComment = (c: Comment): boolean => c.kind === 'requires'
    || /^#\s*(?:region|endregion)\b/i.test(c.text)
    || /^#\s*openps-ignore/i.test(c.text);

  const collectContiguousLineRunForward = (startIdx: number, maxEnd: number): Comment => {
    let lastIdx = startIdx;
    while (lastIdx + 1 < comments.length) {
      const next = comments[lastIdx + 1];
      if (next.kind !== 'line' || next.end > maxEnd || isDirectiveComment(next)) break;
      const gap = text.slice(comments[lastIdx].end, next.start);
      if (!/^[ \t]*\r?\n[ \t]*$/.test(gap)) break;
      lastIdx++;
    }
    return {
      kind: 'line',
      start: comments[startIdx].start,
      end: comments[lastIdx].end,
      text: text.slice(comments[startIdx].start, comments[lastIdx].end),
    };
  };

  const collectContiguousLineRunBackward = (endIdx: number, minStart: number): Comment => {
    let firstIdx = endIdx;
    while (firstIdx > 0) {
      const prev = comments[firstIdx - 1];
      if (prev.kind !== 'line' || prev.start < minStart || isDirectiveComment(prev)) break;
      const gap = text.slice(prev.end, comments[firstIdx].start);
      if (!/^[ \t]*\r?\n[ \t]*$/.test(gap)) break;
      firstIdx--;
    }
    return {
      kind: 'line',
      start: comments[firstIdx].start,
      end: comments[endIdx].end,
      text: text.slice(comments[firstIdx].start, comments[endIdx].end),
    };
  };

  // 1. Check immediately inside start or end of function body via binary search (both <# #> and contiguous # lines)
  if (bodyStart !== undefined && bodyEnd !== undefined) {
    const firstInBody = lowerBoundComment(comments, bodyStart);
    if (firstInBody < comments.length) {
      const c = comments[firstInBody];
      if (c.start < bodyEnd && isWhitespaceWithOptionalChar(text, bodyStart, c.start, 123)) {
        const candidate = c.kind === 'block' ? c : c.kind === 'line' ? collectContiguousLineRunForward(firstInBody, bodyEnd) : undefined;
        if (candidate) {
          if (HAS_SECTION_RE.test(candidate.text)) return candidate;
          if (candidate.kind === 'block') fallbackInBody = candidate;
        }
      }
    }
    // Check immediately before closing `}` at end of function body
    const beforeEnd = lowerBoundComment(comments, bodyEnd) - 1;
    if (beforeEnd >= 0) {
      const c = comments[beforeEnd];
      if (c.start >= bodyStart && c.end <= bodyEnd && isWhitespaceWithOptionalChar(text, c.end, bodyEnd, 125)) {
        const candidate = c.kind === 'block' ? c : c.kind === 'line' ? collectContiguousLineRunBackward(beforeEnd, bodyStart) : undefined;
        if (candidate && HAS_SECTION_RE.test(candidate.text)) return candidate;
      }
    }
  }

  // 2. Check comment(s) immediately before `declStart` (skipping `#region`/`#endregion`/`# openps-ignore` directives)
  let idx = lowerBoundComment(comments, declStart) - 1;
  let upperBound = declStart;
  while (idx >= 0 && isDirectiveComment(comments[idx])) {
    const dir = comments[idx];
    if (dir.end > upperBound || !isWhitespaceWithOptionalChar(text, dir.end, upperBound, 0)) return fallbackInBody;
    upperBound = dir.start;
    idx--;
  }
  if (idx < 0) return fallbackInBody;

  const last = comments[idx];
  if (last.end > upperBound) return fallbackInBody;
  const between = text.slice(last.end, upperBound);
  if (!/^\s*$/.test(between)) return fallbackInBody;
  const newlines = (between.match(/\n/g) ?? []).length;
  if (newlines > 2) return fallbackInBody;

  if (last.kind === 'block') return last;
  if (last.kind === 'requires') return fallbackInBody;
  return collectContiguousLineRunBackward(idx, 0);
}
