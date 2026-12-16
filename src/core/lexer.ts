/**
 * Single-pass PowerShell 5.1 through 7.5 tokenizer.
 * Handles expression and command tokens, dash operators vs parameters,
 * expandable/verbatim/here-strings with nested $(...) subexpressions,
 * backtick line continuations, leading-dot floats, numeric byte multipliers,
 * stop-parsing `--%`, mid-word `#`, and #Requires / <# #> comments.
 */
import type { Comment, ParseError, Token } from './ast';

export interface LexResult {
  tokens: Token[];
  comments: Comment[];
  errors: ParseError[];
}

export const PS_KEYWORDS = new Set([
  'begin', 'break', 'catch', 'class', 'clean', 'configuration', 'continue',
  'data', 'define', 'do', 'dynamicparam', 'else', 'elseif', 'end', 'enum',
  'exit', 'filter', 'finally', 'for', 'foreach', 'from', 'function', 'hidden',
  'if', 'in', 'inlinescript', 'parallel', 'param', 'process', 'return',
  'sequence', 'static', 'switch', 'throw', 'trap', 'try', 'until', 'using',
  'var', 'while', 'workflow',
]);

export const PS_DASH_OPS = new Set([
  '-eq', '-ieq', '-ceq',
  '-ne', '-ine', '-cne',
  '-gt', '-igt', '-cgt',
  '-ge', '-ige', '-cge',
  '-lt', '-ilt', '-clt',
  '-le', '-ile', '-cle',
  '-like', '-ilike', '-clike',
  '-notlike', '-inotlike', '-cnotlike',
  '-match', '-imatch', '-cmatch',
  '-notmatch', '-inotmatch', '-cnotmatch',
  '-replace', '-ireplace', '-creplace',
  '-contains', '-icontains', '-ccontains',
  '-notcontains', '-inotcontains', '-cnotcontains',
  '-in', '-iin', '-cin',
  '-notin', '-inotin', '-cnotin',
  '-split', '-isplit', '-csplit',
  '-join',
  '-is', '-isnot', '-as',
  '-and', '-or', '-xor', '-not',
  '-band', '-bor', '-bxor', '-bnot',
  '-shl', '-shr',
  '-f',
]);

const MAX_ERRORS = 200;

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isHex(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isIdentStart(c: number): boolean {
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) return true;
  if (c < 0x80) return false;
  // Exclude BOM, NBSP, Unicode whitespace, line/paragraph separators, Unicode dashes, and smart quotes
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

function isIdentPart(c: number): boolean {
  return isIdentStart(c) || isDigit(c);
}

function isHSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 11 || c === 12 || c === 0xa0;
}

function isNewline(c: number): boolean {
  return c === 10 || c === 13;
}

function isCommentBoundary(prevChar: number): boolean {
  return prevChar === 0
    || isHSpace(prevChar)
    || isNewline(prevChar)
    || prevChar === 59  // ;
    || prevChar === 123 // {
    || prevChar === 125 // }
    || prevChar === 40  // (
    || prevChar === 41  // )
    || prevChar === 93  // ]
    || prevChar === 34  // "
    || prevChar === 39  // '
    || prevChar === 124 // |
    || prevChar === 44; // ,
}

function isRedirBoundary(prevChar: number): boolean {
  return prevChar === 0
    || isHSpace(prevChar)
    || isNewline(prevChar)
    || prevChar === 59  // ;
    || prevChar === 123 // {
    || prevChar === 125 // }
    || prevChar === 40  // (
    || prevChar === 41  // )
    || prevChar === 124 // |
    || prevChar === 34  // "
    || prevChar === 39; // '
}

function isSingleQuote(c: number): boolean {
  return c === 39 || c === 0x2018 || c === 0x2019;
}

function isDoubleQuote(c: number): boolean {
  return c === 34 || c === 0x201c || c === 0x201d;
}

