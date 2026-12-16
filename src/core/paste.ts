/**
 * Computes missing `using namespace` / `using module` edits when pasting
 * PowerShell code from one file into another, filtering to only the usings
 * actually referenced by the pasted snippet and rebasing relative module paths.
 */
import { dirname, posix, relative } from 'node:path';
import type { ScriptDoc, UsingStmt } from './ast';
import { walk } from './ast';
import type { TextEdit } from './format';
import type { Index } from './index';
import { parse } from './parser';

const WELL_KNOWN_NAMESPACE_TYPES: Record<string, ReadonlySet<string>> = Object.assign(
  Object.create(null) as Record<string, ReadonlySet<string>>,
  {
  'system.collections.generic': new Set(['list', 'dictionary', 'hashset', 'queue', 'stack', 'keyvaluepair', 'ienumerable', 'icollection', 'ilist', 'idictionary', 'sorteddictionary', 'sortedlist', 'linkedlist']),
  'system.collections.concurrent': new Set(['concurrentdictionary', 'concurrentbag', 'concurrentqueue', 'concurrentstack', 'blockingcollection']),
  'system.io': new Set(['file', 'directory', 'path', 'fileinfo', 'directoryinfo', 'filestream', 'memorystream', 'streamreader', 'streamwriter', 'binaryreader', 'binarywriter', 'searchoption']),
  'system.text': new Set(['stringbuilder', 'encoding', 'utf8encoding', 'asciiencoding']),
  'system.text.regularexpressions': new Set(['regex', 'regexoptions', 'match', 'matchcollection', 'group']),
  'system.diagnostics': new Set(['stopwatch', 'process', 'processstartinfo', 'debug', 'trace']),
  'system.net': new Set(['webclient', 'ipaddress', 'httpstatuscode', 'dns', 'credentialcache', 'networkcredential', 'servicepointmanager', 'securityprotocoltype']),
  'system.net.http': new Set(['httpclient', 'httprequestmessage', 'httpresponsemessage', 'stringcontent', 'httpmethod']),
  'system.security.cryptography': new Set(['sha256', 'sha512', 'md5', 'aes', 'rsa', 'randomnumbergenerator', 'x509certificate2']),
  'system.management.automation': new Set(['psobject', 'pscustomobject', 'pscredential', 'scriptblock', 'errorrecord', 'errorcategory', 'cmdletbindingattribute', 'parameterattribute', 'runspace']),
  'system.linq': new Set(['enumerable']),
  'system.threading': new Set(['cancellationtokensource', 'cancellationtoken', 'mutex', 'semaphore', 'semaphoreslim', 'interlocked', 'thread']),
  'system.threading.tasks': new Set(['task', 'parallel']),
  },
);

function normPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function isAbsolutePsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^(\\\\|\/\/)/.test(p) || p.startsWith('/');
}

