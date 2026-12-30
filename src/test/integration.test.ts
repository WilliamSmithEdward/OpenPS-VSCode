import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { OpenPsApi } from '../extension';

suite('OpenPS VS Code integration', () => {
  let api: OpenPsApi;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<OpenPsApi>('WilliamSmithE.openps');
    assert.ok(ext, 'OpenPS extension should be loaded');
    api = await ext.activate();
    await api.ready();
  });

  test('indexes workspace files, module manifests, bundled stubs, and discovers Pester tests', () => {
    const stats = api.stats();
    assert.ok(stats.files >= 12, `Expected at least 12 indexed files (stubs + workspace), got ${stats.files}`);
    assert.ok(stats.symbols >= 120, `Expected at least 120 indexed symbols, got ${stats.symbols}`);
    assert.ok(stats.manifests >= 1, `Expected at least 1 indexed .psd1 manifest, got ${stats.manifests}`);
    assert.ok(api.testCount() >= 3, `Expected at least 3 discovered Pester tests, got ${api.testCount()}`);
  });

  test('provides hover, operator hover, definition, completion, signature help, outline, fuzzy search, folding, semantic tokens, code actions, TODOs, and safe rename on Invoke-Demo.ps1', async () => {
    const files = await vscode.workspace.findFiles('**/Invoke-Demo.ps1');
    assert.strictEqual(files.length, 1);
    const doc = await vscode.workspace.openTextDocument(files[0]);
    await vscode.window.showTextDocument(doc);

    const text = doc.getText();
    const fnIdx = text.indexOf('Get-UserGreeting');
    assert.ok(fnIdx > 0);
    const fnPos = doc.positionAt(fnIdx + 2);

    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, fnPos);
    assert.ok(hovers && hovers.length > 0, 'Hover should return Quick Info for Get-UserGreeting');
    const md = hovers[0].contents.map((c) => (typeof c === 'string' ? c : c.value)).join('\n');
    assert.ok(md.includes('Get-UserGreeting'), `Expected Get-UserGreeting in hover, got: ${md}`);

    const defs = await vscode.commands.executeCommand<vscode.Location[]>('vscode.executeDefinitionProvider', doc.uri, fnPos);
    assert.ok(defs && defs.length > 0, 'Definition should navigate to SampleModule.psm1');
    assert.ok(defs[0].uri.fsPath.endsWith('SampleModule.psm1'));

    const dotPos = doc.positionAt(text.indexOf('$config.Environment') + '$config.'.length);
    const comp = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, dotPos);
    assert.ok(comp.items.some((i) => i.label === 'Environment'), 'Completion should include PSCustomObject property Environment');
    assert.ok(comp.items.some((i) => i.label === 'RetryCount'), 'Completion should include PSCustomObject property RetryCount');

    const tonePos = doc.positionAt(text.indexOf("'Formal'") + 1);
    const sig = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', doc.uri, tonePos);
    assert.ok(sig && sig.signatures.length > 0, 'Signature help should resolve Get-UserGreeting parameters');

    // Wait briefly for debounced TODO decorations
    await new Promise((r) => setTimeout(r, 250));
    const todos = api.todos(doc.uri);
    assert.ok(todos.length >= 1, 'TODO comment should be highlighted');

    const modFiles = await vscode.workspace.findFiles('**/SampleModule.psm1');
    const modDoc = await vscode.workspace.openTextDocument(modFiles[0]);
    const outline = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', modDoc.uri);
    assert.ok(outline && outline.some((s) => s.name === 'UserProfile'), 'Outline should contain UserProfile class');
    assert.ok(outline && outline.some((s) => s.name === 'Get-UserGreeting'), 'Outline should contain Get-UserGreeting');

    const wsSyms = await vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', 'UsrPrf');
    assert.ok(wsSyms && wsSyms.some((s) => s.name === 'UserProfile'), 'Fuzzy workspace symbol search should find UserProfile');

    const folds = await vscode.commands.executeCommand<vscode.FoldingRange[]>('vscode.executeFoldingRangeProvider', modDoc.uri);
    assert.ok(folds && folds.length > 0, 'Folding ranges should be provided');

    const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>('vscode.provideDocumentSemanticTokens', doc.uri);
    assert.ok(tokens && tokens.data.length > 0, 'Semantic tokens should be provided');

    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(fnPos, fnPos));
    assert.ok(Array.isArray(actions) && actions.some((a) => a.title.includes('splatting')), 'Code actions should offer splatting refactoring');

    const edits = await vscode.commands.executeCommand<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, fnPos, 'Get-MemberGreeting');
    assert.ok(edits && edits.size > 0, 'Rename provider should return workspace edits');

    // Verify cross-file parameter rename updates both `-Tone` in Invoke-Demo.ps1 and `$Tone` in SampleModule.psm1
    const toneParamIdx = text.indexOf('-Tone');
    assert.ok(toneParamIdx > 0, 'Expected -Tone argument in Invoke-Demo.ps1');
    const paramEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      doc.uri,
      doc.positionAt(toneParamIdx + 2),
      'Style',
    );
    assert.ok(paramEdit && paramEdit.size >= 2, `Parameter rename should edit both caller and module, got ${paramEdit?.size ?? 0} file(s)`);
    assert.ok(paramEdit.get(doc.uri).some((te) => te.newText === '-Style'), 'Caller edit should preserve leading dash (-Style)');
    assert.ok(paramEdit.get(modDoc.uri).some((te) => te.newText === '$Style'), 'Module edit should preserve leading $ ($Style)');

    // Verify class rename preserves `[...]` brackets on `[UserProfile]::new`
    const clsIdx = text.indexOf('[UserProfile]');
    if (clsIdx >= 0) {
      const clsEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
        'vscode.executeDocumentRenameProvider',
        doc.uri,
        doc.positionAt(clsIdx + 2),
        'MemberProfile',
      );
      assert.ok(clsEdit && clsEdit.size > 0, 'Class rename should produce workspace edits');
      const demoEdits = clsEdit.get(doc.uri);
      for (const te of demoEdits) {
        assert.strictEqual(doc.getText(te.range), 'UserProfile', 'Class rename must replace only base name inside brackets');
      }
    }
  });

  test('reports zero syntax errors on SyntaxZoo.ps1, provides operator hover, and loads profile decorations cleanly', async () => {
    const zooFiles = await vscode.workspace.findFiles('**/SyntaxZoo.ps1');
    assert.strictEqual(zooFiles.length, 1);
    const zooDoc = await vscode.workspace.openTextDocument(zooFiles[0]);
    await vscode.window.showTextDocument(zooDoc);

    await new Promise((r) => setTimeout(r, 300));
    const diags = vscode.languages.getDiagnostics(zooDoc.uri).filter((d) => d.severity === vscode.DiagnosticSeverity.Error);
    assert.strictEqual(diags.length, 0, `Expected 0 error diagnostics on SyntaxZoo.ps1, got: ${diags.map((d) => d.message).join('; ')}`);

    // Operator hover on `??` in SyntaxZoo.ps1
    const zooText = zooDoc.getText();
    const coalIdx = zooText.indexOf('??');
    if (coalIdx >= 0) {
      const opHovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', zooDoc.uri, zooDoc.positionAt(coalIdx));
      assert.ok(opHovers && opHovers.length > 0, 'Hover should describe PowerShell ?? operator');
    }

    const loaded = api.loadProfile(JSON.stringify({
      functions: [{ name: 'Test-SyntaxZoo', file: zooDoc.uri.fsPath, line: 34, calls: 2, selfMs: 14.2, inclusiveMs: 22.0 }],
    }));
    assert.strictEqual(loaded, true);
    const costs = api.profileCosts(zooDoc.uri);
    assert.ok(costs.length >= 1, 'Loaded profile should decorate matching PowerShell lines');
  });

  test('provides CodeLens, AST DocumentLinks, and PowerShell Gallery hover on SampleModule.psd1 + Pester CodeLens on tests', async () => {
    const psdFiles = await vscode.workspace.findFiles('**/SampleModule.psd1');
    assert.strictEqual(psdFiles.length, 1);
    const psdDoc = await vscode.workspace.openTextDocument(psdFiles[0]);
    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', psdDoc.uri);
    assert.ok(lenses && lenses.length >= 2, 'Manifest should provide Open RootModule + Sync Exported Functions CodeLens');

    const links = await vscode.commands.executeCommand<vscode.DocumentLink[]>('vscode.executeLinkProvider', psdDoc.uri);
    assert.ok(links && links.some((l) => l.target?.fsPath.endsWith('SampleModule.psm1')), 'Manifest should link RootModule');

    const pesterLine = psdDoc.getText().split(/\r?\n/).findIndex((l) => l.includes("'Pester'"));
    assert.ok(pesterLine >= 0);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', psdDoc.uri, new vscode.Position(pesterLine, 20));
    assert.ok(hovers && hovers.length > 0, 'Manifest should provide PowerShell Gallery hover on RequiredModules');

    // Inline Pester Run | Debug CodeLens on SampleModule.Tests.ps1
    const testFiles = await vscode.workspace.findFiles('**/SampleModule.Tests.ps1');
    assert.strictEqual(testFiles.length, 1);
    const testDoc = await vscode.workspace.openTextDocument(testFiles[0]);
    const testLenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', testDoc.uri);
    assert.ok(testLenses && testLenses.some((l) => l.command?.command === 'openps.runPesterNode'), 'Pester test file should provide inline Run/Debug CodeLenses');
  });

  test('provides array-addition-in-loop diagnostic + List[object] Quick Fix and multi-overload SignatureHelp in VS Code', async () => {
    const doc = await vscode.workspace.openTextDocument({
      language: 'powershell',
      content: "$out = @()\nforeach ($i in 1..3) {\n    $out += $i\n}\n'hello'.Substring(0, 2)\n",
    });
    await vscode.window.showTextDocument(doc);
    await new Promise((r) => setTimeout(r, 300));

    const diags = vscode.languages.getDiagnostics(doc.uri);
    const arrDiag = diags.find((d) => d.code === 'array-addition-in-loop');
    assert.ok(arrDiag, `Expected array-addition-in-loop diagnostic, got: ${diags.map((d) => String(d.code)).join(', ')}`);

    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      'vscode.executeCodeActionProvider',
      doc.uri,
      arrDiag!.range,
    );
    assert.ok(actions && actions.some((a) => a.title.includes('List[object]')), 'Expected List[object] Quick Fix for array-addition-in-loop');

    const subPos = doc.positionAt(doc.getText().indexOf(', 2') + 2);
    const sig = await vscode.commands.executeCommand<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', doc.uri, subPos);
    assert.ok(sig && sig.signatures.length >= 2, 'Expected multiple String.Substring overloads in SignatureHelp');

    const allCmds = await vscode.commands.getCommands(true);
    assert.ok(allCmds.includes('openps.dotSourceFile'), 'openps.dotSourceFile command should be registered');
    assert.ok(allCmds.includes('openps.importModule'), 'openps.importModule command should be registered');
    assert.ok(allCmds.includes('openps.restartConsole'), 'openps.restartConsole command should be registered');
    assert.ok(allCmds.includes('openps.runFileWithArgs'), 'openps.runFileWithArgs command should be registered');
    assert.ok(allCmds.includes('openps.runFileWithRuntime'), 'openps.runFileWithRuntime command should be registered');
    assert.ok(allCmds.includes('openps.runFunctionAtCursor'), 'openps.runFunctionAtCursor command should be registered');
  });

  test('resolves new Host/PSResourceGet/.NET stubs and offers alias/generic completions in live VS Code', async () => {
    const doc = await vscode.workspace.openTextDocument({
      language: 'powershell',
      content: [
        'Start-Transcript',
        'Install-PSResource',
        'Get-Item -ea',
        '$sr = [System.IO.StreamReader]::new("a.txt")',
        '$sr.',
      ].join('\n'),
    });
    await vscode.window.showTextDocument(doc);

    const hostHover = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(0, 4));
    assert.ok(hostHover && hostHover.length > 0, 'Start-Transcript should provide hover from Microsoft.PowerShell.Host stub');
    const resHover = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(1, 4));
    assert.ok(resHover && resHover.length > 0, 'Install-PSResource should provide hover from PSResourceGet stub');

    const eaComp = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(2, 12));
    assert.ok(eaComp.items.some((i) => i.label === '-ErrorAction'), 'Parameter alias -ea should complete -ErrorAction');

    const srComp = await vscode.commands.executeCommand<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, new vscode.Position(4, 4));
    assert.ok(srComp.items.some((i) => i.label === 'ReadLine'), 'StreamReader should complete ReadLine');
  });

  test('opens native-themed OpenPS Settings webview', async () => {
    await vscode.commands.executeCommand('openps.openSettings');
    assert.strictEqual(api.settingsOpen(), true);
  });

  test('discovers installed PowerShell runtimes including WindowsApps MSIX / WinGet aliases', async () => {
    const rts = await api.runtimes();
    assert.ok(Array.isArray(rts), 'Expected runtimes() to return an array');
    if (process.platform === 'win32') {
      assert.ok(rts.length >= 1, 'Expected at least Windows PowerShell on Windows');
      const localApp = process.env.LOCALAPPDATA;
      if (localApp) {
        const winAppsPwsh = join(localApp, 'Microsoft', 'WindowsApps', 'pwsh.exe');
        let hasAlias = false;
        try {
          const st = await lstat(winAppsPwsh);
          hasAlias = st.isSymbolicLink() || st.isFile();
        } catch {
          hasAlias = false;
        }
        if (hasAlias) {
          const found = rts.find((r) => r.executable.toLowerCase() === winAppsPwsh.toLowerCase());
          assert.ok(found, `Expected WindowsApps AppExecutionAlias to be discovered: ${winAppsPwsh}`);
          assert.strictEqual(found!.edition, 'Core');
          assert.ok(found!.version && /^\d+\.\d+/.test(found!.version), `Expected probed PowerShell version, got ${found!.version}`);
          assert.strictEqual(rts[0].edition, 'Core', 'PowerShell 7+ should rank ahead of Windows PowerShell 5.1');
        }
      }
    }
  });

  test('evaluates new edits without duplicating diagnostics onto virtual diff snapshots and restores on rollback', async () => {
    const buggy = '$out = @()\nforeach ($i in 1..3) {\n    $out += $i\n}\n';
    const fixed = '$out = [System.Collections.Generic.List[object]]::new()\nforeach ($i in 1..3) {\n    $out.Add($i)\n}\n';

    const doc = await vscode.workspace.openTextDocument({ language: 'powershell', content: buggy });
    await vscode.window.showTextDocument(doc);
    await new Promise((r) => setTimeout(r, 300));

    const initialDiags = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.code === 'array-addition-in-loop');
    assert.strictEqual(initialDiags.length, 1, 'Expected 1 array-addition-in-loop diagnostic initially');

    // Simulate a Copilot diff/snapshot virtual document holding the old pre-edit text
    const scheme = 'openps-test-snapshot';
    const providerReg = vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: () => buggy,
    });
    try {
      const snapUri = vscode.Uri.parse(`${scheme}:/Snapshot.ps1`);
      const snapDoc = await vscode.workspace.openTextDocument(snapUri);
      await vscode.languages.setTextDocumentLanguage(snapDoc, 'powershell');
      await new Promise((r) => setTimeout(r, 300));

      const snapDiags = vscode.languages.getDiagnostics(snapUri);
      assert.strictEqual(snapDiags.length, 0, `Virtual snapshot URI must not receive diagnostics, got: ${snapDiags.map((d) => d.message).join('; ')}`);

      // Apply an unsaved WorkspaceEdit fixing the issue (as Copilot Edits does before Keep/Undo)
      const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      const fixEdit = new vscode.WorkspaceEdit();
      fixEdit.replace(doc.uri, fullRange, fixed);
      assert.strictEqual(await vscode.workspace.applyEdit(fixEdit), true);
      await new Promise((r) => setTimeout(r, 300));

      const afterFixDiags = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.code === 'array-addition-in-loop');
      assert.strictEqual(afterFixDiags.length, 0, 'Expected stale diagnostic to clear on new unsaved edit');

      // Roll back the edit (as Copilot Undo does) and confirm diagnostic returns without duplication
      const fixedRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      const undoEdit = new vscode.WorkspaceEdit();
      undoEdit.replace(doc.uri, fixedRange, buggy);
      assert.strictEqual(await vscode.workspace.applyEdit(undoEdit), true);
      await new Promise((r) => setTimeout(r, 300));

      const afterUndoDiags = vscode.languages.getDiagnostics(doc.uri).filter((d) => d.code === 'array-addition-in-loop');
      assert.strictEqual(afterUndoDiags.length, 1, 'Expected exactly 1 diagnostic after rollback');
    } finally {
      providerReg.dispose();
    }
  });

  test('registers all 12 OpenPS LM/MCP tools and invokes read-only analysis tools in live VS Code', async () => {
    const names = api.agentTools();
    assert.strictEqual(names.length, 12, `Expected 12 agent tools, got ${names.length}`);

    const lm = (vscode as unknown as {
      lm?: {
        tools?: ReadonlyArray<{ name: string }>;
        invokeTool?: (name: string, options: { input: Record<string, unknown>; toolInvocationToken: undefined }) => Promise<{ content?: Array<{ value?: string }> }>;
      };
    }).lm;

    if (lm?.tools && typeof lm.invokeTool === 'function') {
      const registered = new Set(lm.tools.map((t) => t.name));
      for (const name of names) {
        assert.ok(registered.has(name), `Expected ${name} to be registered in vscode.lm.tools`);
      }

      const invokeJson = async (toolName: string, input: Record<string, unknown>) => {
        const res = await lm.invokeTool!(toolName, { input, toolInvocationToken: undefined });
        const text = (res?.content ?? []).map((p) => p.value ?? '').join('');
        return JSON.parse(text) as Record<string, unknown>;
      };

      const diagOut = await invokeJson('openps_getDiagnostics', {});
      assert.ok(typeof diagOut.filesChecked === 'number' && diagOut.filesChecked >= 1, 'Expected openps_getDiagnostics to check workspace files');

      const symOut = await invokeJson('openps_listSymbols', { query: 'Get-Greeting' });
      assert.ok(Array.isArray(symOut.symbols) && symOut.symbols.length >= 1, 'Expected openps_listSymbols to find Get-Greeting');

      const inspectOut = await invokeJson('openps_inspectSymbol', { name: 'Get-ChildItem' });
      assert.ok(Array.isArray(inspectOut.matches) && inspectOut.matches.length >= 1, 'Expected openps_inspectSymbol to resolve Get-ChildItem stub');

      const modOut = await invokeJson('openps_getModuleInfo', {});
      assert.ok(typeof modOut.count === 'number' && modOut.count >= 1, 'Expected openps_getModuleInfo to list SampleModule.psd1');

      const pesterOut = await invokeJson('openps_listPesterTests', {});
      assert.ok(typeof pesterOut.testFiles === 'number' && pesterOut.testFiles >= 1, 'Expected openps_listPesterTests to discover SampleModule.Tests.ps1');

      const rtOut = await invokeJson('openps_listRuntimes', {});
      assert.ok(Array.isArray(rtOut.runtimes), 'Expected openps_listRuntimes to return runtimes array');
    }
  });

  test('has no unresolved %key% placeholders in package.json', () => {
    const root = join(__dirname, '../..');
    const pkg = readFileSync(join(root, 'package.json'), 'utf8');
    const nls = JSON.parse(readFileSync(join(root, 'package.nls.json'), 'utf8')) as Record<string, string>;
    for (const m of pkg.matchAll(/"%([^%]+)%"/g)) {
      assert.ok(m[1] in nls, `Missing package.nls.json entry for %${m[1]}%`);
    }
  });
});
