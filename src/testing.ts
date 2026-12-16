/**
 * VS Code Testing API controller for Pester v4/v5.
 * Statically discovers Describe/Context/It blocks from the AST without executing PowerShell;
 * executes Pester only on explicit user run requests in trusted workspaces.
 * Supports targeted block runs (`$cfg.Filter.FullName`), inline CodeLens `Run | Debug`,
 * Pester v4 fallback, strict verbosity allowlist, and per-line JaCoCo coverage gutters.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as vscode from 'vscode';
import {
  discoverPesterTests,
  isPesterTestFile,
  parseJaCoCoXml,
  parsePesterXml,
  type CoverageLine,
  type PesterTestNode,
} from './core/pester';
import { escapePsSingle, stripClixml } from './core/runtime';
import {
  activeFolder,
  attachExitGrace,
  killProcessTree,
  readBoundedFileText,
  readStringSetting,
  removeTempDirAsync,
  removeTempDirSync,
  resolvePowerShellExecutable,
} from './launchpad';
import type { Workspace } from './workspace';

const VALID_VERBOSITY = new Set(['None', 'Normal', 'Detailed', 'Diagnostic']);
const MAX_PESTER_XML_BYTES = 32 * 1024 * 1024;
const MAX_TEST_OUTPUT_CHARS = 2 * 1024 * 1024;

/** Linear-time matcher for Pester `-ForEach` / `-TestCases` templates like `"adds <A> and <B>"` (zero backtracking). */
function buildTemplateMatcher(template: string): ((candidate: string) => boolean) | undefined {
  const parts: string[] = [];
  let i = 0;
  let segStart = 0;
  let foundPlaceholder = false;
  while (i < template.length) {
    if (template.charCodeAt(i) === 60) {
      const close = template.indexOf('>', i + 1);
      const nextOpen = template.indexOf('<', i + 1);
      if (close > i + 1 && (nextOpen === -1 || nextOpen > close)) {
        parts.push(template.slice(segStart, i).toLowerCase());
        foundPlaceholder = true;
        i = close + 1;
        segStart = i;
        continue;
      }
    }
    i++;
  }
  if (!foundPlaceholder) return undefined;
  parts.push(template.slice(segStart).toLowerCase());

  const first = parts[0];
  const last = parts[parts.length - 1];
  return (raw: string): boolean => {
    const s = raw.toLowerCase();
    if (first && !s.startsWith(first)) return false;
    if (last && !s.endsWith(last)) return false;
    const endLimit = s.length - last.length;
    let pos = first.length;
    if (endLimit < pos + 1) return false;
    for (let k = 1; k < parts.length - 1; k++) {
      const seg = parts[k];
      if (!seg) {
        pos += 1;
        if (pos > endLimit) return false;
        continue;
      }
      const idx = s.indexOf(seg, pos + 1);
      if (idx === -1 || idx + seg.length > endLimit) return false;
      pos = idx + seg.length;
    }
    return endLimit - pos >= 1;
  };
}

export interface TestingController {
  disposables: vscode.Disposable[];
  ready: Promise<void>;
  testCount(): number;
}

function psQuote(s: string): string {
  return `'${escapePsSingle(s)}'`;
}

