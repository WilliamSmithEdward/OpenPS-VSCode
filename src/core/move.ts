/**
 * Computes path rewrite edits for dot-sourced scripts and `using module`
 * statements when a PowerShell file or directory is moved or renamed,
 * handling both incoming references and the moved file's own outgoing relative paths.
 */
import { dirname, posix, relative } from 'node:path';
import type { ScriptDoc } from './ast';
import { walk } from './ast';
import type { TextEdit } from './format';

function normPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function isAbsolutePsPath(target: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(target) || /^(\\\\|\/\/)/.test(target) || target.startsWith('/');
}

function isRelativeTarget(target: string): boolean {
  if (isAbsolutePsPath(target)) return false;
  const stripped = target.replace(/^\$(?:\{psscriptroot\}|psscriptroot)[\\/]/i, './');
  if (stripped.includes('$')) return false;
  return target.includes('/') || target.includes('\\') || /\.ps[dm]?1$/i.test(target);
}

function resolveRel(fromFile: string, target: string): string {
  const dir = normPath(dirname(fromFile));
  const cleaned = normPath(target).replace(/^\$(?:\{psscriptroot\}|psscriptroot)\//i, './');
  if (dir.startsWith('//')) {
    return '//' + posix.normalize(posix.join(dir.slice(2), cleaned)).replace(/^\/+/, '');
  }
  return posix.normalize(posix.join(dir, cleaned));
}

function makeRel(fromFile: string, toFile: string, scriptRootStyle?: 'plain' | 'braced'): string | undefined {
  const rel = normPath(relative(dirname(fromFile), toFile));
  // Cross-drive move on Windows returns an absolute path (`D:/...`); do not turn it into `./D:/...`
  if (isAbsolutePsPath(rel)) return undefined;
  const withDot = rel.startsWith('./') || rel.startsWith('../') || rel === '.' || rel === '..' ? rel : `./${rel}`;
  if (scriptRootStyle === 'braced') return `\${PSScriptRoot}/${withDot.replace(/^\.\//, '')}`;
  if (scriptRootStyle === 'plain') return `$PSScriptRoot/${withDot.replace(/^\.\//, '')}`;
  return withDot;
}

function detectScriptRootStyle(target: string): 'plain' | 'braced' | undefined {
  if (/^\$\{psscriptroot\}[\\/]/i.test(target)) return 'braced';
  if (/^\$psscriptroot[\\/]/i.test(target)) return 'plain';
  return undefined;
}

function formatTarget(nextRel: string, raw: string, usePsScriptRoot: boolean): string {
  const existingQuote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : '';
  if (existingQuote === "'") {
    return `'${nextRel.replace(/'/g, "''")}'`;
  }
  if (existingQuote === '"') {
    return `"${nextRel.replace(/"/g, '""')}"`;
  }
  if (/\s/.test(nextRel)) {
    return usePsScriptRoot ? `"${nextRel.replace(/"/g, '""')}"` : `'${nextRel.replace(/'/g, "''")}'`;
  }
  return nextRel;
}

/** Rewrites either a plain/quoted `using module` target or ONLY the `ModuleName` string inside `@{ ModuleName = '...' }`. */
function rewriteUsingTarget(raw: string, start: number, nextRel: string): TextEdit | undefined {
  if (raw.startsWith('@{')) {
    const m = /(ModuleName\s*=\s*)(['"])([^'"]+)\2/i.exec(raw);
    if (!m) return undefined;
    const valStart = start + m.index + m[1].length;
    const valEnd = valStart + m[2].length + m[3].length + m[2].length;
    return {
      start: valStart,
      end: valEnd,
      newText: formatTarget(nextRel, `${m[2]}${m[3]}${m[2]}`, false),
    };
  }
  return {
    start,
    end: start + raw.length,
    newText: formatTarget(nextRel, raw, false),
  };
}

/**
 * Rewrites references inside `doc` (at `docFsPath`) that point to `oldTargetFsPath`
 * so they point to `newTargetFsPath`.
 */
function pathCmpKey(p: string, caseSensitive: boolean): string {
  const norm = normPath(p);
  return caseSensitive ? norm : norm.toLowerCase();
}

export function moveReferenceEdits(
  doc: ScriptDoc,
  docFsPath: string,
  oldTargetFsPath: string,
  newTargetFsPath: string,
  caseSensitive = process.platform === 'linux',
): TextEdit[] {
  const edits: TextEdit[] = [];
  const oldNorm = pathCmpKey(oldTargetFsPath, caseSensitive);

  for (const u of doc.root.usings) {
    if (u.usingKind !== 'module' || !isRelativeTarget(u.target)) continue;
    const resolved = pathCmpKey(resolveRel(docFsPath, u.target), caseSensitive);
    if (resolved === oldNorm) {
      const nextRel = makeRel(docFsPath, newTargetFsPath);
      if (!nextRel) continue;
      const raw = doc.text.slice(u.targetSpan.start, u.targetSpan.end);
      const edit = rewriteUsingTarget(raw, u.targetSpan.start, nextRel);
      if (edit) edits.push(edit);
    }
  }

  walk(doc.root, (n) => {
    if (n.kind === 'CommandExpr' && n.invocationOp === '.' && n.name && isRelativeTarget(n.name)) {
      const resolved = pathCmpKey(resolveRel(docFsPath, n.name), caseSensitive);
      if (resolved === oldNorm) {
        const rootStyle = detectScriptRootStyle(n.name);
        const nextRel = makeRel(docFsPath, newTargetFsPath, rootStyle);
        if (!nextRel) return;
        const raw = doc.text.slice(n.nameSpan.start, n.nameSpan.end);
        edits.push({
          start: n.nameSpan.start,
          end: n.nameSpan.end,
          newText: formatTarget(nextRel, raw, rootStyle !== undefined),
        });
      }
    }
  });

  return edits;
}

/**
 * Rewrites the moved file's OWN outgoing relative dot-source and `using module`
 * paths when the file moves between directories (`oldDocFsPath` -> `newDocFsPath`).
 */
export function movedFileOutgoingEdits(
  doc: ScriptDoc,
  oldDocFsPath: string,
  newDocFsPath: string,
  remapTarget?: (resolvedOldPath: string) => string,
  caseSensitive = process.platform === 'linux',
): TextEdit[] {
  const oldDir = pathCmpKey(dirname(oldDocFsPath), caseSensitive);
  const newDir = pathCmpKey(dirname(newDocFsPath), caseSensitive);
  if (oldDir === newDir && !remapTarget) return [];

  const edits: TextEdit[] = [];

  for (const u of doc.root.usings) {
    if (u.usingKind !== 'module' || !isRelativeTarget(u.target)) continue;
    const origTarget = resolveRel(oldDocFsPath, u.target);
    const finalTarget = remapTarget ? remapTarget(origTarget) : origTarget;
    if (oldDir === newDir && pathCmpKey(finalTarget, caseSensitive) === pathCmpKey(origTarget, caseSensitive)) continue;
    const nextRel = makeRel(newDocFsPath, finalTarget);
    if (!nextRel || normPath(u.target) === nextRel) continue;
    const raw = doc.text.slice(u.targetSpan.start, u.targetSpan.end);
    const edit = rewriteUsingTarget(raw, u.targetSpan.start, nextRel);
    if (edit) edits.push(edit);
  }

  walk(doc.root, (n) => {
    if (n.kind === 'CommandExpr' && n.invocationOp === '.' && n.name && isRelativeTarget(n.name)) {
      const rootStyle = detectScriptRootStyle(n.name);
      const origTarget = resolveRel(oldDocFsPath, n.name);
      const finalTarget = remapTarget ? remapTarget(origTarget) : origTarget;
      if (oldDir === newDir && pathCmpKey(finalTarget, caseSensitive) === pathCmpKey(origTarget, caseSensitive)) return;
      const nextRel = makeRel(newDocFsPath, finalTarget, rootStyle);
      if (!nextRel || normPath(n.name) === nextRel) return;
      const raw = doc.text.slice(n.nameSpan.start, n.nameSpan.end);
      edits.push({
        start: n.nameSpan.start,
        end: n.nameSpan.end,
        newText: formatTarget(nextRel, raw, rootStyle !== undefined),
      });
    }
  });

  return edits;
}
