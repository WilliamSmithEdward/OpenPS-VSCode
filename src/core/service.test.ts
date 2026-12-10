import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Index } from './index';
import { openDoc, Service, unwrapElementType } from './service';
import { normalizeTypeName } from './symbols';

const ROOT = join(__dirname, '../..');

function loadWorkspaceWithStubs(): { index: Index; service: Service; docs: Map<string, ReturnType<typeof openDoc>> } {
  const index = new Index();
  const service = new Service(index);
  const docs = new Map<string, ReturnType<typeof openDoc>>();

  const stubsDir = join(ROOT, 'stubs');
  for (const name of readdirSync(stubsDir).filter((f) => f.endsWith('.ps1'))) {
    const text = readFileSync(join(stubsDir, name), 'utf8');
    const uri = `file:///stubs/${name}`;
    const od = openDoc(uri, text, true);
    expect(od.doc.errors, `Stub ${name} should parse cleanly`).toEqual([]);
    index.set(od.info);
    docs.set(name, od);
  }

  for (const rel of ['SampleModule.psm1', 'Scripts/Invoke-Demo.ps1']) {
    const text = readFileSync(join(ROOT, 'fixtures/workspace', rel), 'utf8');
    const uri = `file:///workspace/${rel}`;
    const od = openDoc(uri, text, false);
    expect(od.doc.errors, `Fixture ${rel} should parse cleanly`).toEqual([]);
    index.set(od.info);
    docs.set(rel, od);
  }

  return { index, service, docs };
}

