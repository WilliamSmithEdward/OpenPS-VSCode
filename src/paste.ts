/**
 * Paste with Usings using VS Code 1.97+ `registerDocumentPasteEditProvider`,
 * runtime feature-detected so `engines.vscode` stays `^1.95.0`.
 * Only inserts `using` statements actually referenced by the pasted snippet
 * and rebases relative `using module` paths across directories.
 */
import * as vscode from 'vscode';
import { pasteUsingEdits } from './core/paste';
import type { Workspace } from './workspace';

const MIME = 'application/vnd.openps.source';

export interface PasteController {
  disposables: vscode.Disposable[];
}

interface PasteApiShape {
  registerDocumentPasteEditProvider?: (
    selector: vscode.DocumentSelector,
    provider: {
      prepareDocumentPaste?(
        document: vscode.TextDocument,
        ranges: readonly vscode.Range[],
        dataTransfer: vscode.DataTransfer,
        token: vscode.CancellationToken,
      ): Promise<void> | void;
      provideDocumentPasteEdits?(
        document: vscode.TextDocument,
        ranges: readonly vscode.Range[],
        dataTransfer: vscode.DataTransfer,
        context: unknown,
        token: vscode.CancellationToken,
      ): Promise<unknown[] | undefined> | unknown[] | undefined;
    },
    metadata: {
      copyMimeTypes?: readonly string[];
      pasteMimeTypes?: readonly string[];
      providedPasteEditKinds?: readonly unknown[];
    },
  ) => vscode.Disposable;
}

export function registerPaste(workspace: Workspace): PasteController {
  const langs = vscode.languages as unknown as PasteApiShape;
  const vsAny = vscode as unknown as {
    DocumentPasteEdit?: new (insertText: string, title: string, kind: unknown) => { additionalEdit?: vscode.WorkspaceEdit };
    DocumentDropOrPasteEditKind?: { Empty: { append(value: string): unknown } };
  };

  if (typeof langs.registerDocumentPasteEditProvider !== 'function' || !vsAny.DocumentPasteEdit || !vsAny.DocumentDropOrPasteEditKind) {
    return { disposables: [] };
  }

  const PasteEditCtor = vsAny.DocumentPasteEdit;
  const pasteKind = vsAny.DocumentDropOrPasteEditKind.Empty.append('openps.addUsings');

  const disp = langs.registerDocumentPasteEditProvider(
    { language: 'powershell' },
    {
      prepareDocumentPaste(document, ranges, dataTransfer) {
        const copied = ranges.map((r) => document.getText(r)).join('\n');
        dataTransfer.set(MIME, new vscode.DataTransferItem(JSON.stringify({ uri: document.uri.toString(), text: copied })));
      },
      async provideDocumentPasteEdits(document, _ranges, dataTransfer, _context, token) {
        if (!vscode.workspace.getConfiguration('openps', document.uri).get<boolean>('paste.addUsings', true)) {
          return undefined;
        }
        const metaItem = dataTransfer.get(MIME);
        const plainItem = dataTransfer.get('text/plain');
        if (!metaItem || !plainItem) return undefined;
        const plain = await plainItem.asString();
        if (token.isCancellationRequested) return undefined;
        let rawMeta: unknown;
        try {
          rawMeta = JSON.parse(await metaItem.asString());
        } catch {
          return undefined;
        }
        if (token.isCancellationRequested) return undefined;
        if (!rawMeta || typeof rawMeta !== 'object') return undefined;
        const rec = rawMeta as Record<string, unknown>;
        if (typeof rec.uri !== 'string' || typeof rec.text !== 'string') return undefined;
        const meta = { uri: rec.uri, text: rec.text };
        const normEol = (s: string) => s.replace(/\r\n/g, '\n');
        if (meta.uri === document.uri.toString() || normEol(meta.text) !== normEol(plain)) return undefined;
        const fromDoc = await workspace.getDocByUri(meta.uri);
        if (!fromDoc || token.isCancellationRequested) return undefined;
        const toDoc = workspace.doc(document);
        const fromUri = vscode.Uri.parse(meta.uri);
        const edits = pasteUsingEdits(
          fromDoc.doc,
          plain,
          toDoc.doc,
          workspace.index,
          fromUri.scheme === 'file' ? fromUri.fsPath : undefined,
          document.uri.scheme === 'file' ? document.uri.fsPath : undefined,
        );
        if (edits.length === 0) return undefined;

        const pasteEdit = new PasteEditCtor(plain, vscode.l10n.t('Paste with using statements'), pasteKind);
        const we = new vscode.WorkspaceEdit();
        we.set(document.uri, edits.map((e) => vscode.TextEdit.replace(workspace.rangeOf(toDoc, e), e.newText)));
        pasteEdit.additionalEdit = we;
        return [pasteEdit];
      },
    },
    {
      copyMimeTypes: [MIME],
      pasteMimeTypes: [MIME, 'text/plain'],
      providedPasteEditKinds: [pasteKind],
    },
  );

  return { disposables: [disp] };
}
