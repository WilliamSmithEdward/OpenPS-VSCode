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

interface MovedFile {
  oldPath: string;
  newPath: string;
  newUri: vscode.Uri;
  oldStem: string;
}

interface PendingFileEdits {
  uri: vscode.Uri;
  openVersion: number | undefined;
  edits: vscode.TextEdit[];
}

export function registerMove(workspace: Workspace): vscode.Disposable[] {
  let disposed = false;

  const onRename = vscode.workspace.onDidRenameFiles(async (event) => {
    try {
      if (disposed) return;
      const mode = vscode.workspace.getConfiguration('openps', event.files[0]?.newUri)
        .get<'prompt' | 'always' | 'never'>('files.updateReferences', 'prompt');
      if (mode === 'never') return;

      // Expand both direct PowerShell file moves and directory moves containing PowerShell files,
      // deduplicating by oldPath so multi-select folder+child moves never generate overlapping edits.
      const movedFiles: MovedFile[] = [];
      const seenOld = new Set<string>();
      const addMoved = (oldPath: string, newPath: string, newUri: vscode.Uri) => {
        const key = normalizePathKey(oldPath);
        if (seenOld.has(key)) return;
        seenOld.add(key);
        movedFiles.push({
          oldPath,
          newPath,
          newUri,
          oldStem: basename(oldPath).replace(PS_FILE_RE, '').toLowerCase(),
        });
      };

      const excludeGlob = workspace.findFilesExcludeGlob();
      for (const f of event.files) {
        if (disposed) return;
        if (f.oldUri.scheme !== 'file' || f.newUri.scheme !== 'file') continue;
        if (PS_FILE_RE.test(f.oldUri.fsPath)) {
          addMoved(f.oldUri.fsPath, f.newUri.fsPath, f.newUri);
          continue;
        }
        try {
          const st = await stat(f.newUri.fsPath);
          if (st.isDirectory()) {
            const inside = await vscode.workspace.findFiles(
              new vscode.RelativePattern(f.newUri, '**/*.{ps1,psm1,psd1}'),
              excludeGlob,
            );
            for (const childNew of inside) {
              if (workspace.isExcludedPath(childNew.fsPath)) continue;
              const rel = relative(f.newUri.fsPath, childNew.fsPath);
              addMoved(join(f.oldUri.fsPath, rel), childNew.fsPath, childNew);
            }
          }
        } catch {
          // Ignore stat failures
        }
      }

      if (disposed || movedFiles.length === 0) return;

      const oldToNew = new Map<string, string>(
        movedFiles.map((m) => [normalizePathKey(m.oldPath), m.newPath]),
      );
      const movedPathSet = new Set<string>();
      const movesByStem = new Map<string, MovedFile[]>();
      for (const m of movedFiles) {
        movedPathSet.add(normalizePathKey(m.newPath));
        movedPathSet.add(normalizePathKey(m.oldPath));
        if (m.oldStem) {
          let list = movesByStem.get(m.oldStem);
          if (!list) {
            list = [];
            movesByStem.set(m.oldStem, list);
          }
          list.push(m);
        }
      }
      const uniqueStems = [...movesByStem.keys()];

      const fileEdits = new Map<string, PendingFileEdits>();
      let editCount = 0;

      const recordEdit = (uri: vscode.Uri, range: vscode.Range, newText: string) => {
        const key = uri.toString();
        let entry = fileEdits.get(key);
        if (!entry) {
          const live = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
          entry = { uri, openVersion: live?.version, edits: [] };
          fileEdits.set(key, entry);
        }
        entry.edits.push(vscode.TextEdit.replace(range, newText));
        editCount++;
      };

      const scanWork = async (token?: vscode.CancellationToken) => {
        // 1. Update incoming references in other workspace files in a single batched pass
        if (uniqueStems.length > 0) {
          await workspace.eachMentioningAny(uniqueStems, (open) => {
            if (disposed || token?.isCancellationRequested) return;
            if (open.info.dotSources.length === 0 && open.info.usings.length === 0) return;
            const uri = vscode.Uri.parse(open.doc.uri);
            if (uri.scheme !== 'file' || movedPathSet.has(normalizePathKey(uri.fsPath))) return;

            const candidateMoves = new Set<MovedFile>();
            for (const ds of open.info.dotSources) {
              const stem = basename(ds.target.replace(/\\/g, '/')).replace(PS_FILE_RE, '').toLowerCase();
              const hits = movesByStem.get(stem);
              if (hits) for (const m of hits) candidateMoves.add(m);
            }
            for (const u of open.info.usings) {
              if (u.usingKind !== 'module') continue;
              const stem = basename(u.target.replace(/\\/g, '/')).replace(PS_FILE_RE, '').toLowerCase();
              const hits = movesByStem.get(stem);
              if (hits) for (const m of hits) candidateMoves.add(m);
            }
            for (const move of candidateMoves) {
              for (const e of moveReferenceEdits(open.doc, uri.fsPath, move.oldPath, move.newPath)) {
                recordEdit(uri, workspace.rangeOf(open, e), e.newText);
              }
            }
          }, token);
        }

        // 2. Update each moved file's own outgoing relative dot-source / `using module` paths
        for (const move of movedFiles) {
          if (disposed || token?.isCancellationRequested) return;
          const open = await workspace.getDocByUri(move.newUri.toString());
          if (!open || disposed || token?.isCancellationRequested) continue;
          const outEdits = movedFileOutgoingEdits(open.doc, move.oldPath, move.newPath, (resolvedOld) => {
            return oldToNew.get(normalizePathKey(resolvedOld)) ?? resolvedOld;
          });
          for (const e of outEdits) {
            recordEdit(move.newUri, workspace.rangeOf(open, e), e.newText);
          }
        }
      };

      let cancelled = false;
      if (movedFiles.length > 1) {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: vscode.l10n.t('Updating PowerShell file references...'),
            cancellable: true,
          },
          async (_progress, token) => {
            await scanWork(token);
            if (token.isCancellationRequested) cancelled = true;
          },
        );
      } else {
        await scanWork();
      }

      if (disposed || cancelled || editCount === 0) return;

      if (mode === 'prompt') {
        const answer = await vscode.window.showInformationMessage(
          vscode.l10n.t('Update {0} PowerShell reference(s) for moved file?', editCount),
          vscode.l10n.t('Update'),
          vscode.l10n.t('Skip'),
        );
        if (disposed || answer !== vscode.l10n.t('Update')) return;
      }

      // Re-verify live open document versions before applying edits in bounded chunks
      const entries = [...fileEdits.values()];
      for (let i = 0; i < entries.length; i += 32) {
        if (disposed) break;
        const batch = new vscode.WorkspaceEdit();
        let batchFiles = 0;
        for (const entry of entries.slice(i, i + 32)) {
          const uriStr = entry.uri.toString();
          const live = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
          if (entry.openVersion !== undefined) {
            if (!live || live.version !== entry.openVersion) continue;
          } else if (live?.isDirty) {
            continue;
          }
          batch.set(entry.uri, entry.edits);
          batchFiles++;
        }
        if (batchFiles > 0) await vscode.workspace.applyEdit(batch);
      }
    } catch {
      // Ignore transient rename or shutdown failures
    }
  });

  return [
    onRename,
    new vscode.Disposable(() => {
      disposed = true;
    }),
  ];
}
