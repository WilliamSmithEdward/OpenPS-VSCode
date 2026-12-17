import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detachString } from './ast';
import { codeActions, expandAllAliases, organizeUsings } from './actions';
import { checkDoc, DIAGNOSTIC_CODES } from './checks';
import { compileErrors } from './compile';
import { buildDebugBootstrap, toLocalPath, toRemotePath } from './dap';
import { formatOnTypeLine, formatPowerShell, formatPowerShellRange } from './format';
import { globToRegExp } from './glob';
import { findHelpComment, parseHelpComment } from './helpdoc';
import { Index } from './index';
import { parseManifestDoc, parseRequires } from './manifest';
import { movedFileOutgoingEdits, moveReferenceEdits } from './move';
import { parse } from './parser';
import { pasteUsingEdits } from './paste';
import {
  countPesterTests,
  counterpartTestBaseName,
  discoverPesterTests,
  parseJaCoCoXml,
  parsePesterXml,
  starterPesterSource,
} from './pester';
import { buildProfileBootstrap, formatDurationUs, parseProfileJson } from './profile';
import { documentLinks, foldingRanges, selectionRanges, todoMatches } from './ranges';
import { checkRuntimeCompatibility, classifyRuntimePath, decodeTextBuffer, detectTextEncoding, encodeTextBuffer, escapePsSingle, findBestMatchingRuntime, formatRunCommand, formatRuntimeLabel, nextExecutableLine, parsePwshVersionOutput, parseWindowsRegistryRuntimePaths, sideBySideSearchDirs, sortRuntimes, splitPsArgs, stripClixml, wellKnownRuntimePaths, type PsRuntimeInfo } from './runtime';
import { openDoc, Service } from './service';
import { normalizeTypeName } from './symbols';
import { parseScriptAnalyzerJson, rewriteEdits } from './tools';
import { effectiveTargetVersion, effectiveTargetVersionInfo, parsePsVersion, versionErrors } from './versions';
import { mayMention, wordFilter } from './words';

const ROOT = join(__dirname, '../..');

function applyEdits(text: string, edits: { start: number; end: number; newText: string }[]): string {
  const sorted = [...edits].sort((a, b) => (b.start - a.start) || (b.end - a.end));
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.newText + out.slice(e.end);
  return out;
}

