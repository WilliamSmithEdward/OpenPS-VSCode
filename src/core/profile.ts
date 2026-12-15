/**
 * PowerShell script profile parser supporting OpenPS JSON profiles and
 * Speedscope JSON (`sampled` and `evented`) profiles, plus zero-dependency
 * PowerShell profiling bootstrap generator.
 */

import { escapePsSingle } from './runtime';

export interface ProfileCaller {
  name: string;
  file: string;
  line: number;
  calls: number;
}

export interface ProfileFunction {
  name: string;
  file: string;
  line: number;
  calls: number;
  selfUs: number;
  inclusiveUs: number;
  callers: ProfileCaller[];
}

export interface ProfileData {
  totalUs: number;
  functions: ProfileFunction[];
}

export function formatDurationUs(us: number): string {
  if (us < 1000) return `${Math.round(us)} us`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(1)} ms`;
  return `${(us / 1_000_000).toFixed(2)} s`;
}

export function parseProfileJson(text: string): ProfileData | undefined {
  let raw: unknown;
  try {
    // Strip UTF-8 BOM if emitted by Windows PowerShell 5.1 Set-Content -Encoding UTF8
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    raw = JSON.parse(clean);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;

  // Format 1: OpenPS JSON profile `{ functions: [...] }` (handles PS 5.1 single-object serialization defensively)
  const safeStr = (v: unknown, fallback = ''): string => {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    return fallback;
  };

  if (obj.functions !== undefined && obj.functions !== null && typeof obj.functions === 'object') {
    const rawFuncs = Array.isArray(obj.functions) ? obj.functions : [obj.functions];
    const functions: ProfileFunction[] = [];
    let totalUs = 0;
    for (const item of rawFuncs) {
      if (!item || typeof item !== 'object') continue;
      const f = item as Record<string, unknown>;
      const selfUs = Number(f.selfUs ?? (Number(f.selfMs ?? 0) * 1000)) || 0;
      const inclusiveUs = Number(f.inclusiveUs ?? (Number(f.inclusiveMs ?? 0) * 1000)) || selfUs;
      totalUs += selfUs;
      const rawCallers = Array.isArray(f.callers)
        ? f.callers
        : f.callers && typeof f.callers === 'object'
          ? [f.callers]
          : [];
      const callers: ProfileCaller[] = rawCallers
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          name: safeStr(c.name),
          file: safeStr(c.file),
          line: Number(c.line ?? 0) || 0,
          calls: Number(c.calls ?? 1) || 1,
        }));
      functions.push({
        name: safeStr(f.name, '(script)') || '(script)',
        file: safeStr(f.file),
        line: Number(f.line ?? 0) || 0,
        calls: Number(f.calls ?? 1) || 1,
        selfUs,
        inclusiveUs,
        callers,
      });
    }
    return { totalUs, functions };
  }

  // Format 2: Speedscope JSON (`shared.frames` + `profiles`, both `sampled` and `evented`)
  if (obj.shared && typeof obj.shared === 'object' && Array.isArray(obj.profiles)) {
    const rawFrames = (obj.shared as { frames?: unknown }).frames;
    const frames: Array<{ name?: string; file?: string; line?: number }> = Array.isArray(rawFrames)
      ? rawFrames.map((f) => {
          if (!f || typeof f !== 'object') return {};
          const rec = f as Record<string, unknown>;
          return {
            name: safeStr(rec.name) || undefined,
            file: safeStr(rec.file) || undefined,
            line: Number(rec.line ?? 0) || 0,
          };
        })
      : [];
    const firstRaw = obj.profiles[0];
    if (!firstRaw || typeof firstRaw !== 'object') return undefined;
    const first = firstRaw as Record<string, unknown>;
    const unit = safeStr(first.unit, 'microseconds');
    const factor = unit === 'nanoseconds' ? 0.001 : unit === 'milliseconds' ? 1000 : unit === 'seconds' ? 1_000_000 : 1;

    const byKey = new Map<string, ProfileFunction>();
    const callerMaps = new Map<string, Map<string, ProfileCaller>>();

    const frameKey = (idx: number): string => {
      const fr = frames[idx] ?? {};
      return `${fr.file ?? ''}:${fr.line ?? 0}:${fr.name ?? `#${idx}`}`;
    };

    const getFn = (idx: number): ProfileFunction => {
      const fr = frames[idx] ?? {};
      const key = frameKey(idx);
      let cur = byKey.get(key);
      if (!cur) {
        cur = {
          name: fr.name ?? `frame#${idx}`,
          file: fr.file ?? '',
          line: fr.line ?? 0,
          calls: 0,
          selfUs: 0,
          inclusiveUs: 0,
          callers: [],
        };
        byKey.set(key, cur);
      }
      return cur;
    };

    const recordCaller = (calleeIdx: number, callerIdx: number) => {
      const ck = frameKey(calleeIdx);
      const pk = frameKey(callerIdx);
      let cmap = callerMaps.get(ck);
      if (!cmap) {
        cmap = new Map();
        callerMaps.set(ck, cmap);
      }
      const existing = cmap.get(pk);
      if (existing) {
        existing.calls++;
      } else {
        const pfr = frames[callerIdx] ?? {};
        cmap.set(pk, {
          name: pfr.name ?? `frame#${callerIdx}`,
          file: pfr.file ?? '',
          line: pfr.line ?? 0,
          calls: 1,
        });
      }
    };

    let totalUs = 0;
    if (first.type === 'sampled' && Array.isArray(first.samples) && Array.isArray(first.weights)) {
      const samples = first.samples as unknown[];
      const weights = first.weights as unknown[];
      for (let i = 0; i < samples.length; i++) {
        const stack = samples[i];
        if (!Array.isArray(stack)) continue;
        const w = (Number(weights[i]) || 0) * factor;
        totalUs += w;
        const seen = new Set<string>();
        for (let d = 0; d < stack.length; d++) {
          const idx = Number(stack[d]);
          if (!Number.isFinite(idx)) continue;
          const fn = getFn(idx);
          const fk = frameKey(idx);
          if (!seen.has(fk)) {
            seen.add(fk);
            fn.inclusiveUs += w;
          }
          if (d === stack.length - 1) {
            fn.selfUs += w;
            fn.calls++;
            if (d > 0) {
              const prevIdx = Number(stack[d - 1]);
              if (Number.isFinite(prevIdx)) recordCaller(idx, prevIdx);
            }
          }
        }
      }
    } else if (first.type === 'evented' && Array.isArray(first.events)) {
      const events = first.events as unknown[];
      const stack: Array<{ frame: number; key: string; openAt: number; childUs: number }> = [];
      const activeKeyCount = new Map<string, number>();
      for (const rawEv of events) {
        if (!rawEv || typeof rawEv !== 'object') continue;
        const ev = rawEv as { type?: unknown; at?: unknown; frame?: unknown };
        if (typeof ev.frame !== 'number' || typeof ev.at !== 'number') continue;
        const atUs = ev.at * factor;
        if (ev.type === 'O') {
          if (stack.length > 0) {
            recordCaller(ev.frame, stack[stack.length - 1].frame);
          }
          const key = frameKey(ev.frame);
          stack.push({ frame: ev.frame, key, openAt: atUs, childUs: 0 });
          activeKeyCount.set(key, (activeKeyCount.get(key) ?? 0) + 1);
        } else if (ev.type === 'C' && stack.length > 0) {
          const top = stack.pop()!;
          const remaining = (activeKeyCount.get(top.key) ?? 1) - 1;
          if (remaining <= 0) activeKeyCount.delete(top.key);
          else activeKeyCount.set(top.key, remaining);
          const dur = Math.max(0, atUs - top.openAt);
          const self = Math.max(0, dur - top.childUs);
          const fn = getFn(top.frame);
          fn.calls++;
          fn.selfUs += self;
          // O(1) recursion guard: only add inclusive time on outermost frame closure
          if (remaining <= 0) fn.inclusiveUs += dur;
          totalUs += self;
          if (stack.length > 0) {
            stack[stack.length - 1].childUs += dur;
          }
        }
      }
    }

    for (const [k, fn] of byKey) {
      const cmap = callerMaps.get(k);
      if (cmap) fn.callers = [...cmap.values()];
    }

    return { totalUs, functions: [...byKey.values()] };
  }

  return undefined;
}