export function registerTesting(workspace: Workspace): TestingController {
  const ctrl = vscode.tests.createTestController('openps.tests', vscode.l10n.t('OpenPS Pester Tests'));
  const nodeFullNames = new Map<string, string>();
  const nodeLines = new Map<string, { file: string; line: number }>();
  const itemIdsByFile = new Map<string, string[]>();
  const detailedCoverage = new WeakMap<vscode.FileCoverage, vscode.StatementCoverage[]>();
  const activeProcs = new Set<ChildProcess>();
  const activeTempDirs = new Set<string>();
  const debugSubs = new Set<vscode.Disposable>();
  let totalTests = 0;
  let syncTimer: NodeJS.Timeout | undefined;
  const pendingUris = new Set<string>();
  let fullResyncNeeded = true;
  let activePopulate: Promise<void> | undefined;
  let populateAgain = false;
  let disposed = false;

  const pruneFileMeta = (uriStr: string) => {
    const ids = itemIdsByFile.get(uriStr);
    if (!ids) return;
    for (const key of ids) {
      nodeFullNames.delete(key);
      nodeLines.delete(key);
    }
    itemIdsByFile.delete(uriStr);
  };

  const updateTestFile = async (uriStr: string): Promise<void> => {
    if (disposed) return;
    const uri = vscode.Uri.parse(uriStr);
    if (uri.scheme !== 'file' || !isPesterTestFile(uri.fsPath) || !workspace.index.files.has(uriStr)) {
      pruneFileMeta(uriStr);
      ctrl.items.delete(uriStr);
      return;
    }
    const open = await workspace.getDocByUri(uriStr);
    if (disposed) return;
    if (!open) {
      pruneFileMeta(uriStr);
      ctrl.items.delete(uriStr);
      return;
    }
    const nodes = discoverPesterTests(open.doc);
    if (nodes.length === 0) {
      pruneFileMeta(uriStr);
      ctrl.items.delete(uriStr);
      return;
    }

    // Swap file metadata atomically after async read so concurrent runs never observe empty nodeLines/nodeFullNames
    pruneFileMeta(uriStr);
    const fileItem = ctrl.createTestItem(uriStr, basename(uri.fsPath), uri);
    const fileItemIds: string[] = [];
    const addNodes = (parent: vscode.TestItem, list: PesterTestNode[]) => {
      for (const n of list) {
        const itemId = `${uriStr}::${n.id}`;
        const item = ctrl.createTestItem(itemId, n.name, uri);
        const range = workspace.rangeOf(open, n.span);
        item.range = range;
        fileItemIds.push(itemId);
        nodeFullNames.set(itemId, n.fullName);
        nodeLines.set(itemId, { file: uri.fsPath, line: range.start.line + 1 });
        addNodes(item, n.children);
        parent.children.add(item);
      }
    };
    addNodes(fileItem, nodes);
    itemIdsByFile.set(uriStr, fileItemIds);
    ctrl.items.add(fileItem);
  };

  const recount = () => {
    let count = 0;
    const countLeaves = (item: vscode.TestItem) => {
      if (item.children.size === 0) count++;
      else item.children.forEach((c) => countLeaves(c));
    };
    ctrl.items.forEach((fileItem) => {
      fileItem.children.forEach((c) => countLeaves(c));
    });
    totalTests = count;
  };

  const runPopulateOnce = async () => {
    if (disposed) return;
    workspace.flush();
    if (fullResyncNeeded) {
      fullResyncNeeded = false;
      pendingUris.clear();
      const nextFileIds = new Set<string>();
      for (const [uriStr, info] of workspace.index.files) {
        if (disposed) return;
        if (info.isStub) continue;
        const uri = vscode.Uri.parse(uriStr);
        if (uri.scheme !== 'file' || !isPesterTestFile(uri.fsPath)) continue;
        nextFileIds.add(uriStr);
        await updateTestFile(uriStr);
      }
      if (disposed) return;
      const existing: string[] = [];
      ctrl.items.forEach((it) => existing.push(it.id));
      for (const id of existing) {
        if (!nextFileIds.has(id)) {
          pruneFileMeta(id);
          ctrl.items.delete(id);
        }
      }
    } else if (pendingUris.size > 0) {
      const batch = [...pendingUris];
      pendingUris.clear();
      for (const uriStr of batch) {
        if (disposed) return;
        await updateTestFile(uriStr);
      }
    }
    if (!disposed) recount();
  };

  const populate = async (): Promise<void> => {
    if (disposed) return;
    if (activePopulate) {
      populateAgain = true;
      return activePopulate;
    }
    activePopulate = (async () => {
      do {
        populateAgain = false;
        try {
          await runPopulateOnce();
        } catch {
          // Ignore transient workspace shutdown errors during test discovery
        }
      } while (populateAgain && !disposed);
    })();
    try {
      await activePopulate;
    } finally {
      activePopulate = undefined;
    }
  };

  ctrl.refreshHandler = async () => {
    if (disposed) return;
    fullResyncNeeded = true;
    await populate();
  };

  const scheduleSync = (uriStr?: string) => {
    if (disposed) return;
    if (uriStr) {
      const u = vscode.Uri.parse(uriStr);
      if (u.scheme !== 'file' || !isPesterTestFile(u.fsPath)) return;
      pendingUris.add(uriStr);
    } else {
      fullResyncNeeded = true;
    }
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = undefined;
      if (!disposed) void populate();
    }, 250);
  };

  const ready = workspace.ready.then(() => populate()).catch(() => undefined);

  const findTestItemById = (id: string): vscode.TestItem | undefined => {
    let hit: vscode.TestItem | undefined;
    const search = (col: vscode.TestItemCollection) => {
      col.forEach((it) => {
        if (hit) return;
        if (it.id === id) { hit = it; return; }
        search(it.children);
      });
    };
    search(ctrl.items);
    return hit;
  };

  const buildPesterScript = (
    targetFiles: string[],
    filterLines: string[],
    filterFullNames: string[],
    xmlOut: string,
    covOut: string | undefined,
    verbosity: string,
    customCommand: string,
  ): string => {
    const paths = targetFiles.length > 0 ? targetFiles.map(psQuote).join(', ') : "'.'";
    // Prefer exact `$cfg.Filter.Line` (works for names with wildcards, brackets, or -ForEach templates!)
    const filterStmt = filterLines.length > 0
      ? `$cfg.Filter.Line = @(${filterLines.map(psQuote).join(', ')})`
      : filterFullNames.length > 0
        ? `$cfg.Filter.FullName = @(${filterFullNames.map((n) => psQuote(`*${n}*`)).join(', ')})`
        : '';
    // Strictly quote custom Pester command with call operator `&` to prevent command injection
    const invokeV5 = customCommand
      ? `& ${psQuote(customCommand)} -Configuration $cfg`
      : `Invoke-Pester -Configuration $cfg`;
    const v4TestName = filterFullNames.length > 0
      ? ` -TestName @(${filterFullNames.map((n) => psQuote(`*${n}*`)).join(', ')})`
      : '';
    const invokeV4 = customCommand
      ? `& ${psQuote(customCommand)} -Script @(${paths})${v4TestName} -OutputFormat NUnitXml -OutputFile ${psQuote(xmlOut)}`
      : `Invoke-Pester -Script @(${paths})${v4TestName} -OutputFormat NUnitXml -OutputFile ${psQuote(xmlOut)}`;

    const v5Lines = [
      `$cfg = New-PesterConfiguration`,
      `$cfg.Run.Path = @(${paths})`,
      `$cfg.Output.Verbosity = ${psQuote(verbosity)}`,
      `$cfg.TestResult.Enabled = $true`,
      `$cfg.TestResult.OutputFormat = 'NUnitXml'`,
      `$cfg.TestResult.OutputPath = ${psQuote(xmlOut)}`,
      ...(filterStmt ? [filterStmt] : []),
      ...(covOut ? [
        `$cfg.CodeCoverage.Enabled = $true`,
        `$cfg.CodeCoverage.OutputFormat = 'JaCoCo'`,
        `$cfg.CodeCoverage.OutputPath = ${psQuote(covOut)}`,
      ] : []),
      invokeV5,
    ];
    return [
      `$ProgressPreference = 'SilentlyContinue'`,
      `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
      `try { [Console]::OutputEncoding = $OutputEncoding } catch {}`,
      `if (Get-Command New-PesterConfiguration -ErrorAction SilentlyContinue) {`,
      ...v5Lines.map((l) => `    ${l}`),
      `} elseif (Get-Command Invoke-Pester -ErrorAction SilentlyContinue) {`,
      `    ${invokeV4}`,
      `} else {`,
      `    Write-Error 'Pester module is not installed. Run: Install-Module Pester -Scope CurrentUser'`,
      `}`,
    ].join('\n');
  };

  const saveDirtyPowerShellDocs = async (): Promise<void> => {
    for (const d of vscode.workspace.textDocuments) {
      if (d.languageId === 'powershell' && d.isDirty && d.uri.scheme === 'file') {
        await d.save();
      }
    }
  };

  const runPester = async (request: vscode.TestRunRequest, token: vscode.CancellationToken, withCoverage: boolean) => {
    if (disposed) return;
    const run = ctrl.createTestRun(request);
    try {
      if (!vscode.workspace.isTrusted) {
        run.appendOutput('OpenPS cannot run Pester tests in an untrusted workspace.\r\n');
        return;
      }

      await saveDirtyPowerShellDocs();
      if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) {
        return;
      }

      const excludedIds = new Set<string>((request.exclude ?? []).map((e) => e.id));
      const targetFiles = new Set<string>();
      const includedLeaves: vscode.TestItem[] = [];
      const leafByFullName = new Map<string, vscode.TestItem[]>();
      const leafByLabel = new Map<string, vscode.TestItem[]>();
      const templateMatchers: Array<{ match: (s: string) => boolean; item: vscode.TestItem }> = [];
      let firstTargetUri: vscode.Uri | undefined;

      const collect = (item: vscode.TestItem) => {
        if (excludedIds.has(item.id)) return;
        if (item.children.size === 0) {
          if (item.uri) {
            if (!firstTargetUri) firstTargetUri = item.uri;
            targetFiles.add(item.uri.fsPath);
          }
          includedLeaves.push(item);
          const fn = nodeFullNames.get(item.id);
          if (fn) {
            const fk = fn.toLowerCase();
            const list = leafByFullName.get(fk);
            if (list) list.push(item);
            else leafByFullName.set(fk, [item]);
            const matcher = buildTemplateMatcher(fn);
            if (matcher) templateMatchers.push({ match: matcher, item });
          }
          const lk = item.label.toLowerCase();
          const arr = leafByLabel.get(lk);
          if (arr) arr.push(item);
          else leafByLabel.set(lk, [item]);
          run.started(item);
        } else {
          item.children.forEach((c) => collect(c));
        }
      };

      const filterLines: string[] = [];
      const filterFullNames: string[] = [];
      const hasExcludes = excludedIds.size > 0;
      const hasFileInclude = Boolean(request.include?.some((it) => !nodeLines.has(it.id)));
      const hasBlockInclude = Boolean(request.include?.some((it) => nodeLines.has(it.id)));
      const expandToLeafLines = hasExcludes || (hasFileInclude && hasBlockInclude);

      if (request.include && request.include.length > 0) {
        for (const it of request.include) {
          if (excludedIds.has(it.id)) continue;
          if (!expandToLeafLines) {
            const loc = nodeLines.get(it.id);
            if (loc) filterLines.push(`${loc.file}:${loc.line}`);
            const fn = nodeFullNames.get(it.id);
            if (fn) filterFullNames.push(fn);
          }
          collect(it);
        }
      } else {
        ctrl.items.forEach((it) => collect(it));
      }

      if (expandToLeafLines) {
        for (const leaf of includedLeaves) {
          const loc = nodeLines.get(leaf.id);
          if (loc) filterLines.push(`${loc.file}:${loc.line}`);
          const fn = nodeFullNames.get(leaf.id);
          if (fn) filterFullNames.push(fn);
        }
      }

      if (includedLeaves.length === 0 || targetFiles.size === 0 || disposed || token.isCancellationRequested || run.token.isCancellationRequested) {
        return;
      }

      const targetFolder = (firstTargetUri ? vscode.workspace.getWorkspaceFolder(firstTargetUri) : undefined) ?? activeFolder();
      const rt = await resolvePowerShellExecutable(firstTargetUri ?? targetFolder?.uri);
      if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) {
        return;
      }
      if (!rt) {
        run.appendOutput('No PowerShell runtime found.\r\n');
        return;
      }

      const runDir = await mkdtemp(join(tmpdir(), 'openps-pester-'));
      activeTempDirs.add(runDir);
      // Run via temporary -File script in a private temp dir so large test suites never hit Windows's 32KB -EncodedCommand limit
      try {
        const xmlOut = join(runDir, 'pester.xml');
        const covOut = withCoverage ? join(runDir, 'coverage.xml') : undefined;
        const runnerScriptPath = join(runDir, 'run.ps1');

        const cfg = vscode.workspace.getConfiguration('openps', firstTargetUri ?? targetFolder?.uri);
        const rawVerbosity = cfg.get<string>('pester.verbosity', 'Detailed');
        // Strictly allowlist verbosity to prevent PowerShell command injection
        const verbosity = VALID_VERBOSITY.has(rawVerbosity) ? rawVerbosity : 'Detailed';
        const customCmd = readStringSetting(cfg, 'pester.command');

        const script = buildPesterScript([...targetFiles], filterLines, filterFullNames, xmlOut, covOut, verbosity, customCmd);
        await writeFile(runnerScriptPath, `\uFEFF${script}`, { encoding: 'utf8', mode: 0o600 });
        if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) {
          return;
        }

        let stderrSummary = '';
        let outputChars = 0;
        let outputTruncated = false;
        const appendCapped = (raw: string) => {
          if (!raw || disposed) return;
          if (outputChars >= MAX_TEST_OUTPUT_CHARS) {
            if (!outputTruncated) {
              outputTruncated = true;
              run.appendOutput('\r\n[Pester output truncated after 2 MB]\r\n');
            }
            return;
          }
          const formatted = raw.replace(/\r?\n/g, '\r\n');
          const rem = MAX_TEST_OUTPUT_CHARS - outputChars;
          const chunk = formatted.length > rem ? formatted.slice(0, rem) : formatted;
          outputChars += chunk.length;
          run.appendOutput(chunk);
        };
        await new Promise<void>((resolveRun) => {
          if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) {
            resolveRun();
            return;
          }
          const outDec = new StringDecoder('utf8');
          const errDec = new StringDecoder('utf8');
          let settled = false;
          let proc: ChildProcess;
          try {
            proc = spawn(rt.executable, ['-NoProfile', '-NonInteractive', '-File', runnerScriptPath], {
              cwd: targetFolder?.uri.fsPath,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: process.platform !== 'win32',
              windowsHide: true,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            stderrSummary = msg.slice(0, 512);
            appendCapped(`Failed to start PowerShell: ${msg}\n`);
            resolveRun();
            return;
          }
          activeProcs.add(proc);
          const killProc = () => killProcessTree(proc);
          const cancelSub1 = token.onCancellationRequested(killProc);
          const cancelSub2 = run.token.onCancellationRequested(killProc);
          let clearGrace: (() => void) | undefined;
          const done = () => {
            if (settled) return;
            settled = true;
            clearGrace?.();
            cancelSub1.dispose();
            cancelSub2.dispose();
            activeProcs.delete(proc);
            proc.stdout?.removeAllListeners('data');
            proc.stderr?.removeAllListeners('data');
            const remOut = outDec.end();
            if (remOut) appendCapped(remOut);
            const remErr = stripClixml(errDec.end());
            if (remErr) {
              if (stderrSummary.length < 512) stderrSummary += remErr.slice(0, 512 - stderrSummary.length);
              appendCapped(remErr);
            }
            resolveRun();
          };
          clearGrace = attachExitGrace(proc, () => done());
          proc.stdout?.on('data', (d: Buffer) => appendCapped(outDec.write(d)));
          proc.stderr?.on('data', (d: Buffer) => {
            const txt = stripClixml(errDec.write(d));
            if (stderrSummary.length < 512) stderrSummary += txt.slice(0, 512 - stderrSummary.length);
            if (txt) appendCapped(txt);
          });
          proc.on('close', done);
          proc.on('error', (err) => {
            if (stderrSummary.length < 512) stderrSummary += err.message.slice(0, 512 - stderrSummary.length);
            appendCapped(`${err.message}\r\n`);
            done();
          });
        });

        if (disposed) return;

        const pickByFile = (candidates: vscode.TestItem[], caseFile?: string): vscode.TestItem | undefined => {
          if (candidates.length === 1) return candidates[0];
          if (caseFile) {
            const normCase = resolve(caseFile).toLowerCase();
            const byFile = candidates.find((it) => it.uri && resolve(it.uri.fsPath).toLowerCase() === normCase);
            if (byFile) return byFile;
          }
          return candidates[0];
        };

        try {
          const xml = await readBoundedFileText(xmlOut, MAX_PESTER_XML_BYTES);
          if (disposed) return;
          if (!xml) throw new Error('Pester XML missing or exceeds size limit');
          const cases = parsePesterXml(xml);
          // Pre-index dot-separated suffixes of `leafByFullName` so unmatched cases never scan O(cases * leaves)
          const leafBySuffix = new Map<string, vscode.TestItem[]>();
          for (const [k, items] of leafByFullName) {
            let dot = k.indexOf('.');
            while (dot >= 0) {
              const suf = k.slice(dot + 1);
              if (suf) {
                const arr = leafBySuffix.get(suf);
                if (arr) arr.push(...items);
                else leafBySuffix.set(suf, [...items]);
              }
              dot = k.indexOf('.', dot + 1);
            }
          }
          // Aggregate multi-case (-ForEach / -TestCases) outcomes per TestItem so a passing iteration never overwrites a failure
          const byItem = new Map<vscode.TestItem, {
            durationMs: number;
            failures: vscode.TestMessage[];
            anyPassed: boolean;
            anySkipped: boolean;
          }>();

          for (const c of cases) {
            const fullName = c.fullName ?? c.name;
            const fnKey = fullName.toLowerCase();
            let matched: vscode.TestItem | undefined;
            const exact = leafByFullName.get(fnKey);
            if (exact) matched = pickByFile(exact, c.file);
            if (!matched) {
              // O(dots) suffix probes: either fnKey is a suffix of a leaf key, or a suffix of fnKey equals a leaf key
              const sufHit = leafBySuffix.get(fnKey);
              if (sufHit) {
                matched = pickByFile(sufHit, c.file);
              } else {
                let dot = fnKey.indexOf('.');
                while (dot >= 0 && !matched) {
                  const suf = fnKey.slice(dot + 1);
                  const hit = leafByFullName.get(suf);
                  if (hit) matched = pickByFile(hit, c.file);
                  dot = fnKey.indexOf('.', dot + 1);
                }
              }
            }
            if (!matched && templateMatchers.length > 0) {
              const hits = templateMatchers.filter((m) => m.match(fullName) || m.match(c.name)).map((m) => m.item);
              if (hits.length > 0) matched = pickByFile(hits, c.file);
            }
            if (!matched) {
              const candidates = leafByLabel.get(c.name.toLowerCase());
              if (candidates && candidates.length > 0) {
                matched = candidates.length === 1 ? candidates[0] : (c.file ? pickByFile(candidates, c.file) : undefined);
              }
            }
            if (!matched) continue;

            let agg = byItem.get(matched);
            if (!agg) {
              agg = { durationMs: 0, failures: [], anyPassed: false, anySkipped: false };
              byItem.set(matched, agg);
            }
            agg.durationMs += c.durationMs;
            if (c.skipped) {
              agg.anySkipped = true;
            } else if (c.passed) {
              agg.anyPassed = true;
            } else {
              const text = c.message ?? 'Test failed';
              const msg = c.expected !== undefined && c.actual !== undefined
                ? vscode.TestMessage.diff(text, c.expected, c.actual)
                : new vscode.TestMessage(text);
              if (c.file && c.line) {
                msg.location = new vscode.Location(vscode.Uri.file(c.file), new vscode.Position(Math.max(0, c.line - 1), 0));
              } else if (matched.uri && matched.range) {
                msg.location = new vscode.Location(matched.uri, matched.range);
              }
              agg.failures.push(msg);
            }
          }

          for (const [item, agg] of byItem) {
            if (agg.failures.length > 0) {
              run.failed(item, agg.failures, agg.durationMs);
            } else if (agg.anyPassed) {
              run.passed(item, agg.durationMs);
            } else if (agg.anySkipped) {
              run.skipped(item);
            }
          }
        } catch {
          // No XML output emitted: surface error on started items when not cancelled so Test Explorer doesn't hang
          if (!disposed && !token.isCancellationRequested && !run.token.isCancellationRequested) {
            const errMsg = new vscode.TestMessage(
              stderrSummary.trim() || vscode.l10n.t('Pester did not produce test results. Ensure the Pester module is installed.'),
            );
            for (const leaf of includedLeaves) {
              run.errored(leaf, errMsg);
            }
          }
        }

        if (withCoverage && covOut && !disposed && !token.isCancellationRequested && !run.token.isCancellationRequested) {
          try {
            const covXml = await readBoundedFileText(covOut, MAX_PESTER_XML_BYTES);
            if (disposed) return;
            if (covXml) {
              const byFile = parseJaCoCoXml(covXml);
              // Build O(W) lookup tables once from indexed workspace files to avoid per-file findFiles storms
              const indexedByFull = new Map<string, vscode.Uri>();
              const indexedByRel = new Map<string, vscode.Uri>();
              const indexedByBase = new Map<string, vscode.Uri>();
              for (const [uStr, info] of workspace.index.files) {
                if (info.isStub) continue;
                const u = vscode.Uri.parse(uStr);
                if (u.scheme !== 'file') continue;
                const normFull = resolve(u.fsPath).toLowerCase();
                indexedByFull.set(normFull, u);
                const relKey = vscode.workspace.asRelativePath(u, false).replace(/\\/g, '/').toLowerCase();
                if (!indexedByRel.has(relKey)) indexedByRel.set(relKey, u);
                const baseKey = basename(u.fsPath).toLowerCase();
                if (!indexedByBase.has(baseKey)) indexedByBase.set(baseKey, u);
              }
              let fallbackSearches = 0;
              for (const [fileName, lines] of byFile) {
                if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) break;
                let fileUri: vscode.Uri | undefined;
                if (isAbsolute(fileName)) {
                  fileUri = indexedByFull.get(resolve(fileName).toLowerCase());
                } else if (targetFolder) {
                  fileUri = indexedByFull.get(resolve(targetFolder.uri.fsPath, fileName).toLowerCase());
                }
                if (!fileUri) {
                  const normRel = fileName.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
                  fileUri = indexedByRel.get(normRel) ?? indexedByBase.get(basename(normRel));
                }
                if (!fileUri && fallbackSearches < 8) {
                  fallbackSearches++;
                  const safeBase = basename(fileName.replace(/\\/g, '/')).replace(/[*?[\]{}]/g, '');
                  if (safeBase) {
                    const found = await vscode.workspace.findFiles(`**/${safeBase}`, workspace.findFilesExcludeGlob() ?? '**/node_modules/**', 1);
                    if (disposed || token.isCancellationRequested || run.token.isCancellationRequested) break;
                    if (found.length > 0) fileUri = found[0];
                  }
                }
                if (!fileUri) continue;
                const covered = lines.filter((l: CoverageLine) => l.hits > 0).length;
                const fc = new vscode.FileCoverage(fileUri, new vscode.TestCoverageCount(covered, lines.length));
                // `parseJaCoCoXml` already emits 0-based `l.line`; do NOT subtract 1 again.
                const details = lines.map((l: CoverageLine) =>
                  new vscode.StatementCoverage(l.hits, new vscode.Position(Math.max(0, l.line), 0)),
                );
                detailedCoverage.set(fc, details);
                run.addCoverage(fc);
              }
            }
          } catch {
            // Ignore missing coverage file
          }
        }
      } finally {
        activeTempDirs.delete(runDir);
        await removeTempDirAsync(runDir);
      }
    } finally {
      run.end();
    }
  };

  const debugPesterItems = async (
    items: readonly vscode.TestItem[],
    exclude?: readonly vscode.TestItem[],
    token?: vscode.CancellationToken,
  ) => {
    if (disposed || token?.isCancellationRequested) return;
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showWarningMessage(vscode.l10n.t('OpenPS cannot debug Pester tests in an untrusted workspace.'));
      return;
    }
    await saveDirtyPowerShellDocs();
    if (disposed || token?.isCancellationRequested) return;

    const excludedIds = new Set<string>((exclude ?? []).map((e) => e.id));
    const targetFiles = new Set<string>();
    const includedLeaves: vscode.TestItem[] = [];
    const filterLines: string[] = [];
    const filters: string[] = [];
    let firstUri: vscode.Uri | undefined;

    const collectDbg = (item: vscode.TestItem) => {
      if (excludedIds.has(item.id)) return;
      if (item.children.size === 0) {
        if (item.uri) {
          if (!firstUri) firstUri = item.uri;
          targetFiles.add(item.uri.fsPath);
        }
        includedLeaves.push(item);
      } else {
        item.children.forEach((c) => collectDbg(c));
      }
    };

    const hasExcludes = excludedIds.size > 0;
    const hasFileInclude = items.some((it) => !nodeLines.has(it.id));
    const hasBlockInclude = items.some((it) => nodeLines.has(it.id));
    const expandToLeaves = hasExcludes || (hasFileInclude && hasBlockInclude);

    for (const it of items) {
      if (excludedIds.has(it.id)) continue;
      if (!expandToLeaves) {
        const loc = nodeLines.get(it.id);
        if (loc) filterLines.push(`${loc.file}:${loc.line}`);
        const fn = nodeFullNames.get(it.id);
        if (fn) filters.push(fn);
      }
      collectDbg(it);
    }
    if (expandToLeaves) {
      for (const leaf of includedLeaves) {
        const loc = nodeLines.get(leaf.id);
        if (loc) filterLines.push(`${loc.file}:${loc.line}`);
        const fn = nodeFullNames.get(leaf.id);
        if (fn) filters.push(fn);
      }
    }
    if (includedLeaves.length === 0 || targetFiles.size === 0) return;

    const folder = (firstUri ? vscode.workspace.getWorkspaceFolder(firstUri) : undefined) ?? activeFolder();
    const cfg = vscode.workspace.getConfiguration('openps', firstUri ?? folder?.uri);
    const rawVerbosity = cfg.get<string>('pester.verbosity', 'Detailed');
    const verbosity = VALID_VERBOSITY.has(rawVerbosity) ? rawVerbosity : 'Detailed';
    const customCmd = readStringSetting(cfg, 'pester.command');

    const debugDir = await mkdtemp(join(tmpdir(), 'openps-debug-pester-'));
    activeTempDirs.add(debugDir);
    const cleanupRunner = () => {
      activeTempDirs.delete(debugDir);
      void removeTempDirAsync(debugDir);
    };
    if (disposed || token?.isCancellationRequested) {
      cleanupRunner();
      return;
    }
    const runnerPath = join(debugDir, 'run.ps1');
    const paths = [...targetFiles].map(psQuote).join(', ');
    const filterStmt = filterLines.length > 0
      ? `$cfg.Filter.Line = @(${filterLines.map(psQuote).join(', ')})`
      : filters.length > 0
        ? `$cfg.Filter.FullName = @(${filters.map((f) => psQuote(`*${f}*`)).join(', ')})`
        : '';
    const invokeV5 = customCmd ? `& ${psQuote(customCmd)} -Configuration $cfg` : `Invoke-Pester -Configuration $cfg`;
    const testNameArg = filters.length > 0 ? ` -TestName @(${filters.map((f) => psQuote(`*${f}*`)).join(', ')})` : '';
    const invokeV4 = customCmd ? `& ${psQuote(customCmd)} -Script @(${paths})${testNameArg}` : `Invoke-Pester -Script @(${paths})${testNameArg}`;
    const runnerSrc = [
      `$ProgressPreference = 'SilentlyContinue'`,
      `if (Get-Command New-PesterConfiguration -ErrorAction SilentlyContinue) {`,
      `    $cfg = New-PesterConfiguration`,
      `    $cfg.Run.Path = @(${paths})`,
      `    $cfg.Output.Verbosity = ${psQuote(verbosity)}`,
      ...(filterStmt ? [`    ${filterStmt}`] : []),
      `    ${invokeV5}`,
      `} else {`,
      `    ${invokeV4}`,
      `}`,
    ].join('\n');
    try {
      await writeFile(runnerPath, `\uFEFF${runnerSrc}`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      cleanupRunner();
      return;
    }
    if (disposed || token?.isCancellationRequested) {
      cleanupRunner();
      return;
    }

    const sessionName = `Debug Pester Tests (${randomUUID().slice(0, 6)})`;
    const sub = vscode.debug.onDidTerminateDebugSession((session) => {
      if (session.name !== sessionName) return;
      sub.dispose();
      debugSubs.delete(sub);
      cleanupRunner();
    });
    debugSubs.add(sub);
    try {
      const started = await vscode.debug.startDebugging(folder, {
        type: 'openps',
        request: 'launch',
        name: sessionName,
        script: runnerPath,
        cwd: folder?.uri.fsPath,
      });
      if (!started) {
        sub.dispose();
        debugSubs.delete(sub);
        cleanupRunner();
      }
    } catch {
      sub.dispose();
      debugSubs.delete(sub);
      cleanupRunner();
    }
  };

  const runProfile = ctrl.createRunProfile(
    vscode.l10n.t('Run Pester Tests'),
    vscode.TestRunProfileKind.Run,
    (req, tok) => runPester(req, tok, false),
    true,
  );

  const covProfile = ctrl.createRunProfile(
    vscode.l10n.t('Run with Coverage'),
    vscode.TestRunProfileKind.Coverage,
    (req, tok) => runPester(req, tok, true),
    false,
  );
  covProfile.loadDetailedCoverage = async (_run, fc) => detailedCoverage.get(fc) ?? [];

  const debugProfile = ctrl.createRunProfile(
    vscode.l10n.t('Debug Pester Tests'),
    vscode.TestRunProfileKind.Debug,
    async (req, tok) => {
      const items: vscode.TestItem[] = [];
      if (req.include && req.include.length > 0) {
        items.push(...req.include);
      } else {
        ctrl.items.forEach((it) => items.push(it));
      }
      await debugPesterItems(items, req.exclude, tok);
    },
    false,
  );

  // Command invoked by inline Pester `Run | Debug` CodeLenses
  const runNodeCmd = vscode.commands.registerCommand(
    'openps.runPesterNode',
    async (arg?: { uri: string; id: string; debug?: boolean }) => {
      if (!arg) return;
      await populate();
      const item = findTestItemById(arg.id) ?? findTestItemById(arg.uri);
      if (!item) return;
      if (arg.debug) {
        await debugPesterItems([item]);
      } else {
        const cts = new vscode.CancellationTokenSource();
        try {
          await runPester(new vscode.TestRunRequest([item]), cts.token, false);
        } finally {
          cts.dispose();
        }
      }
    },
  );

  return {
    ready,
    testCount: () => totalTests,
    disposables: [
      ctrl,
      runProfile,
      covProfile,
      debugProfile,
      runNodeCmd,
      workspace.onDidChangeDoc((uriStr) => scheduleSync(uriStr)),
      workspace.onDidChangeIndex(() => scheduleSync()),
      new vscode.Disposable(() => {
        disposed = true;
        if (syncTimer) {
          clearTimeout(syncTimer);
          syncTimer = undefined;
        }
        pendingUris.clear();
        nodeFullNames.clear();
        nodeLines.clear();
        itemIdsByFile.clear();
        for (const p of activeProcs) killProcessTree(p);
        activeProcs.clear();
        for (const sub of debugSubs) sub.dispose();
        debugSubs.clear();
        for (const tmp of activeTempDirs) removeTempDirSync(tmp);
        activeTempDirs.clear();
      }),
    ],
  };
}
