/**
 * Linear-time glob matcher and safe glob-to-RegExp converter supporting
 * `**`, `*`, `?`, and nested `{a,b}` brace alternations.
 * Uses a Thompson NFA simulation inside `.test()` so adversarial wildcard
 * patterns can never trigger exponential regex backtracking (ReDoS), and a
 * single-pass brace table + depth cap to prevent O(N^2) scans and stack overflows.
 */

const MAX_BRACE_DEPTH = 16;
const MAX_NFA_STATES = 4096;

interface BraceMap {
  closeOf: Map<number, number>;
  commasOf: Map<number, number[]>;
}

function buildBraceMap(src: string): BraceMap {
  const closeOf = new Map<number, number>();
  const commasOf = new Map<number, number[]>();
  const stack: Array<{ open: number; commas: number[] }> = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src.charCodeAt(i);
    if (ch === 123) { // '{'
      stack.push({ open: i, commas: [] });
    } else if (ch === 44 && stack.length > 0) { // ','
      stack[stack.length - 1].commas.push(i);
    } else if (ch === 125 && stack.length > 0) { // '}'
      const top = stack.pop()!;
      if (i > top.open + 1) {
        closeOf.set(top.open, i);
        commasOf.set(top.open, top.commas);
      }
    }
  }
  return { closeOf, commasOf };
}

type NfaState =
  | { op: 'char'; ch: number; next: number }
  | { op: 'any'; next: number }       // `?` (any char except `/`)
  | { op: 'star'; next: number }      // `*` (0+ chars except `/`)
  | { op: 'globstar'; next: number }  // `**` (0+ chars including `/`)
  | { op: 'split'; targets: number[] }
  | { op: 'jump'; target: number }
  | { op: 'accept' };

function compileNfa(pattern: string): NfaState[] | undefined {
  const lower = pattern.toLowerCase();
  const braces = buildBraceMap(lower);
  const states: NfaState[] = [];
  let overflow = false;

  const pushState = (st: NfaState): number => {
    if (states.length >= MAX_NFA_STATES) {
      overflow = true;
      return states.length - 1;
    }
    const idx = states.length;
    states.push(st);
    return idx;
  };

  const emitRange = (start: number, end: number, depth: number): void => {
    let i = start;
    while (i < end && !overflow) {
      const ch = lower.charCodeAt(i);
      if (ch === 42) { // '*'
        if (i + 1 < end && lower.charCodeAt(i + 1) === 42) {
          if (i + 2 < end && lower.charCodeAt(i + 2) === 47) {
            // `**/` matches zero or more path segments (`(?:.*/)?`)
            const splitIdx = pushState({ op: 'split', targets: [] });
            const loopIdx = pushState({ op: 'globstar', next: 0 });
            const slashIdx = pushState({ op: 'char', ch: 47, next: 0 });
            if (overflow) return;
            const afterIdx = states.length;
            (states[loopIdx] as { op: 'globstar'; next: number }).next = slashIdx;
            (states[slashIdx] as { op: 'char'; ch: number; next: number }).next = afterIdx;
            (states[splitIdx] as { op: 'split'; targets: number[] }).targets = [loopIdx, afterIdx];
            i += 3;
          } else {
            const idx = pushState({ op: 'globstar', next: 0 });
            if (overflow) return;
            (states[idx] as { op: 'globstar'; next: number }).next = states.length;
            i += 2;
          }
        } else {
          const idx = pushState({ op: 'star', next: 0 });
          if (overflow) return;
          (states[idx] as { op: 'star'; next: number }).next = states.length;
          i++;
        }
      } else if (ch === 63) { // '?'
        const idx = pushState({ op: 'any', next: 0 });
        if (overflow) return;
        (states[idx] as { op: 'any'; next: number }).next = states.length;
        i++;
      } else if (ch === 123 && depth < MAX_BRACE_DEPTH && braces.closeOf.has(i)) {
        const close = braces.closeOf.get(i)!;
        const commas = braces.commasOf.get(i) ?? [];
        const splitIdx = pushState({ op: 'split', targets: [] });
        if (overflow) return;
        const branchStarts: number[] = [];
        const branchJumps: number[] = [];
        let segStart = i + 1;
        for (let c = 0; c <= commas.length; c++) {
          const segEnd = c < commas.length ? commas[c] : close;
          branchStarts.push(states.length);
          emitRange(segStart, segEnd, depth + 1);
          if (overflow) return;
          branchJumps.push(pushState({ op: 'jump', target: 0 }));
          if (overflow) return;
          segStart = segEnd + 1;
        }
        const joinIdx = states.length;
        (states[splitIdx] as { op: 'split'; targets: number[] }).targets = branchStarts;
        for (const jIdx of branchJumps) {
          (states[jIdx] as { op: 'jump'; target: number }).target = joinIdx;
        }
        i = close + 1;
      } else {
        const idx = pushState({ op: 'char', ch, next: 0 });
        if (overflow) return;
        (states[idx] as { op: 'char'; ch: number; next: number }).next = states.length;
        i++;
      }
    }
  };

  emitRange(0, lower.length, 0);
  if (overflow) return undefined;
  pushState({ op: 'accept' });
  return overflow ? undefined : states;
}

