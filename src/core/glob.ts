/**
 * Lightweight case-insensitive glob-to-RegExp converter supporting **, *, ?, and {a,b}.
 * Safely escapes regex metacharacters inside brace alternations.
 */

function escapeRegexChar(ch: string): string {
  return /[\\^$.|+()[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

function translateGlobFragment(fragment: string): string {
  let re = '';
  let i = 0;
  while (i < fragment.length) {
    const ch = fragment[i];
    if (ch === '*') {
      if (fragment[i + 1] === '*') {
        if (fragment[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if (ch === '{') {
      // Find matching closing `}` accounting for nested `{a/{b,c},d}`
      let depth = 1;
      let close = -1;
      const alts: string[] = [];
      let altStart = i + 1;
      for (let j = i + 1; j < fragment.length; j++) {
        const c = fragment[j];
        if (c === '{') depth++;
        else if (c === '}') {
          depth--;
          if (depth === 0) {
            alts.push(fragment.slice(altStart, j));
            close = j;
            break;
          }
        } else if (c === ',' && depth === 1) {
          alts.push(fragment.slice(altStart, j));
          altStart = j + 1;
        }
      }
      if (close > i + 1) {
        re += `(?:${alts.map((alt) => translateGlobFragment(alt)).join('|')})`;
        i = close + 1;
      } else {
        re += '\\{';
        i++;
      }
    } else {
      re += escapeRegexChar(ch);
      i++;
    }
  }
  return re;
}

export function globToRegExp(glob: string): RegExp {
  // Collapse redundant `*` and `**/` sequences to avoid regex backtracking blowups
  const normalized = glob
    .replace(/\\/g, '/')
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\*\*\/){2,}/g, '**/')
    .replace(/(?:\*\*\/)+\*\*$/g, '**');
  return new RegExp(`^${translateGlobFragment(normalized)}$`, 'i');
}

export function compileGlobs(patterns: readonly string[]): RegExp[] {
  return patterns.filter((p) => p.trim().length > 0).map(globToRegExp);
}

export function matchesAny(filePath: string, patterns: readonly RegExp[]): boolean {
  const norm = filePath.replace(/\\/g, '/');
  return patterns.some((r) => r.test(norm));
}
