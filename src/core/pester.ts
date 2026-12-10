/**
 * Static Pester v4/v5 test discovery (including nested InModuleScope/if/foreach blocks),
 * companion test file pairing, NUnit/JUnit XML result parsing, and JaCoCo coverage parsing.
 */
import type { AstNode, CommandExpr, Expr, ScriptBlockNode, ScriptDoc, Span } from './ast';
import { eachChild } from './ast';

export interface PesterTestNode {
  kind: 'describe' | 'context' | 'it';
  name: string;
  id: string;
  fullName: string;
  span: Span;
  uri: string;
  isParameterized: boolean;
  children: PesterTestNode[];
}

export interface PesterResultCase {
  name: string;
  fullName?: string;
  passed: boolean;
  skipped: boolean;
  durationMs: number;
  message?: string;
  expected?: string;
  actual?: string;
  file?: string;
  line?: number;
}

export interface CoverageLine {
  line: number;
  hits: number;
}

function firstStringArg(cmd: CommandExpr): string | undefined {
  for (const arg of cmd.args) {
    const pn = arg.paramName?.toLowerCase();
    // Accept positional, `-Name`, or a switch flag (`-Skip`, `-Pending`, `-Focus`) that absorbed the positional name
    if (pn && pn !== 'name' && pn !== 'skip' && pn !== 'pending' && pn !== 'focus') continue;
    if (arg.value?.kind === 'LiteralExpr' && arg.value.litKind === 'string' && typeof arg.value.value === 'string') {
      return arg.value.value;
    }
  }
  return undefined;
}

function scriptBlockArg(cmd: CommandExpr): ScriptBlockNode | undefined {
  for (const arg of cmd.args) {
    if (arg.value?.kind === 'ScriptBlockExpr') return arg.value.body;
  }
  return undefined;
}

function hasParameterizedFlag(cmd: CommandExpr): boolean {
  return cmd.args.some((a) => {
    const p = a.paramName?.toLowerCase();
    return p === 'foreach' || p === 'testcases';
  });
}

function scanNode(
  node: AstNode,
  uri: string,
  prefix: string,
  fullPrefix: string,
  out: PesterTestNode[],
  seenIds: Set<string>,
): void {
  if (node.kind === 'FunctionDecl' || node.kind === 'ClassDecl' || node.kind === 'EnumDecl') return;

  if (node.kind === 'CommandExpr') {
    const lower = node.name.toLowerCase();
    if (lower === 'describe' || lower === 'context' || lower === 'it') {
      const label = firstStringArg(node) ?? node.name;
      const baseId = prefix ? `${prefix} :: ${label}` : label;
      let id = baseId;
      let suffix = 2;
      while (seenIds.has(id)) {
        id = `${baseId} #${suffix++}`;
      }
      seenIds.add(id);
      const fullName = fullPrefix ? `${fullPrefix}.${label}` : label;
      const body = scriptBlockArg(node);
      const children: PesterTestNode[] = [];
      if (body && lower !== 'it') {
        scanNode(body, uri, id, fullName, children, new Set<string>());
      }
      out.push({
        kind: lower,
        name: label,
        id,
        fullName,
        span: { start: node.start, end: node.end },
        uri,
        isParameterized: hasParameterizedFlag(node),
        children,
      });
      return;
    }
    // Recurse into invoked scriptblocks (`& { Describe ... }`) and ScriptBlockExpr arguments (InModuleScope, ForEach-Object, etc.)
    if (node.nameExpr?.kind === 'ScriptBlockExpr') {
      scanNode(node.nameExpr.body, uri, prefix, fullPrefix, out, seenIds);
    }
    for (const arg of node.args) {
      if (arg.value?.kind === 'ScriptBlockExpr') {
        scanNode(arg.value.body, uri, prefix, fullPrefix, out, seenIds);
      }
    }
    return;
  }

  eachChild(node, (child) => scanNode(child, uri, prefix, fullPrefix, out, seenIds));
}

export function discoverPesterTests(doc: ScriptDoc): PesterTestNode[] {
  const out: PesterTestNode[] = [];
  scanNode(doc.root, doc.uri, '', '', out, new Set<string>());
  return out;
}