function runNfa(states: readonly NfaState[], input: string): boolean {
  const n = states.length;
  if (n === 0) return false;
  const lower = input.toLowerCase();
  const seen = new Int32Array(n);
  let cur: number[] = [];
  let next: number[] = [];
  const stack: number[] = [];
  let gen = 1;

  const addClosure = (targetList: number[], startState: number) => {
    stack.length = 0;
    stack.push(startState);
    while (stack.length > 0) {
      const s = stack.pop()!;
      if (s < 0 || s >= n || seen[s] === gen) continue;
      seen[s] = gen;
      const st = states[s];
      if (st.op === 'split') {
        for (let i = st.targets.length - 1; i >= 0; i--) stack.push(st.targets[i]);
      } else if (st.op === 'jump') {
        stack.push(st.target);
      } else if (st.op === 'star' || st.op === 'globstar') {
        targetList.push(s);
        stack.push(st.next);
      } else {
        targetList.push(s);
      }
    }
  };

  addClosure(cur, 0);

  for (let i = 0; i < lower.length; i++) {
    if (cur.length === 0) return false;
    const ch = lower.charCodeAt(i);
    gen++;
    next.length = 0;
    for (let k = 0; k < cur.length; k++) {
      const s = cur[k];
      const st = states[s];
      if (st.op === 'char') {
        if (st.ch === ch) addClosure(next, st.next);
      } else if (st.op === 'any') {
        if (ch !== 47) addClosure(next, st.next);
      } else if (st.op === 'star') {
        if (ch !== 47) addClosure(next, s);
      } else if (st.op === 'globstar') {
        addClosure(next, s);
      }
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }

  for (let k = 0; k < cur.length; k++) {
    if (states[cur[k]].op === 'accept') return true;
  }
  return false;
}

class SafeGlobRegExp extends RegExp {
  private readonly nfa: readonly NfaState[] | undefined;

  constructor(nfa: readonly NfaState[] | undefined) {
    super('^$', 'i');
    this.nfa = nfa;
  }

  override test(input: string): boolean {
    if (this.nfa) return runNfa(this.nfa, input);
    return false;
  }

  override exec(input: string): RegExpExecArray | null {
    if (!this.test(input)) return null;
    const arr = [input] as RegExpExecArray;
    arr.index = 0;
    arr.input = input;
    return arr;
  }
}

export function globToRegExp(glob: string): RegExp {
  const normalized = glob
    .replace(/\\/g, '/')
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\*\*\/){2,}/g, '**/')
    .replace(/(?:\*\*\/)+\*\*$/g, '**');
  return new SafeGlobRegExp(compileNfa(normalized));
}

export function compileGlobs(patterns: readonly string[]): RegExp[] {
  return patterns.filter((p) => p.trim().length > 0).map(globToRegExp);
}

export function matchesAny(filePath: string, patterns: readonly RegExp[]): boolean {
  const norm = filePath.replace(/\\/g, '/');
  return patterns.some((r) => r.test(norm));
}
