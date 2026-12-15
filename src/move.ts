/**
 * Updates dot-source (`. "$PSScriptRoot/..."`) and `using module` relative paths
 * across workspace files AND inside moved files themselves when PowerShell files
 * or directories are moved or renamed.
 */
import { stat } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import * as vscode from 'vscode';
import { movedFileOutgoingEdits, moveReferenceEdits } from './core/move';
import type { Workspace } from './workspace';

const PS_FILE_RE = /\.(?:ps1|psm1|psd1)$/i;

function normalizePathKey(p: string): string {
  const norm = p.replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function registerMove(workspace: Workspace): vscode.Disposable[] {
  const onRename = vscode.workspace.onDidRenameFiles(async (event) => {
    try {
      const mode = vscode.workspace.getConfiguration('openps', event.files[0]?.newUri)
        .get<'prompt' | 'always' | 'never'>('files.updateReferences', 'prompt');
      if (mode === 'never') return;

      // Expand both direct PowerShell file moves and directory moves containing PowerShell files
      const movedFiles: Array<{ oldPath: string; newPath: string; newUri: vscode.Uri }> = [];
      for (const f of event.files) {
        if (f.oldUri.scheme !== 'file' || f.newUri.scheme !== 'file') continue;
        if (PS_FILE_RE.test(f.oldUri.fsPath)) {
          movedFiles.push({ oldPath: f.oldUri.fsPath, newPath: f.newUri.fsPath, newUri: f.newUri });
          continue;
        }
        try {
          const st = await stat(f.newUri.fsPath);
          if (st.isDirectory()) {
            const inside = await vscode.workspace.findFiles(new vscode.RelativePattern(f.newUri, '**/*.{ps1,psm1,psd1}'));
            for (const childNew of inside) {
              if (workspace.isExcludedPath(childNew.fsPath)) continue;
              const rel = relative(f.newUri.fsPath, childNew.fsPath);
              movedFiles.push({ oldPath: join(f.oldUri.fsPath, rel), newPath: childNew.fsPath, newUri: childNew });
            }
          }
        } catch {
          // Ignore stat failures
        }
      }

      if (movedFiles.length === 0) return;

      const oldToNew = new Map<string, string>(
        movedFiles.map((m) => [normalizePathKey(m.oldPath), m.newPath]),
      );
      const movedPathSet = new Set<string>();
      for (const m of movedFiles) {
        movedPathSet.add(normalizePathKey(m.newPath));
        movedPathSet.add(normalizePathKey(m.oldPath));
      }

      const edit = new vscode.WorkspaceEdit();
      let editCount = 0;

      // 1. Update incoming references in other workspace files (skip both old deleted paths and new moved paths)
      for (const move of movedFiles) {
        const oldStem = basename(move.oldPath).replace(PS_FILE_RE, '');
        await workspace.eachMentioning(oldStem, (open) => {
          const uri = vscode.Uri.parse(open.doc.uri);
          if (uri.scheme !== 'file' || movedPathSet.has(normalizePathKey(uri.fsPath))) return;
          const edits = moveReferenceEdits(open.doc, uri.fsPath, move.oldPath, move.newPath);
          for (const e of edits) {
            edit.replace(uri, workspace.rangeOf(open, e), e.newText);
            editCount++;
          }
        });
      }

      // 2. Update each moved file's own outgoing relative dot-source / `using module` paths
      for (const move of movedFiles) {
        const open = await workspace.getDocByUri(move.newUri.toString());
        if (!open) continue;
        const outEdits = movedFileOutgoingEdits(open.doc, move.oldPath, move.newPath, (resolvedOld) => {
          return oldToNew.get(normalizePathKey(resolvedOld)) ?? resolvedOld;
        });
        for (const e of outEdits) {
          edit.replace(move.newUri, workspace.rangeOf(open, e), e.newText);
          editCount++;
        }
      }

      if (editCount === 0) return;

      if (mode === 'prompt') {
        const answer = await vscode.window.showInformationMessage(
          vscode.l10n.t('Update {0} PowerShell reference(s) for moved file?', editCount),
          vscode.l10n.t('Update'),
          vscode.l10n.t('Skip'),
        );
        if (answer !== vscode.l10n.t('Update')) return;
      }

      await vscode.workspace.applyEdit(edit);
    } catch {
      // Ignore transient rename or shutdown failures
    }
  });

  return [onRename];
}