export function countPesterTests(nodes: readonly PesterTestNode[]): number {
  let count = 0;
  for (const n of nodes) {
    if (n.kind === 'it') count++;
    count += countPesterTests(n.children);
  }
  return count;
}

export function isPesterTestFile(filePath: string): boolean {
  return /\.tests\.ps1$/i.test(filePath);
}

/** Pairs `Foo.ps1` <-> `Foo.Tests.ps1` (and `.psm1`/`.psd1` <-> `.Tests.ps1`). */
export function counterpartTestBaseName(fileName: string): { isTest: boolean; candidates: string[] } {
  if (/\.tests\.ps1$/i.test(fileName)) {
    const stem = fileName.replace(/\.tests\.ps1$/i, '');
    return { isTest: true, candidates: [`${stem}.ps1`, `${stem}.psm1`, `${stem}.psd1`] };
  }
  const stem = fileName.replace(/\.ps[dm]?1$/i, '');
  return { isTest: false, candidates: [`${stem}.Tests.ps1`] };
}

export function starterPesterSource(subjectBaseName: string): string {
  const stem = subjectBaseName.replace(/\.ps[dm]?1$/i, '');
  const isModule = /\.ps[dm]1$/i.test(subjectBaseName);
  const loadLine = isModule
    ? `    Import-Module "$PSScriptRoot/${subjectBaseName}" -Force`
    : `    . "$PSScriptRoot/${subjectBaseName}"`;
  return [
    `BeforeAll {`,
    loadLine,
    `}`,
    ``,
    `Describe '${stem}' {`,
    `    It 'runs without error' {`,
    `        $true | Should -Be $true`,
    `    }`,
    `}`,
    ``,
  ].join('\n');
}

function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : _;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractExpectedActual(message: string | undefined): { expected?: string; actual?: string } {
  if (!message) return {};
  // Matches Pester `Expected 'foo', but got 'bar'.` or `Expected strings to be the same, ... Expected: 'foo' Actual: 'bar'`
  const m1 = /Expected\s+(['"]?)([\s\S]*?)\1,\s*but\s+got\s+(['"]?)([\s\S]*?)\3\.?(?:\r?\n|$)/i.exec(message);
  if (m1) return { expected: m1[2], actual: m1[4] };
  const m2 = /Expected:\s*([^\r\n]+)\r?\n\s*(?:Actual|But was):\s*([^\r\n]+)/i.exec(message);
  if (m2) return { expected: m2[1].trim(), actual: m2[2].trim() };
  return {};
}

function xmlAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? '') : undefined;
}

function extractStackLocation(body: string): { file?: string; line?: number } {
  const stMatch = /<stack-trace>(?:(<!\[CDATA\[)([\s\S]*?)\]\]>|([\s\S]*?))<\/stack-trace>/i.exec(body);
  const trace = stMatch ? (stMatch[1] ? stMatch[2] : decodeXml(stMatch[3] ?? '')) : '';
  if (!trace) return {};
  // Pester v5: `at ..., C:\path\Foo.Tests.ps1: line 42`, `at ..., C:/path/Foo.Tests.ps1:42`, or `at line 42 in ...`
  const m1 = /,\s*([^\r\n:]+(?::[\\/][^\r\n:]+)?):\s*(?:line\s+)?(\d+)/i.exec(trace);
  if (m1) return { file: m1[1].trim(), line: Math.max(1, Number(m1[2])) };
  const m2 = /\bat\s+line\s+(\d+)\s+in\s+([^\r\n]+)/i.exec(trace);
  if (m2) return { file: m2[2].trim(), line: Math.max(1, Number(m2[1])) };
  return {};
}

