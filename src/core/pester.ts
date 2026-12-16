/**
 * Static Pester v4/v5 test discovery (including nested InModuleScope/if/foreach blocks),
 * companion test file pairing, NUnit/JUnit XML result parsing, and JaCoCo coverage parsing.
 */
import type { AstNode, CommandExpr, Expr, ScriptBlockNode, ScriptDoc, Span } from './ast';
import { eachChild } from './ast';
import { escapePsSingle } from './runtime';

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
  root: AstNode,
  uri: string,
  initialPrefix: string,
  initialFullPrefix: string,
  initialOut: PesterTestNode[],
  initialSeenIds: Set<string>,
): void {
  interface Frame {
    node: AstNode;
    prefix: string;
    fullPrefix: string;
    out: PesterTestNode[];
    seenIds: Set<string>;
    nextSuffix: Map<string, number>;
  }
  const stack: Frame[] = [{
    node: root,
    prefix: initialPrefix,
    fullPrefix: initialFullPrefix,
    out: initialOut,
    seenIds: initialSeenIds,
    nextSuffix: new Map<string, number>(),
  }];
  const kids: AstNode[] = [];

  while (stack.length > 0) {
    const { node, prefix, fullPrefix, out, seenIds, nextSuffix } = stack.pop()!;
    if (node.kind === 'FunctionDecl' || node.kind === 'ClassDecl' || node.kind === 'EnumDecl') continue;

    if (node.kind === 'CommandExpr') {
      const lower = node.name.toLowerCase();
      if (lower === 'describe' || lower === 'context' || lower === 'it') {
        const label = firstStringArg(node) ?? node.name;
        const baseId = prefix ? `${prefix} :: ${label}` : label;
        let id = baseId;
        if (seenIds.has(id)) {
          let suffix = nextSuffix.get(baseId) ?? 2;
          while (seenIds.has(`${baseId} #${suffix}`)) {
            suffix++;
          }
          id = `${baseId} #${suffix}`;
          nextSuffix.set(baseId, suffix + 1);
        }
        seenIds.add(id);
        const fullName = fullPrefix ? `${fullPrefix}.${label}` : label;
        const body = scriptBlockArg(node);
        const children: PesterTestNode[] = [];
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
        if (body && lower !== 'it') {
          stack.push({ node: body, prefix: id, fullPrefix: fullName, out: children, seenIds: new Set<string>(), nextSuffix: new Map<string, number>() });
        }
        continue;
      }
      // Recurse into invoked scriptblocks (`& { Describe ... }`) and ScriptBlockExpr arguments (InModuleScope, ForEach-Object, etc.)
      for (let i = node.args.length - 1; i >= 0; i--) {
        const arg = node.args[i];
        if (arg.value?.kind === 'ScriptBlockExpr') {
          stack.push({ node: arg.value.body, prefix, fullPrefix, out, seenIds, nextSuffix });
        }
      }
      if (node.nameExpr?.kind === 'ScriptBlockExpr') {
        stack.push({ node: node.nameExpr.body, prefix, fullPrefix, out, seenIds, nextSuffix });
      }
      continue;
    }

    kids.length = 0;
    eachChild(node, (child) => kids.push(child));
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ node: kids[i], prefix, fullPrefix, out, seenIds, nextSuffix });
    }
  }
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
  const escFile = escapePsSingle(subjectBaseName);
  const escStem = escapePsSingle(stem);
  const loadLine = isModule
    ? `    Import-Module (Join-Path $PSScriptRoot '${escFile}') -Force`
    : `    . (Join-Path $PSScriptRoot '${escFile}')`;
  return [
    `BeforeAll {`,
    loadLine,
    `}`,
    ``,
    `Describe '${escStem}' {`,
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

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Linearly scans balanced/self-closing XML elements matching `tagNames` (lowercase) without regex backtracking. */
function scanXmlElements(xml: string, tagNames: readonly string[]): Array<{ attrs: string; body: string }> {
  const out: Array<{ attrs: string; body: string }> = [];
  const lower = xml.toLowerCase();
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = lower.indexOf('<', pos);
    if (lt < 0) break;
    let matchedTag = '';
    for (const name of tagNames) {
      if (lower.startsWith(name, lt + 1)) {
        const after = lower.charCodeAt(lt + 1 + name.length);
        if (after === 32 || after === 9 || after === 10 || after === 13 || after === 62 || after === 47) {
          matchedTag = name;
          break;
        }
      }
    }
    if (!matchedTag) {
      pos = lt + 1;
      continue;
    }
    // Find end of opening tag `>` or `/>` respecting quoted attribute values
    let i = lt + 1 + matchedTag.length;
    let quote = 0;
    let openEnd = -1;
    let selfClosing = false;
    while (i < len) {
      const c = xml.charCodeAt(i);
      if (quote !== 0) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) {
        quote = c;
      } else if (c === 62) { // '>'
        openEnd = i;
        selfClosing = i > lt + 1 && xml.charCodeAt(i - 1) === 47;
        break;
      }
      i++;
    }
    if (openEnd < 0) break;
    const attrsEnd = selfClosing ? openEnd - 1 : openEnd;
    const attrs = xml.slice(lt + 1 + matchedTag.length, attrsEnd);
    if (selfClosing) {
      out.push({ attrs, body: '' });
      pos = openEnd + 1;
      continue;
    }
    const closeTag = `</${matchedTag}>`;
    const closeIdx = lower.indexOf(closeTag, openEnd + 1);
    if (closeIdx < 0) break; // No closing tag remains in the document; stop linearly
    out.push({ attrs, body: xml.slice(openEnd + 1, closeIdx) });
    pos = closeIdx + closeTag.length;
  }
  return out;
}

