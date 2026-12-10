/**
 * Keeps the OpenPS core Index and Service synchronized with bundled stubs,
 * workspace `.ps1`/`.psm1`/`.psd1` files, file watchers, and open editors.
 * Uses coalesced index events, mtime+size skip checks, and a 96-entry LRU disk doc cache.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import * as vscode from 'vscode';
import type { Span } from './core/ast';
import { compileGlobs, matchesAny } from './core/glob';
import { Index } from './core/index';
import { parseManifestDoc, type ManifestInfo } from './core/manifest';
import { decodeTextBuffer } from './core/runtime';
import { openDoc, Service, type OpenDoc } from './core/service';
import type { FileInfo, Sym } from './core/symbols';
import { mayMention, wordFilter, type WordFilter } from './core/words';

const BATCH_SIZE = 64;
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

export class Workspace implements vscode.Disposable {
  readonly index = new Index();
  readonly service = new Service(this.index);
  readonly stubs = new Set<string>();

  private readonly openDocsMap = new Map<string, { version: number; doc: OpenDoc; fingerprint: string }>();
  private readonly virtualDocCache = new WeakMap<vscode.TextDocument, { version: number; doc: OpenDoc }>();
  private readonly diskDocCache = new Map<string, OpenDoc>();
  private readonly inFlightReads = new Map<string, Promise<OpenDoc | undefined>>();
  private readonly diskStats = new Map<string, { mtimeMs: number; size: number }>();
  private readonly diskFingerprints = new Map<string, string>();
  private readonly excludeRegexCache = new Map<string, RegExp[]>();
  private readonly staleUris = new Set<string>();
  private readonly words = new Map<string, WordFilter>();
  private readonly lineStartsCache = new WeakMap<OpenDoc, number[]>();
  private readonly reads = new Map<string, number>();
  private readonly uriGeneration = new Map<string, number>();
  private readonly indexedParentDirs = new Map<string, number>();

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
  private excludeRegexes: RegExp[] = [];
  private stubsLoaded = false;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];
  private readyResolve!: () => void;
  readonly ready: Promise<void>;
  indexing = false;
  private folderTimer: NodeJS.Timeout | undefined;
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
      psWatcher.onDidCreate((u) => { void this.indexDiskFile(u, true); }),
      psWatcher.onDidChange((u) => {
        if (!this.openDocsMap.has(u.toString())) void this.indexDiskFile(u, true);
      }),
      psWatcher.onDidDelete((u) => this.removeUri(u.toString(), true)),
      folderWatcher.onDidCreate((u) => {
        if (PS_EXT_RE.test(u.fsPath) || this.isExcluded(u.fsPath, true)) return;
        // Only trigger folder rescan when an actual directory is created (handles dotted module dirs like Az.Accounts/)
        void stat(u.fsPath).then((st) => {
          if (!this.disposed && st.isDirectory()) this.scheduleFolderRescan();
        }).catch(() => undefined);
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
        void this.scan();
      }),
      vscode.workspace.onDidOpenTextDocument((d) => {
        if (d.languageId === 'powershell' && isIndexableUri(d.uri)) {
          this.parseOpen(d);
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        if (e.document.languageId === 'powershell' && isIndexableUri(e.document.uri)) {
          this.staleUris.add(e.document.uri.toString());
        }
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        const key = d.uri.toString();
        const wasTracked = this.openDocsMap.has(key) || this.index.files.has(key) || this.index.manifests.has(key);
        this.openDocsMap.delete(key);
        this.staleUris.delete(key);
        this.reads.delete(key);
        this.diskDocCache.delete(key);
        if (!wasTracked) return;
        if (d.uri.scheme === 'file' && PS_EXT_RE.test(d.uri.fsPath) && !this.isExcluded(d.uri.fsPath)) {
          this.diskStats.delete(key);
          void this.indexDiskFile(d.uri, true);
        } else {
          this.removeUri(key, true);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('openps.index')) {
          this.reloadExcludes();
          void this.scan();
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

  private reloadExcludes(): void {
    this.excludeRegexCache.clear();
    this.excludePatterns = vscode.workspace.getConfiguration('openps').get<string[]>('index.exclude', [
      '**/.git/**',
      '**/node_modules/**',
      '**/out/**',
      '**/output/**',
      '**/dist/**',
      '**/TestResults/**',
    ]);
    this.excludeRegexes = compileGlobs(this.excludePatterns);
  }

  private excludeRegexesFor(uri?: vscode.Uri): RegExp[] {
    if (!uri) return this.excludeRegexes;
    const pats = vscode.workspace.getConfiguration('openps', uri).get<string[]>('index.exclude', this.excludePatterns);
    const key = pats.join('\0');
    let compiled = this.excludeRegexCache.get(key);
    if (!compiled) {
      compiled = compileGlobs(pats);
      this.excludeRegexCache.set(key, compiled);
    }
    return compiled;
  }

  private maxFileSize(uri?: vscode.Uri): number {
    return Math.max(1000, vscode.workspace.getConfiguration('openps', uri).get<number>('index.maxFileSize', 1_000_000));
  }

  private isExcluded(fsPath: string, isDir = false): boolean {
    const uri = vscode.Uri.file(fsPath);
    const regexes = this.excludeRegexesFor(uri);
    const testPath = (p: string) => matchesAny(p, regexes) || (isDir && matchesAny(`${p.replace(/[\\/]+$/, '')}/`, regexes));
    if (testPath(fsPath)) return true;
    const rel = vscode.workspace.asRelativePath(fsPath, false);
    return rel !== fsPath && testPath(rel);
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

  private bumpGeneration(uriStr: string): void {
    this.uriGeneration.set(uriStr, (this.uriGeneration.get(uriStr) ?? 0) + 1);
  }

  private scheduleFolderRescan(): void {
    if (this.disposed) return;
    if (this.folderTimer) clearTimeout(this.folderTimer);
    this.folderTimer = setTimeout(() => {
      this.folderTimer = undefined;
      if (this.disposed) return;
      void this.scanWorkspaceFiles().then((changed) => {
        if (!this.disposed && changed) this.onDidChangeIndexEmitter.fire();
      });
    }, FOLDER_SETTLE_MS);
  }

  isStub(uri: string): boolean {
    return this.stubs.has(uri);
  }

  /** Synchronously reparses any edited open documents so providers never observe stale text. */
  flush(): void {
    if (this.staleUris.size === 0) return;
    const toFlush = [...this.staleUris];
    this.staleUris.clear();
    for (const key of toFlush) {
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
    this.flush();
    const key = document.uri.toString();
    if (!isIndexableUri(document.uri)) {
      // Cache virtual documents (git diff, chat snapshot) by document version without polluting the index
      const vCached = this.virtualDocCache.get(document);
      if (vCached && vCached.version === document.version) return vCached.doc;
      const parsed = openDoc(key, document.getText(), false);
      this.virtualDocCache.set(document, { version: document.version, doc: parsed });
      return parsed;
    }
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
    const fp = declarationFingerprint(parsed.info);
    const prevEntry = this.openDocsMap.get(key);
    const wasIndexed = this.index.files.has(key);
    this.openDocsMap.set(key, { version: document.version, doc: parsed, fingerprint: fp });
    this.diskDocCache.delete(key);
    this.bumpGeneration(key);
    this.words.set(key, wordFilter(text));
    if (!wasIndexed) this.trackParentDir(key);
    this.index.set(parsed.info);

    let manifestChanged = false;
    if (key.toLowerCase().endsWith('.psd1')) {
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
    if (manifestChanged || (prevEntry !== undefined && prevEntry.fingerprint !== fp)) {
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
    if (existing) return existing;

    const gen = this.uriGeneration.get(uriStr) ?? 0;
    const promise = (async (): Promise<OpenDoc | undefined> => {
      try {
        const uri = vscode.Uri.parse(uriStr);
        if (uri.scheme !== 'file') return undefined;
        const text = decodeTextBuffer(await readFile(uri.fsPath));
        if (this.disposed) return undefined;
        const nowOpen = this.openDocsMap.get(uriStr);
        if (nowOpen) return nowOpen.doc;
        const parsed = openDoc(uriStr, text, this.stubs.has(uriStr));
        if ((this.uriGeneration.get(uriStr) ?? 0) === gen) {
          this.cacheDiskDoc(uriStr, parsed);
        }
        return parsed;
      } catch {
        return undefined;
      }
    })();
    this.inFlightReads.set(uriStr, promise);
    void promise.finally(() => {
      if (this.inFlightReads.get(uriStr) === promise) {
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
    for (let i = 0; i < candidates.length; i += 24) {
      if (this.disposed || token?.isCancellationRequested) return;
      const slice = candidates.slice(i, i + 24);
      const docs = await Promise.all(slice.map((u) => this.getDocByUri(u)));
      if (this.disposed || token?.isCancellationRequested) return;
      for (const d of docs) {
        if (this.disposed || token?.isCancellationRequested) return;
        if (d) fn(d);
      }
    }
  }

  async scan(): Promise<void> {
    if (this.activeScan) {
      this.rescanPending = true;
      return this.activeScan;
    }
    this.activeScan = this.runScanLoop();
    try {
      await this.activeScan;
    } finally {
      this.activeScan = undefined;
    }
  }

  private async runScanLoop(): Promise<void> {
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
        await this.scanWorkspaceFiles();
        if (this.disposed) return;
        for (const td of vscode.workspace.textDocuments) {
          if (td.languageId === 'powershell' && isIndexableUri(td.uri)) {
            this.parseOpen(td);
          }
        }
        this.log.info(`Indexed ${this.index.files.size} files (${this.index.symbolCount} symbols, ${this.index.manifests.size} manifests).`);
      } finally {
        this.indexing = false;
        if (!this.disposed) this.onDidChangeIndexEmitter.fire();
        this.readyResolve();
      }
    } while (this.rescanPending && !this.disposed);
  }

  private async loadStubs(): Promise<void> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(this.stubsDir);
      const psFiles = entries.filter(([name, type]) => type === vscode.FileType.File && name.toLowerCase().endsWith('.ps1'));
      await Promise.all(psFiles.map(async ([name]) => {
        const uri = vscode.Uri.joinPath(this.stubsDir, name);
        const key = uri.toString();
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (bytes.byteLength > STUB_MAX_BYTES) return;
          const text = Buffer.from(bytes).toString('utf8');
          const parsed = openDoc(key, text, true);
          this.stubs.add(key);
          this.index.set(parsed.info);
        } catch (err) {
          this.log.warn(`Failed to load stub ${name}: ${String(err)}`);
        }
      }));
    } catch (err) {
      this.log.warn(`Failed to read stubs directory: ${String(err)}`);
    }
  }

  private async scanWorkspaceFiles(): Promise<boolean> {
    // Only pass brace-free patterns into findFiles' `{...}` alternation; `isExcluded` enforces all patterns including nested braces.
    const safeExcludes = this.excludePatterns.filter((p) => !p.includes('{') && !p.includes('}'));
    const excludeGlob = safeExcludes.length === 1
      ? safeExcludes[0]
      : safeExcludes.length > 1
        ? `{${safeExcludes.join(',')}}`
        : undefined;
    const uris = await vscode.workspace.findFiles('**/*.{ps1,psm1,psd1}', excludeGlob);
    if (this.disposed) return false;
    const seen = new Set<string>();
    const filtered = uris.filter((u) => {
      if (this.isExcluded(u.fsPath)) return false;
      seen.add(u.toString());
      return true;
    });

    let changed = false;
    // Drop deleted or newly excluded disk files
    for (const existingUri of [...this.index.files.keys()]) {
      if (!this.stubs.has(existingUri) && !this.openDocsMap.has(existingUri) && !seen.has(existingUri)) {
        this.removeUri(existingUri, false);
        changed = true;
      }
    }

    for (let i = 0; i < filtered.length; i += BATCH_SIZE) {
      if (this.disposed) return changed;
      const batch = filtered.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map((u) => this.indexDiskFile(u, false)));
      if (results.some(Boolean)) changed = true;
    }
    return changed;
  }

  private async indexDiskFile(uri: vscode.Uri, notify: boolean): Promise<boolean> {
    if (this.disposed || uri.scheme !== 'file' || this.isExcluded(uri.fsPath)) return false;
    const key = uri.toString();
    if (this.openDocsMap.has(key)) return false;

    const ticket = (this.reads.get(key) ?? 0) + 1;
    this.reads.set(key, ticket);
    try {
      const fh = await open(uri.fsPath, 'r');
      let st;
      let buf: Buffer;
      try {
        st = await fh.stat();
        if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return false;
        const maxSize = this.maxFileSize(uri);
        if (st.size > maxSize) {
          if (this.index.files.has(key)) {
            this.removeUri(key, notify);
            return true;
          }
          return false;
        }

        const prevStat = this.diskStats.get(key);
        if (prevStat && prevStat.mtimeMs === st.mtimeMs && prevStat.size === st.size && this.index.files.has(key)) {
          return false;
        }

        buf = await fh.readFile();
        if (buf.byteLength > maxSize) return false;
      } finally {
        await fh.close();
      }
      const text = decodeTextBuffer(buf);
      if (this.disposed || this.reads.get(key) !== ticket || this.openDocsMap.has(key)) return false;

      const wasIndexed = this.index.files.has(key);
      const prevFp = this.diskFingerprints.get(key);
      this.diskStats.set(key, { mtimeMs: st.mtimeMs, size: st.size });
      this.diskDocCache.delete(key);
      this.bumpGeneration(key);
      const parsed = openDoc(key, text, false);
      const fp = declarationFingerprint(parsed.info);
      this.diskFingerprints.set(key, fp);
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
      if (notify) {
        this.onDidChangeDocEmitter.fire(key);
        this.onDidChangeIndexEmitter.fire();
        if (manifestChanged || prevFp !== fp) {
          this.onDidChangeDeclarationsEmitter.fire(key);
        }
      }
      return true;
    } catch {
      // File may have been deleted or locked mid-read
      return false;
    } finally {
      if (this.reads.get(key) === ticket) {
        this.reads.delete(key);
      }
    }
  }

  private removeUri(uriStr: string, notify: boolean): void {
    const wasIndexed = this.index.files.has(uriStr);
    const hadManifest = this.index.manifests.has(uriStr);
    this.openDocsMap.delete(uriStr);
    this.diskDocCache.delete(uriStr);
    this.diskStats.delete(uriStr);
    this.diskFingerprints.delete(uriStr);
    this.reads.delete(uriStr);
    this.staleUris.delete(uriStr);
    this.words.delete(uriStr);
    this.bumpGeneration(uriStr);
    if (wasIndexed) this.untrackParentDir(uriStr);
    this.index.delete(uriStr);
    this.index.deleteManifest(uriStr);
    if (notify && !this.disposed) {
      this.onDidChangeDocEmitter.fire(uriStr);
      this.onDidChangeIndexEmitter.fire();
      if (wasIndexed || hadManifest) this.onDidChangeDeclarationsEmitter.fire(uriStr);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.folderTimer) clearTimeout(this.folderTimer);
    for (const d of this.disposables) d.dispose();
  }
}