describe('Compile checks, version gating, and static diagnostics', () => {
  it('detects compile errors (late using, duplicate params, catch after catch-all, ctor return)', () => {
    const src = [
      `$x = 1`,
      `using namespace System.Text`,
      `function Test-Dup { param($a, $A) }`,
      `try { $x } catch { } catch [System.Exception] { }`,
      `class C { C() { return 1 } }`,
      `function Test-NestedUsing { using namespace System.IO }`,
      `function Test-DualParam($a) { param($b) }`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const errs = compileErrors(doc);
    expect(errs.length).toBe(6);
  });

  it('gates PowerShell 6.0, 6.2, 7.0 (including ??= & numeric suffixes), 7.1, and 7.3 features with tight spans', () => {
    const src = [
      `$a = $true ? 1 : 2`,
      `$b = $null ?? 'x'`,
      `$b ??= 'y'`,
      `$c = $obj?.Name`,
      `Write-Output 'hi' && Write-Output 'done'`,
      `function Test-Clean { clean { } }`,
      `Start-Sleep 1 &`,
      `enum MyByte : byte { Zero = 0 }`,
      `$u = 42u`,
      `$empty = [Array]::Empty[byte]()`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const errs51 = versionErrors(doc, parsePsVersion('5.1'));
    expect(errs51.length).toBe(10);
    // On PS 7.0: ??=, &, typed enum, and 42u are allowed; `?.` (7.1), `clean` (7.3), and generic method (7.3) are gated
    const errs70 = versionErrors(doc, parsePsVersion('7.0'));
    expect(errs70.length).toBe(3);
    expect(errs70.some((e) => e.message.includes('??='))).toBe(false);
    expect(errs70.some((e) => e.message.includes('?.'))).toBe(true);
    expect(errs70.some((e) => e.message.includes('clean'))).toBe(true);
    expect(errs70.some((e) => e.message.includes('Generic'))).toBe(true);
    // On PS 7.1: `clean` and generic method args (7.3) are gated
    const errs71 = versionErrors(doc, parsePsVersion('7.1'));
    expect(errs71.length).toBe(2);
    // Tight operator span on `&&`
    const chainErr = errs51.find((e) => e.message.includes('&&'))!;
    expect(src.slice(chainErr.start, chainErr.end)).toBe('&&');

    const errs74 = versionErrors(doc, parsePsVersion('7.4'));
    expect(errs74).toEqual([]);

    // #Requires -PSEdition Core overrides a 5.1 detected runtime to 7.0
    const coreDoc = parse('#Requires -PSEdition Core\n$x = 1');
    expect(effectiveTargetVersion(coreDoc, '', undefined, '5.1')).toEqual({ major: 7, minor: 0 });
  });

  it('reports conservative built-in diagnostics with zero false positives and scope-aware suppressions', () => {
    const index = new Index();
    index.set(openDoc('file:///stubs/mgmt.ps1', readFileSync(join(ROOT, 'stubs/Microsoft.PowerShell.Management.ps1'), 'utf8'), true).info);

    const src = [
      `function Create-User {`,
      `    param(`,
      `        [Parameter(Mandatory)]`,
      `        [System.String]$AdminPassword,`,
      `        [string]$PasswordPath,`,
      `        [string]$Pwd`,
      `    )`,
      `    $unused = 42`,
      `    $usedViaUsing = 1`,
      `    Start-Job { $using:usedViaUsing }`,
      `    if ($AdminPassword -eq $null) { return }`,
      `    if ($AdminPassword -eq $AdminPassword) { }`,
      `    $h = @{ A = 1; a = 2 }`,
      `    $okHt = @{ 1 = 'num'; '1' = 'str'; ($k) = 1; ($j) = 2 }`,
      `    gci -Path .`,
      `    try { Write-Output $h $okHt } catch {}`,
      `    return $h`,
      `    Write-Output 'dead'`,
      `    trap { continue }`,
      `}`,
      `function Make-Suppressed {`,
      `    [System.Diagnostics.CodeAnalysis.SuppressMessage('PSUseApprovedVerbs', '')]`,
      `    param()`,
      `}`,
      `# openps-ignore-next-line: alias-usage`,
      `ls .`,
    ].join('\n');

    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const probs = checkDoc(doc, index);
    const codes = new Set(probs.map((p) => p.code));
    expect(codes.has('unapproved-verb')).toBe(true);
    expect(codes.has('missing-cmdletbinding')).toBe(true);
    expect(codes.has('plaintext-password')).toBe(true);
    expect(codes.has('unused-variable')).toBe(true);
    expect(codes.has('null-on-right')).toBe(true);
    expect(codes.has('self-compare')).toBe(true);
    expect(codes.has('duplicate-key')).toBe(true);
    expect(codes.has('alias-usage')).toBe(true);
    expect(codes.has('empty-catch')).toBe(true);
    expect(codes.has('unreachable')).toBe(true);

    // Verify zero false positives:
    // 1. Only Create-User flagged for unapproved-verb, Make-Suppressed was scope-suppressed!
    expect(probs.filter((p) => p.code === 'unapproved-verb').length).toBe(1);
    // 2. Only $AdminPassword flagged for plaintext-password ($PasswordPath & $Pwd exempt)
    expect(probs.filter((p) => p.code === 'plaintext-password').length).toBe(1);
    // 3. Only $unused flagged for unused-variable ($usedViaUsing was read via $using:)
    expect(probs.filter((p) => p.code === 'unused-variable').length).toBe(1);
    // 4. Only `a = 2` flagged for duplicate-key (1 vs '1' and dynamic keys are distinct)
    expect(probs.filter((p) => p.code === 'duplicate-key').length).toBe(1);
    // 5. Ignored `ls .` not flagged
    expect(probs.filter((p) => p.code === 'alias-usage').length).toBe(1);
  });
});

describe('Formatter and code actions', () => {
  it('formats OTBS, Allman, Stroustrup, preserves Pester Describe blocks & here-strings with token+parse invariance', () => {
    const messy = [
      `function Get-Data`,
      `{`,
      `if ($true)`,
      `{`,
      `$h = @{`,
      `Name = 'Ada'`,
      `RoleTitle = 'Admin'`,
      `}`,
      `$raw = @'`,
      `a = 1`,
      `longkey = 2`,
      `'@`,
      `}`,
      `else`,
      `{`,
      `Write-Output 'no'`,
      `}`,
      `}`,
    ].join('\n');

    const otbs = formatPowerShell(messy, { braces: 'otbs', alignProperties: true });
    expect(otbs).toBeDefined();
    expect(otbs!).toContain('function Get-Data {');
    expect(otbs!).toContain('} else {');
    expect(otbs!).toContain("Name      = 'Ada'");
    // Here-string interior `=` MUST NOT be aligned!
    expect(otbs!).toContain("a = 1\nlongkey = 2\n'@");
    expect(formatPowerShell(otbs!, { braces: 'otbs', alignProperties: true })).toBeUndefined();

    const allman = formatPowerShell(otbs!, { braces: 'allman' });
    expect(allman).toBeDefined();
    expect(allman!).toContain('function Get-Data\n{');

    // Allman MUST NOT split `Describe 'X' {`, `ForEach-Object {`, `Switch-AzContext {`, or `Do-Work {`
    const pesterSrc = "Describe ('Suite') {\nForEach-Object {\nSwitch-AzContext {\nDo-Work {\n1 | Should -Be 1\n}\n}\n}\n}\n";
    const allmanPester = formatPowerShell(pesterSrc, { braces: 'allman' });
    expect(allmanPester).toBeDefined();
    expect(allmanPester!).toContain("Describe ('Suite') {");
    expect(allmanPester!).toContain('    ForEach-Object {');
    expect(allmanPester!).toContain('        Switch-AzContext {');
    expect(allmanPester!).toContain('            Do-Work {');

    // Preserves UTF-8 BOM
    const withBom = '\uFEFFif ($true) {\n$x = 1\n}\n';
    const bomFmt = formatPowerShell(withBom);
    expect(bomFmt?.startsWith('\uFEFF')).toBe(true);

    // Mixed CRLF/LF range formatting computes exact offsets and preserves blank lines
    const mixed = 'if ($true) {\r\n\n\n$x = 1\n}';
    const rangeEdits = formatPowerShellRange(mixed, 3, 3);
    expect(rangeEdits?.length).toBe(1);
    expect(applyEdits(mixed, rangeEdits!)).toBe('if ($true) {\r\n\n\n    $x = 1\n}');

    // O(tokens) on-type single-line indent formatter
    const onType = formatOnTypeLine(parse('if ($true) {\n$x = 1\n}'), 1);
    expect(onType).toBeDefined();
    expect(onType!.newText).toBe('    ');
  });

  it('provides safe splatting (quoting barewords, hoisting before assignment), null-on-right, quote conversion, and organize usings', () => {
    const index = new Index();
    index.set(openDoc('file:///stubs/mgmt.ps1', readFileSync(join(ROOT, 'stubs/Microsoft.PowerShell.Management.ps1'), 'utf8'), true).info);

    const splatDoc = openDoc('file:///splat.ps1', `$files = Get-ChildItem -Path '.' -ErrorAction Stop -Recurse`);
    const cmdOff = splatDoc.doc.text.indexOf('Get-ChildItem');
    const splatActions = codeActions(splatDoc, { start: cmdOff, end: cmdOff + 5 }, [], index);
    const splatAct = splatActions.find((a) => a.title.includes('splatting'));
    expect(splatAct).toBeDefined();
    const splatted = applyEdits(splatDoc.doc.text, splatAct!.edits);
    expect(splatted).toContain("ErrorAction = 'Stop'");
    expect(splatted).toContain('$files = Get-ChildItem @childItemParams');
    expect(parse(splatted).errors).toEqual([]);

    // Bareword argument `Stop` must NOT be offered string quote conversion
    const stopOff = splatDoc.doc.text.indexOf('Stop');
    const bareActs = codeActions(splatDoc, { start: stopOff, end: stopOff + 2 }, [], index);
    expect(bareActs.some((a) => a.title.includes('Convert to'))).toBe(false);

    // Nested null-on-right swaps ONLY inner comparison
    const nullDoc = openDoc('file:///null.ps1', 'if ($x -eq $null -and $y) {}');
    const nullProbs = checkDoc(nullDoc.doc, index);
    const nullProb = nullProbs.find((p) => p.code === 'null-on-right')!;
    const nullAct = codeActions(nullDoc, nullProb, nullProbs, index).find((a) => a.title.includes('Swap to'))!;
    expect(applyEdits(nullDoc.doc.text, nullAct.edits)).toBe('if ($null -eq $x -and $y) {}');

    // Single-line function missing-cmdletbinding inserts inside `{`
    const slDoc = openDoc('file:///sl.ps1', 'function Get-One { param([Parameter()]$x) $x }');
    const slProbs = checkDoc(slDoc.doc, index);
    const cbProb = slProbs.find((p) => p.code === 'missing-cmdletbinding')!;
    const cbAct = codeActions(slDoc, cbProb, slProbs, index).find((a) => a.title.includes('CmdletBinding'))!;
    expect(applyEdits(slDoc.doc.text, cbAct.edits)).toBe('function Get-One { [CmdletBinding()] param([Parameter()]$x) $x }');

    const aliasDoc = openDoc('file:///al.ps1', `gci . | ls`);
    const expanded = applyEdits(aliasDoc.doc.text, expandAllAliases(aliasDoc.doc, index));
    expect(expanded).toBe('Get-ChildItem . | Get-ChildItem');

    const usingDoc = openDoc('file:///u.ps1', `using module ./B.psm1\nusing namespace System.Text\nusing namespace System.IO`);
    const org = applyEdits(usingDoc.doc.text, organizeUsings(usingDoc.doc));
    expect(org).toBe(`using namespace System.IO\nusing namespace System.Text\nusing module ./B.psm1`);

    // Round-2 DX actions: array-addition-in-loop Quick Fix, inline splat, PS 7->5.1 backport,
    // empty-catch / plaintext-password / duplicate-key fixes, sync help, simple->advanced function
    const arrLoopSrc = '$out = @()\nforeach ($i in 1..5) {\n    $out += $i\n}';
    const arrDoc = openDoc('file:///arr.ps1', arrLoopSrc);
    const arrProbs = checkDoc(arrDoc.doc, index);
    const arrProb = arrProbs.find((p) => p.code === 'array-addition-in-loop')!;
    expect(arrProb).toBeDefined();
    const listFix = codeActions(arrDoc, arrProb, arrProbs, index).find((a) => a.title.includes('List[object]'))!;
    expect(listFix).toBeDefined();
    const fixedList = applyEdits(arrLoopSrc, listFix.edits);
    expect(fixedList).toContain('[System.Collections.Generic.List[object]]::new()');
    expect(fixedList).toContain('$out.Add($i)');
    expect(parse(fixedList).errors).toEqual([]);

    // Inline splat reverse refactoring
    const inSplatSrc = "$params = @{\n    Path = '.'\n    Recurse = $true\n}\nGet-ChildItem @params";
    const inSplatDoc = openDoc('file:///insplat.ps1', inSplatSrc);
    const spOff = inSplatSrc.indexOf('@params') + 1;
    const inlineAct = codeActions(inSplatDoc, { start: spOff, end: spOff + 3 }, [], index).find((a) => a.title.includes('Inline splat'))!;
    expect(inlineAct).toBeDefined();
    const inlined = applyEdits(inSplatSrc, inlineAct.edits);
    expect(inlined).toContain("Get-ChildItem -Path '.' -Recurse");
    expect(parse(inlined).errors).toEqual([]);

    // PS 7 -> 5.1 backport Quick Fix for ??, ??=, and ternary ? :
    const v7Doc = openDoc('file:///v7.ps1', "$x = $a ?? 'fallback'\n$a ??= 'def'\n$y = $ok ? 1 : 2");
    const v7Errs = versionErrors(v7Doc.doc, parsePsVersion('5.1')).map((v) => ({ ...v, severity: 'error' as const }));
    const coalErr = v7Errs.find((e) => e.message.includes("'??'"))!;
    const coalFix = codeActions(v7Doc, coalErr, v7Errs, index).find((a) => a.title.includes('PowerShell 5.1'))!;
    expect(applyEdits(v7Doc.doc.text, coalFix.edits)).toContain("$(if ($null -ne $a) { $a } else { 'fallback' })");
    const assignErr = v7Errs.find((e) => e.message.includes("'??='"))!;
    const assignFix = codeActions(v7Doc, assignErr, v7Errs, index).find((a) => a.title.includes('PowerShell 5.1'))!;
    expect(applyEdits(v7Doc.doc.text, assignFix.edits)).toContain("if ($null -eq $a) { $a = 'def' }");
    const ternErr = v7Errs.find((e) => e.message.includes('Ternary'))!;
    const ternFix = codeActions(v7Doc, ternErr, v7Errs, index).find((a) => a.title.includes('PowerShell 5.1'))!;
    expect(applyEdits(v7Doc.doc.text, ternFix.edits)).toContain('$(if ($ok) { 1 } else { 2 })');

    // Sync comment-based help & convert simple function to [CmdletBinding()] param(...)
    const syncHelpDoc = openDoc('file:///sh.ps1', "<#\n.SYNOPSIS\n    Hi\n.PARAMETER Old\n    old\n#>\nfunction Get-Thing($Old, $NewParam) { $NewParam }");
    const fnPos = syncHelpDoc.doc.text.indexOf('Get-Thing');
    const syncAct = codeActions(syncHelpDoc, { start: fnPos, end: fnPos + 3 }, [], index).find((a) => a.title.includes('Sync comment-based help'))!;
    expect(syncAct).toBeDefined();
    expect(applyEdits(syncHelpDoc.doc.text, syncAct.edits)).toContain('.PARAMETER NewParam');
    const advAct = codeActions(syncHelpDoc, { start: fnPos, end: fnPos + 3 }, [], index).find((a) => a.title.includes('advanced function'))!;
    expect(advAct).toBeDefined();
    const advResult = applyEdits(syncHelpDoc.doc.text, advAct.edits);
    expect(advResult).toContain('[CmdletBinding()]');
    expect(advResult).toContain('param(');
    expect(parse(advResult).errors).toEqual([]);

    // Empty catch, plaintext password, duplicate key Quick Fixes
    const qfSrc = "function Set-Pwd { param([string]$Password) $h = @{ A = 1; a = 2 }; try { 1 } catch {} }";
    const qfDoc = openDoc('file:///qf.ps1', qfSrc);
    const qfProbs = checkDoc(qfDoc.doc, index);
    const pwProb = qfProbs.find((p) => p.code === 'plaintext-password')!;
    const pwFix = codeActions(qfDoc, pwProb, qfProbs, index).find((a) => a.title.includes('SecureString'))!;
    expect(applyEdits(qfSrc, pwFix.edits)).toContain('[SecureString]$Password');
    const ecProb = qfProbs.find((p) => p.code === 'empty-catch')!;
    const ecFix = codeActions(qfDoc, ecProb, qfProbs, index).find((a) => a.title.includes('comment'))!;
    expect(applyEdits(qfSrc, ecFix.edits)).toContain('Intentionally ignored');
    const dkProb = qfProbs.find((p) => p.code === 'duplicate-key')!;
    const dkFix = codeActions(qfDoc, dkProb, qfProbs, index).find((a) => a.title.includes('Remove duplicate'))!;
    expect(dkFix).toBeDefined();
  });
});

describe('Manifest, Pester, Profiler, PSScriptAnalyzer, Runtime, Move, Paste, Ranges, Glob, Bloom', () => {
  it('parses SampleModule.psd1, multi-element arrays, and #Requires variants', () => {
    const psdText = readFileSync(join(ROOT, 'fixtures/workspace/SampleModule.psd1'), 'utf8');
    const psdDoc = parse(psdText, 'file:///SampleModule.psd1');
    const manifest = parseManifestDoc(psdDoc, 'SampleModule.psd1');
    expect(manifest).toBeDefined();
    expect(manifest!.rootModule).toBe('SampleModule.psm1');
    expect(manifest!.moduleVersion).toBe('1.2.0');
    expect(manifest!.powerShellVersion).toBe('7.0');
    expect(manifest!.requiredModules[0].name).toBe('Pester');

    const multiPsd = parse("@{ RootModule = 'M.psm1'; FunctionsToExport = @('Get-A', 'Set-B'); FormatsToProcess = @('M.Format.ps1xml') }");
    const m2 = parseManifestDoc(multiPsd, 'M.psd1');
    expect(m2?.functionsToExport).toEqual(['Get-A', 'Set-B']);
    expect(m2?.formatsToProcess).toEqual(['M.Format.ps1xml']);

    const req = parseRequires(parse("#Requires -Version '7.2' -PSEdition Core -Module Pester, Az.Accounts -RunAsAdministrator").comments);
    expect(req.version).toBe('7.2');
    expect(req.psEdition).toBe('Core');
    expect(req.modules).toEqual(['Pester', 'Az.Accounts']);
    expect(req.runAsAdministrator).toBe(true);

    const eff = effectiveTargetVersion(parse('$x = 1'), '', manifest, '7.4.6');
    expect(eff).toEqual({ major: 7, minor: 0 });
  });

  it('discovers Pester tests (including InModuleScope) and parses NUnit XML + JaCoCo XML', () => {
    const testText = readFileSync(join(ROOT, 'fixtures/workspace/Tests/SampleModule.Tests.ps1'), 'utf8');
    const nodes = discoverPesterTests(parse(testText, 'file:///SampleModule.Tests.ps1'));
    expect(nodes.length).toBe(1);
    expect(countPesterTests(nodes)).toBe(3);
    expect(nodes[0].children[0].fullName).toContain('.');

    const scoped = discoverPesterTests(parse("InModuleScope 'MyMod' {\n  Describe 'Suite' {\n    It 'runs' { 1 }\n  }\n}"));
    expect(countPesterTests(scoped)).toBe(1);
    expect(starterPesterSource('MyMod.psm1')).toContain('Import-Module');
    expect(starterPesterSource('MyMod.psd1')).toContain('Import-Module');
    expect(counterpartTestBaseName('Foo.ps1').candidates).toEqual(['Foo.Tests.ps1']);
    expect(counterpartTestBaseName('Foo.psd1').candidates).toEqual(['Foo.Tests.ps1']);
    expect(counterpartTestBaseName('Foo.Tests.ps1').candidates).toEqual(['Foo.ps1', 'Foo.psm1', 'Foo.psd1']);

    // Deduplicate duplicate It block IDs
    const dupTests = discoverPesterTests(parse("Describe 'S' { It 'same' { 1 }; It 'same' { 2 } }"));
    expect(dupTests[0].children.map((c) => c.id)).toEqual(['S :: same', 'S :: same #2']);

    // NUnit XML Error/Inconclusive are NOT false-green + Expected/Actual extraction + numeric entities
    const results = parsePesterXml(`<test-results><test-case name="Suite.works" description="works" result="Success" time="0.015" /><test-case description="fails" result="Failure" time="0.02"><failure><message>Expected &#39;a&#39;, but got &#39;b&#39;.</message></failure></test-case><test-case description="errs" result="Error" time="0.01" /><test-case description="inc" result="Inconclusive" time="0.01" /></test-results>`);
    expect(results.length).toBe(4);
    expect(results[0].passed).toBe(true);
    expect(results[0].fullName).toBe('Suite.works');
    expect(results[1].passed).toBe(false);
    expect(results[1].message).toBe("Expected 'a', but got 'b'.");
    expect(results[1].expected).toBe('a');
    expect(results[1].actual).toBe('b');
    expect(results[2].passed).toBe(false);
    expect(results[2].skipped).toBe(false);
    expect(results[3].skipped).toBe(true);

    const cov = parseJaCoCoXml(`<report><package name="src/sub"><sourcefile name="SampleModule.psm1"><line nr="10" ci="3"/><line nr="11" ci="0"/></sourcefile></package></report>`);
    expect(cov.get('src/sub/SampleModule.psm1')?.length).toBe(2);
  });

  it('parses OpenPS + Speedscope evented profiles, PSScriptAnalyzer JSON, authenticated DAP, and runtimes', () => {
    // Handles UTF-8 BOM in profile JSON (PS 5.1 Out-File compatibility)
    const prof = parseProfileJson('\uFEFF' + JSON.stringify({
      functions: [{ name: 'Get-User', file: 'SampleModule.psm1', line: 10, calls: 4, selfMs: 12.5, inclusiveMs: 25 }],
    }));
    expect(prof?.functions.length).toBe(1);
    expect(formatDurationUs(prof!.functions[0].selfUs)).toBe('12.5 ms');

    // Speedscope evented profile (O/C events)
    const evented = parseProfileJson(JSON.stringify({
      shared: { frames: [{ name: 'Main', file: 'a.ps1', line: 1 }, { name: 'Helper', file: 'a.ps1', line: 10 }] },
      profiles: [{
        type: 'evented',
        unit: 'milliseconds',
        events: [
          { type: 'O', at: 0, frame: 0 },
          { type: 'O', at: 2, frame: 1 },
          { type: 'C', at: 7, frame: 1 },
          { type: 'C', at: 10, frame: 0 },
        ],
      }],
    }));
    expect(evented).toBeDefined();
    const mainFn = evented!.functions.find((f) => f.name === 'Main')!;
    const helperFn = evented!.functions.find((f) => f.name === 'Helper')!;
    expect(mainFn.inclusiveUs).toBe(10_000);
    expect(mainFn.selfUs).toBe(5_000);
    expect(helperFn.selfUs).toBe(5_000);
    expect(helperFn.callers[0].name).toBe('Main');

    const pssa = parseScriptAnalyzerJson(JSON.stringify([{
      ScriptPath: 'a.ps1', RuleName: 'PSAvoidUsingCmdletAliases', Severity: 'Warning', Message: "'gci' is an alias", Line: 3, Column: 1,
      SuggestedCorrections: [{ StartLineNumber: 3, StartColumnNumber: 1, EndLineNumber: 3, EndColumnNumber: 4, Text: 'Get-ChildItem', Description: 'Replace gci with Get-ChildItem' }],
    }]));
    expect(pssa.length).toBe(1);
    expect(pssa[0].line).toBe(2);
    expect(pssa[0].corrections?.[0].text).toBe('Get-ChildItem');
    expect(rewriteEdits('abc', 'aXc')).toEqual([{ start: 1, end: 2, newText: 'X' }]);

    const maps = [{ localRoot: 'C:\\repo', remoteRoot: '/app' }];
    expect(toRemotePath('C:\\repo\\src\\a.ps1', maps)).toBe('/app/src/a.ps1');
    expect(toLocalPath('/app/src/a.ps1', maps)).toBe('C:/repo/src/a.ps1');
    const boot = buildDebugBootstrap({ port: 9999, token: 'abc123', scriptPath: 'a.ps1', breakpoints: [{ file: 'a.ps1', line: 5 }], args: ['-Name', 'Ada'], stopOnEntry: true });
    expect(boot).toContain('Set-PSBreakpoint');
    expect(boot).toContain("token = 'abc123'");
    expect(boot).toContain('DebuggerStop');
    expect(boot).toContain('StepOver');
    expect(boot).toContain("-Name ''Ada''");

    expect(parsePwshVersionOutput('PowerShell 7.4.6')).toEqual({ version: '7.4.6', isPreview: false });
    expect(parsePwshVersionOutput('PowerShell 7.5.0-preview.3')).toEqual({ version: '7.5.0-preview.3', isPreview: true });
    expect(classifyRuntimePath('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe').edition).toBe('Desktop');
    const sorted = sortRuntimes([
      { id: '1', label: 'WinPS', executable: 'powershell.exe', edition: 'Desktop', version: '5.1' },
      { id: '2', label: 'PS7 Preview', executable: 'pwsh-preview', edition: 'Core', version: '7.5.0-preview.1', isPreview: true },
      { id: '3', label: 'PS7 Store', executable: 'C:\\Users\\Me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe', edition: 'Core', version: '7.4.6' },
      { id: '4', label: 'PS7 Direct', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', edition: 'Core', version: '7.4.6' },
    ] satisfies PsRuntimeInfo[], 'auto');
    expect(sorted[0].id).toBe('4');
  });

  it('handles incoming + outgoing move edits, filtered paste edits, folding/links/TODOs, globs, and dotted Bloom filter', () => {
    const doc = parse('. "$PSScriptRoot/Helpers.ps1"\n# TODO: check https://example.com\n#region A\nfunction F {\n    1\n}\n#endregion');
    const mv = moveReferenceEdits(doc, '/proj/Main.ps1', '/proj/Helpers.ps1', '/proj/Lib/Helpers.ps1');
    expect(mv.length).toBe(1);
    expect(mv[0].newText).toBe('"$PSScriptRoot/Lib/Helpers.ps1"');

    // Moved file's own outgoing relative paths update when moved into a subfolder, while absolute paths stay untouched
    const absDoc = parse("using module @{ ModuleName = './Lib.psm1'; ModuleVersion = '1.0' }\n. \"$PSScriptRoot/Helpers.ps1\"\n. \"C:\\Shared\\Tool.ps1\"");
    const outMv = movedFileOutgoingEdits(absDoc, '/proj/Main.ps1', '/proj/Sub/Main.ps1');
    expect(outMv.length).toBe(2);
    expect(outMv.some((e) => e.newText === "'../Lib.psm1'")).toBe(true);
    expect(outMv.some((e) => e.newText === '"$PSScriptRoot/../Helpers.ps1"')).toBe(true);

    // Paste only adds REFERENCED `using namespace`, preserves shebang, and rebases before dedup
    const from = parse('using namespace System.Text\nusing namespace System.IO\n$sb = [StringBuilder]::new()');
    const to = parse('#!/usr/bin/env pwsh\n$x = 1');
    const pe = pasteUsingEdits(from, '[StringBuilder]::new()', to);
    expect(pe.length).toBe(1);
    expect(pe[0].newText).toContain('using namespace System.Text');
    expect(pe[0].newText).not.toContain('System.IO');
    expect(applyEdits(to.text, pe).startsWith('#!/usr/bin/env pwsh\nusing namespace System.Text')).toBe(true);

    expect(foldingRanges(doc).length).toBeGreaterThanOrEqual(2);
    expect(selectionRanges(doc, 5).length).toBeGreaterThanOrEqual(2);
    expect(documentLinks(doc).some((l) => l.kind === 'url')).toBe(true);
    expect(todoMatches(doc, ['TODO']).length).toBe(1);

    const re = globToRegExp('**/*.{ps1,psm1}');
    expect(re.test('src/App.ps1')).toBe(true);
    expect(re.test('src/App.txt')).toBe(false);
    const braceStar = globToRegExp('{src/**,lib/**}/*.ps1');
    expect(braceStar.test('src/a/b/c.ps1')).toBe(true);
    expect(braceStar.test('other/c.ps1')).toBe(false);

    // Bloom filter supports dotted and hyphenated names
    const wf = wordFilter('Get-UserGreeting -Name $alice; Get-Foo.Bar');
    expect(mayMention(wf, 'get-usergreeting')).toBe(true);
    expect(mayMention(wf, '$ALICE')).toBe(true);
    expect(mayMention(wf, 'Get-Foo.Bar')).toBe(true);
    expect(mayMention(wf, 'NonExistentCmdlet999')).toBe(false);
  });

  it('keeps package.json, package.nls.json, and settings.ts schemas in exact 1:1 lockstep', () => {
    const pkgText = readFileSync(join(ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgText) as {
      contributes: { configuration: Array<{ properties: Record<string, unknown> }> };
    };
    const nls = JSON.parse(readFileSync(join(ROOT, 'package.nls.json'), 'utf8')) as Record<string, string>;

    for (const m of pkgText.matchAll(/"%([^%]+)%"/g)) {
      expect(m[1] in nls, `Missing package.nls.json key: ${m[1]}`).toBe(true);
    }

    const pkgKeys = pkg.contributes.configuration
      .flatMap((sec) => Object.keys(sec.properties))
      .map((k) => k.replace(/^openps\./, ''))
      .sort();
    const settingsSrc = readFileSync(join(ROOT, 'src/settings.ts'), 'utf8');
    const uiKeys = [...settingsSrc.matchAll(/key:\s*'([^']+)'/g)].map((m) => m[1]).sort();
    expect(uiKeys).toEqual(pkgKeys);
    expect(DIAGNOSTIC_CODES.length).toBe(12);
  });

  it('meets performance budgets on 1.5 MB generated file (parse + index + foldingRanges)', () => {
    const chunks: string[] = [];
    for (let i = 0; i < 15_000; i++) {
      chunks.push(`function Get-GenItem${i} { param([string]$Name) return "$Name-${i}" }`);
    }
    const bigSrc = chunks.join('\n');
    expect(bigSrc.length).toBeGreaterThan(950_000);

    const t0 = performance.now();
    const od = openDoc('file:///generated.ps1', bigSrc);
    const idx = new Index();
    idx.set(od.info);
    const elapsed = performance.now() - t0;
    expect(od.doc.errors).toEqual([]);
    expect(idx.symbolCount).toBeGreaterThanOrEqual(15_000);
    expect(elapsed).toBeLessThan(1000);

    const tFold = performance.now();
    const folds = foldingRanges(od.doc);
    expect(performance.now() - tFold).toBeLessThan(150);
    expect(folds).toBeDefined();
  });

  it('handles round-3 fixes: compile checks, non-module psd1 rejection, AST formatter safety, quick-fix guards, PS 5.1 bridges, XML, UNC, and nested globs', () => {
    const index = new Index();
    index.set(openDoc('file:///stubs/mgmt.ps1', readFileSync(join(ROOT, 'stubs/Microsoft.PowerShell.Management.ps1'), 'utf8'), true).info);

    // 1. New compile errors: bare try {}, trailing param comma, unbraced $obj?.Prop + Quick Fix
    const compDoc = openDoc('file:///r3c.ps1', 'try { 1 }\nfunction Get-A { param($a,) }\n$v = $obj?.Name');
    const cErrs = compileErrors(compDoc.doc);
    expect(cErrs.some((e) => e.message.includes('catch') || e.message.includes('finally'))).toBe(true);
    expect(cErrs.some((e) => e.message.includes('Trailing comma'))).toBe(true);
    const ncErr = cErrs.find((e) => e.message.includes('requires braces'))!;
    expect(ncErr).toBeDefined();
    const ncProb = { ...ncErr, code: 'compile' as const, severity: 'error' as const };
    const ncFix = codeActions(compDoc, ncProb, [ncProb], index).find((a) => a.title.includes('${obj}'))!;
    expect(applyEdits(compDoc.doc.text, ncFix.edits)).toContain('${obj}?.Name');

    // 2. PS 7.0 ForEach-Object -ThrottleLimit / -AsJob + AssignStmt & gating + &&/|| backports
    const vDoc = openDoc('file:///r3v.ps1', '1..3 | ForEach-Object -ThrottleLimit 2 { $_ }\n$j = Get-Process &\nWrite-Output a && Write-Output b');
    const vErrs51 = versionErrors(vDoc.doc, parsePsVersion('5.1'));
    expect(vErrs51.some((e) => e.message.includes('-ThrottleLimit'))).toBe(true);
    expect(vErrs51.some((e) => e.message.includes('&'))).toBe(true);
    const chainErr = vErrs51.find((e) => e.message.includes('&&'))!;
    const chainProb = { ...chainErr, code: 'ps-version' as const, severity: 'error' as const };
    const chainFix = codeActions(vDoc, chainProb, [chainProb], index).find((a) => a.title.includes('PowerShell 5.1'))!;
    expect(applyEdits(vDoc.doc.text, chainFix.edits)).toContain('if ($?)');

    // 3. DSC configuration exempt from unapproved-verb; $PSCmdlet triggers missing-cmdletbinding
    const dscDoc = parse('configuration WebServer { param($x) }\nfunction Get-Cmd { param($x) $PSCmdlet.ShouldProcess($x) }');
    const dscProbs = checkDoc(dscDoc, index);
    expect(dscProbs.some((p) => p.code === 'unapproved-verb')).toBe(false);
    expect(dscProbs.some((p) => p.code === 'missing-cmdletbinding')).toBe(true);

    // 4. Non-module .psd1 (PSScriptAnalyzerSettings.psd1) MUST NOT be classified as a module manifest
    const pssaCfg = parse("@{ Severity = @('Error', 'Warning'); IncludeDefaultRules = $true }");
    expect(parseManifestDoc(pssaCfg, 'PSScriptAnalyzerSettings.psd1')).toBeUndefined();

    // 5. Formatter Allman preserves `ForEach-Object {` sharing a line with structural `{`, and alignProperties ignores CLI `FOO=1`
    const fmtSrc = "if ($a) { $items | ForEach-Object {\n$_\n} }\n";
    const fmtAllman = formatPowerShell(fmtSrc, { braces: 'allman' });
    expect(fmtAllman).toBeDefined();
    expect(parse(fmtAllman!).errors).toEqual([]);
    expect(fmtAllman!).toContain('ForEach-Object {');

    const cliAlign = "docker run -e FOO=1 -e LONGER_VAR=2 img\n$h = @{\nA = 1\nLongerKey = 2\n}\n";
    const cliFmt = formatPowerShell(cliAlign, { alignProperties: true });
    expect(cliFmt).toBeDefined();
    expect(cliFmt!).toContain('docker run -e FOO=1 -e LONGER_VAR=2 img');
    expect(cliFmt!).toContain('A         = 1');

    // 6. Single-line empty-catch emits `{ <# Intentionally ignored #> }`; typed `[string[]]$r = @()` skips List[object] fix
    const ecSingle = openDoc('file:///ec1.ps1', 'try { 1 } catch {}');
    const ecProbs = checkDoc(ecSingle.doc, index);
    const ecFix = codeActions(ecSingle, ecProbs[0], ecProbs, index).find((a) => a.title.includes('comment'))!;
    expect(applyEdits(ecSingle.doc.text, ecFix.edits)).toBe('try { 1 } catch { <# Intentionally ignored #> }');

    const typedArr = openDoc('file:///ta.ps1', '[string[]]$r = @()\nforeach ($i in 1..3) {\n    $r += $i\n}');
    const taProbs = checkDoc(typedArr.doc, index);
    expect(codeActions(typedArr, taProbs[0], taProbs, index).some((a) => a.title.includes('List[object]'))).toBe(false);

    // 7. Inline splat parenthesizes CommandExpr values and aborts when mutated between decl and splat
    const cmdSplat = openDoc('file:///cs.ps1', "$p = @{\n    Path = Get-Location\n}\nGet-ChildItem @p");
    const csAct = codeActions(cmdSplat, { start: cmdSplat.doc.text.indexOf('@p') + 1, end: cmdSplat.doc.text.indexOf('@p') + 2 }, [], index).find((a) => a.title.includes('Inline splat'))!;
    expect(applyEdits(cmdSplat.doc.text, csAct.edits)).toContain('Get-ChildItem -Path (Get-Location)');

    const mutSplat = openDoc('file:///ms.ps1', "$p = @{ Path = '.' }\n$p['Force'] = $true\nGet-ChildItem @p");
    expect(codeActions(mutSplat, { start: mutSplat.doc.text.indexOf('@p') + 1, end: mutSplat.doc.text.indexOf('@p') + 2 }, [], index).some((a) => a.title.includes('Inline splat'))).toBe(false);

    // 8. PS 5.1 bridge fixes: DAP uses CLR `FunctionName`, streams `output`, supports `expand`, `return ,$out`; Profiler stops `$__openps_sw`
    const dapBoot = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [] });
    expect(dapBoot).toContain('$fr.FunctionName');
    expect(dapBoot).toContain('Get-OpenPsChildren');
    expect(dapBoot).toContain("event = 'output'");
    expect(dapBoot).toContain('return ,$out');
    const profBoot = buildProfileBootstrap('a.ps1', 'out.json', [1, 2]);
    expect(profBoot).toContain('$__openps_sw.Stop()');
    expect(profBoot).toContain('$fr.FunctionName');

    // 9. Pester XML: `>` in attribute, CDATA, stack-trace file/line, and reversed JaCoCo attributes
    const pXml = parsePesterXml(`<test-results><test-case name="S.a > b" description="a > b" result="Failure" time="0.1"><failure><message><![CDATA[Expected &amp; literal]]></message><stack-trace>at &lt;ScriptBlock&gt;, C:\\repo\\App.Tests.ps1: line 42</stack-trace></failure></test-case></test-results>`);
    expect(pXml.length).toBe(1);
    expect(pXml[0].name).toBe('a > b');
    expect(pXml[0].message).toBe('Expected &amp; literal');
    expect(pXml[0].file).toBe('C:\\repo\\App.Tests.ps1');
    expect(pXml[0].line).toBe(42);
    const jCov = parseJaCoCoXml(`<report><package name="p"><sourcefile name="empty.ps1"/><sourcefile name="a.ps1"><line ci="2" nr="5"/></sourcefile></package></report>`);
    expect(jCov.get('p/a.ps1')).toEqual([{ line: 4, hits: 2 }]);

    // 10. Nested brace globs & UNC path preservation in move.ts
    const nestedGlob = globToRegExp('{a/{b,c},d}/*.ps1');
    expect(nestedGlob.test('a/b/x.ps1')).toBe(true);
    expect(nestedGlob.test('a/c/x.ps1')).toBe(true);
    expect(nestedGlob.test('d/x.ps1')).toBe(true);
    expect(nestedGlob.test('e/x.ps1')).toBe(false);

    const uncDoc = parse('. "$PSScriptRoot/Sub.ps1"');
    const uncEdits = moveReferenceEdits(uncDoc, '//server/share/Main.ps1', '//server/share/Sub.ps1', '//server/share/Lib/Sub.ps1');
    expect(uncEdits.length).toBe(1);
    expect(uncEdits[0].newText).toBe('"$PSScriptRoot/Lib/Sub.ps1"');
  });

  it('handles round-4 fixes: compile/version/checks/formatter/actions/bridges/pester/runtime/ranges/manifest/move/paste', () => {
    const index = new Index();
    index.set(openDoc('file:///stubs/mgmt.ps1', readFileSync(join(ROOT, 'stubs/Microsoft.PowerShell.Management.ps1'), 'utf8'), true).info);
    index.set(openDoc('file:///stubs/util.ps1', readFileSync(join(ROOT, 'stubs/Microsoft.PowerShell.Utility.ps1'), 'utf8'), true).info);

    // 1. Compile errors: UsingStmt in NamedBlock & mixing named blocks with bare statements
    const nbDoc = parse('function Test-Bad { process { using namespace System.IO } }\nfunction Test-Mix { $x = 1; end { 2 } }');
    const nbErrs = compileErrors(nbDoc);
    expect(nbErrs.some((e) => e.message.includes('top of a script'))).toBe(true);
    expect(nbErrs.some((e) => e.message.includes('begin/process/end/clean'))).toBe(true);

    // 2. Versions: skip numeric CLI args (`10s`, `2024_01_15`), flag PS 6.0+ `e/`u{...} and PS 7.0+ leading pipe; effectiveTargetVersionInfo
    const v51 = parsePsVersion('5.1');
    const cliDoc = parse('docker stop -t 10s web\nWrite-Host 2024_01_15');
    expect(versionErrors(cliDoc, v51)).toEqual([]);
    const escPipeDoc = parse('"`e[31mhi`u{1F600}"\nGet-Process\n| Select-Object -First 1');
    const epErrs = versionErrors(escPipeDoc, v51);
    expect(epErrs.some((e) => e.message.includes('`e'))).toBe(true);
    expect(epErrs.some((e) => e.message.includes('`u{'))).toBe(true);
    expect(epErrs.some((e) => e.message.includes('Leading pipe'))).toBe(true);
    const verInfo = effectiveTargetVersionInfo(parse('#Requires -Version 7.4\n1'), '', undefined, '7.5.0')!;
    expect(verInfo).toBeDefined();
    expect(verInfo.source).toBe('#Requires');
    expect(verInfo.version.major).toBe(7);
    expect(verInfo.version.minor).toBe(4);

    // 3. Checks: exempt `@($items) -ne $null`, `HashedPassword`, and array-addition when reassigned to scalar
    const cleanChecks = parse([
      '$filtered = @($items) -ne $null',
      'function Test-Auth { param([string]$HashedPassword, [string]$TestPassword) $HashedPassword; $TestPassword }',
      '$buf = @(); $buf = "scalar"; foreach ($i in 1..3) { $buf += $i }',
    ].join('\n'));
    const cp = checkDoc(cleanChecks, index);
    expect(cp.some((p) => p.code === 'null-on-right')).toBe(false);
    expect(cp.some((p) => p.code === 'plaintext-password')).toBe(false);
    expect(cp.some((p) => p.code === 'array-addition-in-loop')).toBe(false);

    // 4. Formatter: trailing backtick in comment does not continue, `}else {` splits, comment inside pipe preserves indent
    const cmtBt = "# Uses `$x`\n    $y = 1\n";
    expect(formatPowerShell(cmtBt)).toBe("# Uses `$x`\n$y = 1\n");
    const tightElse = "if ($a) {\n    1\n}else {\n    2\n}\n";
    const stroustrup = formatPowerShell(tightElse, { braces: 'stroustrup' })!;
    expect(stroustrup).toContain('}\nelse {');
    const pipeCmt = "Get-Process |\n    # keep going\n    Select-Object -First 1\n";
    expect(formatPowerShell(pipeCmt)).toBeUndefined();

    // 5. Actions: BOM preservation, inline splat static member parens + scope ref count, switch split in convert-to-splat,
    //    organizeUsings module order, missing-cmdletbinding without param(), trailing comma quick-fix, backport expr guard, invert if/else
    const bomDoc = openDoc('file:///bom.ps1', '\uFEFFfunction Test-NoParam { Write-Output 1 }');
    const bomProb = checkDoc(bomDoc.doc, index).find((p) => p.code === 'missing-cmdletbinding');
    // Force missing-cmdletbinding quick fix directly
    const syntheticMc = bomProb ?? { start: 1, end: 23, code: 'missing-cmdletbinding' as const, severity: 'warning' as const, message: '' };
    const mcFix = codeActions(bomDoc, syntheticMc, [syntheticMc], index).find((a) => a.title.includes('CmdletBinding'))!;
    const mcOut = applyEdits(bomDoc.doc.text, mcFix.edits);
    expect(mcOut.startsWith('\uFEFF')).toBe(true);
    expect(mcOut).toContain('[CmdletBinding()]');
    expect(mcOut).toContain('param()');

    const staticSplat = openDoc('file:///ss.ps1', "$p = @{ Encoding = [System.Text.Encoding]::UTF8 }\nGet-Content @p");
    const ssAct = codeActions(staticSplat, { start: staticSplat.doc.text.indexOf('@p') + 1, end: staticSplat.doc.text.indexOf('@p') + 2 }, [], index).find((a) => a.title.includes('Inline splat'))!;
    expect(applyEdits(staticSplat.doc.text, ssAct.edits)).toContain('-Encoding ([System.Text.Encoding]::UTF8)');

    const swSplat = openDoc('file:///swsp.ps1', "Get-ChildItem -Recurse '.' -Filter '*.ps1' -Force");
    const swAct = codeActions(swSplat, { start: 2, end: 5 }, [], index).find((a) => a.title.includes('splatting'))!;
    const swOut = applyEdits(swSplat.doc.text, swAct.edits);
    expect(swOut).toContain('Recurse = $true');
    expect(swOut).toContain("Get-ChildItem @childItemParams '.'");

    const ordUsing = openDoc('file:///ou.ps1', 'using module ./B.psm1\nusing module ./A.psm1\nusing namespace System.Text\nusing namespace System.IO\n');
    const ouEdits = organizeUsings(ordUsing.doc);
    expect(ouEdits).toBeDefined();
    const ouOut = applyEdits(ordUsing.doc.text, ouEdits!);
    expect(ouOut.indexOf('./B.psm1')).toBeLessThan(ouOut.indexOf('./A.psm1'));
    expect(ouOut.indexOf('System.IO')).toBeLessThan(ouOut.indexOf('System.Text'));

    const tcDoc = openDoc('file:///tcq.ps1', 'function Get-T { param($a,) }');
    const tcErr = compileErrors(tcDoc.doc).find((e) => e.message.includes('Trailing comma'))!;
    const tcProb = { ...tcErr, code: 'compile' as const, severity: 'error' as const };
    const tcFix = codeActions(tcDoc, tcProb, [tcProb], index).find((a) => a.title.includes('trailing comma'))!;
    expect(applyEdits(tcDoc.doc.text, tcFix.edits)).toBe('function Get-T { param($a) }');

    const exprCoal = openDoc('file:///ec.ps1', '$x = ($y ??= 1)');
    const ecVer = versionErrors(exprCoal.doc, v51).find((e) => e.message.includes('??='))!;
    const ecProb = { ...ecVer, code: 'ps-version' as const, severity: 'error' as const };
    expect(codeActions(exprCoal, ecProb, [ecProb], index).some((a) => a.title.includes('PowerShell 5.1'))).toBe(false);

    const invDoc = openDoc('file:///inv.ps1', 'if ($a)\n{\n    1\n}\n# keep\nelse\n{\n    2\n}');
    const invAct = codeActions(invDoc, { start: 0, end: 2 }, [], index).find((a) => a.title.includes('Invert'))!;
    expect(applyEdits(invDoc.doc.text, invAct.edits)).toContain('# keep');

    // 6. DAP & Profiler bridges: isolated Get-Variable, $__refTable, BeginInvoke + $__syncLock, deferBreakpoints, path mappings, shared profiler state
    const dapDeferred = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [], deferBreakpoints: true });
    expect(dapDeferred).toContain('& { Get-Variable -Scope 1 -ErrorAction SilentlyContinue }');
    expect(dapDeferred).toContain('$__refTable');
    expect(dapDeferred).toContain('BeginInvoke($null, $__outCol)');
    expect(dapDeferred).toContain('$__syncLock');
    expect(dapDeferred).toContain("cmd -eq 'start'");
    expect(toRemotePath('C:\\proj\\sub\\a.ps1', [
      { localRoot: 'C:\\proj', remoteRoot: '/' },
      { localRoot: 'C:\\proj\\sub', remoteRoot: '/app' },
    ])).toBe('/app/a.ps1');
    expect(toLocalPath('/a.ps1', [{ localRoot: 'C:\\proj', remoteRoot: '/' }])).toBe('C:/proj/a.ps1');

    const profBoot = buildProfileBootstrap('a.ps1', 'out.json', [1, 2, 3]);
    expect(profBoot).toContain('$__openps_state');
    expect(profBoot).toContain("Set-PSBreakpoint -Script 'a.ps1' -Line @(1, 2, 3)");

    // 7. Pester, runtime helpers, ranges, manifest, helpdoc, move/paste
    const pesterDoc = parse("& { Describe 'Outer' { It -Skip 'skips cleanly' { 1 | Should -Be 1 } } }");
    const discovered = discoverPesterTests(pesterDoc);
    expect(discovered.length).toBe(1);
    expect(discovered[0].children[0].name).toBe('skips cleanly');

    const pXmlV5 = parsePesterXml(`<test-results><test-case name="S.a" result="Failure" time="0"><failure><message>bad</message><stack-trace>at &lt;ScriptBlock&gt;, /repo/App.Tests.ps1:42</stack-trace></failure></test-case></test-results>`);
    expect(pXmlV5[0].file).toBe('/repo/App.Tests.ps1');
    expect(pXmlV5[0].line).toBe(42);
    expect(parseJaCoCoXml('<report><package name="empty"/><package name="p"><sourcefile name="a.ps1"><line nr="3" ci="1"/></sourcefile></package></report>').get('p/a.ps1')).toEqual([{ line: 2, hits: 1 }]);

    expect(escapePsSingle("a'b\u2018c\u2019d")).toBe("a''b\u2018\u2018c\u2019\u2019d");
    expect(stripClixml('#< CLIXML\r\n<Objs Version="1.1"><S S="Error">boom_x000A_</S></Objs>')).toBe('boom');
    const sortedRts = sortRuntimes([
      { id: 'wa', executable: 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe', edition: 'Core', version: '7.4.2', isPreview: false, label: 'a' },
      { id: 'pf', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', edition: 'Core', version: '7.4.10', isPreview: false, label: 'b' },
    ]);
    expect(sortedRts[0].version).toBe('7.4.10');

    // Inline `#region` is ignored by foldingRanges; dynamic Join-Path aborts link extraction
    const foldDoc = parse('$x = 1 #region inline\n#endregion\n');
    expect(foldingRanges(foldDoc).some((f) => f.kind === 'region')).toBe(false);
    const dynLinkDoc = parse('. (Join-Path $PSScriptRoot "$name.ps1")');
    expect(documentLinks(dynLinkDoc)).toEqual([]);

    // Colon `#Requires` syntax + empty `.PARAMETER` recorded
    const reqs = parseRequires(parse('#Requires -Version:7.4 -PSEdition:Core\n').comments);
    expect(reqs.version).toBe('7.4');
    expect(reqs.psEdition).toBe('Core');
    const helpDoc = parse('<#\n.SYNOPSIS\nHi\n.PARAMETER Foo\n#>\n#region Test\nfunction Get-H { param($Foo) }');
    const helpComment = findHelpComment(helpDoc.comments, helpDoc.text, helpDoc.root.statements[0].start);
    expect(helpComment).toBeDefined();
    expect(parseHelpComment(helpComment!.text)?.params.has('foo')).toBe(true);

    // Move & paste support `.psd1` and dotfile relative paths
    const psdMove = moveReferenceEdits(parse('using module ./MyMod.psd1'), 'C:/repo/Main.ps1', 'C:/repo/MyMod.psd1', 'C:/repo/Sub/MyMod.psd1');
    expect(psdMove.length).toBe(1);
    expect(psdMove[0].newText).toBe('./Sub/MyMod.psd1');
    const psdPaste = pasteUsingEdits(
      parse('using module ./MyMod.psd1\nGet-Widget'),
      'Get-Widget',
      parse('Write-Output 1\n'),
      undefined,
      'C:/repo/Src.ps1',
      'C:/repo/Dest.ps1',
    );
    expect(psdPaste.some((e) => e.newText.includes('using module ./MyMod.psd1'))).toBe(true);

    // 8. BOM-aware UTF-16 LE / UTF-16 BE / UTF-8 decoding + DSL alias exemption
    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('@{ RootModule = "A.psm1" }', 'utf16le')]);
    expect(decodeTextBuffer(utf16Le)).toBe('@{ RootModule = "A.psm1" }');
    const utf16BePayload = Buffer.from('@{ A = 1 }', 'utf16le');
    for (let i = 0; i < utf16BePayload.length; i += 2) {
      const tmp = utf16BePayload[i];
      utf16BePayload[i] = utf16BePayload[i + 1];
      utf16BePayload[i + 1] = tmp;
    }
    expect(decodeTextBuffer(Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BePayload]))).toBe('@{ A = 1 }');
    expect(decodeTextBuffer(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('$x = 1', 'utf8')]))).toBe('$x = 1');

    const dslDoc = openDoc('file:///dsl.ps1', 'function Add-BuildTask { param($Name) }\nSet-Alias task Add-BuildTask\ntask Clean\ngci .');
    index.set(dslDoc.info);
    const dslAliasProbs = checkDoc(dslDoc.doc, index).filter((p) => p.code === 'alias-usage');
    expect(dslAliasProbs.length).toBe(1);
    expect(dslDoc.doc.text.slice(dslAliasProbs[0].start, dslAliasProbs[0].end)).toBe('gci');
    expect(expandAllAliases(dslDoc.doc, index).length).toBe(1);

    // 9. Script runner helpers: formatRunCommand, splitPsArgs, nextExecutableLine
    expect(formatRunCommand({ scriptPath: "C:\\My Scripts\\Bob's.ps1", args: '-Env Prod -WhatIf', cwd: 'C:\\My Scripts', clear: true }))
      .toBe("Clear-Host; Push-Location -LiteralPath 'C:\\My Scripts'; try { & 'C:\\My Scripts\\Bob''s.ps1' -Env Prod -WhatIf } finally { Pop-Location }");
    expect(formatRunCommand({ scriptPath: '/tmp/a.ps1', dotSource: true })).toBe(". '/tmp/a.ps1'");
    expect(splitPsArgs(`-Name 'Ada ''L'' Lovelace' -Tag "hello world" -Count 3`)).toEqual([
      '-Name',
      "Ada 'L' Lovelace",
      '-Tag',
      'hello world',
      '-Count',
      '3',
    ]);
    expect(nextExecutableLine(['$a = 1', '', '  # comment', '<#', 'block', '#>', '  $b = 2'], 0)).toBe(6);
    expect(nextExecutableLine(['$a = 1', '  # only comment'], 0)).toBeUndefined();

    // 10. Multi-version PowerShell discovery, labels, side-by-side dirs, and #Requires compatibility matching
    const x86Core = classifyRuntimePath('C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe');
    expect(x86Core.arch).toBe('x86');
    expect(formatRuntimeLabel({ ...x86Core, version: '7.5.0' })).toBe('PowerShell 7.5.0 (Core, x86)');
    expect(classifyRuntimePath('C:\\Users\\u\\scoop\\shims\\pwsh.exe').source).toBe('Scoop');
    expect(classifyRuntimePath('C:\\Users\\u\\.dotnet\\tools\\pwsh.exe').source).toBe('.NET Tool');
    expect(classifyRuntimePath('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe').source).toBe('MSIX / Store');
    expect(classifyRuntimePath('C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\pwsh.exe').source).toBe('WinGet');
    expect(classifyRuntimePath('C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\Microsoft.PowerShellPreview_8wekyb3d8bbwe\\pwsh.exe').isPreview).toBe(true);
    expect(classifyRuntimePath('/opt/homebrew/bin/pwsh').arch).toBe('arm64');
    expect(sideBySideSearchDirs('win32', { ProgramFiles: 'C:\\Program Files' })).toContain('C:\\Program Files\\PowerShell');
    expect(sideBySideSearchDirs('linux', {})).toContain('/opt/microsoft/powershell');
    const winPaths = wellKnownRuntimePaths('win32', {
      ProgramFiles: 'C:\\Program Files (x86)',
      ProgramW6432: 'C:\\Program Files',
      USERPROFILE: 'C:\\User',
      ProgramData: 'C:\\ProgramData',
    });
    expect(winPaths).toContain('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    expect(winPaths).toContain('C:\\User\\AppData\\Local\\Programs\\PowerShell\\7\\pwsh.exe');
    expect(winPaths).toContain('C:\\User\\AppData\\Local\\Microsoft\\WinGet\\Links\\pwsh.exe');
    expect(winPaths).toContain('C:\\User\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe');
    expect(winPaths).toContain('C:\\ProgramData\\scoop\\shims\\pwsh.exe');
    expect(winPaths.some((p) => p.includes('pwsh-preview.exe'))).toBe(true);
    expect(sideBySideSearchDirs('win32', {
      ProgramFiles: 'C:\\Program Files (x86)',
      ProgramW6432: 'C:\\Program Files',
      USERPROFILE: 'C:\\User',
    })).toEqual(expect.arrayContaining([
      'C:\\Program Files\\PowerShell',
      'C:\\User\\AppData\\Local\\Programs\\PowerShell',
    ]));

    const regSample = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions\\guid-1',
      '    InstallLocation    REG_SZ    D:\\Tools\\PowerShell\\7\\',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions\\guid-2',
      '    InstallLocation    REG_EXPAND_SZ    %ProgramFiles%\\PowerShell\\7-preview\\',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe',
      '    (Default)    REG_SZ    "E:\\Custom PS\\pwsh.exe"',
      '    (Default)    REG_SZ    \\\\evil\\share\\pwsh.exe',
      '    (Default)    REG_EXPAND_SZ    %MISSING_VAR%\\pwsh.exe',
    ].join('\r\n');
    expect(parseWindowsRegistryRuntimePaths(regSample, { ProgramFiles: 'C:\\Program Files' })).toEqual([
      'D:\\Tools\\PowerShell\\7\\pwsh.exe',
      'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
      'C:\\Program Files\\PowerShell\\7-preview\\pwsh-preview.exe',
      'E:\\Custom PS\\pwsh.exe',
    ]);

    const installed: PsRuntimeInfo[] = [
      { id: 'ps51', label: 'Windows PowerShell 5.1 (Desktop)', executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', edition: 'Desktop', version: '5.1' },
      { id: 'ps74', label: 'PowerShell 7.4.6 (Core)', executable: 'C:\\Program Files\\PowerShell\\7.4\\pwsh.exe', edition: 'Core', version: '7.4.6' },
      { id: 'ps75', label: 'PowerShell 7.5.0 (Core)', executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', edition: 'Core', version: '7.5.0' },
      { id: 'ps76p', label: 'PowerShell 7.6.0-preview.1 (Preview)', executable: 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe', edition: 'Core', version: '7.6.0-preview.1', isPreview: true },
    ];
    const req7 = parseRequires(parse('#Requires -Version 7.4\n').comments);
    expect(checkRuntimeCompatibility(installed[0], req7).compatible).toBe(false);
    expect(checkRuntimeCompatibility(installed[2], req7).compatible).toBe(true);
    expect(findBestMatchingRuntime(installed, req7)?.version).toBe('7.5.0');
    const reqDesk = parseRequires(parse('#Requires -PSEdition Desktop\n').comments);
    expect(checkRuntimeCompatibility(installed[2], reqDesk).compatible).toBe(false);
    expect(findBestMatchingRuntime(installed, reqDesk)?.edition).toBe('Desktop');
  });

  it('hardens Service walkers, glob NFA, type normalization, Speedscope parser, DAP stream drain, and Index.clear against crashes/ReDoS/leaks', () => {
    // 1. All iterative Service walkers + Pester discovery survive 8,000-deep left-associative binary chain without stack overflow
    const deepExpr = '1' + ' + 1'.repeat(8000);
    const deepSrc = `function Get-Deep { param($p) $x = ${deepExpr}; $x }\nclass Box { [int] Eval() { return ${deepExpr} } }\n$b = [Box]::new()\n$b.Eval()\nGet-Deep -p 1\n`;
    const deepOpen = openDoc('file:///deep.ps1', deepSrc);
    const idx = new Index();
    idx.set(deepOpen.info);
    const svc = new Service(idx);
    expect(svc.localsIn(deepOpen, deepOpen.doc.root).size).toBeGreaterThanOrEqual(1);
    expect(svc.semanticTokens(deepOpen).length).toBeGreaterThan(0);
    expect(svc.inlayHints(deepOpen, 0, deepSrc.length, { parameterNames: 'all', variableTypes: true, pipelineTypes: true })).toBeDefined();
    const fnSym = deepOpen.info.symbols.find((s) => s.name === 'Get-Deep')!;
    const methodSym = deepOpen.info.symbols.find((s) => s.kind === 'method' && s.name === 'Eval')!;
    const varSym = deepOpen.info.symbols.find((s) => s.kind === 'variable' && s.name === 'b')!;
    const paramOff = deepSrc.indexOf('$p') + 1;
    const paramTarget = svc.resolve(deepOpen, paramOff)!;
    expect(svc.referencesInDoc(deepOpen, paramTarget).length).toBeGreaterThanOrEqual(2);
    expect(svc.referencesInDoc(deepOpen, { kind: 'sym', sym: methodSym, span: { start: 0, end: 1 } }).length).toBeGreaterThanOrEqual(2);
    expect(svc.referencesInDoc(deepOpen, { kind: 'sym', sym: varSym, span: { start: 0, end: 1 } }).length).toBeGreaterThanOrEqual(2);
    expect(svc.outgoingCalls(deepOpen, fnSym)).toEqual([]);
    expect(svc.incomingCallsInDoc(deepOpen, fnSym)).toEqual([]);
    expect(discoverPesterTests(deepOpen.doc)).toEqual([]);

    // 2. Glob NFA avoids exponential ReDoS and deep brace stack overflow while preserving glob matching
    const tGlob = performance.now();
    const evilGlob = globToRegExp('*a'.repeat(20) + 'b');
    expect(evilGlob.test('a'.repeat(60))).toBe(false);
    expect(globToRegExp('{'.repeat(5000) + 'a' + '}'.repeat(5000)).test('a')).toBe(false);
    expect(performance.now() - tGlob).toBeLessThan(100);
    const normalGlob = globToRegExp('**/{foo,bar}/*.ps1');
    expect(normalGlob.test('src/foo/test.ps1')).toBe(true);
    expect(normalGlob.test('src/baz/test.ps1')).toBe(false);

    // 3. normalizeTypeName caps deeply nested generic/array types cleanly
    const deepType = 'A['.repeat(5000) + 'int' + ']'.repeat(5000);
    expect(typeof normalizeTypeName(deepType)).toBe('string');

    // 4. Malformed Speedscope JSON (null samples/events/frames) never throws
    expect(parseProfileJson(JSON.stringify({
      shared: { frames: [null, { name: 'Ok', file: 'a.ps1', line: 1 }] },
      profiles: [{ type: 'sampled', unit: 'milliseconds', samples: [null, [1]], weights: [5, 10] }],
    }))?.functions.length).toBe(1);
    expect(parseProfileJson(JSON.stringify({
      shared: { frames: [{ name: 'Ok', file: 'a.ps1', line: 1 }] },
      profiles: [{ type: 'evented', unit: 'milliseconds', events: [null, { type: 'O', at: 0, frame: 0 }, { type: 'C', at: 5, frame: 0 }] }],
    }))?.functions.length).toBe(1);

    // 5. DAP bootstrap drains runspace streams with ReadAll() instead of retaining all emitted objects
    const dapBoot = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [] });
    expect(dapBoot).toContain('$__outCol.ReadAll()');
    expect(dapBoot).toContain('Streams.Error.ReadAll()');

    // 6. Linear-time URL link trimming, CLIXML stripping, unicode escape version check, and large hashtable formatting
    const tLin = performance.now();
    const urlDoc = parse('# https://example.com/' + ')'.repeat(4000) + '\n');
    expect(documentLinks(urlDoc).length).toBe(1);
    expect(stripClixml('#< CLIXML\n' + '<S S="Error">'.repeat(2000))).toBeDefined();
    expect(versionErrors(parse(`"${'`u{'.repeat(2000)}"`), parsePsVersion('5.1'))).toBeDefined();
    const bigHt = '@{\n' + Array.from({ length: 1500 }, (_, i) => `    k${i} = ${i}`).join('\n') + '\n}';
    expect(formatPowerShell(bigHt, { tabSize: 4, insertSpaces: true, alignProperties: true })).toBeDefined();
    expect(performance.now() - tLin).toBeLessThan(1000);

    // 7. detachString and Index.clear release references cleanly
    const parent = 'x'.repeat(10_000) + 'Get-SampleName';
    expect(detachString(parent.slice(10_000))).toBe('Get-SampleName');
    idx.clear();
    expect(idx.files.size).toBe(0);
    expect(idx.symbolCount).toBe(0);
  });

  it('hardens Round-2 ReDoS, overlapping edits, empty symbols, hostile JSON, and O(N^2) hot paths', () => {
    const t0 = performance.now();

    // 1. Help comment multiline blank-line ReDoS eliminated in helpdoc and actions
    const blankHelp = '<#\n' + '\n'.repeat(15_000) + 'hello\n#>\nfunction Get-BlankHelp { param($X) }';
    const helpOpen = openDoc('file:///blank-help.ps1', blankHelp);
    expect(findHelpComment(helpOpen.doc.comments, helpOpen.doc.text, helpOpen.doc.root.statements[0].start)).toBeDefined();
    expect(parseHelpComment('<#\n' + '\n'.repeat(15_000) + '#>')).toBeUndefined();
    expect(codeActions(helpOpen, { start: 0, end: 1 }, [], new Index())).toBeDefined();

    // 2. Pester Expected: ReDoS eliminated and duplicate It names remain linear & unique
    const evilXml = `<test-results><test-case name="T1" result="Failure"><failure><message>${'Expected: '.repeat(1500)}</message></failure></test-case></test-results>`;
    const xmlRes = parsePesterXml(evilXml);
    expect(xmlRes.length).toBe(1);
    const dupPester = 'Describe "D" {\n' + 'It "same" { }\n'.repeat(1200) + '}';
    const pesterNodes = discoverPesterTests(parse(dupPester, 'file:///dup.tests.ps1'));
    const childIds = new Set(pesterNodes[0].children.map((c) => c.id));
    expect(childIds.size).toBe(1200);

    // 3. Nested `$r += ($r += $x)` never emits overlapping edits, and loop `$r +=` fixes are deduplicated
    const nestedLoopSrc = 'function Test-Nested { $r = @(); foreach ($x in 1..3) { $r += ($r += $x) } }';
    const nestedOpen = openDoc('file:///nested.ps1', nestedLoopSrc);
    const nestedIdx = new Index();
    nestedIdx.set(nestedOpen.info);
    const nestedProblems = checkDoc(nestedOpen.doc, nestedIdx);
    const nestedActs = codeActions(nestedOpen, { start: 0, end: nestedLoopSrc.length }, nestedProblems, nestedIdx);
    expect(nestedActs.filter((a) => a.title.includes('List[object]'))).toEqual([]);

    const manyLoopSrc = 'function Test-Many {\n$r = @()\nforeach ($x in 1..3) {\n' + '$r += $x\n'.repeat(250) + '}\n}';
    const manyOpen = openDoc('file:///many.ps1', manyLoopSrc);
    const manyIdx = new Index();
    manyIdx.set(manyOpen.info);
    const manyProblems = checkDoc(manyOpen.doc, manyIdx);
    const manyActs = codeActions(manyOpen, { start: 0, end: manyLoopSrc.length }, manyProblems, manyIdx);
    expect(manyActs.filter((a) => a.title.includes('List[object]')).length).toBe(1);

    // 4. Malformed function without `{` never produces invalid out-of-bounds edits
    const malformedFn = openDoc('file:///malformed.ps1', 'function Foo($a)');
    const malformedActs = codeActions(malformedFn, { start: 0, end: 12 }, [], new Index());
    expect(malformedActs.filter((a) => a.title.includes('advanced function'))).toEqual([]);

    // 5. findFollowingFunction completion scan with huge whitespace + many functions stays O(N)
    const wsFnSrc = '<# ' + ' '.repeat(20_000) + '#>\n$x = 1\n' + 'function Get-Fn { }\n'.repeat(500);
    const wsOpen = openDoc('file:///wsfn.ps1', wsFnSrc);
    const wsSvc = new Service(new Index());
    const tComp = performance.now();
    wsSvc.complete(wsOpen, 3);
    expect(performance.now() - tComp).toBeLessThan(150);

    // 6. Empty-named variables/properties (`${}`) are never emitted into symbols
    const emptySymOpen = openDoc('file:///empty-sym.ps1', '${} = 1\nclass C { ${} }\n');
    expect(emptySymOpen.info.symbols.every((s) => s.name.length > 0)).toBe(true);

    // 7. Malformed empty-authority URLs and overly long URLs are rejected by documentLinks
    const badUrlDoc = parse(`# https:////broken\n# https://example.com/${'a'.repeat(3000)}\n# https://example.com/ok\n`);
    const links = documentLinks(badUrlDoc);
    expect(links.map((l) => l.target)).toEqual(['https://example.com/ok']);

    // 8. Hostile `{ toString: 1 }` payloads never throw TypeError in PSScriptAnalyzer or Profiler parsers
    expect(() => parseScriptAnalyzerJson(JSON.stringify([{
      RuleName: { toString: 1 },
      Message: { toString: 1 },
      Severity: { toString: 1 },
      Line: 1,
      Column: 1,
      SuggestedCorrections: [{ Description: { toString: 1 }, Text: { toString: 1 } }],
    }]))).not.toThrow();
    expect(() => parseProfileJson(JSON.stringify({
      version: 1,
      totalUs: 10,
      functions: [{ name: { toString: 1 }, file: { toString: 1 }, line: 1, calls: 1, selfUs: 10, totalUs: 10, callers: [{ name: { toString: 1 } }] }],
    }))).not.toThrow();
    expect(() => parseProfileJson(JSON.stringify({
      shared: { frames: [{ name: { toString: 1 }, file: { toString: 1 }, line: 1 }] },
      profiles: [{ type: 'sampled', unit: { toString: 1 }, samples: [[0]], weights: [5] }],
    }))).not.toThrow();

    // 9. formatOnTypeLine skips tooDeep documents and caps indentation depth
    const deepIndentDoc = parse('{'.repeat(5000) + '\n$x');
    expect(formatOnTypeLine(deepIndentDoc, 1, { tabSize: 4, insertSpaces: true })).toBeUndefined();
    const wideIndentDoc = parse('{'.repeat(100) + '\n$x');
    const wideEdit = formatOnTypeLine(wideIndentDoc, 1, { tabSize: 4, insertSpaces: true });
    expect(wideEdit?.newText.length ?? 0).toBeLessThanOrEqual(64 * 4);

    // 10. Suppression lookup (binary search) + Levenshtein verb short-circuit + duplicate alias re-index + manifest RequiredModules
    const supSrc = Array.from({ length: 400 }, (_, i) => (
      `[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingCmdletAliases', '')]\nfunction Get-Sup${i} { gci }`
    )).join('\n') + '\nfunction ' + 'A'.repeat(200) + '-Thing {}';
    const supOpen = openDoc('file:///sup.ps1', supSrc);
    const supIdx = new Index();
    supIdx.set(supOpen.info);
    expect(checkDoc(supOpen.doc, supIdx).filter((p) => p.code === 'alias-usage')).toEqual([]);

    const dupAliasSrc = 'function Get-Item {}\n' + Array.from({ length: 800 }, () => `Set-Alias -Name mydup -Value Get-Item`).join('\n');
    const dupAliasOpen = openDoc('file:///dupalias.ps1', dupAliasSrc);
    const dupIdx = new Index();
    dupIdx.set(dupAliasOpen.info);
    dupIdx.set(dupAliasOpen.info);
    expect(dupIdx.resolveCommand('mydup')?.sym.name).toBe('Get-Item');

    const bigManifestSrc = `@{\nRootModule = 'Big.psm1'\nRequiredModules = @(\n${Array.from({ length: 400 }, (_, i) => `'Mod${i}'`).join(',\n')}\n)\n}`;
    const bigManifest = parseManifestDoc(parse(bigManifestSrc, 'file:///Big.psd1'), 'Big.psd1');
    expect(bigManifest?.requiredModules.length).toBe(400);

    // 11. DAP & Profiler PowerShell bootstrap hardening checks
    const dapBoot = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [] });
    expect(dapBoot).toContain('Pump-OpenPsSocket');
    expect(dapBoot).toContain('Read-OpenPsLine');
    expect(dapBoot).toContain('Emit-OpenPsStreamBatch');
    expect(dapBoot).toContain('4096');
    const profBoot = buildProfileBootstrap('a.ps1', 'out.json', [1]);
    expect(profBoot).toContain('4000');
    expect(profBoot).toContain('-Compress');

    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('hardens Round-3 prototype lookups, formatter switch OOM, duplicate aliases, rename quotes, JSON/JaCoCo bounds, and DAP', () => {
    const t0 = performance.now();

    // 1. Prototype-hostile names (`constructor`, `__proto__`) never crash Service, Paste, or Checks
    const protoOpen = openDoc(
      'file:///proto.ps1',
      'class constructor { [int]$x }\nenum __proto__ { A }\nfunction constructor-Foo {}\nfunction __proto__-Bar {}\n[Diagnostics.CodeAnalysis.SuppressMessageAttribute("constructor", "")]\n$z = [c',
    );
    const protoIdx = new Index();
    protoIdx.set(protoOpen.info);
    const protoSvc = new Service(protoIdx);
    expect(() => protoSvc.complete(protoOpen, protoOpen.doc.text.length)).not.toThrow();
    const protoProblems = checkDoc(protoOpen.doc, protoIdx);
    expect(protoProblems.every((p) => !p.message.includes('[native code]') && !p.message.includes('[object Object]'))).toBe(true);

    const pasteFrom = parse('using namespace constructor\nusing namespace __proto__\n[Foo]$x = 1\n', 'file:///pfrom.ps1');
    const pasteTo = parse('', 'file:///pto.ps1');
    expect(() => pasteUsingEdits(pasteFrom, '[Foo]$x = 1', pasteTo, protoIdx)).not.toThrow();

    // 2. Duplicate `[Alias(...)]` extraction deduplicated when param(...) is present
    const aliasOpen = openDoc('file:///alias-dedup.ps1', 'function Get-Stuff {\n[Alias("gs", "stuff")]\nparam($Path)\n}\n');
    const aliasSym = aliasOpen.info.symbols.find((s) => s.name === 'Get-Stuff');
    expect(aliasSym?.aliases).toEqual(['gs', 'stuff']);
    expect(aliasOpen.info.aliases.length).toBe(2);

    // 3. Quoted module-qualified call rename span targets only the command name inside quotes
    const modCallSrc = "function Get-Foo {}\n& 'MyMod\\Get-Foo'\n";
    const modCallOpen = openDoc('file:///modcall.ps1', modCallSrc);
    const modCallIdx = new Index();
    modCallIdx.set(modCallOpen.info);
    const modCallSvc = new Service(modCallIdx);
    const fooSym = modCallOpen.info.symbols.find((s) => s.name === 'Get-Foo')!;
    const fooRefs = modCallSvc.referencesInDoc(modCallOpen, { kind: 'sym', sym: fooSym, span: { start: 0, end: 1 } });
    expect(fooRefs.map((r) => modCallSrc.slice(r.start, r.end))).toEqual(['Get-Foo', 'Get-Foo']);

    // 4. Hover uses dynamic backtick fences so triple backticks in literals do not break out
    const fenceSrc = "$x = '```'\n$x\n";
    const fenceOpen = openDoc('file:///fence.ps1', fenceSrc);
    const fenceSvc = new Service(new Index());
    const fenceHover = fenceSvc.hover(fenceOpen, fenceSrc.lastIndexOf('$x') + 1);
    expect(fenceHover?.markdown).toContain('````powershell');

    // 5. Valid zero-error switch bareword `a(` does not OOM formatter, and invalid tabSize never throws
    const switchSrc = 'switch ($x) {\n' + 'a( {}\n'.repeat(12_000) + '}\n';
    const switchFmt = formatPowerShell(switchSrc, { tabSize: 4, insertSpaces: true });
    expect((switchFmt?.length ?? 0)).toBeLessThan(2_000_000);
    expect(() => formatPowerShell('$x=1\n', { tabSize: -1 })).not.toThrow();
    expect(() => formatPowerShell('$x=1\n', { tabSize: Infinity })).not.toThrow();

    // 6. Hostile `{ toString: 1, valueOf: 1 }` and `1e309` (Infinity) in PSScriptAnalyzer / Profile / JaCoCo
    const pssaBad = parseScriptAnalyzerJson(JSON.stringify([
      { Message: 'm1', Severity: { toString: 1, valueOf: 1 }, Line: { toString: 1, valueOf: 1 }, Column: 1e309 },
      { Message: 'm2', Severity: 'Warning', Line: 1e309, Column: -5 },
    ]));
    expect(pssaBad.length).toBe(2);
    expect(pssaBad.every((d) => Number.isFinite(d.line) && d.line >= 0 && Number.isFinite(d.column) && d.column >= 0)).toBe(true);

    const profBad = parseProfileJson(JSON.stringify({
      functions: [{ name: 'f', selfUs: { toString: 1, valueOf: 1 }, line: 1e309, calls: -1 }],
    }));
    expect(profBad?.totalUs).toBe(0);
    expect(profBad?.functions[0].line).toBe(0);

    const ssBad = parseProfileJson(JSON.stringify({
      shared: { frames: [{ name: 'f', file: 'a.ps1', line: 1 }] },
      profiles: [{ type: 'evented', unit: 'milliseconds', events: [{ type: 'O', at: 1e309, frame: 0 }, { type: 'C', at: 1e309, frame: 0 }] }],
    }));
    expect(Number.isFinite(ssBad?.totalUs ?? NaN)).toBe(true);
    expect(Number.isNaN(ssBad?.totalUs ?? NaN)).toBe(false);

    const covBad = parseJaCoCoXml('<report><sourcefile name="a.ps1"><line nr="bad" ci="1"/><line nr="0" ci="-5"/><line nr="1e400" ci="NaN"/><line nr="5" ci="2"/></sourcefile></report>');
    expect(covBad.get('a.ps1')).toEqual([{ line: 4, hits: 2 }]);

    // 7. Suppression O(log K) lookup (no backward scan) + SubtypeMap O(K) dedup
    const nestedSup = "[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingCmdletAliases', '')]\nfunction Test-Outer {\n"
      + "[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingCmdletAliases', '')]$a = 1\n".repeat(1500)
      + 'gci\n'.repeat(1500)
      + '}\n';
    const nestedSupOpen = openDoc('file:///nested-sup.ps1', nestedSup);
    const nestedSupIdx = new Index();
    nestedSupIdx.set(nestedSupOpen.info);
    expect(checkDoc(nestedSupOpen.doc, nestedSupIdx).filter((p) => p.code === 'alias-usage')).toEqual([]);

    const subSrc = 'class Base {}\n' + Array.from({ length: 1500 }, (_, i) => `class Sub${i} : Base {}`).join('\n');
    const subOpen = openDoc('file:///subs.ps1', subSrc);
    const subIdx = new Index();
    subIdx.set(subOpen.info);
    expect(subIdx.directSubtypesOf('Base').length).toBe(1500);

    // 8. Move case-sensitivity alignment (case-sensitive on Linux, case-insensitive on Windows/macOS)
    const mvDoc = parse('. ./Helper.ps1\n', 'file:///proj/Main.ps1');
    expect(moveReferenceEdits(mvDoc, '/proj/Main.ps1', '/proj/helper.ps1', '/proj/sub/helper.ps1', true)).toEqual([]);
    expect(moveReferenceEdits(mvDoc, '/proj/Main.ps1', '/proj/helper.ps1', '/proj/sub/helper.ps1', false).length).toBe(1);

    // 9. BOM / UTF-16 encoding detection and lossless round-trip
    for (const enc of ['utf8', 'utf8-bom', 'utf16le', 'utf16be'] as const) {
      const buf = encodeTextBuffer('$greeting = "héllo"\n', enc);
      expect(detectTextEncoding(buf)).toBe(enc);
      expect(decodeTextBuffer(buf)).toBe('$greeting = "héllo"\n');
    }

    // 10. DAP bootstrap Round-3 invariants
    const dapBoot = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [], deferBreakpoints: true });
    expect(dapBoot).toContain('System.Collections.ICollection');
    expect(dapBoot).toContain('System.Collections.IEnumerable');
    expect(dapBoot).toContain('$__sock.Poll(0, [System.Net.Sockets.SelectMode]::SelectRead)');
    expect(dapBoot).toContain('if ($null -eq $__rawInit) { return }');
    expect(dapBoot).toContain('$script:__terminated');
    expect(dapBoot).toContain('Register-OpenPsRef $res[0]');
    expect(dapBoot).toContain('$__initBpsByFile');

    expect(performance.now() - t0).toBeLessThan(2500);
  });

  it('hardens Round-4 refactorings, version checks, move/runtime/pester/profile/dap/signatureHelp fixes', () => {
    const idx = new Index();

    // 1. Extract to local variable never hoists outside function body and merges overlapping column-0 edits
    const fnSrc = 'function Test-Scope {\n    Get-Date\n}\n';
    const fnOpen = openDoc('file:///r4-scope.ps1', fnSrc);
    const lineStart = fnSrc.indexOf('    Get-Date');
    const lineEnd = lineStart + '    Get-Date'.length;
    const extInFn = codeActions(fnOpen, { start: lineStart, end: lineEnd }, [], idx)
      .find((a) => a.title.includes('Extract to local variable'));
    expect(extInFn).toBeDefined();
    const appliedFn = applyEdits(fnSrc, extInFn!.edits);
    expect(appliedFn).toContain('function Test-Scope {\n    $extracted = Get-Date\n    $extracted\n}');
    expect(parse(appliedFn).errors).toEqual([]);

    const wholeFnAct = codeActions(fnOpen, { start: 0, end: fnSrc.trimEnd().length }, [], idx)
      .find((a) => a.title.includes('Extract to local variable'));
    expect(wholeFnAct).toBeUndefined();

    const col0Src = 'Get-Date\n';
    const col0Open = openDoc('file:///r4-col0.ps1', col0Src);
    const col0Act = codeActions(col0Open, { start: 0, end: 'Get-Date'.length }, [], idx)
      .find((a) => a.title.includes('Extract to local variable'));
    expect(col0Act?.edits.length).toBe(1);
    expect(applyEdits(col0Src, col0Act!.edits)).toBe('$extracted = Get-Date\n$extracted\n');

    // 2. Convert to advanced function preserves `@(...)` / `$(...)` default values
    const advSrc = "function Get-Items($Names = @('a', 'b'), $Count = $(1 + 1)) {\n    $Names\n}\n";
    const advOpen = openDoc('file:///r4-adv.ps1', advSrc);
    const advAct = codeActions(advOpen, { start: 9, end: 18 }, [], idx)
      .find((a) => a.title.includes('to advanced function'));
    expect(advAct).toBeDefined();
    const advOut = applyEdits(advSrc, advAct!.edits);
    expect(advOut).toContain('[CmdletBinding()]');
    expect(advOut).toContain('$Count = $(1 + 1)');
    expect(parse(advOut).errors).toEqual([]);

    // 3. PS 5.1 version checks skip SubExpr inside expandable strings & guard non-string parsePsVersion
    expect(parsePsVersion(7.4 as unknown as string)).toBeUndefined();
    const ps51 = { major: 5, minor: 1 };
    expect(versionErrors(parse('"literal: $(\'a`e\')"'), ps51)).toEqual([]);
    expect(versionErrors(parse('"$("`e")"'), ps51).length).toBe(1);

    // 4. Linux same-directory case-only rename rewrites outgoing dot-source references
    const outDoc = parse('. ./helper.ps1\n', 'file:///proj/Main.ps1');
    const outEdits = movedFileOutgoingEdits(
      outDoc,
      '/proj/Main.ps1',
      '/proj/Main.ps1',
      (p) => (p === '/proj/helper.ps1' ? '/proj/Helper.ps1' : p),
      true,
    );
    expect(outEdits.length).toBe(1);
    expect(applyEdits('. ./helper.ps1\n', outEdits)).toBe('. ./Helper.ps1\n');

    // 5. Runtime Push-Location -LiteralPath and empty quoted splitPsArgs
    expect(formatRunCommand({ scriptPath: 'C:\\a[1].ps1', cwd: 'C:\\dir[1]' })).toContain("Push-Location -LiteralPath 'C:\\dir[1]'");
    expect(splitPsArgs('-Prefix "" -Suffix \'\' -Name foo')).toEqual(['-Prefix', '', '-Suffix', '', '-Name', 'foo']);

    // 6. Pester starter escapes quotes & `$` using Join-Path
    const starter = starterPesterSource("O'Brien$1.ps1");
    expect(starter).toContain("Join-Path $PSScriptRoot 'O''Brien$1.ps1'");
    expect(starter).toContain("Describe 'O''Brien$1'");
    expect(parse(starter).errors).toEqual([]);

    // 7. Profiler bootstrap excludes self script and guards 4000-entry cap on active frame
    const profBoot = buildProfileBootstrap('C:\\work\\a.ps1', 'C:\\tmp\\out.json', [1, 2]);
    expect(profBoot).toContain('$__openps_self = $PSCommandPath');
    expect(profBoot).toContain('if ($null -eq $topKey)');
    expect(profBoot).toContain('$frameIdx -eq 1');

    // 8. Command-mode signatureHelp emits exact parameter labelOffsets even past 8 params
    const manyParamsSrc = 'function Invoke-Many { param($P1,$P2,$P3,$P4,$P5,$P6,$P7,$P8,$P9,$P10) }\nInvoke-Many -P10 1';
    const manyOpen = openDoc('file:///r4-sig.ps1', manyParamsSrc);
    const sigIdx = new Index();
    sigIdx.set(manyOpen.info);
    const sigSvc = new Service(sigIdx);
    const sig = sigSvc.signatureHelp(manyOpen, manyParamsSrc.length);
    expect(sig).toBeDefined();
    expect(sig!.activeParameter).toBe(9);
    const activeP = sig!.parameters[9];
    expect(activeP.labelOffsets).toBeDefined();
    expect(sig!.label.slice(activeP.labelOffsets![0], activeP.labelOffsets![1])).toBe(activeP.label);

    // 9. DAP bootstrap Round-4 CLR helpers, queue/drain bounds, condition trim, stream clear, escaped cwd
    const dapBoot = buildDebugBootstrap({ port: 9999, token: 'tok', scriptPath: 'a.ps1', breakpoints: [], deferBreakpoints: true });
    expect(dapBoot).toContain('function Get-OpenPsCount($v)');
    expect(dapBoot).toContain('function Get-OpenPsKeys($v)');
    expect(dapBoot).toContain('$__rxQueue.Count -ge 4096');
    expect(dapBoot).toContain('$drainedBytes -lt 65536');
    expect(dapBoot).toContain('([string]$bp.condition).Trim()');
    expect(dapBoot).toContain('$__ps.Streams.ClearStreams()');
    expect(dapBoot).toContain('WildcardPattern]::Escape((Get-Location).ProviderPath)');
    expect(dapBoot).toContain('(Get-OpenPsCount $res[0]) -gt 200');
  });
});