function extractXmlTagText(body: string, tagName: string): string | undefined {
  const lower = body.toLowerCase();
  const open = `<${tagName}>`;
  const start = lower.indexOf(open);
  if (start < 0) return undefined;
  const contentStart = start + open.length;
  const close = `</${tagName}>`;
  const end = lower.indexOf(close, contentStart);
  if (end < 0) return undefined;
  const raw = body.slice(contentStart, end);
  if (raw.startsWith('<![CDATA[') && raw.endsWith(']]>')) {
    return raw.slice(9, -3);
  }
  return decodeXml(raw);
}

function extractExpectedActual(message: string | undefined): { expected?: string; actual?: string } {
  if (!message) return {};
  // Linear string scan for Pester `Expected 'foo', but got 'bar'.`
  const lower = message.toLowerCase();
  const expIdx = lower.indexOf('expected');
  if (expIdx >= 0) {
    const gotIdx = lower.indexOf(', but got', expIdx + 8);
    if (gotIdx > expIdx + 8) {
      let exp = message.slice(expIdx + 8, gotIdx).trim();
      let got = message.slice(gotIdx + 9);
      const nl = got.search(/\r?\n/);
      if (nl >= 0) got = got.slice(0, nl);
      got = got.trim();
      if (got.endsWith('.')) got = got.slice(0, -1);
      const unquote = (v: string) =>
        v.length >= 2 && ((v[0] === "'" && v[v.length - 1] === "'") || (v[0] === '"' && v[v.length - 1] === '"'))
          ? v.slice(1, -1)
          : v;
      if (exp.length > 0 || got.length > 0) {
        return { expected: unquote(exp), actual: unquote(got) };
      }
    }
  }
  // Line-by-line scan for `Expected: ...\nActual: ...` (strictly O(N), zero backtracking)
  const lines = message.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    const expM = /Expected:[ \t]*([^\r\n]+)/i.exec(lines[i]);
    if (!expM) continue;
    const actM = /^[ \t]*(?:Actual|But was):[ \t]*([^\r\n]+)/i.exec(lines[i + 1]);
    if (actM) {
      return { expected: expM[1].trim(), actual: actM[1].trim() };
    }
  }
  return {};
}

type XmlAttrName = 'description' | 'name' | 'result' | 'success' | 'time' | 'message' | 'nr' | 'ci';

