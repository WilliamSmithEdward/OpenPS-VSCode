/**
 * Paste with Usings using VS Code 1.97+ `registerDocumentPasteEditProvider`,
 * runtime feature-detected so `engines.vscode` stays `^1.95.0`.
 * Only inserts `using` statements actually referenced by the pasted snippet
 * and rebases relative `using module` paths across directories.
 */
import * as vscode from 'vscode';
import { pasteUsingEdits } from './core/paste';
import { isUncPath } from './launchpad';
import type { Workspace } from './workspace';

const MIME = 'application/vnd.openps.source';
const MAX_PASTE_CHARS = 256 * 1024;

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
        if (!vscode.workspace.getConfiguration('openps', document.uri).get<boolean>('paste.addUsings', true)) {
          return;
        }
        if (workspace.doc(document).info.usings.length === 0) return;
        let totalLen = 0;
        for (const r of ranges) {
          totalLen += Math.max(0, document.offsetAt(r.end) - document.offsetAt(r.start)) + 1;
          if (totalLen > MAX_PASTE_CHARS) return;
        }
        const copied = ranges.map((r) => document.getText(r)).join('\n');
        if (copied.length > MAX_PASTE_CHARS) return;
        dataTransfer.set(MIME, new vscode.DataTransferItem(JSON.stringify({ uri: document.uri.toString(), text: copied })));
      },
      async provideDocumentPasteEdits(document, ranges, dataTransfer, _context, token) {
        if (!vscode.workspace.getConfiguration('openps', document.uri).get<boolean>('paste.addUsings', true)) {
          return undefined;
        }
        const metaItem = dataTransfer.get(MIME);
        const plainItem = dataTransfer.get('text/plain');
        if (!metaItem || !plainItem) return undefined;
        const plain = await plainItem.asString();
        if (token.isCancellationRequested || plain.length > MAX_PASTE_CHARS) return undefined;
        const metaRaw = await metaItem.asString();
        if (token.isCancellationRequested || metaRaw.length > MAX_PASTE_CHARS * 2 + 4096) return undefined;
        let rawMeta: unknown;
        try {
          rawMeta = JSON.parse(metaRaw);
        } catch {
          return undefined;
        }
        if (!rawMeta || typeof rawMeta !== 'object') return undefined;
        const rec = rawMeta as Record<string, unknown>;
        if (typeof rec.uri !== 'string' || typeof rec.text !== 'string' || rec.text.length > MAX_PASTE_CHARS) return undefined;
        const meta = { uri: rec.uri, text: rec.text };
        const normEol = (s: string) => s.replace(/\r\n/g, '\n');
        if (meta.uri === document.uri.toString() || normEol(meta.text) !== normEol(plain)) return undefined;
        // Validate clipboard MIME URI strictly: block malformed URIs, UNC shares, and unindexed external paths
        let fromUri: vscode.Uri;
        try {
          fromUri = vscode.Uri.parse(meta.uri, true);
        } catch {
          return undefined;
        }
        if (fromUri.scheme !== 'file' && fromUri.scheme !== 'untitled') return undefined;
        if (fromUri.scheme === 'file' && isUncPath(fromUri.fsPath)) return undefined;
        const isKnownSource = workspace.index.files.has(meta.uri)
          || vscode.workspace.textDocuments.some((d) => d.uri.toString() === meta.uri);
        if (!isKnownSource) return undefined;
        const fromDoc = await workspace.getDocByUri(meta.uri);
        if (!fromDoc || token.isCancellationRequested) return undefined;
        const toDoc = workspace.doc(document);
        const edits = pasteUsingEdits(
          fromDoc.doc,
          plain,
          toDoc.doc,
          workspace.index,
          fromUri.scheme === 'file' ? fromUri.fsPath : undefined,
          document.uri.scheme === 'file' ? document.uri.fsPath : undefined,
        );
        if (edits.length === 0) return undefined;

        const mapped = edits.map((e) => ({ range: workspace.rangeOf(toDoc, e), newText: e.newText }));
        // If pasting at an empty single cursor right at the insertion point (e.g., 0:0 in an empty file or
        // end of a `using`/shebang line), fold the `using` block into insertText with a line separator so it
        // never collides with `additionalEdit` or concatenates onto the inserted `using` line.
        if (
          mapped.length === 1
          && ranges.length === 1
          && ranges[0].isEmpty
          && mapped[0].range.isEmpty
          && mapped[0].range.start.isEqual(ranges[0].start)
        ) {
          const eol = toDoc.doc.text.includes('\r\n') ? '\r\n' : '\n';
          const inserted = mapped[0].newText;
          const sep = inserted.endsWith('\n') || inserted.endsWith('; ') ? '' : eol;
          return [new PasteEditCtor(inserted + sep + plain, vscode.l10n.t('Paste with using statements'), pasteKind)];
        }
        // Drop any additionalEdit that overlaps or touches a non-empty paste range (e.g., Ctrl+A, Ctrl+V)
        // or collides with a multi-cursor insertion point so VS Code never throws overlapping-range errors.
        const safeEdits = mapped.filter((e) => !ranges.some((r) => (
          r.contains(e.range.start) || r.contains(e.range.end) || e.range.contains(r.start)
        )));
        if (safeEdits.length === 0) return undefined;

        const pasteEdit = new PasteEditCtor(plain, vscode.l10n.t('Paste with using statements'), pasteKind);
        const we = new vscode.WorkspaceEdit();
        we.set(document.uri, safeEdits.map((e) => vscode.TextEdit.replace(e.range, e.newText)));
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