describe('OpenPS semantic service', () => {
  it('preserves array brackets and generic arguments in normalizeTypeName and unwrapElementType', () => {
    expect(normalizeTypeName('string[]')).toBe('string[]');
    expect(normalizeTypeName('[System.IO.FileInfo[]]')).toBe('fileinfo[]');
    expect(normalizeTypeName('System.Collections.Generic.List[System.String]')).toBe('System.Collections.Generic.List[string]');
    expect(unwrapElementType('fileinfo[]')).toBe('fileinfo');
    expect(unwrapElementType('System.Collections.Generic.List[fileinfo]')).toBe('fileinfo');
  });

  it('resolves cross-file functions, classes, methods, and Quick Info hovers with Microsoft Learn links', () => {
    const { service, docs } = loadWorkspaceWithStubs();
    const demo = docs.get('Scripts/Invoke-Demo.ps1')!;
    const text = demo.doc.text;

    const fnOff = text.indexOf('Get-UserGreeting') + 2;
    const fnHover = service.hover(demo, fnOff);
    expect(fnHover).toBeDefined();
    expect(fnHover!.markdown).toContain('Get-UserGreeting');
    expect(fnHover!.markdown).toContain('Formats a friendly greeting');

    const greetOff = text.indexOf("Greet('Welcome')") + 1;
    const greetHover = service.hover(demo, greetOff);
    expect(greetHover).toBeDefined();
    expect(greetHover!.markdown).toContain('UserProfile.Greet');

    const procOff = text.indexOf('Get-Process') + 2;
    const procHover = service.hover(demo, procOff);
    expect(procHover).toBeDefined();
    expect(procHover!.markdown).toContain('learn.microsoft.com/powershell/module/microsoft.powershell.management/get-process');
  });

  it('infers pipeline $_ types across Where-Object, ForEach-Object, catch blocks, and foreach/List[T]', () => {
    const { service, docs } = loadWorkspaceWithStubs();
    const demo = docs.get('Scripts/Invoke-Demo.ps1')!;
    const text = demo.doc.text;

    const cpuOff = text.indexOf('$_.CPU') + 3;
    const cpuHover = service.hover(demo, cpuOff);
    expect(cpuHover).toBeDefined();
    expect(cpuHover!.markdown).toContain('process.$CPU');

    const doc = openDoc('file:///pipe.ps1', 'Get-ChildItem | Where-Object { $_.Length -gt 0 } | ForEach-Object { $_. }');
    const dotOff = doc.doc.text.lastIndexOf('$_.') + 3;
    const comp = service.complete(doc, dotOff);
    expect(comp.some((c) => c.label === 'FullName')).toBe(true);
    expect(comp.some((c) => c.label === 'BaseName')).toBe(true);

    // foreach unwrapping [System.IO.FileInfo[]] and List[fileinfo]
    const feDoc = openDoc('file:///fe.ps1', 'param([System.IO.FileInfo[]]$Files)\nforeach ($f in $Files) { $f. }');
    const feComp = service.complete(feDoc, feDoc.doc.text.lastIndexOf('$f.') + 3);
    expect(feComp.some((c) => c.label === 'FullName')).toBe(true);

    // IndexExpr unwrapping + -as / ?? / catch $_
    const idxDoc = openDoc('file:///idx.ps1', 'param([System.IO.FileInfo[]]$Files)\n$first = $Files[0]\n$first.');
    const idxComp = service.complete(idxDoc, idxDoc.doc.text.length);
    expect(idxComp.some((c) => c.label === 'FullName')).toBe(true);

    const catchDoc = openDoc('file:///catch.ps1', 'try { 1 } catch { $_. }');
    const catchComp = service.complete(catchDoc, catchDoc.doc.text.lastIndexOf('$_.') + 3);
    expect(catchComp.some((c) => c.label === 'Exception')).toBe(true);
    expect(catchComp.some((c) => c.label === 'ScriptStackTrace')).toBe(true);

    // Chained AST member completion: $_.Exception., $file.Directory., $files[0]., (Get-Date).
    const catchExDoc = openDoc('file:///catchex.ps1', 'try { 1 } catch { $_.Exception. }');
    const catchExComp = service.complete(catchExDoc, catchExDoc.doc.text.lastIndexOf('Exception.') + 'Exception.'.length);
    expect(catchExComp.some((c) => c.label === 'Message')).toBe(true);

    const chainDoc = openDoc('file:///chain.ps1', 'param([System.IO.FileInfo]$f, [System.IO.FileInfo[]]$fs)\n$f.Directory.\n$fs[0].\n(Get-Date).');
    expect(service.complete(chainDoc, chainDoc.doc.text.indexOf('$f.Directory.') + '$f.Directory.'.length).some((c) => c.label === 'FullName')).toBe(true);
    expect(service.complete(chainDoc, chainDoc.doc.text.indexOf('$fs[0].') + '$fs[0].'.length).some((c) => c.label === 'BaseName')).toBe(true);
    expect(service.complete(chainDoc, chainDoc.doc.text.indexOf('(Get-Date).') + '(Get-Date).'.length).some((c) => c.label === 'AddDays')).toBe(true);

    // Select-Object -Property projects new PSCustomObject (does NOT pass through upstream FileInfo),
    // whereas Select-Object -First 1 DOES preserve FileInfo.
    const selProp = openDoc('file:///sel1.ps1', 'Get-ChildItem | Select-Object Name, Length | ForEach-Object { $_. }');
    expect(service.complete(selProp, selProp.doc.text.lastIndexOf('$_.') + 3).some((c) => c.label === 'FullName')).toBe(false);
    const selFirst = openDoc('file:///sel2.ps1', 'Get-ChildItem | Select-Object -First 1 | ForEach-Object { $_. }');
    expect(service.complete(selFirst, selFirst.doc.text.lastIndexOf('$_.') + 3).some((c) => c.label === 'FullName')).toBe(true);
  });

  it('completes [PSCustomObject] properties, escaped postfix templates, dash params, ValidateSet, and enum values', () => {
    const { service, index, docs } = loadWorkspaceWithStubs();
    const demo = docs.get('Scripts/Invoke-Demo.ps1')!;
    const text = demo.doc.text;

    const cfgOff = text.indexOf('$config.Environment') + '$config.'.length;
    const objComp = service.complete(demo, cfgOff);
    expect(objComp.some((c) => c.label === 'Environment')).toBe(true);
    expect(objComp.some((c) => c.label === 'RetryCount')).toBe(true);

    // Postfix templates MUST escape `$` so VS Code SnippetString preserves variables
    const feTpl = objComp.find((c) => c.label === 'foreach');
    expect(feTpl?.insertText).toContain('\\$item');
    expect(feTpl?.insertText).toContain('\\$config');

    // Dash parameter completion
    const paramDoc = openDoc('file:///p.ps1', 'Get-UserGreeting -');
    const paramComp = service.complete(paramDoc, paramDoc.doc.text.length);
    expect(paramComp.some((c) => c.label === '-Name')).toBe(true);
    expect(paramComp.some((c) => c.label === '-Tone')).toBe(true);
    expect(paramComp.some((c) => c.label === '-Verbose')).toBe(true);

    // ValidateSet completion (space AND colon syntax)
    const valDoc = openDoc('file:///v.ps1', 'Get-UserGreeting -Tone ');
    expect(service.complete(valDoc, valDoc.doc.text.length).map((c) => c.label)).toEqual(['Casual', 'Formal', 'Brief']);
    const colonDoc = openDoc('file:///v2.ps1', 'Get-UserGreeting -Tone:');
    expect(service.complete(colonDoc, colonDoc.doc.text.length).map((c) => c.label)).toEqual(['Casual', 'Formal', 'Brief']);

    // Enum-typed parameter value completion + skip ::new on enums
    const enumDoc = openDoc('file:///enum.ps1', 'enum LogLevel { Debug; Info; Warn }\nfunction Set-Log { param([LogLevel]$Level) }\nSet-Log -Level ');
    index.set(enumDoc.info);
    expect(service.complete(enumDoc, enumDoc.doc.text.length).map((c) => c.label)).toEqual(['Debug', 'Info', 'Warn']);

    const enumStaticDoc = openDoc('file:///es.ps1', '[LogLevel]::');
    const enumStatic = service.complete(enumStaticDoc, enumStaticDoc.doc.text.length);
    expect(enumStatic.some((c) => c.label === 'Debug')).toBe(true);
    expect(enumStatic.some((c) => c.label === 'new')).toBe(false);
  });

  it('provides DX completions for Approved Verbs, #Requires directives, and PowerShell operator hovers', () => {
    const { service } = loadWorkspaceWithStubs();

    // Approved Verbs completion after `function `
    const fnDoc = openDoc('file:///verb.ps1', 'function Ge');
    const verbs = service.complete(fnDoc, fnDoc.doc.text.length);
    expect(verbs.some((v) => v.label === 'Get-')).toBe(true);
    expect(verbs[0].detail).toContain('Approved Verb');

    // #Requires directive completion and hover
    const reqCompDoc = openDoc('file:///req1.ps1', '#Requires -V');
    const reqItems = service.complete(reqCompDoc, reqCompDoc.doc.text.length);
    expect(reqItems.some((i) => i.label === '-Version')).toBe(true);

    const reqHoverDoc = openDoc('file:///req2.ps1', '#Requires -Version 7.4');
    const reqHover = service.hover(reqHoverDoc, reqHoverDoc.doc.text.indexOf('-Version') + 2);
    expect(reqHover?.markdown).toContain('#Requires -Version');

    // PowerShell operator hover
    const opDoc = openDoc('file:///op.ps1', '$a -ceq $b; $x = $y ?? 1; $z = $o?.Name');
    const ceqHover = service.hover(opDoc, opDoc.doc.text.indexOf('-ceq') + 1);
    expect(ceqHover?.markdown).toContain('case-sensitive');
    const nullCoalHover = service.hover(opDoc, opDoc.doc.text.indexOf('??'));
    expect(nullCoalHover?.markdown).toContain('Null-Coalescing');
    const nullCondHover = service.hover(opDoc, opDoc.doc.text.indexOf('?.'));
    expect(nullCondHover?.markdown).toContain('Null-Conditional');
  });

  it('provides signature help for command mode, .NET method calls, and [Class]::new() constructors', () => {
    const { service } = loadWorkspaceWithStubs();
    const cmdDoc = openDoc('file:///s1.ps1', "Get-UserGreeting -Tone 'Formal'");
    const sig1 = service.signatureHelp(cmdDoc, cmdDoc.doc.text.indexOf("'Formal'") + 1);
    expect(sig1).toBeDefined();
    expect(sig1!.parameters[sig1!.activeParameter].label).toContain('-Tone');

    const methodDoc = openDoc('file:///s2.ps1', '[Math]::Max(1, 2)');
    const sig2 = service.signatureHelp(methodDoc, methodDoc.doc.text.indexOf('2'));
    expect(sig2).toBeDefined();
    expect(sig2!.label).toContain('math.Max');
    expect(sig2!.activeParameter).toBe(1);

    const ctorDoc = openDoc('file:///s3.ps1', "[UserProfile]::new('Ada', 'Admin')");
    const sig3 = service.signatureHelp(ctorDoc, ctorDoc.doc.text.indexOf("'Admin'") + 1);
    expect(sig3).toBeDefined();
    expect(sig3!.label).toContain('UserProfile');
    expect(sig3!.activeParameter).toBe(1);
  });

  it('keeps rename/references safe for [Type] brackets, unrelated members, shadowed vars, and scoped functions', () => {
    const { service, index } = loadWorkspaceWithStubs();
    const src = [
      `class Dog { [string]$Name; [string] Speak() { return 'woof' } }`,
      `class Car { [string]$Name; [string] Speak() { return 'vroom' } }`,
      `$d = [Dog]::new()`,
      `$c = [Car]::new()`,
      `[Dog[]]$pack = @($d)`,
      `$d.Speak()`,
      `$c.Speak()`,
      `function script:Get-ItemLocal { param($shared) $shared }`,
      `$shared = 10`,
      `Write-Output $shared`,
    ].join('\n');
    const od = openDoc('file:///rename.ps1', src);
    index.set(od.info);

    // Type references must span ONLY `Dog` (not `[Dog]` or `[Dog[]]`)
    const dogTarget = service.resolve(od, src.indexOf('class Dog') + 6)!;
    const dogRefs = service.referencesInDoc(od, dogTarget);
    for (const r of dogRefs) {
      expect(src.slice(r.start, r.end)).toBe('Dog');
    }

    // Member rename on Dog.Speak must NOT include Car.Speak
    const speakTarget = service.resolve(od, src.indexOf('$d.Speak()') + 3)!;
    const speakRefs = service.referencesInDoc(od, speakTarget);
    expect(speakRefs.length).toBe(2); // Dog.Speak decl + $d.Speak() only!
    expect(speakRefs.some((r) => r.start === src.indexOf('$c.Speak()') + 3)).toBe(false);

    // Script var `$shared` must NOT match shadowed parameter `$shared` inside Get-ItemLocal
    const sharedTarget = service.resolve(od, src.indexOf('$shared = 10') + 1)!;
    const sharedRefs = service.referencesInDoc(od, sharedTarget);
    expect(sharedRefs.length).toBe(2); // `$shared = 10` and `Write-Output $shared`

    // Scoped function nameSpan excludes `script:`
    const fnDecl = od.info.symbols.find((s) => s.name === 'Get-ItemLocal')!;
    expect(src.slice(fnDecl.nameStart, fnDecl.nameEnd)).toBe('Get-ItemLocal');
  });

  it('generates <# comment-based help snippet before functions and resolves aliases', () => {
    const { service } = loadWorkspaceWithStubs();
    const helpDoc = openDoc('file:///h.ps1', '<#\nfunction Get-Report { param([string]$Path, [int]$Limit) }');
    const items = service.complete(helpDoc, 2);
    expect(items.length).toBe(1);
    expect(items[0].insertText).toContain('.PARAMETER Path');
    expect(items[0].insertText).toContain('.PARAMETER Limit');

    const aliasDoc = openDoc('file:///a.ps1', 'gci -Path .');
    const hover = service.hover(aliasDoc, 1);
    expect(hover).toBeDefined();
    expect(hover!.markdown).toContain('Get-ChildItem');
    expect(hover!.markdown).toContain('Alias');
  });

  it('computes non-overlapping semantic tokens (preserving base classes & generics), inlay hints, overrides, and references', () => {
    const { service, docs } = loadWorkspaceWithStubs();
    const mod = docs.get('SampleModule.psm1')!;
    const demo = docs.get('Scripts/Invoke-Demo.ps1')!;

    const tokens = service.semanticTokens(demo);
    expect(tokens.length).toBeGreaterThan(10);
    for (let i = 1; i < tokens.length; i++) {
      expect(tokens[i].start).toBeGreaterThanOrEqual(tokens[i - 1].start + tokens[i - 1].length);
    }

    // Semantic tokens on `class UserProfile : EntityBase` highlight `EntityBase` intact (not `ntityBas`)
    const modTokens = service.semanticTokens(mod);
    const baseStart = mod.doc.text.indexOf('EntityBase', mod.doc.text.indexOf('class UserProfile'));
    const baseTok = modTokens.find((t) => t.start === baseStart);
    expect(baseTok?.length).toBe('EntityBase'.length);

    const hints = service.inlayHints(demo, 0, demo.doc.text.length, {
      parameterNames: 'literals',
      variableTypes: true,
      pipelineTypes: true,
    });
    expect(hints.some((h) => h.label.includes('[process]'))).toBe(true);

    const userSym = mod.info.symbols.find((s) => s.kind === 'class' && s.name === 'UserProfile')!;
    expect(userSym).toBeDefined();
    const descMethod = mod.info.symbols.find((s) => s.kind === 'method' && s.container === 'UserProfile' && s.name === 'Describe')!;
    const baseMethod = service.overriddenMethod(descMethod);
    expect(baseMethod?.container).toBe('EntityBase');

    const fnTarget = service.resolve(demo, demo.doc.text.indexOf('Get-UserGreeting') + 2)!;
    const refsInMod = service.referencesInDoc(mod, fnTarget);
    const refsInDemo = service.referencesInDoc(demo, fnTarget);
    expect(refsInMod.length).toBeGreaterThanOrEqual(1);
    expect(refsInDemo.length).toBeGreaterThanOrEqual(1);
  });

  it('supports splatting IntelliSense, multi-overload signatures, size/operator hovers, safe cross-file params, and Module\\Cmdlet', () => {
    const { service, index } = loadWorkspaceWithStubs();

    // Splatting hashtable parameter key completion, ValidateSet value completion, and hover
    const splatKeyDoc = openDoc('file:///splat1.ps1', '$p = @{  }\nGet-UserGreeting @p');
    const keyComp = service.complete(splatKeyDoc, splatKeyDoc.doc.text.indexOf('@{ ') + 3);
    expect(keyComp.some((c) => c.label === 'Name')).toBe(true);
    expect(keyComp.some((c) => c.label === 'Tone')).toBe(true);

    const splatValDoc = openDoc('file:///splat2.ps1', "$p = @{ Tone =  }\nGet-UserGreeting @p");
    const valComp = service.complete(splatValDoc, splatValDoc.doc.text.lastIndexOf('= ') + 2);
    expect(valComp.map((c) => c.label)).toEqual(['Casual', 'Formal', 'Brief']);

    const splatHoverDoc = openDoc('file:///splat3.ps1', "$p = @{ Tone = 'Formal' }\nGet-UserGreeting @p");
    const splatHover = service.hover(splatHoverDoc, splatHoverDoc.doc.text.indexOf('Tone') + 1);
    expect(splatHover?.markdown).toContain('Tone');
    expect(splatHover?.markdown).toContain('Get-UserGreeting');

    // Module-qualified command resolution + .NET & Pester docs links
    const qualDoc = openDoc('file:///qual.ps1', "Microsoft.PowerShell.Management\\Get-ChildItem -Path .\n$sb = [System.Text.StringBuilder]::new()\nDescribe 'x' {}");
    expect(service.hover(qualDoc, qualDoc.doc.text.indexOf('Get-ChildItem') + 2)?.markdown).toContain('Get-ChildItem');
    expect(service.hover(qualDoc, qualDoc.doc.text.indexOf('StringBuilder') + 2)?.markdown).toContain('learn.microsoft.com/dotnet/api/system.text.stringbuilder');
    expect(service.hover(qualDoc, qualDoc.doc.text.indexOf('Describe') + 2)?.markdown).toContain('pester.dev');

    // Multi-overload signatureHelp for String.Substring(startIndex, length)
    const subDoc = openDoc('file:///sub.ps1', "'hello'.Substring(0, 2)");
    const subSig = service.signatureHelp(subDoc, subDoc.doc.text.indexOf('2'));
    expect(subSig).toBeDefined();
    expect(subSig!.overloads!.length).toBeGreaterThanOrEqual(2);
    expect(subSig!.activeParameter).toBe(1);

    // Byte-multiplier size literal hover & unary '!' operator hover
    const sizeDoc = openDoc('file:///sz.ps1', '$sz = 10MB; $neg = !$ok');
    expect(service.hover(sizeDoc, sizeDoc.doc.text.indexOf('10MB') + 2)?.markdown).toContain('10,485,760');
    expect(service.hover(sizeDoc, sizeDoc.doc.text.indexOf('!'))?.markdown).toContain('Logical NOT');

    // $this resolves as autovar (not class), preventing accidental class rename
    const thisDoc = openDoc('file:///this.ps1', 'class Box { [int]$V; [int] Get() { return $this.V } }');
    index.set(thisDoc.info);
    const thisTarget = service.resolve(thisDoc, thisDoc.doc.text.indexOf('$this') + 2);
    expect(thisTarget?.kind).toBe('autovar');

    // Cross-file $script:Path variable must NOT match param($Path) in another file
    const f1 = openDoc('file:///f1.ps1', '$script:Path = "a"\nWrite-Output $script:Path');
    const f2 = openDoc('file:///f2.ps1', 'function Use-It { param($Path) $Path }');
    index.set(f1.info);
    index.set(f2.info);
    const varTarget = service.resolve(f1, f1.doc.text.indexOf('$script:Path') + 8)!;
    expect(service.referencesInDoc(f2, varTarget)).toEqual([]);

    // Transitive subtypesOf + ClassMethod call hierarchy
    const hierDoc = openDoc('file:///hier.ps1', [
      'class Base { [void] Run() {} }',
      'class Mid : Base {}',
      "class Leaf : Mid { [void] Go() { Get-UserGreeting -Name 'Ada' } }",
      'function Invoke-Leaf { $l = [Leaf]::new(); $l.Go() }',
    ].join('\n'));
    index.set(hierDoc.info);
    expect(index.subtypesOf('Base').map((s) => s.name).sort()).toEqual(['Leaf', 'Mid']);
    const goSym = hierDoc.info.symbols.find((s) => s.kind === 'method' && s.name === 'Go')!;
    expect(service.outgoingCalls(hierDoc, goSym).some((c) => c.target.name === 'Get-UserGreeting')).toBe(true);
    expect(service.incomingCallsInDoc(hierDoc, goSym).some((c) => c.caller.name === 'Invoke-Leaf')).toBe(true);

    // No noisy completions inside comments or single-quoted strings
    const quietDoc = openDoc('file:///quiet.ps1', "# Get-\n'Get-'");
    expect(service.complete(quietDoc, 5)).toEqual([]);
    expect(service.complete(quietDoc, quietDoc.doc.text.indexOf("'Get-") + 4)).toEqual([]);
  });

  it('handles round-3 semantics: method-arg completion, cross-file param refs/rename, flag-dependent types, implicit object base, and string/indexer suppression', () => {
    const { service, index, docs } = loadWorkspaceWithStubs();
    const mod = docs.get('SampleModule.psm1')!;
    const demo = docs.get('Scripts/Invoke-Demo.ps1')!;

    // 1. Variable completion inside `.Method(...)` and `[Type]::Method(...)` argument lists
    const mArgDoc = openDoc('file:///marg.ps1', "$needle = 'a'\n$hay = 'abc'\n'hello'.Replace($n)");
    const mArgOff = mArgDoc.doc.text.indexOf('$n') + 2;
    expect(service.complete(mArgDoc, mArgOff).some((c) => c.label === '$needle')).toBe(true);

    const sArgDoc = openDoc('file:///sarg.ps1', "$root = 'c:'\n$sub = 'x'\n[System.IO.Path]::Combine($root, $s)");
    const sArgOff = sArgDoc.doc.text.indexOf('$s)') + 2;
    expect(service.complete(sArgDoc, sArgOff).some((c) => c.label === '$sub')).toBe(true);

    // 2. Suppress member/postfix completions inside double-quoted strings and type dumps inside `[...]` indexers
    const inStrDoc = openDoc('file:///instr.ps1', '$x = "hi"\n"Hello $x."');
    expect(service.complete(inStrDoc, inStrDoc.doc.text.lastIndexOf('$x.') + 3)).toEqual([]);
    const idxDoc = openDoc('file:///idxsupp.ps1', '$arr = @(1, 2)\n$index = 0\n$arr[$in]');
    const idxComp = service.complete(idxDoc, idxDoc.doc.text.indexOf('$in') + 3);
    expect(idxComp.some((c) => c.label === '$index')).toBe(true);
    expect(idxComp.some((c) => c.kind === 'class')).toBe(false);

    // 3. FQN type completion `[System.IO.Fi` + splat `@p` completion + switch colon-only `$true`/`$false`
    const fqnDoc = openDoc('file:///fqn.ps1', '[System.IO.Fi');
    expect(service.complete(fqnDoc, fqnDoc.doc.text.length).some((c) => c.label === 'System.IO.FileInfo')).toBe(true);

    const splatVarDoc = openDoc('file:///sv.ps1', "$params = @{ Path = '.' }\nGet-ChildItem @pa");
    expect(service.complete(splatVarDoc, splatVarDoc.doc.text.length).some((c) => c.label === '@params')).toBe(true);

    const swSpace = openDoc('file:///sw1.ps1', 'Get-ChildItem -Recurse ');
    expect(service.complete(swSpace, swSpace.doc.text.length).some((c) => c.label === '$true')).toBe(false);
    const swColon = openDoc('file:///sw2.ps1', 'Get-ChildItem -Recurse:');
    expect(service.complete(swColon, swColon.doc.text.length).map((c) => c.label)).toEqual(['$true', '$false']);

    // 4. Cross-file function parameter references across Parameter decl, body $Tone, -Tone arg, and splat key
    const splatCaller = openDoc('file:///splatcaller.ps1', "$opts = @{ Name = 'Ada'; Tone = 'Brief' }\nGet-UserGreeting @opts");
    index.set(splatCaller.info);
    const toneArgTarget = service.resolve(demo, demo.doc.text.indexOf('-Tone') + 2)!;
    expect(toneArgTarget.kind).toBe('param');
    expect(service.referencesInDoc(mod, toneArgTarget).length).toBeGreaterThanOrEqual(2);
    expect(service.referencesInDoc(demo, toneArgTarget).length).toBe(1);
    expect(service.referencesInDoc(splatCaller, toneArgTarget).length).toBe(1);

    // Also from inside SampleModule.psm1 parameter declaration (`$Tone`)
    const toneDeclOff = mod.doc.text.indexOf('$Tone') + 2;
    const toneLocalTarget = service.resolve(mod, toneDeclOff)!;
    expect(toneLocalTarget.kind).toBe('local');
    expect(service.referencesInDoc(demo, toneLocalTarget).length).toBe(1);
    expect(service.referencesInDoc(splatCaller, toneLocalTarget).length).toBe(1);

    // 5. Flag-dependent return types, ForEach-Object pipeline output, Dictionary/List typing, and implicit [object] base
    const flagsDoc = openDoc('file:///flags.ps1', [
      `$raw = Get-Content -Path 'a.txt' -Raw`,
      `$raw.`,
      `$map = ConvertFrom-Json '{}' -AsHashtable`,
      `$map.`,
      `$names = Get-ChildItem | ForEach-Object { $_.FullName }`,
      `$names.`,
      `$dict = [System.Collections.Generic.Dictionary[string, System.IO.FileInfo]]::new()`,
      `$one = $dict['k']`,
      `$one.`,
      `$lst = [System.Collections.Generic.List[System.IO.FileInfo]]::new()`,
      `$arr = $lst.ToArray()`,
      `$arr[0].`,
    ].join('\n'));
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$raw.') + 5).some((c) => c.label === 'Substring')).toBe(true);
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$map.') + 5).some((c) => c.label === 'ContainsKey')).toBe(true);
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$names.') + 7).some((c) => c.label === 'ToLower')).toBe(true);
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$one.') + 5).some((c) => c.label === 'FullName')).toBe(true);
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$arr[0].') + 8).some((c) => c.label === 'BaseName')).toBe(true);
    // Implicit [object] base exposes .GetType() on FileInfo
    expect(service.complete(flagsDoc, flagsDoc.doc.text.indexOf('$one.') + 5).some((c) => c.label === 'GetType')).toBe(true);

    // 6. SignatureHelp picks 2-arg overload after trailing comma & inlay hints skip already-bound named params
    const trailingCommaSig = service.signatureHelp(openDoc('file:///tc.ps1', "'hello'.Substring(0, )"), "'hello'.Substring(0, ".length);
    expect(trailingCommaSig?.activeParameter).toBe(1);
    expect(trailingCommaSig?.overloads?.[trailingCommaSig.activeSignature ?? 0].parameters.length).toBe(2);

    const hintDoc = openDoc('file:///ih.ps1', "Copy-Item -Path 'a' 'b'");
    const hints = service.inlayHints(hintDoc, 0, hintDoc.doc.text.length, {
      parameterNames: 'literals',
      variableTypes: false,
      pipelineTypes: false,
    });
    expect(hints.some((h) => h.label === '-Destination:')).toBe(true);

    // 7. $global:X does not conflate with $script:X in varsByKey / references
    const scopeDoc = openDoc('file:///scope.ps1', '$global:Cfg = 1\n$script:Cfg = 2\nWrite-Output $script:Cfg');
    index.set(scopeDoc.info);
    expect(scopeDoc.info.varsByKey.get('cfg')?.scope).toBe('script');
    const globalCompDoc = openDoc('file:///gcomp.ps1', '$global:Cf');
    expect(service.complete(globalCompDoc, globalCompDoc.doc.text.length).some((c) => c.insertText === 'Cfg' && c.detail?.includes('(global)'))).toBe(true);
  });

  it('handles round-4 semantics: global shadowing, top-level param, scoped splats, ctor refs, alias guards, generic/alias/sub-word completions, contextual types, and intrinsic .Where/.ForEach', () => {
    const { service, index } = loadWorkspaceWithStubs();

    // 1. $global:Shared isolation when another file declares local $Shared
    const g1 = openDoc('file:///g1.ps1', '$global:Shared = 1\nWrite-Output $global:Shared');
    const g2 = openDoc('file:///g2.ps1', 'function Test-Local { $Shared = 2; $Shared }\nWrite-Output $global:Shared');
    index.set(g1.info);
    index.set(g2.info);
    const gTarget = service.resolve(g1, g1.doc.text.indexOf('$global:Shared') + 8)!;
    const g2Refs = service.referencesInDoc(g2, gTarget);
    expect(g2Refs.length).toBe(1);

    // 2. Top-level param($TopArg) resolves and shares refs with body $TopArg
    const topDoc = openDoc('file:///top.ps1', 'param([string]$TopArg)\nWrite-Output $TopArg');
    index.set(topDoc.info);
    const topTarget = service.resolve(topDoc, topDoc.doc.text.indexOf('$TopArg') + 2)!;
    expect(topTarget.kind).toBe('sym');
    expect(service.referencesInDoc(topDoc, topTarget).length).toBe(2);

    // 3. Reassigned splat hashtable maps keys to the right command only
    const reSplat = openDoc('file:///resplat.ps1', [
      "$p = @{ Path = '.' }",
      'Get-ChildItem @p',
      "$p = @{ Name = 'pwsh' }",
      'Get-Process @p',
    ].join('\n'));
    index.set(reSplat.info);
    const pathKeyTarget = service.resolve(reSplat, reSplat.doc.text.indexOf('Path') + 1);
    expect(pathKeyTarget?.kind === 'param' && pathKeyTarget.cmd.name).toBe('Get-ChildItem');
    const nameKeyTarget = service.resolve(reSplat, reSplat.doc.text.indexOf('Name') + 1);
    expect(nameKeyTarget?.kind === 'param' && nameKeyTarget.cmd.name).toBe('Get-Process');

    // 4. Constructor [Widget]::new() counted in references and incoming calls; no false [object] matches
    const ctorDoc = openDoc('file:///ctor.ps1', [
      'class Widget { Widget([string]$n) {} [void] Render() {} }',
      'function New-Widget { [Widget]::new("a") }',
      'function Use-Obj { param([object]$o) $o.Render() }',
    ].join('\n'));
    index.set(ctorDoc.info);
    const ctorSym = ctorDoc.info.symbols.find((s) => s.kind === 'method' && s.isConstructor && s.container === 'Widget')!;
    expect(ctorSym).toBeDefined();
    expect(service.referencesInDoc(ctorDoc, { kind: 'sym', sym: ctorSym, span: { start: ctorSym.start, end: ctorSym.end } }).length).toBe(2);
    expect(service.incomingCallsInDoc(ctorDoc, ctorSym).some((c) => c.caller.name === 'New-Widget')).toBe(true);
    const renderSym = ctorDoc.info.symbols.find((s) => s.kind === 'method' && s.name === 'Render')!;
    expect(service.referencesInDoc(ctorDoc, { kind: 'sym', sym: renderSym, span: { start: renderSym.start, end: renderSym.end } }).length).toBe(1);

    // 5. Parameter alias `viaAlias` flag & `{ forRename: true }` skips alias call sites
    const aliasParamDoc = openDoc('file:///ap.ps1', [
      "function Invoke-Aliased { param([Alias('Target')][string]$Destination) $Destination }",
      "Invoke-Aliased -Target 'a'",
      "Invoke-Aliased -Dest 'b'",
    ].join('\n'));
    index.set(aliasParamDoc.info);
    const aliasSite = service.resolve(aliasParamDoc, aliasParamDoc.doc.text.indexOf('-Target') + 2);
    expect(aliasSite?.kind === 'param' && aliasSite.viaAlias).toBe('Target');
    const destDecl = service.resolve(aliasParamDoc, aliasParamDoc.doc.text.indexOf('$Destination') + 2)!;
    const allRefs = service.referencesInDoc(aliasParamDoc, destDecl);
    const renameRefs = service.referencesInDoc(aliasParamDoc, destDecl, { forRename: true });
    expect(allRefs.length).toBe(4);
    expect(renameRefs.length).toBe(3);

    // 6. No false ValidateSet on `Get-Command `, generic type arg completions, alias param completion, and sub-word cmdlet completion
    const gcDoc = openDoc('file:///gc.ps1', 'Get-Command ');
    expect(service.complete(gcDoc, gcDoc.doc.text.length).some((c) => c.label === "'All'")).toBe(false);

    const genDoc1 = openDoc('file:///gen1.ps1', '[System.Collections.Generic.List[str');
    expect(service.complete(genDoc1, genDoc1.doc.text.length).some((c) => c.label === 'string')).toBe(true);
    const genDoc2 = openDoc('file:///gen2.ps1', '[System.Collections.Generic.Dictionary[string, fi');
    expect(service.complete(genDoc2, genDoc2.doc.text.length).some((c) => c.label === 'System.IO.FileInfo')).toBe(true);

    const eaDoc = openDoc('file:///ea.ps1', 'Get-Item -ea');
    expect(service.complete(eaDoc, eaDoc.doc.text.length).some((c) => c.label === '-ErrorAction')).toBe(true);

    const subWordDoc = openDoc('file:///swcmd.ps1', 'Json');
    expect(service.complete(subWordDoc, subWordDoc.doc.text.length).some((c) => c.label === 'ConvertFrom-Json')).toBe(true);

    // 7. Contextual return types + intrinsic .Where/.ForEach pipeline typing + array/element membersOf + new stubs
    const ctxDoc = openDoc('file:///ctx.ps1', [
      'Start-Transcript',
      'Install-PSResource',
      "$d = Get-Date -Format 'o'",
      '$d.',
      "$b = Get-Content -Path 'a.bin' -AsByteStream",
      '$b.',
      "$sec = Read-Host -AsSecureString",
      '$sec.',
      "$ok = Test-Connection 'localhost' -Quiet",
      '$ok.',
      '$files = Get-ChildItem',
      '$files.Where({ $_. })',
      '$files.',
      '$sr = [System.IO.StreamReader]::new("a.txt")',
      '$sr.',
    ].join('\n'));
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$d.') + 3).some((c) => c.label === 'Substring')).toBe(true);
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$b.') + 3).some((c) => c.label === 'Length')).toBe(true);
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$sec.') + 5).some((c) => c.label === 'Length')).toBe(true);
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$ok.') + 4).some((c) => c.label === 'CompareTo')).toBe(true);
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$_.') + 3).some((c) => c.label === 'FullName')).toBe(true);
    const filesMembers = service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$files.') + 7);
    expect(filesMembers.some((c) => c.label === 'Length')).toBe(true);
    expect(filesMembers.some((c) => c.label === 'Where')).toBe(true);
    expect(filesMembers.some((c) => c.label === 'FullName')).toBe(true);
    expect(service.complete(ctxDoc, ctxDoc.doc.text.indexOf('$sr.') + 4).some((c) => c.label === 'ReadLine')).toBe(true);
    expect(service.hover(ctxDoc, ctxDoc.doc.text.indexOf('Start-Transcript') + 2)?.markdown).toContain('microsoft.powershell.host');
    expect(service.hover(ctxDoc, ctxDoc.doc.text.indexOf('Install-PSResource') + 2)?.markdown).toContain('microsoft.powershell.psresourceget');

    // 8. Set-Alias mixed named/switch/positional parsing + intrinsic .Where{} shorthand without parens
    const saDoc = openDoc('file:///sa.ps1', "Set-Alias -Name mygi Get-Item\nSet-Alias -Force mygci Get-ChildItem\n$fs = Get-ChildItem\n$fs.Where{ $_. }");
    index.set(saDoc.info);
    expect(index.resolveCommand('mygi')?.sym.name).toBe('Get-Item');
    expect(index.resolveCommand('mygci')?.sym.name).toBe('Get-ChildItem');
    expect(service.complete(saDoc, saDoc.doc.text.indexOf('$_.') + 3).some((c) => c.label === 'FullName')).toBe(true);
  });
});