/**
 * Builds a zero-dependency inline PowerShell profiler command that times every line
 * and function call in `scriptPath` via PowerShell's built-in `Set-PSBreakpoint`
 * line hooks + `[System.Diagnostics.Stopwatch]` and writes an OpenPS JSON profile
 * to `outputPath`. Strictly run on explicit user action in trusted workspaces.
 */
export function buildProfileBootstrap(scriptPath: string, outputPath: string, lines: readonly number[]): string {
  const escScript = escapePsSingle(scriptPath);
  const escOut = escapePsSingle(outputPath);
  const lineList = lines.length > 0 ? lines.join(', ') : '1';
  return [
    `$ErrorActionPreference = 'Continue'`,
    `$ProgressPreference = 'SilentlyContinue'`,
    `$__openps_sw = [System.Diagnostics.Stopwatch]::StartNew()`,
    `$__openps_stats = @{}`,
    `$__openps_callers = @{}`,
    `$__openps_state = @{ lastKey = $null; lastStack = @(); lastUs = 0.0 }`,
    `$__openps_usPerTick = 1000000.0 / [System.Diagnostics.Stopwatch]::Frequency`,
    `function __OpenPsEnsure([string]$file, [int]$line, [string]$cmd) {`,
    `    $k = "$file\`:$line\`:$cmd"`,
    `    if (-not $__openps_stats.ContainsKey($k)) {`,
    `        if ($__openps_stats.Count -ge 4000) { return $null }`,
    `        $__openps_stats[$k] = [ordered]@{ name = $cmd; file = $file; line = $line; calls = 0; selfUs = 0.0; inclusiveUs = 0.0; callers = @() }`,
    `        $__openps_callers[$k] = @{}`,
    `    }`,
    `    return $k`,
    `}`,
    `function __OpenPsCharge([double]$nowUs) {`,
    `    $lk = $__openps_state.lastKey`,
    `    if ($null -eq $lk) { return }`,
    `    $delta = [Math]::Max(0.0, $nowUs - [double]$__openps_state.lastUs)`,
    `    $__openps_stats[$lk].selfUs += $delta`,
    `    $seen = @{}`,
    `    foreach ($sk in $__openps_state.lastStack) {`,
    `        if (-not $seen.ContainsKey($sk) -and $__openps_stats.ContainsKey($sk)) {`,
    `            $seen[$sk] = $true`,
    `            $__openps_stats[$sk].inclusiveUs += $delta`,
    `        }`,
    `    }`,
    `}`,
    `function __OpenPsRecord {`,
    `    $__openps_sw.Stop()`,
    `    try {`,
    `        $nowUs = $__openps_sw.ElapsedTicks * $__openps_usPerTick`,
    `        __OpenPsCharge $nowUs`,
    `        $raw = Get-PSCallStack`,
    `        $stackKeys = [System.Collections.Generic.List[string]]::new()`,
    `        $parentFrame = $null`,
    `        for ($i = 2; $i -lt $raw.Count; $i++) {`,
    `            $fr = $raw[$i]`,
    `            if (-not $fr.ScriptName) { continue }`,
    `            $cname = if ($fr.FunctionName) { [string]$fr.FunctionName } else { '(script)' }`,
    `            $ek = __OpenPsEnsure ([string]$fr.ScriptName) ([int]$fr.ScriptLineNumber) $cname`,
    `            if ($null -ne $ek) { $stackKeys.Add($ek) }`,
    `            if ($stackKeys.Count -eq 2) { $parentFrame = $fr }`,
    `        }`,
    `        if ($stackKeys.Count -eq 0) { $__openps_state.lastKey = $null; $__openps_state.lastStack = @(); $__openps_state.lastUs = $nowUs; return }`,
    `        $topKey = $stackKeys[0]`,
    `        $__openps_stats[$topKey].calls++`,
    `        if ($null -ne $parentFrame) {`,
    `            $pName = if ($parentFrame.FunctionName) { [string]$parentFrame.FunctionName } else { '(script)' }`,
    `            $pKey = "$($parentFrame.ScriptName):$($parentFrame.ScriptLineNumber):$pName"`,
    `            $cm = $__openps_callers[$topKey]`,
    `            if (-not $cm.ContainsKey($pKey) -and $cm.Count -lt 64) {`,
    `                $cm[$pKey] = @{ name = $pName; file = [string]$parentFrame.ScriptName; line = [int]$parentFrame.ScriptLineNumber; calls = 0 }`,
    `            }`,
    `            if ($cm.ContainsKey($pKey)) { $cm[$pKey].calls++ }`,
    `        }`,
    `        $__openps_state.lastKey = $topKey`,
    `        $__openps_state.lastStack = $stackKeys.ToArray()`,
    `        $__openps_state.lastUs = $nowUs`,
    `    } finally {`,
    `        $__openps_sw.Start()`,
    `    }`,
    `}`,
    `$__openps_bps = @(Set-PSBreakpoint -Script '${escScript}' -Line @(${lineList}) -Action { __OpenPsRecord })`,
    `try {`,
    `    & '${escScript}'`,
    `} finally {`,
    `    $__openps_sw.Stop()`,
    `    $nowUs = $__openps_sw.ElapsedTicks * $__openps_usPerTick`,
    `    __OpenPsCharge $nowUs`,
    `    $__openps_bps | Remove-PSBreakpoint -ErrorAction SilentlyContinue`,
    `    foreach ($k in @($__openps_stats.Keys)) {`,
    `        $__openps_stats[$k].callers = @($__openps_callers[$k].Values)`,
    `    }`,
    `    $__json = @{ functions = @($__openps_stats.Values) } | ConvertTo-Json -Depth 6 -Compress`,
    `    [System.IO.File]::WriteAllText('${escOut}', $__json, [System.Text.UTF8Encoding]::new($false))`,
    `}`,
  ].join('\n');
}