function isDash(c: number): boolean {
  return c === 45 || c === 0x2013 || c === 0x2014 || c === 0x2015;
}

export function lex(src: string): LexResult {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  const errors: ParseError[] = [];
  const len = src.length;
  let pos = 0;

  if (len > 0 && src.charCodeAt(0) === 0xfeff) {
    pos = 1;
  }
  const contentStart = pos;

  let sawLineBreak = false;
  let afterBlockCommentEnd = -1;

  const pushError = (start: number, end: number, message: string) => {
    if (errors.length < MAX_ERRORS) {
      errors.push({ start, end: Math.max(end, start), message });
    }
  };

  const pushTok = (
    kind: Token['kind'],
    start: number,
    end: number,
    extra?: { expandable?: boolean; here?: boolean; text?: string },
  ) => {
    const tok: Token = {
      kind,
      text: extra?.text ?? src.slice(start, end),
      start,
      end,
      lineBreakBefore: sawLineBreak,
    };
    if (extra?.expandable) tok.expandable = true;
    if (extra?.here) tok.here = true;
    tokens.push(tok);
    sawLineBreak = false;
  };

  /** If `at` starts a PS 6.0+ Unicode escape `` `u{hex} ``, returns the offset right after `}`, else 0. */
  const trySkipUnicodeEscape = (at: number): number => {
    if (at + 4 >= len || src.charCodeAt(at) !== 96 || src.charCodeAt(at + 1) !== 117 || src.charCodeAt(at + 2) !== 123) {
      return 0;
    }
    let p = at + 3;
    const hexStart = p;
    while (p < len && p - hexStart < 6 && isHex(src.charCodeAt(p))) p++;
    if (p > hexStart && p < len && src.charCodeAt(p) === 125) return p + 1;
    return 0;
  };

  /** Scans a single-quoted string starting at `pos` (opening `'`). */
  const scanSingleString = () => {
    const start = pos;
    pos++;
    while (pos < len) {
      const ch = src.charCodeAt(pos);
      if (isSingleQuote(ch)) {
        if (pos + 1 < len && isSingleQuote(src.charCodeAt(pos + 1))) {
          pos += 2;
          continue;
        }
        pos++;
        pushTok('string', start, pos, { expandable: false });
        return;
      }
      pos++;
    }
    pushError(start, pos, 'Unterminated single-quoted string literal.');
    pushTok('string', start, pos, { expandable: false });
  };

  /**
   * Scans an expandable double-quoted string starting at `pos` (opening `"`).
   * Uses a state stack to handle arbitrary nested `$(...)` and `"..."` inside `$(...)`,
   * plus single-quoted strings, here-strings, backtick escapes, and comments inside `$(...)`.
   */
  const scanDoubleString = () => {
    const start = pos;
    const openCh = src.charCodeAt(pos);
    pos++;
    type Frame =
      | { kind: 'double'; quote: number }
      | { kind: 'single'; quote: number }
      | { kind: 'sub'; parens: number };
    const stack: Frame[] = [{ kind: 'double', quote: openCh }];

    while (pos < len && stack.length > 0) {
      const top = stack[stack.length - 1];
      const ch = src.charCodeAt(pos);

      if (top.kind === 'single') {
        if (isSingleQuote(ch)) {
          if (pos + 1 < len && isSingleQuote(src.charCodeAt(pos + 1))) {
            pos += 2;
            continue;
          }
          stack.pop();
        }
        pos++;
        continue;
      }

      if (top.kind === 'double') {
        if (ch === 96) {
          pos += pos + 1 < len ? 2 : 1;
          continue;
        }
        if (ch === 36 && pos + 1 < len && src.charCodeAt(pos + 1) === 123) {
          pos += 2;
          while (pos < len) {
            const c = src.charCodeAt(pos);
            if (c === 96 && pos + 1 < len) {
              const uEnd = trySkipUnicodeEscape(pos);
              pos = uEnd || (pos + 2);
              continue;
            }
            if (c === 125) {
              pos++;
              break;
            }
            pos++;
          }
          continue;
        }
        if (ch === 36 && pos + 1 < len && src.charCodeAt(pos + 1) === 40) {
          stack.push({ kind: 'sub', parens: 1 });
          pos += 2;
          continue;
        }
        if (isDoubleQuote(ch)) {
          if (pos + 1 < len && isDoubleQuote(src.charCodeAt(pos + 1))) {
            pos += 2;
            continue;
          }
          stack.pop();
          pos++;
          if (stack.length === 0) {
            pushTok('string', start, pos, { expandable: true });
            return;
          }
          continue;
        }
        pos++;
        continue;
      }

      // Inside $(...) subexpression
      if (ch === 96) {
        pos += pos + 1 < len ? 2 : 1;
        continue;
      }
      // Braced variable ${...} inside $(...)
      if (ch === 36 && pos + 1 < len && src.charCodeAt(pos + 1) === 123) {
        pos += 2;
        while (pos < len) {
          const c = src.charCodeAt(pos);
          if (c === 96 && pos + 1 < len) {
            const uEnd = trySkipUnicodeEscape(pos);
            pos = uEnd || (pos + 2);
            continue;
          }
          if (c === 125) {
            pos++;
            break;
          }
          pos++;
        }
        continue;
      }
      // Here-string inside $(...)
      if (ch === 64 && pos + 1 < len) {
        const q = src.charCodeAt(pos + 1);
        if (isSingleQuote(q) || isDoubleQuote(q)) {
          let p = pos + 2;
          while (p < len && isHSpace(src.charCodeAt(p))) p++;
          if (p < len && isNewline(src.charCodeAt(p))) {
            if (src.charCodeAt(p) === 13 && p + 1 < len && src.charCodeAt(p + 1) === 10) p += 2;
            else p++;
            const matchClose = isSingleQuote(q) ? isSingleQuote : isDoubleQuote;
            while (p < len) {
              if (matchClose(src.charCodeAt(p)) && p + 1 < len && src.charCodeAt(p + 1) === 64) {
                p += 2;
                break;
              }
              while (p < len && !isNewline(src.charCodeAt(p))) p++;
              if (p < len) {
                if (src.charCodeAt(p) === 13 && p + 1 < len && src.charCodeAt(p + 1) === 10) p += 2;
                else p++;
              }
            }
            pos = p;
            continue;
          }
        }
      }
      if (isSingleQuote(ch)) {
        stack.push({ kind: 'single', quote: ch });
        pos++;
        continue;
      }
      if (isDoubleQuote(ch)) {
        stack.push({ kind: 'double', quote: ch });
        pos++;
        continue;
      }
      if (ch === 40) {
        top.parens++;
        pos++;
        continue;
      }
      if (ch === 41) {
        top.parens--;
        pos++;
        if (top.parens === 0) stack.pop();
        continue;
      }
      if (ch === 35 && isCommentBoundary(pos > contentStart ? src.charCodeAt(pos - 1) : 0)) {
        while (pos < len && !isNewline(src.charCodeAt(pos))) pos++;
        continue;
      }
      if (ch === 60 && pos + 1 < len && src.charCodeAt(pos + 1) === 35) {
        pos += 2;
        while (pos < len) {
          if (src.charCodeAt(pos) === 35 && pos + 1 < len && src.charCodeAt(pos + 1) === 62) {
            pos += 2;
            break;
          }
          pos++;
        }
        continue;
      }
      pos++;
    }

    pushError(start, pos, 'Unterminated expandable string literal.');
    pushTok('string', start, pos, { expandable: true });
  };

  /**
   * Scans a here-string `@'\n...\n'@` or `@"\n...\n"@` (including smart quotes).
   */
  const tryScanHereString = (): boolean => {
    const start = pos;
    const quote = src.charCodeAt(pos + 1);
    const isSingle = isSingleQuote(quote);
    const isDouble = isDoubleQuote(quote);
    if (!isSingle && !isDouble) return false;
    let p = pos + 2;
    while (p < len && isHSpace(src.charCodeAt(p))) p++;
    if (p >= len || !isNewline(src.charCodeAt(p))) return false;
    if (src.charCodeAt(p) === 13 && p + 1 < len && src.charCodeAt(p + 1) === 10) p += 2;
    else p++;

    while (p < len) {
      const qc = src.charCodeAt(p);
      if ((isSingle ? isSingleQuote(qc) : isDoubleQuote(qc)) && p + 1 < len && src.charCodeAt(p + 1) === 64) {
        pos = p + 2;
        pushTok('string', start, pos, { expandable: isDouble, here: true });
        return true;
      }
      while (p < len && !isNewline(src.charCodeAt(p))) p++;
      if (p < len) {
        if (src.charCodeAt(p) === 13 && p + 1 < len && src.charCodeAt(p + 1) === 10) p += 2;
        else p++;
      }
    }
    pos = len;
    pushError(start, pos, 'Unterminated here-string literal.');
    pushTok('string', start, pos, { expandable: isDouble, here: true });
    return true;
  };

  const scanVariable = (isSplat: boolean) => {
    const start = pos;
    pos++; // skip $ or @
    if (pos >= len) {
      pushTok(isSplat ? 'op' : 'variable', start, pos);
      return;
    }
    const next = src.charCodeAt(pos);
    // Braced variable ${...} (including PS 6.0+ `` `u{...} `` Unicode escapes inside the name)
    if (!isSplat && next === 123) {
      pos++;
      while (pos < len) {
        const ch = src.charCodeAt(pos);
        if (ch === 96 && pos + 1 < len) {
          const uEnd = trySkipUnicodeEscape(pos);
          pos = uEnd || (pos + 2);
          continue;
        }
        if (ch === 125) {
          pos++;
          pushTok('variable', start, pos);
          return;
        }
        pos++;
      }
      pushError(start, pos, 'Unterminated braced variable name.');
      pushTok('variable', start, pos);
      return;
    }
    // Special single-char automatic variables: $?, $^, $$
    if (!isSplat && (next === 63 || next === 94 || next === 36)) {
      pos++;
      pushTok('variable', start, pos);
      return;
    }
    // Scoped or plain variable: $name or $scope:name (no unbraced hyphens; allows `?` like `$true?` when not starting `?.`, `?[`, or `??`)
    const isUnbracedVarChar = (idx: number): boolean => {
      const c = src.charCodeAt(idx);
      if (isIdentPart(c)) return true;
      if (c === 63) {
        const nc = idx + 1 < len ? src.charCodeAt(idx + 1) : 0;
        return nc !== 46 && nc !== 91 && nc !== 63;
      }
      return false;
    };
    if (isIdentStart(next) || isDigit(next)) {
      while (pos < len && isUnbracedVarChar(pos)) pos++;
      if (pos < len && src.charCodeAt(pos) === 58 && pos + 1 < len) {
        const afterColon = src.charCodeAt(pos + 1);
        if (afterColon !== 58 && isIdentPart(afterColon)) {
          pos++; // consume :
          while (pos < len && isUnbracedVarChar(pos)) pos++;
        } else if (afterColon === 63 || afterColon === 94 || afterColon === 36) {
          // Scoped special automatic variables: $global:?, $script:?, $local:?, $global:^, $global:$
          pos += 2;
        }
      }
      pushTok(isSplat ? 'splat' : 'variable', start, pos);
      return;
    }
    pushTok(isSplat ? 'op' : 'ident', start, pos);
  };

  const scanNumber = (startsWithDot = false) => {
    const start = pos;
    if (startsWithDot) {
      pos++; // consume '.'
      while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
    } else {
      if (src.charCodeAt(pos) === 48 && pos + 1 < len) {
        const n2 = src.charCodeAt(pos + 1);
        if (n2 === 120 || n2 === 88) {
          pos += 2;
          while (pos < len && (isHex(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
        } else if (n2 === 98 || n2 === 66) {
          pos += 2;
          while (pos < len && (src.charCodeAt(pos) === 48 || src.charCodeAt(pos) === 49 || src.charCodeAt(pos) === 95)) pos++;
        } else {
          while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
        }
      } else {
        while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
      }

      // Decimal fraction (do NOT consume `..` range operator!)
      if (
        pos < len
        && src.charCodeAt(pos) === 46
        && !(pos + 1 < len && src.charCodeAt(pos + 1) === 46)
        && pos + 1 < len
        && isDigit(src.charCodeAt(pos + 1))
      ) {
        pos++;
        while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
      }
    }

    // Exponent
    if (pos < len && (src.charCodeAt(pos) === 101 || src.charCodeAt(pos) === 69)) {
      const save = pos;
      pos++;
      if (pos < len && (src.charCodeAt(pos) === 43 || src.charCodeAt(pos) === 45)) pos++;
      if (pos < len && isDigit(src.charCodeAt(pos))) {
        while (pos < len && (isDigit(src.charCodeAt(pos)) || src.charCodeAt(pos) === 95)) pos++;
      } else {
        pos = save;
      }
    }

    // Optional numeric type suffix and/or byte multiplier (e.g. 10mb, 1lkb, 42ul, 3.14d)
    if (pos < len && isIdentStart(src.charCodeAt(pos))) {
      const sufStart = pos;
      while (pos < len && isIdentStart(src.charCodeAt(pos))) pos++;
      const suf = src.slice(sufStart, pos).toLowerCase();
      if (!/^(?:(?:ul|us|uy|l|u|d|n|y|s)?(?:kb|mb|gb|tb|pb)|ul|us|uy|l|u|d|n|y|s)$/.test(suf)) {
        pos = sufStart;
      }
    }

    pushTok('number', start, pos);
  };

  while (pos < len) {
    const ch = src.charCodeAt(pos);

    if (isHSpace(ch)) {
      pos++;
      continue;
    }

    if (isNewline(ch)) {
      if (ch === 13 && pos + 1 < len && src.charCodeAt(pos + 1) === 10) pos += 2;
      else pos++;
      sawLineBreak = true;
      continue;
    }

    // Backtick line continuation: `<spaces>\r?\n
    if (ch === 96) {
      let p = pos + 1;
      while (p < len && isHSpace(src.charCodeAt(p))) p++;
      if (p < len && isNewline(src.charCodeAt(p))) {
        if (src.charCodeAt(p) === 13 && p + 1 < len && src.charCodeAt(p + 1) === 10) pos = p + 2;
        else pos = p + 1;
        continue;
      }
      const start = pos;
      const uEnd = trySkipUnicodeEscape(pos);
      pos = uEnd || (pos + (pos + 1 < len ? 2 : 1));
      pushTok('ident', start, pos);
      continue;
    }

    // Line comment or #Requires directive (at token boundaries, after `#>`, or after an expression member chain like `$obj.Prop# comment`, NOT mid-word like `C#` or `url#hash`)
    const isMemberComment = (): boolean => {
      if (pos + 1 < len && !isHSpace(src.charCodeAt(pos + 1)) && !isNewline(src.charCodeAt(pos + 1))) {
        return false;
      }
      let k = tokens.length - 1;
      if (k < 1) return false;
      const last = tokens[k];
      if (last.end !== pos || (last.kind !== 'ident' && last.kind !== 'keyword')) return false;
      let sawMemberOp = false;
      while (k >= 1) {
        const cur = tokens[k];
        const prev = tokens[k - 1];
        if (
          !cur.lineBreakBefore
          && !prev.lineBreakBefore
          && (cur.kind === 'ident' || cur.kind === 'keyword')
          && prev.kind === 'op'
          && (prev.text === '.' || prev.text === '?.' || prev.text === '::')
          && prev.end === cur.start
          && (k < 2 || tokens[k - 2].end === prev.start)
        ) {
          sawMemberOp = true;
          k -= 2;
          continue;
        }
        break;
      }
      if (!sawMemberOp || k < 0) return false;
      const root = tokens[k];
      return root.kind === 'variable'
        || root.kind === 'string'
        || (root.kind === 'op' && (root.text === ')' || root.text === ']' || root.text === '}'));
    };
    if (ch === 35 && (pos === afterBlockCommentEnd || isCommentBoundary(pos > contentStart ? src.charCodeAt(pos - 1) : 0) || isMemberComment())) {
      const start = pos;
      pos++;
      while (pos < len && !isNewline(src.charCodeAt(pos))) pos++;
      const text = src.slice(start, pos);
      const isRequires = /^#requires\b/i.test(text);
      comments.push({ kind: isRequires ? 'requires' : 'line', start, end: pos, text });
      continue;
    }

    // Block comment <# ... #>
    if (ch === 60 && pos + 1 < len && src.charCodeAt(pos + 1) === 35) {
      const start = pos;
      pos += 2;
      let closed = false;
      while (pos < len) {
        if (src.charCodeAt(pos) === 35 && pos + 1 < len && src.charCodeAt(pos + 1) === 62) {
          pos += 2;
          closed = true;
          break;
        }
        pos++;
      }
      if (!closed) {
        pushError(start, pos, 'Unterminated block comment.');
      }
      if (closed) afterBlockCommentEnd = pos;
      comments.push({ kind: 'block', start, end: pos, text: src.slice(start, pos) });
      continue;
    }

    if (isSingleQuote(ch)) {
      scanSingleString();
      continue;
    }
    if (isDoubleQuote(ch)) {
      scanDoubleString();
      continue;
    }

    // @ constructs: @' '@, @" "@, @{, @(, @splat
    if (ch === 64) {
      if (pos + 1 < len) {
        const next = src.charCodeAt(pos + 1);
        if ((isSingleQuote(next) || isDoubleQuote(next)) && tryScanHereString()) {
          continue;
        }
        if (next === 123 || next === 40) {
          pushTok('op', pos, pos + 2);
          pos += 2;
          continue;
        }
        if (isIdentStart(next)) {
          scanVariable(true);
          continue;
        }
      }
      pushTok('op', pos, pos + 1);
      pos++;
      continue;
    }

    // $ constructs: $( subexpression or $variable
    if (ch === 36) {
      if (pos + 1 < len && src.charCodeAt(pos + 1) === 40) {
        pushTok('op', pos, pos + 2);
        pos += 2;
        continue;
      }
      scanVariable(false);
      continue;
    }

    // Leading-dot float `.5` when not preceded by ident/digit/var/close-delim char (avoiding `1.2.3` and `@{1=2}.1`)
    if (
      ch === 46
      && pos + 1 < len
      && isDigit(src.charCodeAt(pos + 1))
      && (pos === contentStart || (!isIdentPart(src.charCodeAt(pos - 1)) && src.charCodeAt(pos - 1) !== 46 && src.charCodeAt(pos - 1) !== 41 && src.charCodeAt(pos - 1) !== 93 && src.charCodeAt(pos - 1) !== 125))
    ) {
      scanNumber(true);
      continue;
    }

    // Numbers or stream redirections (2>&1, 2>>, 2>, 3>, 4>, 5>, 6>)
    // At statement/expression start (`;1>>variable:a`), `1` is a numeric literal redirected by `>>`, NOT a stream prefix!
    if (isDigit(ch)) {
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
      const canAttachRedir = !sawLineBreak && prevTok !== undefined && !(
        prevTok.kind === 'op' && (
          prevTok.text === ';' || prevTok.text === '{' || prevTok.text === '(' || prevTok.text === '$('
          || prevTok.text === '@(' || prevTok.text === '@{' || prevTok.text === '|' || prevTok.text === '&&'
          || prevTok.text === '||' || prevTok.text === '=' || prevTok.text === ',' || prevTok.text === ':'
        )
      );
      if (
        canAttachRedir
        && ch >= 49
        && ch <= 54
        && pos + 1 < len
        && src.charCodeAt(pos + 1) === 62
        && isRedirBoundary(pos > contentStart ? src.charCodeAt(pos - 1) : 0)
      ) {
        const start = pos;
        pos += 2;
        if (pos < len && src.charCodeAt(pos) === 62) pos++;
        else if (pos + 1 < len && src.charCodeAt(pos) === 38 && src.charCodeAt(pos + 1) === 49) pos += 2;
        pushTok('op', start, pos);
        continue;
      }
      scanNumber(false);
      continue;
    }

    // Dash: --% (stop-parsing!), --, -=, -Operator, -Parameter, or -
    // PowerShell treats Unicode dashes (0x2013, 0x2014, 0x2015) identically to ASCII '-'.
    if (isDash(ch)) {
      const start = pos;
      if (pos + 2 < len && isDash(src.charCodeAt(pos + 1)) && src.charCodeAt(pos + 2) === 37) {
        const prevCh = pos > contentStart ? src.charCodeAt(pos - 1) : 0;
        const stopParseLeftOk = pos === contentStart || isHSpace(prevCh) || isNewline(prevCh)
          || prevCh === 59 || prevCh === 124 || prevCh === 123 || prevCh === 40;
        const nextCh = pos + 3 < len ? src.charCodeAt(pos + 3) : 0;
        const stopParseRightOk = nextCh === 0 || isHSpace(nextCh) || isNewline(nextCh);
        if (stopParseLeftOk && stopParseRightOk) {
          pos += 3;
          pushTok('op', start, pos, { text: '--%' });
          // Stop-parsing mode: consume rest of line verbatim until newline or unquoted `|`
          while (pos < len && isHSpace(src.charCodeAt(pos))) pos++;
          const rawStart = pos;
          let inDq = false;
          while (pos < len && !isNewline(src.charCodeAt(pos))) {
            const c = src.charCodeAt(pos);
            if (c === 34) inDq = !inDq;
            else if (!inDq && c === 124) break;
            pos++;
          }
          let rawEnd = pos;
          while (rawEnd > rawStart && isHSpace(src.charCodeAt(rawEnd - 1))) rawEnd--;
          if (rawEnd > rawStart) {
            pushTok('ident', rawStart, rawEnd);
          }
          continue;
        }
      }
      if (pos + 1 < len && isDash(src.charCodeAt(pos + 1))) {
        pos += 2;
        pushTok('op', start, pos, { text: '--' });
        continue;
      }
      if (pos + 1 < len && src.charCodeAt(pos + 1) === 61) {
        pos += 2;
        pushTok('op', start, pos, { text: '-=' });
        continue;
      }
      if (pos + 1 < len && isIdentStart(src.charCodeAt(pos + 1))) {
        // Split tightly-spaced expression dash operators before digits or another dash (e.g. `($b)-ge0-and`, `$x -ge-1`)
        let alphaEnd = pos + 1;
        while (alphaEnd < len) {
          const ac = src.charCodeAt(alphaEnd);
          if ((ac >= 65 && ac <= 90) || (ac >= 97 && ac <= 122)) alphaEnd++;
          else break;
        }
        const alphaWord = alphaEnd > pos + 1 ? '-' + src.slice(pos + 1, alphaEnd).toLowerCase() : '';
        const afterAlpha = alphaEnd < len ? src.charCodeAt(alphaEnd) : 0;
        const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
        const exprModePrev = prevTok !== undefined && (
          prevTok.end === start
          || prevTok.kind === 'variable'
          || prevTok.kind === 'number'
          || prevTok.kind === 'string'
          || (prevTok.kind === 'op' && (prevTok.text === ')' || prevTok.text === ']' || prevTok.text === '}'))
        );
        if (
          alphaWord.length >= 3
          && PS_DASH_OPS.has(alphaWord)
          && (
            isDigit(afterAlpha)
            || (isDash(afterAlpha) && alphaEnd + 1 < len && (isDigit(src.charCodeAt(alphaEnd + 1)) || isIdentStart(src.charCodeAt(alphaEnd + 1))))
          )
          && (exprModePrev || alphaWord === '-not' || alphaWord === '-bnot')
        ) {
          pos = alphaEnd;
          pushTok('dashOp', start, pos, ch === 45 ? undefined : { text: '-' + src.slice(start + 1, pos) });
          continue;
        }
        pos++;
        while (pos < len && (isIdentPart(src.charCodeAt(pos)) || src.charCodeAt(pos) === 45)) {
          if (src.charCodeAt(pos) === 45 && !(pos + 1 < len && isIdentPart(src.charCodeAt(pos + 1)))) break;
          pos++;
        }
        const word = '-' + src.slice(start + 1, pos).toLowerCase();
        pushTok(PS_DASH_OPS.has(word) ? 'dashOp' : 'param', start, pos, ch === 45 ? undefined : { text: '-' + src.slice(start + 1, pos) });
        continue;
      }
      pos++;
      pushTok('op', start, pos, ch === 45 ? undefined : { text: '-' });
      continue;
    }

    // Identifiers, keywords, cmdlet Verb-Noun names (do NOT swallow `-` after `.`, `?.`, `::` member ops!)
    if (isIdentStart(ch)) {
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : undefined;
      const afterMemberOp = prevTok?.kind === 'op'
        && (prevTok.text === '?.' || prevTok.text === '::' || (prevTok.text === '.' && (prevTok.end === pos || sawLineBreak)));
      const start = pos;
      pos++;
      while (pos < len) {
        const c = src.charCodeAt(pos);
        if (isIdentPart(c)) {
          pos++;
          continue;
        }
        if (!afterMemberOp && c === 45 && pos + 1 < len && isIdentPart(src.charCodeAt(pos + 1))) {
          pos++;
          continue;
        }
        break;
      }
      const lower = src.slice(start, pos).toLowerCase();
      pushTok(PS_KEYWORDS.has(lower) ? 'keyword' : 'ident', start, pos);
      continue;
    }

    // Multi-char operators & redirections
    const start = pos;
    const ch2 = pos + 1 < len ? src.charCodeAt(pos + 1) : 0;
    const ch3 = pos + 2 < len ? src.charCodeAt(pos + 2) : 0;

    if (ch === 42 && ch2 === 62 && isRedirBoundary(pos > contentStart ? src.charCodeAt(pos - 1) : 0)) {
      pos += 2;
      if (pos < len && src.charCodeAt(pos) === 62) pos++;
      else if (pos + 1 < len && src.charCodeAt(pos) === 38 && src.charCodeAt(pos + 1) === 49) pos += 2;
      pushTok('op', start, pos);
      continue;
    }
    if (ch === 63 && ch2 === 63 && ch3 === 61) {
      pos += 3;
      pushTok('op', start, pos);
      continue;
    }
    if (
      (ch === 38 && ch2 === 38)
      || (ch === 124 && ch2 === 124)
      || (ch === 63 && (ch2 === 63 || ch2 === 46 || ch2 === 91))
      || (ch === 58 && ch2 === 58)
      || (ch === 46 && ch2 === 46)
      || (ch === 43 && (ch2 === 43 || ch2 === 61))
      || ((ch === 42 || ch === 47 || ch === 37) && ch2 === 61)
      || (ch === 62 && ch2 === 62)
    ) {
      pos += 2;
      pushTok('op', start, pos);
      continue;
    }

    pos++;
    pushTok('op', start, pos);
  }

  pushTok('eof', len, len);
  return { tokens, comments, errors };
}
