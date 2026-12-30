/**
 * Keeps the OpenPS core Index and Service synchronized with bundled stubs,
 * workspace `.ps1`/`.psm1`/`.psd1` files, file watchers, and open editors.
 * Uses coalesced index events, mtime+size skip checks, and a 96-entry LRU disk doc cache.
 */
import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import type { Span } from './core/ast';
import { compileGlobs, matchesAny } from './core/glob';
import { Index } from './core/index';
import { parseManifestDoc, type ManifestInfo } from './core/manifest';
import { decodeTextBuffer } from './core/runtime';
import { openDoc, Service, type OpenDoc } from './core/service';
import type { FileInfo, Sym } from './core/symbols';
import { mayMention, wordFilter, type WordFilter } from './core/words';
import { isUncPath, readBoundedFileBuffer } from './launchpad';

const BATCH_SIZE = 64;
const MAX_CONCURRENT_IO = 24;
const WATCHER_COALESCE_MS = 50;
const FOLDER_STAT_BURST_LIMIT = 64;
const FOLDER_SETTLE_MS = 1000;
const STUB_MAX_BYTES = 2_000_000;
const DISK_DOC_CACHE_MAX = 96;
const PS_EXT_RE = /\.(?:ps1|psm1|psd1)$/i;

/** Returns true when `filePath` equals `dirPath` or resides inside it (handles Windows drive roots like `F:\`). */
export function isUnderDir(filePath: string, dirPath: string): boolean {
  const normFile = filePath.replace(/\\/g, '/').toLowerCase();
  const rawDir = dirPath.replace(/\\/g, '/').toLowerCase();
  if (rawDir === '/') return normFile.startsWith('/');
  const normDir = rawDir.replace(/\/+$/, '');
  if (!normDir) return false;
  return normFile === normDir || normFile.startsWith(`${normDir}/`);
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function declarationFingerprint(info: FileInfo): string {
  const parts: string[] = [];
  for (const s of info.symbols) {
    if (s.kind === 'parameter' || s.kind === 'variable') continue;
    const p = s.params ? s.params.map((x) => `${x.name}:${x.type ?? ''}`).join(',') : '';
    parts.push(`${s.kind}:${s.fqn}(${p}):${s.returnType ?? s.type ?? ''}:${s.isDeprecated ? 1 : 0}`);
  }
  for (const a of info.aliases) {
    parts.push(`alias:${a.alias}->${a.target}`);
  }
  return parts.join('|');
}

export function isIndexableUri(uri: vscode.Uri): boolean {
  return uri.scheme === 'file' || uri.scheme === 'untitled';
}

export interface CompiledExcludes {
  rel: RegExp[];
  abs: RegExp[];
}

export function compileExcludePair(pats: readonly string[]): CompiledExcludes {
  const relPats: string[] = [];
  const absPats: string[] = [];
  for (const p of pats) {
    if (isAbsolute(p) || p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) absPats.push(p);
    else relPats.push(p);
  }
  return { rel: compileGlobs(relPats), abs: compileGlobs(absPats) };
}

/**
 * Matches `fsPath` against compiled exclude regexes.
 * Relative patterns are tested only against paths relative to `baseDir` so ancestor
 * directories above a workspace folder or standalone module are never mistakenly matched.
 */
export function matchesExcludePath(
  fsPath: string,
  compiled: CompiledExcludes,
  isDir = false,
  baseDir?: string,
): boolean {
  const testWith = (p: string, regexes: RegExp[]) =>
    regexes.length > 0 && (matchesAny(p, regexes) || (isDir && matchesAny(`${p.replace(/[\\/]+$/, '')}/`, regexes)));
  if (testWith(fsPath, compiled.abs)) return true;
  if (compiled.rel.length === 0 || !baseDir) return false;
  const rel = relative(baseDir, fsPath).replace(/\\/g, '/');
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return false;
  return testWith(rel, compiled.rel);
}

/** Resolves a PowerShell relative path safely, normalizing backslashes on POSIX and blocking UNC targets. */
export function resolvePsRelativePath(dir: string, rawTarget: string): string | undefined {
  if (!rawTarget || isUncPath(rawTarget)) return undefined;
  const normalized = process.platform === 'win32' ? rawTarget : rawTarget.replace(/\\/g, '/');
  const full = resolve(dir, normalized);
  return isUncPath(full) ? undefined : full;
}

export class Workspace implements vscode.Disposable {
  readonly index = new Index();
  readonly service = new Service(this.index);
  readonly stubs = new Set<string>();

  private readonly openDocsMap = new Map<string, { version: number; doc: OpenDoc }>();
  private readonly virtualDocCache = new WeakMap<vscode.TextDocument, { version: number; doc: OpenDoc }>();
  private readonly diskDocCache = new Map<string, OpenDoc>();
  private readonly inFlightReads = new Map<string, { promise: Promise<OpenDoc | undefined>; stale: boolean }>();
  private readonly diskStats = new Map<string, { mtimeMs: number; size: number }>();
  private readonly indexedFingerprints = new Map<string, string>();
  private readonly excludeRegexCache = new Map<string, CompiledExcludes>();
  private readonly staleUris = new Set<string>();
  private readonly words = new Map<string, WordFilter>();
  private readonly lineStartsCache = new WeakMap<OpenDoc, number[]>();
  private readonly reads = new Map<string, number>();
  private readSeq = 0;
  private readonly indexedParentDirs = new Map<string, number>();
  private readonly pendingWatcherUris = new Map<string, vscode.Uri>();
  private readonly pendingFolderStats = new Set<string>();
  private ioActive = 0;
  private readonly ioQueue: Array<() => void> = [];

  /** Fires on structural index changes (scan completion, file added/removed, manifest change). */
  private readonly onDidChangeIndexEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeIndex = this.onDidChangeIndexEmitter.event;

  /** Fires with the changed document URI whenever any PowerShell document or disk file updates. */
  private readonly onDidChangeDocEmitter = new vscode.EventEmitter<string>();
  readonly onDidChangeDoc = this.onDidChangeDocEmitter.event;

  /** Fires with the URI when a document's exported declarations (functions/classes/aliases) change. */
  private readonly onDidChangeDeclarationsEmitter = new vscode.EventEmitter<string>();
  readonly onDidChangeDeclarations = this.onDidChangeDeclarationsEmitter.event;

  /** Fires when the active detected PowerShell runtime version changes. */
  private readonly onDidChangeRuntimeVersionEmitter = new vscode.EventEmitter<string | undefined>();
  readonly onDidChangeRuntimeVersion = this.onDidChangeRuntimeVersionEmitter.event;

  /** Alias for structural index updates (keeps backwards compatibility). */
  readonly onDidChange = this.onDidChangeIndexEmitter.event;

  private excludePatterns: string[] = [];
  private excludeCompiled: CompiledExcludes = { rel: [], abs: [] };
  private stubsLoaded = false;
  private stubSymbolCount = 0;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];
  private readyResolve!: () => void;
  readonly ready: Promise<void>;
  indexing = false;
  private folderTimer: NodeJS.Timeout | undefined;
  private watcherTimer: NodeJS.Timeout | undefined;
  private folderStatTimer: NodeJS.Timeout | undefined;
  private detectedRuntimeVersion: string | undefined;
  private activeScan: Promise<void> | undefined;
  private rescanPending = false;

  constructor(
    private readonly stubsDir: vscode.Uri,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.ready = new Promise<void>((res) => { this.readyResolve = res; });
    this.reloadExcludes();

    const psWatcher = vscode.workspace.createFileSystemWatcher('**/*.{ps1,psm1,psd1}');
    const folderWatcher = vscode.workspace.createFileSystemWatcher('**', false, true, false);

    this.disposables.push(
      psWatcher,
      folderWatcher,
      this.onDidChangeIndexEmitter,
      this.onDidChangeDocEmitter,
      this.onDidChangeDeclarationsEmitter,
      this.onDidChangeRuntimeVersionEmitter,
      psWatcher.onDidCreate((u) => { this.queueWatcherUri(u); }),
      psWatcher.onDidChange((u) => {
        if (!this.openDocsMap.has(u.toString())) this.queueWatcherUri(u);
      }),
      psWatcher.onDidDelete((u) => {
        const key = u.toString();
        this.pendingWatcherUris.delete(key);
        if (!this.isStubUri(u)) this.removeUri(key, true);
      }),
      folderWatcher.onDidCreate((u) => {
        if (PS_EXT_RE.test(u.fsPath) || this.isExcluded(u.fsPath, true)) return;
        this.queueFolderStat(u.fsPath);
      }),
      folderWatcher.onDidDelete((u) => {
        if (PS_EXT_RE.test(u.fsPath) || this.isExcluded(u.fsPath, true)) return;
        for (const parentDir of this.indexedParentDirs.keys()) {
          if (isUnderDir(parentDir, u.fsPath)) {
            this.scheduleFolderRescan();
            break;
          }
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        void this.scan().catch(() => undefined);
      }),
      vscode.workspace.onDidOpenTextDocument((d) => {
        if (d.languageId === 'powershell' && isIndexableUri(d.uri) && !this.isStubUri(d.uri)) {
          this.parseOpen(d);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        if (e.document.languageId === 'powershell' && isIndexableUri(e.document.uri) && !this.isStubUri(e.document.uri)) {
          this.staleUris.add(e.document.uri.toString());
        }
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        const key = d.uri.toString();
        if (this.isStubUri(d.uri)) return;
        const wasTracked = this.openDocsMap.has(key) || this.index.files.has(key) || this.index.manifests.has(key);
        this.openDocsMap.delete(key);
        this.staleUris.delete(key);
        this.reads.delete(key);
        this.diskDocCache.delete(key);
        if (!wasTracked) return;
        const inWorkspace = d.uri.scheme === 'file' && vscode.workspace.getWorkspaceFolder(d.uri) !== undefined;
        if (inWorkspace && PS_EXT_RE.test(d.uri.fsPath) && !this.isExcluded(d.uri.fsPath)) {
          this.diskStats.delete(key);
          this.queueWatcherUri(d.uri);
        } else {
          this.removeUri(key, true);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('openps.index')) {
          this.reloadExcludes();
          void this.scan().catch(() => undefined);
        }
      }),
    );
  }

  setDetectedRuntimeVersion(version: string | undefined): void {
    if (this.detectedRuntimeVersion === version) return;
    this.detectedRuntimeVersion = version;
    this.onDidChangeRuntimeVersionEmitter.fire(version);
  }

  getDetectedRuntimeVersion(): string | undefined {
    return this.detectedRuntimeVersion;
  }

  isExcludedPath(fsPath: string): boolean {
    return this.isExcluded(fsPath);
  }

  /** Pre-resolved exclude matcher for a directory (avoids per-entry getConfiguration calls in Module Explorer). */
  excludeMatcherForDir(dirPath: string): (fsPath: string, isDir?: boolean) => boolean {
    const dirUri = vscode.Uri.file(dirPath);
    const compiled = this.excludeRegexesFor(dirUri);
    const baseDir = vscode.workspace.getWorkspaceFolder(dirUri)?.uri.fsPath ?? dirPath;
    return (fsPath: string, isDir = false) => matchesExcludePath(fsPath, compiled, isDir, baseDir);
  }

  /** Safe brace-free, comma-free exclude glob suitable for `vscode.workspace.findFiles`. */
  findFilesExcludeGlob(scope?: vscode.Uri): string | undefined {
    const pats = this.excludePatternsFor(scope);
    const safeExcludes = pats.filter((p) => !p.includes('{') && !p.includes('}') && !p.includes(','));
    if (safeExcludes.length === 1) return safeExcludes[0];
    if (safeExcludes.length > 1) return `{${safeExcludes.join(',')}}`;
    return undefined;
  }

  /** Deterministic check for bundled stubs even before `loadStubs()` finishes (prevents restored stub tabs leaking). */
  isStubUri(uri: vscode.Uri): boolean {
    if (this.stubs.has(uri.toString())) return true;
    return uri.scheme === 'file' && this.stubsDir.scheme === 'file' && isUnderDir(uri.fsPath, this.stubsDir.fsPath);
  }

  private excludePatternsFor(uri?: vscode.Uri): string[] {
    if (!uri) return this.excludePatterns;
    const raw = vscode.workspace.getConfiguration('openps', uri).get<unknown>('index.exclude');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : this.excludePatterns;
  }

  private reloadExcludes(): void {
    this.excludeRegexCache.clear();
    const raw = vscode.workspace.getConfiguration('openps').get<unknown>('index.exclude');
    this.excludePatterns = Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === 'string')
      : [
          '**/.git/**',
          '**/node_modules/**',
          '**/out/**',
          '**/output/**',
          '**/dist/**',
          '**/TestResults/**',
        ];
    this.excludeCompiled = compileExcludePair(this.excludePatterns);
  }

  private excludeRegexesFor(uri?: vscode.Uri): CompiledExcludes {
    if (!uri) return this.excludeCompiled;
    const pats = this.excludePatternsFor(uri);
    const key = pats.join('\0');
    let compiled = this.excludeRegexCache.get(key);
    if (!compiled) {
      if (this.excludeRegexCache.size >= 64) this.excludeRegexCache.clear();
      compiled = compileExcludePair(pats);
      this.excludeRegexCache.set(key, compiled);
    }
    return compiled;
  }

  private maxFileSize(uri?: vscode.Uri): number {
    const raw = vscode.workspace.getConfiguration('openps', uri).get<unknown>('index.maxFileSize', 1_000_000);
    const num = typeof raw === 'number' && Number.isFinite(raw) ? raw : 1_000_000;
    return Math.max(1000, Math.floor(num));
  }

  private isExcluded(fsPath: string, isDir = false): boolean {
    const uri = vscode.Uri.file(fsPath);
    const compiled = this.excludeRegexesFor(uri);
    const baseDir = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    return matchesExcludePath(fsPath, compiled, isDir, baseDir);
  }

  /** Zero-disk-read VS Code `Location` directly from a `Sym`'s precomputed line/column coordinates. */
  locationOfSym(sym: Sym): vscode.Location {
    return new vscode.Location(
      vscode.Uri.parse(sym.uri),
      new vscode.Range(sym.nameLine, sym.nameCol, sym.nameEndLine, sym.nameEndCol),
    );
  }

  private cacheDiskDoc(uriStr: string, doc: OpenDoc): void {
    if (this.diskDocCache.has(uriStr)) {
      this.diskDocCache.delete(uriStr);
    } else if (this.diskDocCache.size >= DISK_DOC_CACHE_MAX) {
      const oldest = this.diskDocCache.keys().next().value;
      if (oldest !== undefined) this.diskDocCache.delete(oldest);
    }
    this.diskDocCache.set(uriStr, doc);
  }

  private trackParentDir(uriStr: string): void {
    if (this.stubs.has(uriStr)) return;
    const u = vscode.Uri.parse(uriStr);
    if (u.scheme !== 'file') return;
    const dir = dirname(u.fsPath).replace(/\\/g, '/').toLowerCase();
    this.indexedParentDirs.set(dir, (this.indexedParentDirs.get(dir) ?? 0) + 1);
  }

  private untrackParentDir(uriStr: string): void {
    if (this.stubs.has(uriStr)) return;
    const u = vscode.Uri.parse(uriStr);
    if (u.scheme !== 'file') return;
    const dir = dirname(u.fsPath).replace(/\\/g, '/').toLowerCase();
    const cur = this.indexedParentDirs.get(dir);
    if (cur === undefined) return;
    if (cur <= 1) this.indexedParentDirs.delete(dir);
    else this.indexedParentDirs.set(dir, cur - 1);
  }

  private async withIoSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.disposed) return fn();
    if (this.ioActive >= MAX_CONCURRENT_IO) {
      await new Promise<void>((res) => this.ioQueue.push(res));
      if (this.disposed) return fn();
    } else {
      this.ioActive++;
    }
    try {
      return await fn();
    } finally {
      if (this.disposed) {
        this.ioActive = Math.max(0, this.ioActive - 1);
      } else {
        const next = this.ioQueue.shift();
        if (next) next(); // Direct slot handoff prevents microtask over-admission
        else this.ioActive--;
      }
    }
  }

  private markInFlightStale(uriStr: string): void {
    const existing = this.inFlightReads.get(uriStr);
    if (existing) {
      existing.stale = true;
      this.inFlightReads.delete(uriStr);
    }
  }

  private queueWatcherUri(uri: vscode.Uri): void {
    if (this.disposed) return;
    const key = uri.toString();
    if (this.stubs.has(key)) return;
    this.pendingWatcherUris.set(key, uri);
    if (this.watcherTimer) return;
    this.watcherTimer = setTimeout(() => {
      this.watcherTimer = undefined;
      if (this.disposed || this.pendingWatcherUris.size === 0) return;
      const batch = [...this.pendingWatcherUris.values()];
      this.pendingWatcherUris.clear();
      void Promise.all(batch.map((u) => this.indexDiskFile(u, true))).catch(() => undefined);
    }, WATCHER_COALESCE_MS);
  }

  private queueFolderStat(fsPath: string): void {
    if (this.disposed) return;
    if (this.pendingFolderStats.size >= FOLDER_STAT_BURST_LIMIT) {
      this.pendingFolderStats.clear();
      if (this.folderStatTimer) {
        clearTimeout(this.folderStatTimer);
        this.folderStatTimer = undefined;
      }
      this.scheduleFolderRescan();
      return;
    }
    this.pendingFolderStats.add(fsPath);
    if (this.folderStatTimer) return;
    this.folderStatTimer = setTimeout(() => {
      this.folderStatTimer = undefined;
      if (this.disposed || this.pendingFolderStats.size === 0) return;
      const paths = [...this.pendingFolderStats];
      this.pendingFolderStats.clear();
      void (async () => {
        for (const p of paths) {
          if (this.disposed) return;
          const isDir = await this.withIoSlot(async () => {
            if (this.disposed) return false;
            try {
              return (await stat(p)).isDirectory();
            } catch {
              return false;
            }
          });
          if (isDir) {
            this.scheduleFolderRescan();
            return;
          }
        }
      })().catch(() => undefined);
    }, WATCHER_COALESCE_MS);
  }

  private scheduleFolderRescan(): void {
    if (this.disposed) return;
    if (this.folderTimer) clearTimeout(this.folderTimer);
    this.folderTimer = setTimeout(() => {
      this.folderTimer = undefined;
      if (this.disposed) return;
      void this.scan().catch(() => undefined);
    }, FOLDER_SETTLE_MS);
  }

  isStub(uri: string): boolean {
    return this.stubs.has(uri);
  }

  /** Counts of indexed user/workspace files and symbols, excluding bundled built-in stubs. */
  workspaceCounts(): { files: number; symbols: number; stubFiles: number; stubSymbols: number } {
    return {
      files: Math.max(0, this.index.files.size - this.stubs.size),
      symbols: Math.max(0, this.index.symbolCount - this.stubSymbolCount),
      stubFiles: this.stubs.size,
      stubSymbols: this.stubSymbolCount,
    };
  }

  /** Synchronously reparses any edited open documents so providers never observe stale text. */
  flush(): void {
    if (this.disposed || this.staleUris.size === 0) return;
    const toFlush = [...this.staleUris];
    this.staleUris.clear();
    for (const key of toFlush) {
      if (this.disposed) return;
      const td = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
      if (td && td.languageId === 'powershell' && isIndexableUri(td.uri)) {
        const cached = this.openDocsMap.get(key);
        if (cached && cached.version === td.version) continue;
        this.parseOpen(td);
      }
    }
  }

  /** Returns the current parsed `OpenDoc` for `document`, flushing stale edits first. */
  doc(document: vscode.TextDocument): OpenDoc {
    const key = document.uri.toString();
    const stub = this.isStubUri(document.uri);
    if (this.disposed || !isIndexableUri(document.uri) || stub) {
      // Cache virtual documents (git diff, chat snapshot) and opened bundled stubs without mutating the workspace index
      const vCached = this.virtualDocCache.get(document);
      if (vCached && vCached.version === document.version) return vCached.doc;
      const parsed = openDoc(key, document.getText(), stub);
      this.virtualDocCache.set(document, { version: document.version, doc: parsed });
      return parsed;
    }
    this.flush();
    const cached = this.openDocsMap.get(key);
    if (cached && cached.version === document.version) {
      return cached.doc;
    }
    return this.parseOpen(document);
  }

  private parseOpen(document: vscode.TextDocument): OpenDoc {
    const key = document.uri.toString();
    const text = document.getText();
    const parsed = openDoc(key, text, false);
    if (this.disposed) return parsed;
    this.reads.delete(key);
    const fp = declarationFingerprint(parsed.info);
    const prevFp = this.indexedFingerprints.get(key);
    const wasIndexed = this.index.files.has(key);
    this.openDocsMap.set(key, { version: document.version, doc: parsed });
    this.indexedFingerprints.set(key, fp);
    this.diskDocCache.delete(key);
    this.markInFlightStale(key);
    this.words.set(key, wordFilter(text));
    if (!wasIndexed) this.trackParentDir(key);
    this.index.set(parsed.info);

    let manifestChanged = false;
    if (document.uri.scheme === 'file' && key.toLowerCase().endsWith('.psd1')) {
      const m = parseManifestDoc(parsed.doc, basename(document.uri.fsPath));
      if (m) {
        this.index.setManifest(m);
        manifestChanged = true;
      } else if (this.index.manifests.has(key)) {
        this.index.deleteManifest(key);
        manifestChanged = true;
      }
    }

    this.onDidChangeDocEmitter.fire(key);
    if (!wasIndexed || manifestChanged) {
      this.onDidChangeIndexEmitter.fire();
    }
    if (manifestChanged || (prevFp !== undefined && prevFp !== fp)) {
      this.onDidChangeDeclarationsEmitter.fire(key);
    }
    return parsed;
  }

  openDocs(): OpenDoc[] {
    this.flush();
    return [...this.openDocsMap.values()].map((e) => e.doc);
  }

  /** Returns the nearest `.psd1` manifest in the same or ancestor folder as `uri`. */
  manifestFor(uri: vscode.Uri): ManifestInfo | undefined {
    const targetDir = dirname(uri.fsPath);
    let best: ManifestInfo | undefined;
    let bestLen = -1;
    for (const m of this.index.manifests.values()) {
      const mDir = dirname(vscode.Uri.parse(m.uri).fsPath);
      if (isUnderDir(targetDir, mDir)) {
        const len = mDir.replace(/\\/g, '/').replace(/\/+$/, '').length;
        if (len > bestLen) {
          bestLen = len;
          best = m;
        }
      }
    }
    return best;
  }

  /** Converts a core UTF-16 `Span` into a VS Code `Range` in O(log N). */
  rangeOf(open: OpenDoc, span: Span): vscode.Range {
    let starts = this.lineStartsCache.get(open);
    if (!starts) {
      starts = computeLineStarts(open.doc.text);
      this.lineStartsCache.set(open, starts);
    }
    const posOf = (off: number): vscode.Position => {
      const clamped = Math.max(0, Math.min(off, open.doc.text.length));
      let lo = 0;
      let hi = starts!.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts![mid] <= clamped) lo = mid + 1;
        else hi = mid - 1;
      }
      const line = Math.max(0, hi);
      return new vscode.Position(line, clamped - starts![line]);
    };
    return new vscode.Range(posOf(span.start), posOf(span.end));
  }

  /** Converts a VS Code `Position` to a UTF-16 character offset in O(1). */
  offsetOf(open: OpenDoc, pos: vscode.Position): number {
    let starts = this.lineStartsCache.get(open);
    if (!starts) {
      starts = computeLineStarts(open.doc.text);
      this.lineStartsCache.set(open, starts);
    }
    const line = Math.max(0, Math.min(pos.line, starts.length - 1));
    return Math.min(open.doc.text.length, starts[line] + pos.character);
  }

  /** Returns parsed `OpenDoc` for any indexed workspace URI (open buffer -> 96-entry LRU -> deduplicated disk read). */
  async getDocByUri(uriStr: string): Promise<OpenDoc | undefined> {
    if (this.disposed) return undefined;
    this.flush();
    const open = this.openDocsMap.get(uriStr);
    if (open) return open.doc;
    const cached = this.diskDocCache.get(uriStr);
    if (cached) {
      // Refresh LRU recency
      this.diskDocCache.delete(uriStr);
      this.diskDocCache.set(uriStr, cached);
      return cached;
    }
    const existing = this.inFlightReads.get(uriStr);
    if (existing && !existing.stale) return existing.promise;

    const entry: { promise: Promise<OpenDoc | undefined>; stale: boolean } = {
      promise: Promise.resolve(undefined),
      stale: false,
    };
    const promise = this.withIoSlot(async (): Promise<OpenDoc | undefined> => {
      if (this.disposed) return undefined;
      try {
        const uri = vscode.Uri.parse(uriStr);
        if (uri.scheme !== 'file' || isUncPath(uri.fsPath)) return undefined;
        const isStub = this.isStubUri(uri);
        const maxSize = isStub ? STUB_MAX_BYTES : this.maxFileSize(uri);
        const res = await readBoundedFileBuffer(uri.fsPath, maxSize);
        if (this.disposed || res.status !== 'ok') return undefined;
        const text = decodeTextBuffer(res.buf);
        const nowOpen = this.openDocsMap.get(uriStr);
        if (nowOpen) return nowOpen.doc;
        const parsed = openDoc(uriStr, text, isStub);
        if (!entry.stale) {
          this.cacheDiskDoc(uriStr, parsed);
        }
        return parsed;
      } catch {
        return undefined;
      }
    });
    entry.promise = promise;
    this.inFlightReads.set(uriStr, entry);
    void promise.finally(() => {
      if (this.inFlightReads.get(uriStr) === entry) {
        this.inFlightReads.delete(uriStr);
      }
    });
    return promise;
  }

  /** Bloom-filtered workspace document iterator with cancellation support for References / Rename / Calls. */
  async eachMentioning(
    word: string,
    fn: (doc: OpenDoc) => void,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    return this.eachMentioningAny([word], fn, token);
  }

  /** Bloom-filtered iterator matching any of `words` (e.g. a function name plus all its aliases). */
  async eachMentioningAny(
    words: readonly string[],
    fn: (doc: OpenDoc) => void,
    token?: vscode.CancellationToken,
  ): Promise<void> {
    this.flush();
    const uniqueWords = [...new Set(words.filter(Boolean).map((w) => w.toLowerCase()))];
    if (uniqueWords.length === 0) return;
    const candidates: string[] = [];
    for (const [uri, filter] of this.words) {
      if (this.stubs.has(uri)) continue;
      if (uniqueWords.some((w) => mayMention(filter, w))) candidates.push(uri);
    }
    let sliceStart = Date.now();
    for (let i = 0; i < candidates.length; i += 24) {
      if (this.disposed || token?.isCancellationRequested) return;
      const slice = candidates.slice(i, i + 24);
      const docs = await Promise.all(slice.map((u) => this.getDocByUri(u)));
      if (this.disposed || token?.isCancellationRequested) return;
      for (const d of docs) {
        if (this.disposed || token?.isCancellationRequested) return;
        if (d) fn(d);
        if (Date.now() - sliceStart >= 16) {
          await new Promise<void>((r) => setTimeout(r, 0));
          if (this.disposed || token?.isCancellationRequested) return;
          sliceStart = Date.now();
        }
      }
    }
  }

  async scan(): Promise<void> {
    if (this.disposed) return;
    if (this.activeScan) {
      this.rescanPending = true;
      return this.activeScan;
    }
    const run = this.runScanLoop();
    this.activeScan = run;
    await run;
  }

  private async runScanLoop(): Promise<void> {
    try {
      do {
        if (this.disposed) return;
        this.rescanPending = false;
        this.indexing = true;
        this.onDidChangeIndexEmitter.fire();
        try {
          if (!this.stubsLoaded) {
            await this.loadStubs();
            if (this.disposed) return;
            this.stubsLoaded = true;
          }
          const scanRes = await this.scanWorkspaceFiles();
          if (this.disposed) return;
          for (const td of vscode.workspace.textDocuments) {
            if (td.languageId === 'powershell' && isIndexableUri(td.uri) && !this.isStubUri(td.uri)) {
              this.parseOpen(td);
            }
          }
          if (!this.disposed) {
            for (const removedUri of scanRes.removedUris) {
              this.onDidChangeDocEmitter.fire(removedUri);
            }
            const declTrigger = scanRes.removedUris[0] ?? scanRes.declChangedUris[0];
            if (declTrigger) {
              this.onDidChangeDeclarationsEmitter.fire(declTrigger);
            }
            this.log.info(`Indexed ${this.index.files.size} files (${this.index.symbolCount} symbols, ${this.index.manifests.size} manifests).`);
          }
        } catch (err) {
          if (!this.disposed) this.log.warn(`Workspace scan failed: ${String(err)}`);
        } finally {
          this.indexing = false;
          if (!this.disposed) this.onDidChangeIndexEmitter.fire();
          this.readyResolve();
        }
      } while (this.rescanPending && !this.disposed);
    } finally {
      this.activeScan = undefined;
    }
  }

  private async loadStubs(): Promise<void> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(this.stubsDir);
      if (this.disposed) return;
      const psFiles = entries.filter(([name, type]) => type === vscode.FileType.File && name.toLowerCase().endsWith('.ps1'));
      await Promise.all(psFiles.map(async ([name]) => {
        if (this.disposed) return;
        const uri = vscode.Uri.joinPath(this.stubsDir, name);
        const key = uri.toString();
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (this.disposed || bytes.byteLength > STUB_MAX_BYTES) return;
          const text = Buffer.from(bytes).toString('utf8');
          const parsed = openDoc(key, text, true);
          const prevStub = this.index.files.get(key);
          if (prevStub) this.stubSymbolCount = Math.max(0, this.stubSymbolCount - prevStub.symbols.length);
          this.stubs.add(key);
          this.stubSymbolCount += parsed.info.symbols.length;
          this.index.set(parsed.info);
        } catch (err) {
          if (!this.disposed) this.log.warn(`Failed to load stub ${name}: ${String(err)}`);
        }
      }));
    } catch (err) {
      if (!this.disposed) this.log.warn(`Failed to read stubs directory: ${String(err)}`);
    }
  }

  private async scanWorkspaceFiles(): Promise<{ removedUris: string[]; declChangedUris: string[] }> {
    const removedUris: string[] = [];
    const declChangedUris: string[] = [];
    const folders = vscode.workspace.workspaceFolders ?? [];
    const uris: vscode.Uri[] = [];
    const seenRaw = new Set<string>();
    if (folders.length > 0) {
      for (const wf of folders) {
        if (this.disposed) return { removedUris, declChangedUris };
        const excludeGlob = this.findFilesExcludeGlob(wf.uri);
        const found = await vscode.workspace.findFiles(
          new vscode.RelativePattern(wf, '**/*.{ps1,psm1,psd1}'),
          excludeGlob,
        );
        for (const u of found) {
          const s = u.toString();
          if (!seenRaw.has(s)) {
            seenRaw.add(s);
            uris.push(u);
          }
        }
      }
    } else {
      const excludeGlob = this.findFilesExcludeGlob();
      uris.push(...(await vscode.workspace.findFiles('**/*.{ps1,psm1,psd1}', excludeGlob)));
    }
    if (this.disposed) return { removedUris, declChangedUris };
    const seen = new Set<string>();
    const filtered = uris.filter((u) => {
      if (u.scheme !== 'file' || this.isExcluded(u.fsPath)) return false;
      seen.add(u.toString());
      return true;
    });

    // Drop deleted or newly excluded disk files
    for (const existingUri of [...this.index.files.keys()]) {
      if (!this.stubs.has(existingUri) && !this.openDocsMap.has(existingUri) && !seen.has(existingUri)) {
        this.removeUri(existingUri, false);
        removedUris.push(existingUri);
      }
    }

    for (let i = 0; i < filtered.length; i += BATCH_SIZE) {
      if (this.disposed) return { removedUris, declChangedUris };
      const batch = filtered.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map((u) => this.indexDiskFile(u, false)));
      for (let j = 0; j < results.length; j++) {
        if (results[j] === 'removed') removedUris.push(batch[j].toString());
        else if (results[j] === 'declChanged') declChangedUris.push(batch[j].toString());
      }
    }
    return { removedUris, declChangedUris };
  }

  private async indexDiskFile(uri: vscode.Uri, notify: boolean): Promise<'unchanged' | 'updated' | 'declChanged' | 'removed'> {
    if (this.disposed || uri.scheme !== 'file' || isUncPath(uri.fsPath) || this.isStubUri(uri) || this.isExcluded(uri.fsPath)) return 'unchanged';
    const key = uri.toString();
    if (this.openDocsMap.has(key)) return 'unchanged';

    const ticket = ++this.readSeq;
    this.reads.set(key, ticket);
    try {
      const readRes = await this.withIoSlot(async () => {
        if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return undefined;
        const maxSize = this.maxFileSize(uri);
        const prevStat = this.index.files.has(key) ? this.diskStats.get(key) : undefined;
        return readBoundedFileBuffer(uri.fsPath, maxSize, prevStat);
      });
      if (!readRes || readRes.status === 'unchanged') return 'unchanged';
      if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return 'unchanged';
      if (readRes.status === 'tooLarge' || readRes.status === 'notFile') {
        if (this.index.files.has(key) || this.index.manifests.has(key)) {
          this.removeUri(key, notify);
          return 'removed';
        }
        return 'unchanged';
      }
      const { mtimeMs, size, buf } = readRes;
      const text = decodeTextBuffer(buf);
      if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return 'unchanged';

      const wasIndexed = this.index.files.has(key);
      const prevFp = this.indexedFingerprints.get(key);
      this.diskStats.set(key, { mtimeMs, size });
      this.diskDocCache.delete(key);
      this.markInFlightStale(key);
      const parsed = openDoc(key, text, false);
      const fp = declarationFingerprint(parsed.info);
      this.indexedFingerprints.set(key, fp);
      this.words.set(key, wordFilter(text));
      if (!wasIndexed) this.trackParentDir(key);
      this.index.set(parsed.info);
      let manifestChanged = false;
      if (uri.fsPath.toLowerCase().endsWith('.psd1')) {
        const m = parseManifestDoc(parsed.doc, basename(uri.fsPath));
        if (m) {
          this.index.setManifest(m);
          manifestChanged = true;
        } else if (this.index.manifests.has(key)) {
          this.index.deleteManifest(key);
          manifestChanged = true;
        }
      }
      const declChanged = manifestChanged || prevFp !== fp;
      if (notify && !this.disposed) {
        this.onDidChangeDocEmitter.fire(key);
        this.onDidChangeIndexEmitter.fire();
        if (declChanged) {
          this.onDidChangeDeclarationsEmitter.fire(key);
        }
      }
      return declChanged ? 'declChanged' : 'updated';
    } catch (err) {
      if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return 'unchanged';
      // Evict stale entries if the file was deleted on disk before/while reading
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === 'ENOENT' || code === 'ENOTDIR') && (this.index.files.has(key) || this.index.manifests.has(key))) {
        this.removeUri(key, notify);
        return 'removed';
      }
      return 'unchanged';
    } finally {
      if (this.reads.get(key) === ticket) {
        this.reads.delete(key);
      }
    }
  }

  private removeUri(uriStr: string, notify: boolean): void {
    const wasIndexed = this.index.files.has(uriStr);
    const hadManifest = this.index.manifests.has(uriStr);
    const wasTracked = wasIndexed
      || hadManifest
      || this.openDocsMap.has(uriStr)
      || this.diskDocCache.has(uriStr)
      || this.diskStats.has(uriStr)
      || this.words.has(uriStr);
    this.openDocsMap.delete(uriStr);
    this.diskDocCache.delete(uriStr);
    this.diskStats.delete(uriStr);
    this.indexedFingerprints.delete(uriStr);
    this.reads.delete(uriStr);
    this.staleUris.delete(uriStr);
    this.words.delete(uriStr);
    this.markInFlightStale(uriStr);
    if (wasIndexed) this.untrackParentDir(uriStr);
    this.index.delete(uriStr);
    this.index.deleteManifest(uriStr);
    if (notify && !this.disposed && wasTracked) {
      this.onDidChangeDocEmitter.fire(uriStr);
      this.onDidChangeIndexEmitter.fire();
      if (wasIndexed || hadManifest) this.onDidChangeDeclarationsEmitter.fire(uriStr);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.readyResolve();
    if (this.folderTimer) { clearTimeout(this.folderTimer); this.folderTimer = undefined; }
    if (this.watcherTimer) { clearTimeout(this.watcherTimer); this.watcherTimer = undefined; }
    if (this.folderStatTimer) { clearTimeout(this.folderStatTimer); this.folderStatTimer = undefined; }
    const waiters = this.ioQueue.splice(0);
    for (const wake of waiters) wake();
    for (const d of this.disposables) d.dispose();
    this.stubs.clear();
    this.stubSymbolCount = 0;
    this.openDocsMap.clear();
    this.diskDocCache.clear();
    this.inFlightReads.clear();
    this.diskStats.clear();
    this.indexedFingerprints.clear();
    this.excludeRegexCache.clear();
    this.staleUris.clear();
    this.words.clear();
    this.reads.clear();
    this.indexedParentDirs.clear();
    this.pendingWatcherUris.clear();
    this.pendingFolderStats.clear();
    this.index.clear();
  }
}