const XML_ATTR_RES: Record<XmlAttrName, RegExp> = {
  description: /\bdescription\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  name: /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  result: /\bresult\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  success: /\bsuccess\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  time: /\btime\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  message: /\bmessage\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  nr: /\bnr\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
  ci: /\bci\s*=\s*(?:"([^"]*)"|'([^']*)')/i,
};

function xmlAttr(attrs: string, name: XmlAttrName): string | undefined {
  const m = XML_ATTR_RES[name].exec(attrs);
  return m ? (m[1] ?? m[2] ?? '') : undefined;
}

function extractStackLocation(body: string): { file?: string; line?: number } {
  const trace = extractXmlTagText(body, 'stack-trace') ?? '';
  if (!trace) return {};
  // Scan line-by-line without overlapping quantifiers
  for (const rawLine of trace.split(/\r?\n/)) {
    const comma = rawLine.indexOf(',');
    if (comma >= 0) {
      const rest = rawLine.slice(comma + 1).trim();
      const lineMatch = /:\s*(?:line\s+)?(\d+)\s*$/i.exec(rest);
      if (lineMatch && lineMatch.index > 0) {
        const file = rest.slice(0, lineMatch.index).trim();
        const ln = Number(lineMatch[1]);
        if (file && Number.isSafeInteger(ln) && ln >= 1) return { file, line: ln };
      }
    }
    const m2 = /\bat\s+line\s+(\d+)\s+in\s+([^\r\n]+)/i.exec(rawLine);
    if (m2) {
      const ln = Number(m2[1]);
      if (Number.isSafeInteger(ln) && ln >= 1) return { file: m2[2].trim(), line: ln };
    }
  }
  return {};
}

/** Parses Pester NUnit XML or JUnit XML test results. */
export function parsePesterXml(xml: string): PesterResultCase[] {
  const out: PesterResultCase[] = [];
  for (const { attrs, body } of scanXmlElements(xml, ['test-case', 'testcase'])) {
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
    const msgText = extractXmlTagText(body, 'message');
    if (msgText !== undefined) {
      message = msgText.trim();
    } else {
      const failEls = scanXmlElements(body, ['failure', 'error']);
      const failMsg = failEls[0] ? xmlAttr(failEls[0].attrs, 'message') : undefined;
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
    for (const { attrs, body } of scanXmlElements(chunk, ['sourcefile'])) {
      const rawName = xmlAttr(attrs, 'name');
      if (!rawName || !body) continue;
      const fileName = decodeXml(rawName).replace(/\\/g, '/');
      const fullKey = pkgPrefix && !fileName.includes('/') && !fileName.includes(':')
        ? `${pkgPrefix}/${fileName}`
        : fileName;
      const lines: CoverageLine[] = [];
      for (const lineEl of scanXmlElements(body, ['line'])) {
        const nr = xmlAttr(lineEl.attrs, 'nr');
        const ci = xmlAttr(lineEl.attrs, 'ci');
        if (nr !== undefined && ci !== undefined) {
          const nrNum = Number(nr);
          const ciNum = Number(ci);
          if (Number.isSafeInteger(nrNum) && nrNum >= 1 && Number.isFinite(ciNum) && ciNum >= 0) {
            lines.push({ line: nrNum - 1, hits: Math.floor(ciNum) });
          }
        }
      }
      if (lines.length > 0) map.set(fullKey, lines);
    }
  };

  const pkgs = scanXmlElements(xml, ['package']);
  if (pkgs.length > 0) {
    for (const { attrs, body } of pkgs) {
      if (!body) continue;
      const pkgName = stripTrailingSlashes(decodeXml(xmlAttr(attrs, 'name') ?? '').replace(/\\/g, '/'));
      parseSourceFiles(body, pkgName);
    }
  } else {
    parseSourceFiles(xml, '');
  }
  return map;
}

export function findExprScriptBlock(expr: Expr): ScriptBlockNode | undefined {
  return expr.kind === 'ScriptBlockExpr' ? expr.body : undefined;
}
