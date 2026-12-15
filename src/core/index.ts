/**
 * Workspace & bundled stub case-insensitive symbol index for OpenPS.
 * Uses Set-backed O(1) first-character completion buckets, dedicated type/alias indices,
 * conditional cache invalidation, reference-counted deprecated pre-filtering,
 * and cycle-safe BFS lineage.
 */
import type { ManifestInfo } from './manifest';
import { normalizeTypeName, splitTrailingArrayRanks, type AliasDecl, type FileInfo, type Sym } from './symbols';

const MAX_MEMBER_CACHE = 512;

/** Strips trailing array ranks (`[]`, `[,]`) and generic type arguments (`[T]`) to get the base type key. */
function stripTypeDecorators(name: string): string {
  let norm = splitTrailingArrayRanks(normalizeTypeName(name)).base;
  const open = norm.indexOf('[');
  if (open > 0) norm = norm.slice(0, open);
  return norm.replace(/`\d+$/, '');
}

export class Index {
  readonly files = new Map<string, FileInfo>();
  readonly manifests = new Map<string, ManifestInfo>();
  readonly byName = new Map<string, Sym[]>();
  readonly byFqn = new Map<string, Sym[]>();
  readonly aliases = new Map<string, AliasDecl[]>();
  readonly globalsByChar = new Map<string, Set<Sym>>();
  readonly workspaceByChar = new Map<string, Set<Sym>>();
  readonly aliasesByChar = new Map<string, Set<AliasDecl>>();
  readonly aliasesByTarget = new Map<string, Set<string>>();
  readonly types = new Set<Sym>();
  readonly globalVars = new Set<Sym>();
  private readonly deprecatedCounts = new Map<string, number>();

  private memberCache: Map<string, Sym[]> | undefined;
  private subtypeMap: Map<string, Sym[]> | undefined;
  private _symbolCount = 0;
  private _version = 0;

  get symbolCount(): number {
    return this._symbolCount;
  }

  /** Monotonic mutation counter used to invalidate downstream type-inference caches. */
  get version(): number {
    return this._version;
  }

  private isGloballyIndexed(sym: Sym): boolean {
    if (sym.kind === 'parameter') return false;
    if (sym.kind === 'variable') return sym.scope === 'global';
    return true;
  }

  set(info: FileInfo): void {
    const prev = this.files.get(info.uri);
    const hadTypes = prev?.hasTypes ?? false;
    if (prev) this.removeFileEntries(info.uri, prev);

    this.files.set(info.uri, info);
    this._version++;
    if (hadTypes || info.hasTypes) {
      this.invalidateDerived();
    }

    for (const sym of info.symbols) {
      this._symbolCount++;
      if (this.isGloballyIndexed(sym)) {
        const nameList = this.byName.get(sym.key);
        if (nameList) nameList.push(sym);
        else this.byName.set(sym.key, [sym]);

        const fqnKey = sym.fqn.toLowerCase();
        const fqnList = this.byFqn.get(fqnKey);
        if (fqnList) fqnList.push(sym);
        else this.byFqn.set(fqnKey, [sym]);
      }

      if (sym.isDeprecated) {
        this.deprecatedCounts.set(sym.key, (this.deprecatedCounts.get(sym.key) ?? 0) + 1);
      }

      if (sym.kind === 'class' || sym.kind === 'enum') {
        this.types.add(sym);
      } else if (sym.kind === 'variable' && sym.scope === 'global') {
        this.globalVars.add(sym);
      }

      if (!sym.container && sym.kind !== 'parameter' && sym.kind !== 'variable') {
        const ch = sym.key.charAt(0);
        const bucketMap = sym.isStub ? this.globalsByChar : this.workspaceByChar;
        let bucket = bucketMap.get(ch);
        if (!bucket) {
          bucket = new Set();
          bucketMap.set(ch, bucket);
        }
        bucket.add(sym);
      }
    }

    for (const al of info.aliases) {
      const k = al.alias.toLowerCase();
      const list = this.aliases.get(k);
      if (list) list.push(al);
      else this.aliases.set(k, [al]);

      const ch = k.charAt(0);
      let aBucket = this.aliasesByChar.get(ch);
      if (!aBucket) {
        aBucket = new Set();
        this.aliasesByChar.set(ch, aBucket);
      }
      aBucket.add(al);

      const tk = al.target.toLowerCase();
      let tSet = this.aliasesByTarget.get(tk);
      if (!tSet) {
        tSet = new Set();
        this.aliasesByTarget.set(tk, tSet);
      }
      tSet.add(k);
    }
  }

  delete(uri: string): void {
    const prev = this.files.get(uri);
    if (!prev) return;
    this.removeFileEntries(uri, prev);
    this._version++;
    if (prev.hasTypes) {
      this.invalidateDerived();
    }
  }

  private removeFileEntries(uri: string, prev: FileInfo): void {
    this.files.delete(uri);

    const touchedNames = new Set<string>();
    const touchedFqns = new Set<string>();

    for (const sym of prev.symbols) {
      this._symbolCount = Math.max(0, this._symbolCount - 1);
      if (this.isGloballyIndexed(sym)) {
        touchedNames.add(sym.key);
        touchedFqns.add(sym.fqn.toLowerCase());
      }

      if (sym.isDeprecated) {
        const next = (this.deprecatedCounts.get(sym.key) ?? 1) - 1;
        if (next <= 0) this.deprecatedCounts.delete(sym.key);
        else this.deprecatedCounts.set(sym.key, next);
      }

      if (sym.kind === 'class' || sym.kind === 'enum') {
        this.types.delete(sym);
      } else if (sym.kind === 'variable' && sym.scope === 'global') {
        this.globalVars.delete(sym);
      }

      if (!sym.container && sym.kind !== 'parameter' && sym.kind !== 'variable') {
        const ch = sym.key.charAt(0);
        const bucketMap = sym.isStub ? this.globalsByChar : this.workspaceByChar;
        const bucket = bucketMap.get(ch);
        if (bucket) {
          bucket.delete(sym);
          if (bucket.size === 0) bucketMap.delete(ch);
        }
      }
    }

    // Filter each touched bucket once in O(N) instead of O(N^2) indexOf + splice per symbol
    for (const key of touchedNames) {
      const list = this.byName.get(key);
      if (!list) continue;
      const filtered = list.filter((s) => s.uri !== uri);
      if (filtered.length === 0) this.byName.delete(key);
      else this.byName.set(key, filtered);
    }
    for (const key of touchedFqns) {
      const list = this.byFqn.get(key);
      if (!list) continue;
      const filtered = list.filter((s) => s.uri !== uri);
      if (filtered.length === 0) this.byFqn.delete(key);
      else this.byFqn.set(key, filtered);
    }

    const touchedAliases = new Map<string, Set<string>>();
    for (const al of prev.aliases) {
      const k = al.alias.toLowerCase();
      const tk = al.target.toLowerCase();
      let targets = touchedAliases.get(k);
      if (!targets) {
        targets = new Set<string>();
        touchedAliases.set(k, targets);
      }
      targets.add(tk);
      const ch = k.charAt(0);
      const aBucket = this.aliasesByChar.get(ch);
      if (aBucket) {
        aBucket.delete(al);
        if (aBucket.size === 0) this.aliasesByChar.delete(ch);
      }
    }
    for (const [k, targets] of touchedAliases) {
      const list = this.aliases.get(k);
      let remaining: AliasDecl[] | undefined;
      if (list) {
        const filtered = list.filter((a) => a.uri !== uri);
        if (filtered.length === 0) {
          this.aliases.delete(k);
        } else {
          this.aliases.set(k, filtered);
          remaining = filtered;
        }
      }
      const remainingTargets = remaining ? new Set(remaining.map((a) => a.target.toLowerCase())) : undefined;
      for (const tk of targets) {
        if (!remainingTargets || !remainingTargets.has(tk)) {
          const tSet = this.aliasesByTarget.get(tk);
          if (tSet) {
            tSet.delete(k);
            if (tSet.size === 0) this.aliasesByTarget.delete(tk);
          }
        }
      }
    }
  }

  setManifest(manifest: ManifestInfo): void {
    this.manifests.set(manifest.uri, manifest);
    this._version++;
  }

  deleteManifest(uri: string): void {
    if (this.manifests.delete(uri)) this._version++;
  }

  /** Releases all indexed entries and derived caches (called on workspace disposal). */
  clear(): void {
    this.files.clear();
    this.manifests.clear();
    this.byName.clear();
    this.byFqn.clear();
    this.aliases.clear();
    this.globalsByChar.clear();
    this.workspaceByChar.clear();
    this.aliasesByChar.clear();
    this.aliasesByTarget.clear();
    this.types.clear();
    this.globalVars.clear();
    this.deprecatedCounts.clear();
    this.memberCache = undefined;
    this.subtypeMap = undefined;
    this._symbolCount = 0;
    this._version++;
  }

  private invalidateDerived(): void {
    this.memberCache = undefined;
    this.subtypeMap = undefined;
  }

  hasDeprecatedName(name: string): boolean {
    return this.deprecatedCounts.has(name.toLowerCase());
  }

  /** Resolves an alias name to its primary target declaration (prefers workspace over stub). */
  resolveAlias(name: string): AliasDecl | undefined {
    const list = this.aliases.get(name.toLowerCase());
    if (!list || list.length === 0) return undefined;
    return list.find((a) => !a.isStub) ?? list[0];
  }

  /** Returns lowercase alias names targeting `targetName` in O(1). */
  aliasesForTarget(targetName: string): ReadonlySet<string> | undefined {
    return this.aliasesByTarget.get(targetName.toLowerCase());
  }

  /** Resolves a function, filter, or cmdlet (supporting `Module\Cmdlet` qualification and aliases) with zero allocations. */
  resolveCommand(name: string, preferUri?: string): { sym: Sym; viaAlias?: AliasDecl } | undefined {
    const slash = name.indexOf('\\');
    const modPrefix = slash > 0 ? name.slice(0, slash).toLowerCase() : undefined;
    const rawCmd = slash > 0 ? name.slice(slash + 1) : name;
    const k = rawCmd.toLowerCase();

    const pickBest = (list: Sym[] | undefined): Sym | undefined => {
      if (!list || list.length === 0) return undefined;
      let fallback: Sym | undefined;
      let wsMatch: Sym | undefined;
      let sameUriMatch: Sym | undefined;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s.kind !== 'function' && s.kind !== 'filter') continue;
        if (modPrefix && (s.moduleName?.toLowerCase() === modPrefix || s.uri.toLowerCase().includes(`/${modPrefix}.`))) {
          return s;
        }
        if (preferUri && s.uri === preferUri && !sameUriMatch) sameUriMatch = s;
        if (!s.isStub && !wsMatch) wsMatch = s;
        if (!fallback) fallback = s;
      }
      return sameUriMatch ?? wsMatch ?? fallback;
    };

    const direct = pickBest(this.byName.get(k));
    if (direct) return { sym: direct };

    const al = this.resolveAlias(k);
    if (al) {
      const target = pickBest(this.byName.get(al.target.toLowerCase()));
      if (target) return { sym: target, viaAlias: al };
    }
    return undefined;
  }

  /** Resolves a PowerShell class, enum, or .NET stub type by name (normalized, stripping `[]` / `[T]`) with zero allocations. */
  resolveType(name: string): Sym | undefined {
    const k = stripTypeDecorators(name).toLowerCase();
    if (!k) return undefined;

    const pickType = (list: Sym[] | undefined): Sym | undefined => {
      if (!list || list.length === 0) return undefined;
      let fallback: Sym | undefined;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s.kind !== 'class' && s.kind !== 'enum') continue;
        if (!s.isStub) return s;
        if (!fallback) fallback = s;
      }
      return fallback;
    };

    const direct = pickType(this.byName.get(k));
    if (direct) return direct;
    // Try short name after last dot (`System.IO.FileInfo` -> `fileinfo`, `System.Collections.Generic.List` -> `list`)
    const dot = k.lastIndexOf('.');
    if (dot >= 0) {
      return pickType(this.byName.get(k.slice(dot + 1)));
    }
    return undefined;
  }

  /** Iterative cycle-safe inheritance lineage for a type (most-derived first, implicitly inheriting `[object]`). */
  lineage(typeName: string): Sym[] {
    const start = this.resolveType(typeName);
    if (!start) return [];
    const result: Sym[] = [];
    const seen = new Set<string>();
    const queue: Sym[] = [start];
    while (queue.length > 0 && result.length < 32) {
      const cur = queue.shift()!;
      if (seen.has(cur.key)) continue;
      seen.add(cur.key);
      result.push(cur);
      if (cur.bases) {
        for (const b of cur.bases) {
          const baseSym = this.resolveType(b);
          if (baseSym && !seen.has(baseSym.key)) {
            queue.push(baseSym);
          }
        }
      }
    }
    if (start.kind === 'class' && !seen.has('object')) {
      const objSym = this.resolveType('object');
      if (objSym) result.push(objSym);
    }
    return result;
  }

  /** All instance and static members of `typeName` (including inherited members, array members, & overloads). */
  membersOf(typeName: string): Sym[] {
    const normFull = normalizeTypeName(typeName).toLowerCase();
    const isArrayType = splitTrailingArrayRanks(normFull).ranks.length > 0;
    const norm = stripTypeDecorators(typeName).toLowerCase();
    if (!norm) return [];
    const cacheKey = isArrayType ? `${norm}[]` : norm;
    const cached = this.memberCache?.get(cacheKey);
    if (cached) return cached;

    const out: Sym[] = [];
    const seenMember = new Set<string>();
    const addFromChain = (chain: Sym[], instanceOnly: boolean, skipConstructors: boolean) => {
      for (let ci = 0; ci < chain.length; ci++) {
        const cls = chain[ci];
        const file = this.files.get(cls.uri);
        if (!file) continue;
        const members = file.membersByContainer.get(cls.key);
        if (!members) continue;
        for (const s of members) {
          if (s.isConstructor && (skipConstructors || ci > 0)) continue;
          if (instanceOnly && s.isStatic) continue;
          const sig = s.kind === 'method'
            ? `:${(s.params ?? []).map((p) => (p.type ?? 'object').toLowerCase()).join(',')}`
            : '';
          const mk = `${s.kind}:${s.key}:${s.isStatic ? 's' : 'i'}${sig}`;
          if (!seenMember.has(mk)) {
            seenMember.add(mk);
            out.push(s);
          }
        }
      }
    };

    if (isArrayType) {
      // Array receiver `T[]`: include `[array]` static + instance members first, then element `T` instance members (PowerShell member enumeration)
      addFromChain(this.lineage('array'), false, true);
      if (norm !== 'array') {
        addFromChain(this.lineage(norm), true, true);
      }
    } else {
      addFromChain(this.lineage(norm), false, false);
    }

    if (out.length > 0) {
      if (!this.memberCache) this.memberCache = new Map();
      else if (this.memberCache.size >= MAX_MEMBER_CACHE) this.memberCache.clear();
      this.memberCache.set(cacheKey, out);
    }
    return out;
  }

  /** Finds a member on `typeName`. Enforces `isStatic` strictly when provided. */
  memberOf(typeName: string, memberName: string, isStatic?: boolean): Sym | undefined {
    const mk = memberName.toLowerCase();
    const all = this.membersOf(typeName);
    if (isStatic !== undefined) {
      return all.find((m) => m.key === mk && Boolean(m.isStatic) === isStatic);
    }
    return all.find((m) => m.key === mk);
  }

  /** Returns all overloads of a method on `typeName` (including constructors when `memberName === 'new'`). */
  methodOverloads(typeName: string, memberName: string, isStatic?: boolean): Sym[] {
    const mk = memberName.toLowerCase();
    const all = this.membersOf(typeName);
    if (mk === 'new' && isStatic) {
      return all.filter((m) => m.kind === 'method' && m.isConstructor);
    }
    return all.filter((m) => m.kind === 'method' && m.key === mk && (isStatic === undefined || Boolean(m.isStatic) === isStatic));
  }

  private ensureSubtypeMap(): Map<string, Sym[]> {
    if (!this.subtypeMap) {
      const sets = new Map<string, Set<Sym>>();
      const addEdge = (baseKey: string, sub: Sym) => {
        let set = sets.get(baseKey);
        if (!set) {
          set = new Set();
          sets.set(baseKey, set);
        }
        set.add(sub);
      };
      for (const s of this.types) {
        if (s.kind !== 'class' || !s.bases) continue;
        for (const b of s.bases) {
          const bk = stripTypeDecorators(b).toLowerCase();
          addEdge(bk, s);
          const dot = bk.lastIndexOf('.');
          if (dot >= 0) addEdge(bk.slice(dot + 1), s);
        }
      }
      this.subtypeMap = new Map();
      for (const [k, set] of sets) {
        this.subtypeMap.set(k, [...set]);
      }
    }
    return this.subtypeMap;
  }

  /** Direct (1-hop) subtypes of `typeName` for accurate Type Hierarchy expansion. */
  directSubtypesOf(typeName: string): Sym[] {
    const map = this.ensureSubtypeMap();
    const norm = stripTypeDecorators(typeName).toLowerCase();
    const shortNorm = norm.includes('.') ? norm.slice(norm.lastIndexOf('.') + 1) : norm;
    const out: Sym[] = [];
    const seen = new Set<string>([norm, shortNorm]);
    for (const key of shortNorm !== norm ? [norm, shortNorm] : [norm]) {
      for (const sub of map.get(key) ?? []) {
        if (seen.has(sub.key)) continue;
        seen.add(sub.key);
        out.push(sub);
      }
    }
    return out;
  }

  /** Cycle-safe transitive subtypes of `typeName` (handles qualified base names and multi-level hierarchies). */
  subtypesOf(typeName: string): Sym[] {
    const map = this.ensureSubtypeMap();
    const norm = stripTypeDecorators(typeName).toLowerCase();
    const shortNorm = norm.includes('.') ? norm.slice(norm.lastIndexOf('.') + 1) : norm;
    const out: Sym[] = [];
    const seen = new Set<string>([norm, shortNorm]);
    const queue: string[] = [norm];
    if (shortNorm !== norm) queue.push(shortNorm);
    while (queue.length > 0 && out.length < 64) {
      const cur = queue.shift()!;
      for (const sub of map.get(cur) ?? []) {
        if (seen.has(sub.key)) continue;
        seen.add(sub.key);
        out.push(sub);
        queue.push(sub.key);
      }
    }
    return out;
  }

  /** Workspace-only fuzzy symbol search (excluding stubs). */
  search(query: string, limit = 150): Sym[] {
    const q = query.trim().toLowerCase();
    const scored: { sym: Sym; score: number }[] = [];
    for (const file of this.files.values()) {
      if (file.isStub) continue;
      for (const s of file.symbols) {
        if (s.kind === 'parameter') continue;
        if (!q) {
          scored.push({ sym: s, score: 1 });
          if (scored.length >= limit) break;
          continue;
        }
        const score = fuzzyScore(s.key, q);
        if (score > 0) scored.push({ sym: s, score });
      }
      if (!q && scored.length >= limit) break;
    }
    scored.sort((a, b) => b.score - a.score || a.sym.name.length - b.sym.name.length);
    return scored.slice(0, limit).map((x) => x.sym);
  }
}

export function fuzzyScore(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 1;
  if (haystackLower === needleLower) return 100;
  if (haystackLower.startsWith(needleLower)) return 80;
  if (haystackLower.includes(needleLower)) return 60;
  let ni = 0;
  for (let hi = 0; hi < haystackLower.length && ni < needleLower.length; hi++) {
    if (haystackLower.charCodeAt(hi) === needleLower.charCodeAt(ni)) ni++;
  }
  return ni === needleLower.length ? 30 : 0;
}
