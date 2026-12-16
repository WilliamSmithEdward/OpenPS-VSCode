import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathAt, walk } from './ast';
import { lex } from './lexer';
import { parse, parsePsNumber } from './parser';

const ROOT = join(__dirname, '../..');

describe('PowerShell lexer and parser', () => {
  it('parses SyntaxZoo.ps1 with zero syntax errors', () => {
    const src = readFileSync(join(ROOT, 'fixtures/workspace/Scripts/SyntaxZoo.ps1'), 'utf8');
    const doc = parse(src, 'file:///SyntaxZoo.ps1');
    expect(doc.errors).toEqual([]);
    expect(doc.tooDeep).toBe(false);
    expect(doc.root.usings.length).toBe(1);
    expect(doc.root.usings[0].target).toBe('System.Collections.Generic');
  });

  it('handles command mode dash operators used as parameters (e.g. Pester Should -Not -Match)', () => {
    const src = `Get-Item -Path . | Should -Not -Match 'foo'\nWhere-Object -In @('a', 'b')`;
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const cmds: string[] = [];
    walk(doc.root, (n) => {
      if (n.kind === 'CommandExpr') cmds.push(n.name);
    });
    expect(cmds).toEqual(['Get-Item', 'Should', 'Where-Object']);
  });

  it('handles colon-attached parameters (-Confirm:$false), splatting, and redirections', () => {
    const src = `Remove-Item @params -Confirm:$false -Force 2>&1 > $null`;
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const stmt = doc.root.statements[0];
    expect(stmt.kind).toBe('ExprStmt');
    if (stmt.kind === 'ExprStmt' && stmt.expr.kind === 'CommandExpr') {
      expect(stmt.expr.args.some((a) => a.isSplat)).toBe(true);
      expect(stmt.expr.args.some((a) => a.paramName === 'Confirm' && a.value?.kind === 'LiteralExpr')).toBe(true);
      expect(stmt.expr.args.some((a) => a.isRedirection)).toBe(true);
    }
  });

  it('distinguishes range operator 1..10, leading-dot floats, hex 0x0D, and combined suffixes', () => {
    const lexed = lex('$a = 1..10; $b = 10mb; $c = 0b1010_0101; $d = .5; $e = 0x0D; $f = 1lkb');
    expect(lexed.errors).toEqual([]);
    expect(lexed.tokens.some((t) => t.kind === 'op' && t.text === '..')).toBe(true);
    expect(parsePsNumber('10mb')).toBe(10 * 1024 * 1024);
    expect(parsePsNumber('0b1010_0101')).toBe(0b10100101);
    expect(parsePsNumber('.5')).toBe(0.5);
    expect(parsePsNumber('0x0D')).toBe(13);
    expect(parsePsNumber('0x10ul')).toBe(16);
    expect(parsePsNumber('1lkb')).toBe(1024);
  });

  it('fixes lexer edge cases: unbraced $a-$b, $obj.Name-1, mid-word #, and stop-parsing --%', () => {
    const d1 = parse('$a-$b; $obj.Name-1; Write-Output C#; Write-Output https://example.com#sec');
    expect(d1.errors).toEqual([]);
    expect(d1.comments).toEqual([]);
    let subCount = 0;
    walk(d1.root, (n) => {
      if (n.kind === 'BinaryExpr' && n.operator === '-') subCount++;
    });
    expect(subCount).toBe(2);

    const d2 = parse('cmd.exe --% /c "echo hi & echo bye" | Select-Object -First 1');
    expect(d2.errors).toEqual([]);
  });

  it('parses expandable double-quoted strings with nested $(...), inner quotes, and $Name: colons', () => {
    const src = `$msg = "Hello $($user.Greet("World")), $Name: failed! $("outer $("inner $($x)")")"`;
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const vars: string[] = [];
    let subCount = 0;
    walk(doc.root, (n) => {
      if (n.kind === 'SubExpr') subCount++;
      if (n.kind === 'VarExpr') vars.push(n.name);
    });
    expect(subCount).toBeGreaterThanOrEqual(3);
    expect(vars).toContain('Name');
    expect(vars).toContain('x');
    expect(vars).not.toContain('Name:');
  });

  it('parses control-flow RHS expressions, chained assignments, and assignments in conditions', () => {
    const src = [
      `$a = if ($true) { 1 } else { 2 }`,
      `$b = switch ($a) { 1 { 'one' } default { 'other' } }`,
      `$c = try { Get-Item . } catch { $null }`,
      `$d = foreach ($i in 1..3) { $i * 2 }`,
      `$x = $y = 0`,
      `while ($line = $reader.ReadLine()) { Write-Output $line }`,
      `$arr = @(if ($true) { 1 }; 'a', 'b')`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    // Verify `@('a', 'b')` flattens comma ArrayExpr cleanly
    const arrStmt = doc.root.statements[doc.root.statements.length - 1];
    expect(arrStmt.kind).toBe('AssignStmt');
    if (arrStmt.kind === 'AssignStmt' && arrStmt.value.kind === 'ArrayExpr') {
      expect(arrStmt.value.elements.length).toBe(3);
    }
  });

  it('distinguishes foreach pipeline alias from foreach loop statement', () => {
    const src = [
      `1..5 | foreach { $_ * 2 }`,
      `1..5 | foreach -Parallel { $_ } -ThrottleLimit 4`,
      `foreach ($x in 1..5) { $x }`,
      `foreach -Parallel -ThrottleLimit 4 ($x in 1..5) { $x }`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    const cmds: string[] = [];
    let loops = 0;
    walk(doc.root, (n) => {
      if (n.kind === 'CommandExpr') cmds.push(n.name);
      if (n.kind === 'ForEachStmt') loops++;
    });
    expect(cmds).toEqual(['foreach', 'foreach']);
    expect(loops).toBe(2);
  });

  it('parses command paths, wildcards, version/IP barewords, dynamic members, and generic methods', () => {
    const src = [
      `./build.ps1 -Release`,
      `.\\deploy.ps1`,
      `../shared.ps1`,
      `. $PSScriptRoot\\lib.ps1`,
      `& $obj.Handler 'arg'`,
      `& $cmds[0]`,
      `Get-ChildItem [a-z]*.txt`,
      `New-Object Version 5.0.0`,
      `Test-Connection 10.0.0.1`,
      `Get-Content $env:TEMP\\app.log`,
      `$v1 = $obj.$prop`,
      `$v2 = $obj.($expr)`,
      `$v3 = $obj."prop_$i"`,
      `$v4 = [Array]::Empty[byte]()`,
      `$v5 = [System.Environment+SpecialFolder]::Desktop`,
      `$v6 = [System.Collections.Generic.List\`1[string]]::new()`,
      `enum MyFlags : uint32 { None = 0; Read = 1 }`,
      `[ValidateSet('a', 'b')][string]$mode = 'a'`,
      `configuration MyDsc { Node 'localhost' {} }`,
      `switch -File app.log -Regex { *.err { 1 } }`,
      `$ht = @{ ($k) = 1; "$a" = 2; 1 = 'num'; '1' = 'str' }`,
      `$multi = 1,`,
      `    2,`,
      `    3`,
      `$t = $obj.Call($cond ? 1 : 2, $null ?? 3)`,
      `$x > out.txt`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
  });

  it('parses single and double here-strings with column-0 terminators', () => {
    const src = [
      `$a = @'`,
      `Line 1 '$notvar'`,
      `'@`,
      `$b = @"`,
      `Line 2 $name`,
      `"@`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
  });

  it('recovers cleanly on incomplete member access ($user.) and dash parameter (Get-ChildItem -)', () => {
    const d1 = parse('$user.');
    expect(d1.root.statements.length).toBeGreaterThan(0);
    const d2 = parse('Get-ChildItem -');
    expect(d2.errors).toEqual([]);
  });

  it('guards excessive nesting depth via tooDeep without throwing (including nested expandable strings)', () => {
    const deep = '('.repeat(400) + '1' + ')'.repeat(400);
    const doc = parse(deep);
    expect(doc.tooDeep).toBe(true);

    const deepStr = '$("'.repeat(120) + '1' + '")'.repeat(120);
    const docStr = parse(deepStr);
    expect(docStr.tooDeep).toBe(true);
  });

  it('handles round-2 edge cases: Join-Path dot, numeric members, background &, foreach -InputObject, switch -, assembly types, and smart quotes', () => {
    const src = [
      `Join-Path . my-folder`,
      `$m = $Matches.0`,
      `$h1 = @{ 1 = 'a' }.1`,
      `if ((Get-A) && (Get-B)) { 1 }`,
      `Start-Sleep 1 &`,
      `foreach -InputObject (Get-Process) { $_ }`,
      `switch ($x) { - { 1 } [System.DayOfWeek]::Monday { 2 } }`,
      `class D { [string]$Loc = Get-Location }`,
      `$t = [System.String, mscorlib]`,
      `:end while ($false) { break end }`,
      `exit Get-ExitCode`,
      `Write-Output ,$arr`,
      `echo = 1`,
      `[ValidateSet('a', 'b')][string]$mode = 'a'`,
      `git commit --msg="fix $bug"`,
      `Copy-Item $name-backup dest`,
      `$h2 = @{ -1 = 'neg'; a.b = 2; [System.DayOfWeek]::Friday = 3 }`,
      `$s1 = “smart double $bug”`,
      `$s2 = ‘smart single’`,
      `$s3 = "$(Write-Output \`"hi\`")"`,
      `$b = [bool]-not $x`,
      `$parts = -isplit 'a b c'`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);

    // Join-Path . my-folder keeps '.' and 'my-folder' as separate command arguments (not member access)
    const first = doc.root.statements[0];
    expect(first.kind).toBe('ExprStmt');
    if (first.kind === 'ExprStmt' && first.expr.kind === 'CommandExpr') {
      expect(first.expr.name).toBe('Join-Path');
      expect(first.expr.args.length).toBe(2);
    }

    // Start-Sleep 1 & captures backgroundOpSpan
    const bgStmt = doc.root.statements.find((s) => (s.kind === 'ExprStmt' || s.kind === 'PipelineStmt') && s.backgroundOpSpan);
    expect(bgStmt).toBeDefined();

    // foreach -InputObject parses as CommandExpr (not ForEachStmt)
    let hasForEachCmd = false;
    let hasAttributed = false;
    let hasBugVar = false;
    walk(doc.root, (n) => {
      if (n.kind === 'CommandExpr' && n.name === 'foreach') hasForEachCmd = true;
      if (n.kind === 'AttributedExpr') hasAttributed = true;
      if (n.kind === 'VarExpr' && n.name === 'bug') hasBugVar = true;
    });
    expect(hasForEachCmd).toBe(true);
    expect(hasAttributed).toBe(true);
    expect(hasBugVar).toBe(true);
  });

  it('handles round-3 edge cases: UTF-8 BOM, redir boundaries, foreach ($prop), command-mode for init, class Hidden(), generic nested types, and NBSP', () => {
    const bomDoc = parse('\uFEFF#Requires -Version 7.0\n# line comment\n$f = .5\n$job = Get-Process &');
    expect(bomDoc.errors).toEqual([]);
    expect(bomDoc.comments.length).toBe(2);
    expect(bomDoc.comments[0].kind).toBe('requires');
    const jobStmt = bomDoc.root.statements[bomDoc.root.statements.length - 1];
    expect(jobStmt?.kind === 'AssignStmt' && jobStmt.backgroundOpSpan).toBeTruthy();

    const src = [
      `$r = 1..2>out.txt`,
      `Get-ChildItem foo*>$null`,
      `Get-Process | foreach ($prop)`,
      `for ($x = Get-Next -Seed 1; $x; $x = Get-Next -Seed 1) { $x }`,
      `class Node { [bool] Hidden() { return $false }; [void] Static() {} }`,
      `$t1 = [System.Collections.Generic.Dictionary[string, int]+KeyCollection]`,
      `$t2 = [System.Collections.Generic.List[[System.String, mscorlib]]]`,
      `[ValidateSet('a', 'b')]`,
      `$env = 'a'`,
      `switch -f $path { 'a' { 1 } }`,
      `function C: { Set-Location C:\\ }`,
      `function Get-V1.0 { 1 }`,
      `$ht = @{ 7.4.0 = 'LTS'; -f = 'force' }`,
      `$nbsp\u00A0=\u00A042`,
      `$sh = @“`,
      `hello $env`,
      `”@`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);

    // `Get-Process | foreach ($prop)` parses `foreach` as CommandExpr (not ForEachStmt)
    let foreachCmdCount = 0;
    let foreachLoopCount = 0;
    walk(doc.root, (n) => {
      if (n.kind === 'CommandExpr' && n.name === 'foreach') foreachCmdCount++;
      if (n.kind === 'ForEachStmt') foreachLoopCount++;
    });
    expect(foreachCmdCount).toBe(1);
    expect(foreachLoopCount).toBe(0);

    // Unclosed `[Type` emits syntax error and does not stretch past the line
    const badType = parse('$x = [System.IO\n$y = 1');
    expect(badType.errors.length).toBeGreaterThanOrEqual(1);
    expect(badType.root.statements.length).toBe(2);
  });

  it('meets linear-time budget on a 20,000-statement script and O(log N) pathAt', () => {
    const lines: string[] = [];
    for (let i = 0; i < 20_000; i++) {
      lines.push(`$v${i} = ${i}`);
    }
    const src = lines.join('\n');
    const t0 = performance.now();
    const doc = parse(src);
    const parseMs = performance.now() - t0;
    expect(doc.errors).toEqual([]);
    expect(parseMs).toBeLessThan(1000);

    const t1 = performance.now();
    for (let k = 0; k < 50; k++) {
      const path = pathAt(doc.root, Math.floor((src.length * k) / 50));
      expect(path.length).toBeGreaterThanOrEqual(1);
    }
    const pathMs = performance.now() - t1;
    expect(pathMs).toBeLessThan(16);
  });

  it('handles round-4 parser & lexer hardening: O(N) nested attr lookahead, newline unary comma, braced vars in strings, hashtable keys, --%, and inner subexpr errors', () => {
    // 1. 20-deep nested `[a({ [a({ ... })] })]` must NOT hit O(3^D) speculative backtracking
    const deepAttr = '[a({ '.repeat(20) + '1' + ' })]'.repeat(20);
    const t0 = performance.now();
    const deepDoc = parse(deepAttr);
    expect(performance.now() - t0).toBeLessThan(50);
    expect(deepDoc.root.statements.length).toBeGreaterThanOrEqual(1);

    // 2. Multi-line unary `,` starts a new statement instead of extending prior array or command arg
    const nlComma = parse('$a = 1, 2\n,$x\nWrite-Output 1\n,$y');
    expect(nlComma.errors).toEqual([]);
    expect(nlComma.root.statements.length).toBe(4);
    expect(nlComma.root.statements[1].kind).toBe('ExprStmt');
    expect(nlComma.root.statements[3].kind).toBe('ExprStmt');

    // 3. Braced ${...} with quotes inside expandable strings and nested $(...)
    const bracedStr = parse('$s = "${a\\"b}"\n$s2 = "$("${x\\"y}")"');
    expect(bracedStr.errors).toEqual([]);

    // 4. Hashtable keys with dots, hyphens, and leading digits
    const htDoc = parse("$ht = @{ a.b-c = 1; 2fa = $true; 2024-01-15 = 'x' }");
    expect(htDoc.errors).toEqual([]);

    // 5. Stop-parsing --% respects pipe boundaries and trims trailing horizontal whitespace
    const spDoc = parse('cmd.exe --% /c foo   | Select-Object -First 1');
    expect(spDoc.errors).toEqual([]);
    const rawArg = spDoc.tokens.find((t) => t.text.includes('/c foo'));
    expect(rawArg?.text.endsWith(' ')).toBe(false);

    // 6. Expandable string propagates inner $(...) syntax errors and parses $?, $^, $$
    const badSub = parse('"$((1 + )"');
    expect(badSub.errors.length).toBeGreaterThanOrEqual(1);
    const specVars = parse('"$? $^ $$ $0"');
    expect(specVars.errors).toEqual([]);
    const specialNames: string[] = [];
    walk(specVars.root, (n) => {
      if (n.kind === 'VarExpr') specialNames.push(n.name);
    });
    expect(specialNames).toContain('?');
    expect(specialNames).toContain('^');
    expect(specialNames).toContain('$');
    expect(specialNames).toContain('0');

    // 7. Missing condition parens on do { } while emits a syntax error
    const badDo = parse('do { 1 } while $true');
    expect(badDo.errors.length).toBeGreaterThanOrEqual(1);
  });

  it('handles real-world OSS corpus grammar patterns (New-Object Type(args), bareword $(), $global:?, .ForEach{}, *Cmd, and arbitrary function names)', () => {
    const src = [
      `$fi = New-Object System.IO.FileInfo($target)`,
      `$er = New-Object -TypeName System.Management.Automation.ErrorRecord(`,
      `    (New-Object Exception),`,
      `    $id,`,
      `    'OperationStopped',`,
      `    $null`,
      `)`,
      `$cim = Get-DbaCmObject -Namespace root\\Microsoft\\SQLServer\\$($ns.Name) -ClassName FilestreamSettings`,
      `$orig = $global:?`,
      `$orig2 = $script:?`,
      `$memo = (1..40).ForEach{ "word $_" } -join ' '`,
      `$pos = @(1, -2, 3).Where{ $_ -gt 0 }`,
      `function global:01c1a57716fe4005ac1a7bf216f38ad0 { 1 }`,
      `function *Write { $args[1] }`,
      `function global:Get-SimpleFunc* { 1 }`,
      `function Use-#Reserved { 1 }`,
      `trap { *Die $_ 5 }`,
      `task Precondition -precondition {...} { 1 }`,
      `$t = $true? ?1 :2`,
      `$t2 = \${true}?1:2`,
      `\${fooxyzzy\`u{2195}} = 42`,
      `function xyzzy\`u{2195}($p) { $p }`,
      `Write-Output \`u{a9}\` Acme\` Inc`,
      `$sb = {@{one=1}>variable:a;@{two=2}>>variable:a;1>>variable:a;"string">>variable:a}`,
      `<# block #># trailing line comment`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);

    // Verify `New-Object System.IO.FileInfo($target)` splits into two command args and preserves `$target` as VarExpr
    const first = doc.root.statements[0];
    expect(first.kind).toBe('AssignStmt');
    if (first.kind === 'AssignStmt' && first.value.kind === 'CommandExpr') {
      expect(first.value.args.length).toBe(2);
    }

    // Verify `$global:?` parses as scoped VarExpr with scope 'global' and name '?'
    const vars: Array<{ scope?: string; name: string }> = [];
    walk(doc.root, (n) => {
      if (n.kind === 'VarExpr') vars.push({ scope: n.scope, name: n.name });
    });
    expect(vars.some((v) => v.scope === 'global' && v.name === '?')).toBe(true);
    expect(vars.some((v) => v.name === 'target')).toBe(true);
    expect(vars.some((v) => v.name === 'ns')).toBe(true);
  });

  it('handles Wave-5 corpus edge cases (DSC keyword properties, member-attached # comments, Unicode dashes, tight dash ops)', () => {
    const src = [
      `configuration SampleWebConfig {`,
      `    Node localhost {`,
      `        WebConfigProperty EnsureDirectoryBrowse {`,
      `            WebsitePath = 'IIS:\\'`,
      `            Filter = 'system.webServer/directoryBrowse'`,
      `            Configuration = 'Release'`,
      `            Param = 'value'`,
      `        }`,
      `    }`,
      `}`,
      `$entry = @{ WorkingDirectory = $InternalAction.WorkingDirectory# : % windir % \\temp`,
      `}`,
      `$Object['ModificationTime'] = $_.ModificationTime# : 06.05.2020 10:30:36`,
      `Write-Output C#`,
      `Write-Output https://example.com#sec`,
      `$days = ($NewYear \u2013 $now).Days + 1`,
      `$eqCheck = $a \u2013eq $b`,
      `while(0..$w-contains$x-and($b=$x+$y*($w+1))-ge0-and($n=$a[$b])-and$s-notcontains$n) { $x++ }`,
      `if ($x -ge-1 -and -not0) { Get-Item -InFile test.txt }`,
    ].join('\n');
    const doc = parse(src);
    expect(doc.errors).toEqual([]);
    expect(doc.comments.length).toBe(2);
    expect(doc.comments[0].text).toContain('% windir %');
    expect(doc.comments[1].text).toContain('06.05.2020');
  });

  it('survives deeply nested and adversarial inputs without stack overflow or quadratic hang', () => {
    const t0 = performance.now();
    const cases = [
      '-'.repeat(5000) + '1',
      '[int]'.repeat(5000) + '$x',
      '[A'.repeat(5000),
      '$a='.repeat(5000) + '1',
      'for(' + '$a='.repeat(5000) + '1;1;1){}',
      'echo ' + ','.repeat(5000) + '1',
      '@{a=echo '.repeat(2000) + '1' + '}'.repeat(2000),
      '$a' + ' ?? $a'.repeat(5000),
      '[A('.repeat(4000),
      '@(' + '1,'.repeat(40_000) + '1)',
    ];
    for (const src of cases) {
      const doc = parse(src);
      expect(doc.root.kind).toBe('ScriptBlock');
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('avoids exponential attribute backtracking, quadratic type/generic lookahead, and deep pathAt truncation', () => {
    const t0 = performance.now();
    const cases = [
      '[A({ '.repeat(22) + '1' + ' })] param = 1'.repeat(22),
      '[A({ '.repeat(22) + '1' + ' } x)] class C {}'.repeat(22),
      '[A({ '.repeat(22) + '1' + ' } x)] param()'.repeat(22),
      'switch ($x) { ' + '[ '.repeat(4000) + '] '.repeat(4000) + '}',
      '$x.M['.repeat(600) + 'int' + ']'.repeat(600),
    ];
    for (const src of cases) {
      const doc = parse(src);
      expect(doc.root.kind).toBe('ScriptBlock');
    }
    expect(performance.now() - t0).toBeLessThan(1000);

    // Legitimate leading attributes and generic method calls continue to parse cleanly
    const valid = [
      '[CmdletBinding()]\nparam([string]$Name)\n$Name',
      '[Obsolete()]\nclass MyClass { [int]$X }',
      '[ValidateNotNull()]$x = 1',
      '$list.ConvertAll[string]({ "$_" })',
    ].join('\n');
    const validDoc = parse(valid);
    expect(validDoc.errors).toEqual([]);

    // Iterative binary chain deeper than 512 reaches leaf VarExpr at offset 0
    const deepChain = parse('$a' + ' + 1'.repeat(700));
    const path = pathAt(deepChain.root, 0);
    expect(path[path.length - 1]?.kind).toBe('VarExpr');
  });

  it('hardens Round-3 attribute chain memoization, nested generic type args, expandable backtick EOF, and byte overflow', () => {
    const t0 = performance.now();
    const cases = [
      '[a(1 2)]'.repeat(15_000),
      '[a(])]'.repeat(15_000),
      '$x.m[' + 'a.m['.repeat(90) + 'a' + '.b'.repeat(20_000) + '+1' + ']()'.repeat(91),
    ];
    for (const src of cases) {
      const doc = parse(src);
      expect(doc.root.kind).toBe('ScriptBlock');
    }
    expect(performance.now() - t0).toBeLessThan(1500);

    // Unterminated expandable strings ending in backtick never emit SubExpr.end > doc.text.length
    for (const src of ['"$(x`', '"$(""x`']) {
      const doc = parse(src);
      walk(doc.root, (n) => {
        expect(n.end).toBeLessThanOrEqual(src.length);
      });
    }

    // Byte-multiplier overflow returns 0 instead of Infinity
    expect(parsePsNumber('1e308pb')).toBe(0);
    expect(Number.isFinite(parsePsNumber('1e308pb'))).toBe(true);
  });

  it('hardens Round-4 member-comment complexity, mixed CR/LF here-strings, braced Unicode escapes, ?[ brackets, and assembly-qualified generic args', () => {
    const t0 = performance.now();

    // 1. O(N) member-comment check and no cross-line jump from `$obj.Prop\n.foo#`
    const bigMemberHash = parse('$x' + '.a#\n'.repeat(30_000));
    expect(bigMemberHash.root.kind).toBe('ScriptBlock');
    const crossLine = parse('$obj.Prop\n.foo#bar\n');
    expect(crossLine.comments).toEqual([]);
    const sameLineComment = parse('$obj.Prop# comment\n');
    expect(sameLineComment.comments.length).toBe(1);

    // 2. Mixed CR/LF here-string preserves line 1 and expandable variable parts
    const mixedHere = parse('@"\r$x\n"@');
    expect(mixedHere.errors).toEqual([]);
    const lit = mixedHere.root.statements[0]?.kind === 'ExprStmt' ? mixedHere.root.statements[0].expr : undefined;
    expect(lit?.kind).toBe('LiteralExpr');
    if (lit?.kind === 'LiteralExpr') {
      expect(lit.value).toBe('$x');
      expect(lit.parts?.some((p) => p.kind === 'VarExpr' && p.name === 'x')).toBe(true);
    }

    // 3. Unicode escape inside braced variable does not terminate `${...}` early
    const bracedUni = parse('"${foo`u{41}bar}"');
    expect(bracedUni.errors).toEqual([]);
    const uniLit = bracedUni.root.statements[0]?.kind === 'ExprStmt' ? bracedUni.root.statements[0].expr : undefined;
    if (uniLit?.kind === 'LiteralExpr') {
      expect(uniLit.parts?.length).toBe(1);
      expect(uniLit.parts?.[0]?.kind).toBe('VarExpr');
      if (uniLit.parts?.[0]?.kind === 'VarExpr') {
        expect(uniLit.parts[0].raw).toBe('${foo`u{41}bar}');
      }
    }

    // 4. Null-conditional `?[0]` inside switch condition balances brackets cleanly
    const sw = parse("switch ($s) { [foo?[0]::bar] { 'ok' } }");
    expect(sw.errors).toEqual([]);

    // 5. Assembly-qualified generic method type args parse cleanly while adversarial `, Version=1` stays O(N)
    const asmGeneric = parse('[Foo]::Bar[List[[System.String, System.Private.CoreLib, Version=8.0.0.0, Culture=neutral, PublicKeyToken=7cec85d7bea7798e]]]()');
    expect(asmGeneric.errors).toEqual([]);
    const callStmt = asmGeneric.root.statements[0];
    expect(callStmt?.kind).toBe('ExprStmt');
    if (callStmt?.kind === 'ExprStmt' && callStmt.expr.kind === 'MemberExpr') {
      expect(callStmt.expr.isCall).toBe(true);
      expect(callStmt.expr.typeArgs?.length).toBe(1);
    }

    const evilAsm = parse('$x.m[' + 'a.m['.repeat(90) + 'a' + '.b'.repeat(20_000) + ', Version=1' + ']()'.repeat(91));
    expect(evilAsm.root.kind).toBe('ScriptBlock');

    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
