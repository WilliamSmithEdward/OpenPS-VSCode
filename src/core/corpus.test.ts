/**
 * Opt-in real-world open-source PowerShell corpus benchmark harness.
 * Pure static TypeScript analysis: NEVER executes any PowerShell script.
 *
 * Run with:
 *   CORPUS=/path/to/repo CORPUS_REPORT=/path/to/report.json npx vitest run src/core/corpus.test.ts
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { walk } from './ast';
import { checkDoc } from './checks';
import { compileErrors } from './compile';
import { formatPowerShell } from './format';
import { Index } from './index';
import { decodeTextBuffer } from './runtime';
import { openDoc, Service, type OpenDoc } from './service';

const CORPUS_DIR = process.env.CORPUS;
const REPORT_FILE = process.env.CORPUS_REPORT;
const MAX_FILE_SIZE = 2_000_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'out', 'output', 'dist', 'bin', 'obj']);

function lineAndSnippet(text: string, offset: number): { line: number; snippet: string } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  let lineEnd = text.indexOf('\n', lineStart);
  if (lineEnd < 0) lineEnd = text.length;
  return {
    line,
    snippet: text.slice(lineStart, lineEnd).replace(/\r$/, '').trim().slice(0, 140),
  };
}

function collectPsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectPsFiles(join(dir, entry.name), out);
    } else if (entry.isFile() && /\.(?:ps1|psm1|psd1)$/i.test(entry.name)) {
      const full = join(dir, entry.name);
      try {
        if (statSync(full).size <= MAX_FILE_SIZE) out.push(full);
      } catch {
        // Ignore unreadable file
      }
    }
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

describe.skipIf(!CORPUS_DIR)('OpenPS real-world corpus benchmark', () => {
  it('parses, indexes, checks, formats, hovers, and completes corpus files with zero crashes', () => {
    const index = new Index();
    const service = new Service(index);

    // Load bundled stubs
    const stubsDir = join(__dirname, '../../stubs');
    for (const f of readdirSync(stubsDir).filter((n) => n.endsWith('.ps1'))) {
      index.set(openDoc(`file:///stubs/${f}`, readFileSync(join(stubsDir, f), 'utf8'), true).info);
    }

    const files = collectPsFiles(CORPUS_DIR!);
    const docs: OpenDoc[] = [];
    const relPaths: string[] = [];
    const parseTimes: number[] = [];
    const checkTimes: number[] = [];
    const hoverTimes: number[] = [];
    const completeTimes: number[] = [];
    const formatTimes: number[] = [];
    const syntaxErrors: { file: string; count: number; line: number; message: string; snippet: string }[] = [];
    const compileErrFiles: { file: string; count: number; line: number; message: string; snippet: string }[] = [];
    const tooDeepFiles: string[] = [];
    const diagCounts: Record<string, number> = {};
    const diagSamples: Record<string, { file: string; line: number; snippet: string }[]> = {};
    const crashes: { file: string; stage: string; error: string }[] = [];
    let totalBytes = 0;
    let cpuIndexMs = 0;

    const indexStart = performance.now();
    for (const file of files) {
      const rel = relative(CORPUS_DIR!, file).replace(/\\/g, '/');
      try {
        const buf = readFileSync(file);
        const text = decodeTextBuffer(buf);
        totalBytes += buf.byteLength;
        const t0 = performance.now();
        const od = openDoc(`file:///${file.replace(/\\/g, '/')}`, text, false);
        index.set(od.info);
        const dt = performance.now() - t0;
        cpuIndexMs += dt;
        parseTimes.push(dt);
        docs.push(od);
        relPaths.push(rel);
        if (od.doc.tooDeep) {
          tooDeepFiles.push(rel);
        }
        if (od.doc.errors.length > 0) {
          const e0 = od.doc.errors[0];
          const loc = lineAndSnippet(text, e0.start);
          syntaxErrors.push({ file: rel, count: od.doc.errors.length, line: loc.line, message: e0.message, snippet: loc.snippet });
        }
      } catch (err) {
        crashes.push({ file: rel, stage: 'parse/index', error: String(err) });
      }
    }
    const indexMs = performance.now() - indexStart;
    const heapMb = Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 10) / 10;

    for (let i = 0; i < docs.length; i++) {
      const od = docs[i];
      const rel = relPaths[i];
      try {
        const t0 = performance.now();
        const ce = compileErrors(od.doc);
        const probs = checkDoc(od.doc, index);
        checkTimes.push(performance.now() - t0);

        if (ce.length > 0) {
          const loc = lineAndSnippet(od.doc.text, ce[0].start);
          compileErrFiles.push({ file: rel, count: ce.length, line: loc.line, message: ce[0].message, snippet: loc.snippet });
        }
        for (const p of probs) {
          diagCounts[p.code] = (diagCounts[p.code] ?? 0) + 1;
          const list = diagSamples[p.code] ?? (diagSamples[p.code] = []);
          if (list.length < 8) {
            const loc = lineAndSnippet(od.doc.text, p.start);
            list.push({ file: rel, line: loc.line, snippet: loc.snippet });
          }
        }

        if (i % 10 === 0) {
          const offsets: number[] = [];
          walk(od.doc.root, (n) => {
            if (offsets.length >= 20) return false;
            if (n.kind === 'CommandExpr' && n.name) offsets.push(n.nameSpan.start + 1);
            else if (n.kind === 'VarExpr') offsets.push(n.start + 1);
            return;
          });
          for (const off of offsets) {
            const h0 = performance.now();
            service.hover(od, off);
            hoverTimes.push(performance.now() - h0);
            const c0 = performance.now();
            service.complete(od, off);
            completeTimes.push(performance.now() - c0);
          }

          if (od.doc.errors.length === 0 && !od.doc.tooDeep) {
            const f0 = performance.now();
            formatPowerShell(od.doc.text, { braces: 'otbs' });
            formatTimes.push(performance.now() - f0);
          }
        }
      } catch (err) {
        crashes.push({ file: rel, stage: 'check/service/format', error: String(err) });
      }
    }

    parseTimes.sort((a, b) => a - b);
    checkTimes.sort((a, b) => a - b);
    hoverTimes.sort((a, b) => a - b);
    completeTimes.sort((a, b) => a - b);
    formatTimes.sort((a, b) => a - b);

    const sizeMb = totalBytes / (1024 * 1024);
    const throughputMbPerSec = indexMs > 0 ? Math.round((sizeMb / (indexMs / 1000)) * 10) / 10 : 0;
    const cpuThroughputMbPerSec = cpuIndexMs > 0 ? Math.round((sizeMb / (cpuIndexMs / 1000)) * 10) / 10 : 0;

    const report = {
      corpus: CORPUS_DIR,
      files: files.length,
      sizeMb: Math.round(sizeMb * 100) / 100,
      symbols: index.symbolCount,
      indexMs: Math.round(indexMs * 10) / 10,
      cpuIndexMs: Math.round(cpuIndexMs * 10) / 10,
      throughputMbPerSec,
      cpuThroughputMbPerSec,
      heapMb,
      parseP99Ms: Math.round(percentile(parseTimes, 0.99) * 1000) / 1000,
      parseMaxMs: Math.round(percentile(parseTimes, 1) * 1000) / 1000,
      checkP99Ms: Math.round(percentile(checkTimes, 0.99) * 1000) / 1000,
      checkMaxMs: Math.round(percentile(checkTimes, 1) * 1000) / 1000,
      hoverP99Ms: Math.round(percentile(hoverTimes, 0.99) * 1000) / 1000,
      hoverMaxMs: Math.round(percentile(hoverTimes, 1) * 1000) / 1000,
      completeP99Ms: Math.round(percentile(completeTimes, 0.99) * 1000) / 1000,
      completeMaxMs: Math.round(percentile(completeTimes, 1) * 1000) / 1000,
      formatP99Ms: Math.round(percentile(formatTimes, 0.99) * 1000) / 1000,
      tooDeepFiles: tooDeepFiles.length,
      syntaxErrorFiles: syntaxErrors.length,
      compileErrorFiles: compileErrFiles.length,
      diagCounts,
      diagSamples,
      syntaxErrorSamples: syntaxErrors.slice(0, 150),
      compileErrorSamples: compileErrFiles.slice(0, 40),
      crashes,
    };

    if (REPORT_FILE) {
      writeFileSync(REPORT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    expect(crashes).toEqual([]);
  }, 180_000);
});