function rebaseUsingModule(
  u: UsingStmt,
  raw: string,
  fromFsPath?: string,
  toFsPath?: string,
): { raw: string; target: string } {
  if (u.usingKind !== 'module' || !fromFsPath || !toFsPath) return { raw, target: u.target };
  if (isAbsolutePsPath(u.target)) return { raw, target: u.target };
  if (!u.target.includes('/') && !u.target.includes('\\') && !/\.ps[dm]?1$/i.test(u.target)) {
    return { raw, target: u.target };
  }
  const fromDir = normPath(dirname(fromFsPath));
  const toDir = normPath(dirname(toFsPath));
  const sameDir = process.platform === 'linux'
    ? fromDir === toDir
    : fromDir.toLowerCase() === toDir.toLowerCase();
  if (sameDir) return { raw, target: u.target };
  const resolved = fromDir.startsWith('//')
    ? '//' + posix.normalize(posix.join(fromDir.slice(2), normPath(u.target))).replace(/^\/+/, '')
    : posix.normalize(posix.join(fromDir, normPath(u.target)));
  const rel = normPath(relative(toDir, resolved));
  if (isAbsolutePsPath(rel)) return { raw, target: u.target };
  const next = rel.startsWith('./') || rel.startsWith('../') || rel === '.' || rel === '..' ? rel : `./${rel}`;

  // Preserve `using module @{ ModuleName = '...'; ModuleVersion = '...' }` metadata
  if (/^using\s+module\s+@\{/i.test(raw)) {
    const updated = raw.replace(
      /(ModuleName\s*=\s*)(['"])([^'"]+)\2/i,
      (_, prefix: string, quote: string) => `${prefix}${quote}${quote === "'" ? next.replace(/'/g, "''") : next.replace(/"/g, '""')}${quote}`,
    );
    return { raw: updated, target: next };
  }

  const formatted = /\s/.test(next) ? `'${next.replace(/'/g, "''")}'` : next;
  return { raw: `using module ${formatted}`, target: next };
}

function isUsingReferenced(
  u: UsingStmt,
  typeNames: ReadonlySet<string>,
  allWords: ReadonlySet<string>,
  index?: Index,
): boolean {
  if (u.usingKind === 'namespace') {
    const ns = u.target.toLowerCase();
    const known = Object.hasOwn(WELL_KNOWN_NAMESPACE_TYPES, ns) ? WELL_KNOWN_NAMESPACE_TYPES[ns] : undefined;
    if (known) {
      for (const w of typeNames) {
        if (known.has(w)) return true;
      }
    }
    // Check indexed types whose FQN starts with this namespace
    if (index) {
      const prefix = `${ns}.`;
      for (const t of index.types) {
        if (t.fqn.toLowerCase().startsWith(prefix) && typeNames.has(t.key)) {
          return true;
        }
      }
    }
    return false;
  }

  if (u.usingKind === 'module') {
    const stem = u.target.replace(/^.*[\\/]/, '').replace(/\.ps[dm]?1$/i, '').toLowerCase();
    if (stem && (allWords.has(stem) || typeNames.has(stem))) return true;
    if (index) {
      for (const file of index.files.values()) {
        if (file.isStub) continue;
        let decodedUri = file.uri;
        try { decodedUri = decodeURIComponent(file.uri); } catch { /* ignore */ }
        const fileStem = decodedUri.replace(/^.*[\\/]/, '').replace(/\.ps[dm]?1$/i, '').toLowerCase();
        if (fileStem !== stem && !decodedUri.toLowerCase().endsWith(`/${stem}.psm1`) && !decodedUri.toLowerCase().endsWith(`/${stem}.ps1`)) {
          continue;
        }
        for (const s of file.symbols) {
          if (allWords.has(s.key) || typeNames.has(s.key)) return true;
        }
      }
      return false;
    }
    // Without an index, fall back to copying module usings only if copied code has identifiers
    return allWords.size > 0;
  }

  return false;
}

export function pasteUsingEdits(
  fromDoc: ScriptDoc,
  copiedText: string,
  toDoc: ScriptDoc,
  index?: Index,
  fromFsPath?: string,
  toFsPath?: string,
): TextEdit[] {
  if (fromDoc.root.usings.length === 0) return [];
  const copiedDoc = parse(copiedText, 'paste.ps1');
  const allWords = new Set<string>();
  for (const t of copiedDoc.tokens) {
    if (t.kind === 'ident') allWords.add(t.text.toLowerCase());
  }
  const typeNames = new Set<string>();
  walk(copiedDoc.root, (n) => {
    if (n.kind === 'TypeNode') {
      // Only unqualified type names need `using namespace` (fully-qualified `System.IO.File` does not)
      const base = n.baseName.replace(/`\d+$/, '');
      if (base && !base.includes('.')) typeNames.add(base.toLowerCase());
    } else if (n.kind === 'Attribute') {
      if (n.name && !n.name.includes('.')) {
        const short = n.name.toLowerCase();
        typeNames.add(short);
        if (!short.endsWith('attribute')) typeNames.add(`${short}attribute`);
      }
    }
  });
  if (allWords.size === 0 && typeNames.size === 0) return [];

  const dedupKey = (kind: string, target: string) => `${kind}:${normPath(target).replace(/^\.\//, '').toLowerCase()}`;
  const existing = new Set(toDoc.root.usings.map((u) => dedupKey(u.usingKind, u.target)));
  const needed: string[] = [];

  for (const u of fromDoc.root.usings) {
    if (u.usingKind !== 'module' && u.usingKind !== 'namespace') continue;
    if (!isUsingReferenced(u, typeNames, allWords, index)) continue;
    const raw = fromDoc.text.slice(u.start, u.end).trim();
    // Rebase relative paths BEFORE deduping against `toDoc`
    const rebased = rebaseUsingModule(u, raw, fromFsPath, toFsPath);
    const key = dedupKey(u.usingKind, rebased.target);
    if (existing.has(key)) continue;
    existing.add(key);
    needed.push(rebased.raw);
  }

  if (needed.length === 0) return [];
  const eol = toDoc.text.includes('\r\n') ? '\r\n' : '\n';
  const bomOffset = toDoc.text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let topInsert = bomOffset;
  let shebangNeedsLeadingEol = false;
  // Preserve leading `#!` shebang line when inserting `using` statements at top of file
  if (toDoc.root.usings.length === 0 && toDoc.text.startsWith('#!', bomOffset)) {
    const nl = toDoc.text.indexOf('\n', bomOffset);
    if (nl >= 0) {
      topInsert = nl + 1;
    } else {
      topInsert = toDoc.text.length;
      shebangNeedsLeadingEol = true;
    }
  }
  let insertAt = topInsert;
  let inlineSeparator = eol;
  if (toDoc.root.usings.length > 0) {
    // Advance to EOL only when trailing text on the last `using` line is whitespace or comment (not `; Get-Foo`)
    const lastEnd = toDoc.root.usings[toDoc.root.usings.length - 1].end;
    const nl = toDoc.text.indexOf('\n', lastEnd);
    const lineEnd = nl >= 0 ? (nl > lastEnd && toDoc.text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl) : toDoc.text.length;
    const trailing = toDoc.text.slice(lastEnd, lineEnd).trim();
    if (!trailing || trailing.startsWith('#')) {
      insertAt = lineEnd;
    } else {
      insertAt = lastEnd;
      inlineSeparator = '; ';
    }
  }
  const prefix = toDoc.root.usings.length > 0 ? inlineSeparator : (shebangNeedsLeadingEol ? eol : '');
  const suffix = toDoc.root.usings.length > 0 || shebangNeedsLeadingEol ? '' : eol;
  return [{ start: insertAt, end: insertAt, newText: `${prefix}${needed.join(inlineSeparator)}${suffix}` }];
}