/** Parses Pester NUnit XML or JUnit XML test results. */
export function parsePesterXml(xml: string): PesterResultCase[] {
  const out: PesterResultCase[] = [];
  const re = /<test-?case\b((?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)(?:\/>|>([\s\S]*?)<\/test-?case>)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    const body = m[2] ?? '';
    const descAttr = xmlAttr(attrs, 'description');
    const nameAttr = xmlAttr(attrs, 'name');
    const name = decodeXml(descAttr ?? nameAttr ?? 'Unnamed test');
    const fullName = nameAttr !== undefined ? decodeXml(nameAttr) : undefined;
    const resultVal = (xmlAttr(attrs, 'result') ?? '').toLowerCase();
    const successVal = (xmlAttr(attrs, 'success') ?? '').toLowerCase();
    const timeAttr = xmlAttr(attrs, 'time');
    const durationMs = timeAttr !== undefined ? Math.round(Number(timeAttr) * 1000) : 0;

    const isSkipped = /<skipped\b/i.test(body)
      || resultVal === 'skipped'
      || resultVal === 'ignored'
      || resultVal === 'inconclusive'
      || resultVal === 'notrunnable';
    const hasFailure = /<failure\b/i.test(body)
      || /<error\b/i.test(body)
      || resultVal === 'failure'
      || resultVal === 'failed'
      || resultVal === 'error'
      || resultVal === 'invalid'
      || (!isSkipped && successVal === 'false');

    let message: string | undefined;
    const msgEl = /<message>(?:(<!\[CDATA\[)([\s\S]*?)\]\]>|([\s\S]*?))<\/message>/i.exec(body);
    if (msgEl) {
      // Do NOT decode XML entities inside CDATA payloads
      message = msgEl[1] ? msgEl[2].trim() : decodeXml((msgEl[3] ?? '').trim());
    } else {
      const failAttrMatch = /<(?:failure|error)\b((?:[^>"']|"[^"]*"|'[^']*')*)/i.exec(body);
      const failMsg = failAttrMatch ? xmlAttr(failAttrMatch[1], 'message') : undefined;
      if (failMsg !== undefined) message = decodeXml(failMsg.trim());
    }
    const { expected, actual } = hasFailure ? extractExpectedActual(message) : {};
    const { file, line } = hasFailure ? extractStackLocation(body) : {};

    out.push({
      name,
      fullName,
      passed: !hasFailure && !isSkipped,
      skipped: isSkipped,
      durationMs: Number.isFinite(durationMs) ? durationMs : 0,
      message,
      expected,
      actual,
      file,
      line,
    });
  }
  return out;
}

/** Parses JaCoCo XML coverage emitted by Pester (`-CodeCoverageOutputFileFormat JaCoCo`). */
export function parseJaCoCoXml(xml: string): Map<string, CoverageLine[]> {
  const map = new Map<string, CoverageLine[]>();
  const parseSourceFiles = (chunk: string, pkgPrefix: string) => {
    const sfRe = /<sourcefile\b((?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)(?:\/>|>([\s\S]*?)<\/sourcefile>)/gi;
    let m: RegExpExecArray | null;
    while ((m = sfRe.exec(chunk)) !== null) {
      const rawName = xmlAttr(m[1], 'name');
      const body = m[2];
      if (!rawName || !body) continue;
      const fileName = decodeXml(rawName).replace(/\\/g, '/');
      const fullKey = pkgPrefix && !fileName.includes('/') && !fileName.includes(':')
        ? `${pkgPrefix}/${fileName}`
        : fileName;
      const lines: CoverageLine[] = [];
      const lineRe = /<line\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/gi;
      let lm: RegExpExecArray | null;
      while ((lm = lineRe.exec(body)) !== null) {
        const nr = xmlAttr(lm[1], 'nr');
        const ci = xmlAttr(lm[1], 'ci');
        if (nr !== undefined && ci !== undefined) {
          lines.push({ line: Number(nr) - 1, hits: Number(ci) });
        }
      }
      if (lines.length > 0) map.set(fullKey, lines);
    }
  };

  const pkgRe = /<package\b((?:[^>"'/]|\/(?!>)|"[^"]*"|'[^']*')*)(?:\/>|>([\s\S]*?)<\/package>)/gi;
  let matchedPkg = false;
  let pm: RegExpExecArray | null;
  while ((pm = pkgRe.exec(xml)) !== null) {
    matchedPkg = true;
    if (!pm[2]) continue;
    const pkgName = decodeXml(xmlAttr(pm[1], 'name') ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    parseSourceFiles(pm[2], pkgName);
  }
  if (!matchedPkg) {
    parseSourceFiles(xml, '');
  }
  return map;
}

export function findExprScriptBlock(expr: Expr): ScriptBlockNode | undefined {
  return expr.kind === 'ScriptBlockExpr' ? expr.body : undefined;
}
