/**
 * Pure PowerShell multi-version runtime discovery helpers, edition classification,
 * and version string parsing (PowerShell 7+, Preview, and Windows PowerShell 5.1).
 */

import type { ManifestInfo, RequiresInfo } from './manifest';
import { formatPsVersion, parsePsVersion, versionLt, type PsVersion } from './versions';

export type PsEdition = 'Core' | 'Desktop';

export interface PsRuntimeInfo {
  id: string;
  label: string;
  executable: string;
  edition: PsEdition;
  version?: string;
  arch?: 'x64' | 'x86' | 'arm64';
  isPreview?: boolean;
  source?: string;
}

/** Escapes ASCII and Unicode smart single quotes so PowerShell single-quoted literals cannot break out. */
export function escapePsSingle(s: string): string {
  return s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&');
}

export interface RunCommandOptions {
  scriptPath: string;
  args?: string;
  cwd?: string;
  clear?: boolean;
  dotSource?: boolean;
}

/** Formats a safe PowerShell console invocation for running or dot-sourcing a script. */
export function formatRunCommand(opts: RunCommandOptions): string {
  const op = opts.dotSource ? '.' : '&';
  const escScript = escapePsSingle(opts.scriptPath);
  const trimmedArgs = opts.args?.trim() ?? '';
  const call = trimmedArgs ? `${op} '${escScript}' ${trimmedArgs}` : `${op} '${escScript}'`;
  const body = opts.cwd
    ? `Push-Location -LiteralPath '${escapePsSingle(opts.cwd)}'; try { ${call} } finally { Pop-Location }`
    : call;
  return opts.clear ? `Clear-Host; ${body}` : body;
}

/** Splits a PowerShell-style argument string into an argv array for ProcessExecution task mode. */
export function splitPsArgs(raw: string): string[] {
  const out: string[] = [];
  const len = raw.length;
  let i = 0;
  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len) break;
    let tok = '';
    let sawQuote = false;
    while (i < len && !/\s/.test(raw[i])) {
      const ch = raw[i];
      if (ch === "'") {
        sawQuote = true;
        i++;
        while (i < len) {
          if (raw[i] === "'" && raw[i + 1] === "'") {
            tok += "'";
            i += 2;
          } else if (raw[i] === "'") {
            i++;
            break;
          } else {
            tok += raw[i++];
          }
        }
      } else if (ch === '"') {
        sawQuote = true;
        i++;
        while (i < len) {
          if (raw[i] === '`' && i + 1 < len) {
            tok += raw[i + 1];
            i += 2;
          } else if (raw[i] === '"' && raw[i + 1] === '"') {
            tok += '"';
            i += 2;
          } else if (raw[i] === '"') {
            i++;
            break;
          } else {
            tok += raw[i++];
          }
        }
      } else {
        tok += raw[i++];
      }
    }
    if (tok.length > 0 || sawQuote) out.push(tok);
  }
  return out;
}

/** Finds the next 0-based non-blank, non-comment line after `afterLine` for F8 stepping. */
export function nextExecutableLine(lines: readonly string[], afterLine: number): number | undefined {
  let inBlockComment = false;
  for (let i = Math.max(0, afterLine + 1); i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (inBlockComment) {
      const closeIdx = trimmed.indexOf('#>');
      if (closeIdx >= 0) {
        inBlockComment = false;
        const rest = trimmed.slice(closeIdx + 2).trim();
        if (rest && !rest.startsWith('#')) return i;
      }
      continue;
    }
    if (!trimmed) continue;
    if (trimmed.startsWith('<#')) {
      const closeIdx = trimmed.indexOf('#>', 2);
      if (closeIdx < 0) {
        inBlockComment = true;
        continue;
      }
      const rest = trimmed.slice(closeIdx + 2).trim();
      if (rest && !rest.startsWith('#')) return i;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    return i;
  }
  return undefined;
}

export type TextFileEncoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be';

/** Detects BOM-marked UTF-8 / UTF-16 LE / UTF-16 BE encodings so formatters can preserve original bytes on disk. */
export function detectTextEncoding(buf: Uint8Array): TextFileEncoding {
  if (buf.byteLength >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
    if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  }
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return 'utf8-bom';
  }
  return 'utf8';
}

/** Encodes `text` back to `encoding`, restoring the original BOM/endianness without duplicating an inline BOM. */
export function encodeTextBuffer(text: string, encoding: TextFileEncoding): Buffer {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (encoding === 'utf8-bom') {
    return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(clean, 'utf8')]);
  }
  if (encoding === 'utf16le') {
    return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(clean, 'utf16le')]);
  }
  if (encoding === 'utf16be') {
    const le = Buffer.from(clean, 'utf16le');
    const be = Buffer.allocUnsafe(le.length);
    for (let i = 0; i < le.length; i += 2) {
      be[i] = le[i + 1];
      be[i + 1] = le[i];
    }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
  }
  return Buffer.from(clean, 'utf8');
}

/**
 * Decodes a UTF-8, UTF-8 BOM, UTF-16 LE BOM, or UTF-16 BE BOM file buffer into a JS string.
 * Windows PowerShell 5.1 `New-ModuleManifest` and `Out-File` commonly write UTF-16 LE `.psd1`/`.ps1` files.
 */
export function decodeTextBuffer(buf: Uint8Array): string {
  if (buf.byteLength >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      return Buffer.from(buf.buffer, buf.byteOffset + 2, buf.byteLength - 2).toString('utf16le');
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      const len = (buf.byteLength - 2) & ~1;
      const swapped = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i += 2) {
        swapped[i] = buf[2 + i + 1];
        swapped[i + 1] = buf[2 + i];
      }
      return swapped.toString('utf16le');
    }
  }
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return Buffer.from(buf.buffer, buf.byteOffset + 3, buf.byteLength - 3).toString('utf8');
  }
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('utf8');
}

/** Linear single-pass XML tag stripper that never emits residual `<` or `>` characters. */
function stripXmlTags(s: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 60) {
      inTag = true;
    } else if (ch === 62) {
      inTag = false;
    } else if (!inTag) {
      out += s[i];
    }
  }
  return out;
}

/** Converts Windows PowerShell 5.1 `#< CLIXML` serialized stderr payloads into readable plain text. */
export function stripClixml(text: string): string {
  if (!text || !text.includes('#< CLIXML')) return text;
  const cleaned = text.replace(/^#< CLIXML\r?\n?/gm, '');
  const lower = cleaned.toLowerCase();
  const parts: string[] = [];
  let pos = 0;
  while (pos < cleaned.length) {
    const start = lower.indexOf('<s', pos);
    if (start < 0) break;
    const after = lower.charCodeAt(start + 2);
    if (after !== 62 && after !== 32 && after !== 9 && after !== 10 && after !== 13) {
      pos = start + 2;
      continue;
    }
    const openEnd = cleaned.indexOf('>', start + 2);
    if (openEnd < 0) break;
    const closeIdx = lower.indexOf('</s>', openEnd + 1);
    if (closeIdx < 0) break; // No closing </s> left; exit linearly
    const decoded = cleaned
      .slice(openEnd + 1, closeIdx)
      .replace(/_x000D__x000A_/gi, '\n')
      .replace(/_x000A_/gi, '\n')
      .replace(/_x000D_/gi, '\r')
      .replace(/_x0009_/gi, '\t')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
    if (decoded) parts.push(decoded);
    pos = closeIdx + 4;
  }
  return parts.length > 0 ? parts.join('').trim() : stripXmlTags(cleaned).trim();
}

/** Parses output from `pwsh --version` (e.g. `PowerShell 7.4.6` or `PowerShell 7.5.0-preview.3`). */
export function parsePwshVersionOutput(stdout: string): { version: string; isPreview: boolean } | undefined {
  const m = /PowerShell\s+(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)/i.exec(stdout);
  if (!m) return undefined;
  return { version: m[1], isPreview: /preview|rc|alpha|beta/i.test(m[1]) };
}

/** Builds a clear, unambiguous display label distinguishing edition, preview, and architecture. */
export function formatRuntimeLabel(info: Pick<PsRuntimeInfo, 'edition' | 'version' | 'arch' | 'isPreview'>): string {
  if (info.edition === 'Desktop') {
    const ver = info.version ?? '5.1';
    return info.arch === 'x86'
      ? `Windows PowerShell ${ver} (Desktop, x86)`
      : `Windows PowerShell ${ver} (Desktop)`;
  }
  const tags: string[] = [];
  if (info.isPreview) tags.push('Preview');
  else tags.push('Core');
  if (info.arch === 'x86') tags.push('x86');
  else if (info.arch === 'arm64') tags.push('ARM64');
  const tagText = tags.join(', ');
  return info.version ? `PowerShell ${info.version} (${tagText})` : `PowerShell 7 (${tagText})`;
}

/** Detects a concise install-source tag from an executable path (e.g. `MSIX / Store`, `WinGet`, `Scoop`, `.NET Tool`). */
function detectInstallSource(normLower: string): string | undefined {
  if (normLower.includes('/windowsapps/')) return 'MSIX / Store';
  if (normLower.includes('/winget/')) return 'WinGet';
  if (normLower.includes('/scoop/')) return 'Scoop';
  if (normLower.includes('/chocolatey/')) return 'Chocolatey';
  if (normLower.includes('/.dotnet/tools/')) return '.NET Tool';
  if (normLower.includes('/homebrew/')) return 'Homebrew';
  if (normLower.includes('/snap/')) return 'Snap';
  if (normLower.includes('/windowspowershell/')) return 'Windows Built-in';
  return undefined;
}

/** Classifies a PowerShell executable path into edition, architecture, source, and default display label. */
export function classifyRuntimePath(exePath: string): Omit<PsRuntimeInfo, 'id'> {
  const norm = exePath.replace(/\\/g, '/').toLowerCase();
  const isWindowsPs = /(?:^|\/)powershell(?:\.exe)?$/.test(norm);
  const isPreview = norm.includes('7-preview')
    || norm.includes('pwsh-preview')
    || norm.includes('pwsh-beta')
    || norm.includes('-preview/')
    || norm.includes('powershellpreview');
  const isX86 = norm.includes('syswow64') || norm.includes('program files (x86)') || /(?:^|\/)x86(?:\/|$)/.test(norm);
  const isArm64 = /(?:^|\/)arm64(?:\/|$)/.test(norm) || norm.includes('/opt/homebrew/');
  const arch: PsRuntimeInfo['arch'] = isX86 ? 'x86' : isArm64 ? 'arm64' : undefined;
  const source = detectInstallSource(norm);

  if (isWindowsPs) {
    const base: Omit<PsRuntimeInfo, 'id'> = {
      label: '',
      executable: exePath,
      edition: 'Desktop',
      version: '5.1',
      arch,
      isPreview: false,
      source,
    };
    base.label = formatRuntimeLabel(base);
    return base;
  }
  const base: Omit<PsRuntimeInfo, 'id'> = {
    label: '',
    executable: exePath,
    edition: 'Core',
    arch,
    isPreview,
    source,
  };
  base.label = formatRuntimeLabel(base);
  return base;
}

/** Expands `%VAR%` Windows environment placeholders using case-insensitive lookup against `env`. */
function expandWinEnv(raw: string, env: Record<string, string | undefined>): string {
  if (!raw.includes('%')) return raw;
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) lowerMap.set(k.toLowerCase(), v);
  }
  return raw.replace(/%([^%]+)%/g, (full, name: string) => lowerMap.get(name.toLowerCase()) ?? full);
}

/**
 * Parses `reg.exe query` output from `PowerShellCore\InstalledVersions` (`InstallLocation`)
 * and `App Paths\pwsh*.exe` (`(Default)`), returning candidate `pwsh.exe` paths.
 */
export function parseWindowsRegistryRuntimePaths(
  stdout: string,
  env: Record<string, string | undefined> = {},
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const k = p.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(p);
    }
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = /^\s*(InstallLocation|\(Default\))\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(rawLine);
    if (!m) continue;
    const keyName = m[1].toLowerCase();
    let val = m[2].trim().replace(/^"+|"+$/g, '');
    if (!val) continue;
    val = expandWinEnv(val, env);
    if (!val || val.includes('%') || /^(\\\\|\/\/)/.test(val)) continue;
    if (keyName === 'installlocation') {
      const dir = val.replace(/[\\/]+$/, '');
      if (dir) {
        add(`${dir}\\pwsh.exe`);
        if (dir.toLowerCase().includes('preview')) add(`${dir}\\pwsh-preview.exe`);
      }
    } else if (/\.exe$/i.test(val)) {
      add(val);
    }
  }
  return out;
}

/** Returns parent directories whose immediate subdirectories may hold side-by-side PowerShell 7+ installs. */
export function sideBySideSearchDirs(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): string[] {
  const out: string[] = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    const pf64 = env.ProgramW6432;
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA ?? (env.USERPROFILE ? `${env.USERPROFILE}\\AppData\\Local` : undefined);
    if (pf64 && pf64.toLowerCase() !== pf.toLowerCase()) {
      out.push(`${pf64}\\PowerShell`);
    }
    out.push(`${pf}\\PowerShell`);
    out.push(`${pf86}\\PowerShell`);
    if (localApp) {
      out.push(`${localApp}\\Microsoft\\powershell`);
      out.push(`${localApp}\\Programs\\PowerShell`);
    }
  } else if (platform === 'darwin') {
    out.push('/usr/local/microsoft/powershell');
    out.push('/opt/microsoft/powershell');
  } else {
    out.push('/opt/microsoft/powershell');
    out.push('/usr/local/microsoft/powershell');
  }
  return out;
}

/** Returns well-known candidate installation paths for the current OS platform. */
export function wellKnownRuntimePaths(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
): string[] {
  const out: string[] = [];
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? 'C:\\Program Files';
    const pf64 = env.ProgramW6432;
    const pf86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const sysRoot = env.SystemRoot ?? 'C:\\Windows';
    const userProfile = env.USERPROFILE;
    const localApp = env.LOCALAPPDATA ?? (userProfile ? `${userProfile}\\AppData\\Local` : undefined);
    const progData = env.ProgramData ?? 'C:\\ProgramData';

    if (pf64 && pf64.toLowerCase() !== pf.toLowerCase()) {
      out.push(`${pf64}\\PowerShell\\7\\pwsh.exe`);
      out.push(`${pf64}\\PowerShell\\7-lts\\pwsh.exe`);
      out.push(`${pf64}\\PowerShell\\7-preview\\pwsh.exe`);
    }
    out.push(`${pf}\\PowerShell\\7\\pwsh.exe`);
    out.push(`${pf}\\PowerShell\\7-lts\\pwsh.exe`);
    out.push(`${pf}\\PowerShell\\7-preview\\pwsh.exe`);
    if (localApp) {
      out.push(`${localApp}\\Programs\\PowerShell\\7\\pwsh.exe`);
      out.push(`${localApp}\\Programs\\PowerShell\\pwsh.exe`);
      out.push(`${localApp}\\Microsoft\\powershell\\pwsh.exe`);
      out.push(`${localApp}\\Microsoft\\WinGet\\Links\\pwsh.exe`);
      out.push(`${localApp}\\Microsoft\\WinGet\\Links\\pwsh-preview.exe`);
      out.push(`${localApp}\\Microsoft\\WindowsApps\\pwsh.exe`);
      out.push(`${localApp}\\Microsoft\\WindowsApps\\pwsh-preview.exe`);
    }
    if (userProfile) {
      out.push(`${userProfile}\\.dotnet\\tools\\pwsh.exe`);
      out.push(`${userProfile}\\scoop\\shims\\pwsh.exe`);
      out.push(`${userProfile}\\scoop\\shims\\pwsh-beta.exe`);
      out.push(`${userProfile}\\scoop\\apps\\pwsh\\current\\pwsh.exe`);
      out.push(`${userProfile}\\scoop\\apps\\pwsh-beta\\current\\pwsh.exe`);
    }
    out.push(`${progData}\\scoop\\shims\\pwsh.exe`);
    out.push(`${progData}\\scoop\\apps\\pwsh\\current\\pwsh.exe`);
    out.push(`${progData}\\chocolatey\\bin\\pwsh.exe`);
    out.push(`${pf86}\\PowerShell\\7\\pwsh.exe`);
    out.push(`${pf86}\\PowerShell\\7-preview\\pwsh.exe`);
    out.push(`${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`);
    out.push(`${sysRoot}\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe`);
  } else if (platform === 'darwin') {
    out.push('/opt/homebrew/bin/pwsh');
    out.push('/usr/local/bin/pwsh');
    out.push('/opt/homebrew/bin/pwsh-lts');
    out.push('/opt/homebrew/bin/pwsh-preview');
    out.push('/usr/local/bin/pwsh-preview');
    out.push('/usr/local/microsoft/powershell/7/pwsh');
    out.push('/usr/local/microsoft/powershell/7-preview/pwsh');
    if (env.HOME) {
      out.push(`${env.HOME}/.dotnet/tools/pwsh`);
      out.push(`${env.HOME}/.powershell/pwsh`);
    }
  } else {
    out.push('/usr/bin/pwsh');
    out.push('/usr/local/bin/pwsh');
    out.push('/snap/bin/pwsh');
    out.push('/usr/bin/pwsh-preview');
    out.push('/usr/local/bin/pwsh-preview');
    out.push('/snap/bin/pwsh-preview');
    out.push('/opt/microsoft/powershell/7/pwsh');
    out.push('/opt/microsoft/powershell/7-preview/pwsh');
    if (env.HOME) {
      out.push(`${env.HOME}/.dotnet/tools/pwsh`);
      out.push(`${env.HOME}/.local/bin/pwsh`);
      out.push(`${env.HOME}/.powershell/pwsh`);
    }
  }
  return out;
}

export interface RuntimeCompatibilityResult {
  compatible: boolean;
  reason?: string;
  requiredEdition?: PsEdition;
  minVersion?: PsVersion;
}

/**
 * Checks whether an installed PowerShell runtime satisfies a script's `#Requires` directives
 * and/or enclosing module manifest (`PowerShellVersion`, `CompatiblePSEditions`).
 */
export function checkRuntimeCompatibility(
  runtime: PsRuntimeInfo,
  req: RequiresInfo,
  manifest?: ManifestInfo,
): RuntimeCompatibilityResult {
  const rtVer = parsePsVersion(runtime.version);

  // 1. #Requires -PSEdition Core|Desktop
  if (req.psEdition && runtime.edition !== req.psEdition) {
    return {
      compatible: false,
      requiredEdition: req.psEdition,
      reason: `Script requires PSEdition '${req.psEdition}', but active runtime is ${runtime.label}.`,
    };
  }

  // 2. #Requires -Version X.Y
  const reqVer = parsePsVersion(req.version);
  if (reqVer && rtVer && versionLt(rtVer, reqVer.major, reqVer.minor)) {
    return {
      compatible: false,
      minVersion: reqVer,
      requiredEdition: reqVer.major >= 6 ? 'Core' : undefined,
      reason: `Script requires PowerShell ${formatPsVersion(reqVer)}+, but active runtime is ${runtime.label}.`,
    };
  }

  // 3. Manifest CompatiblePSEditions (when script itself has no overriding #Requires -PSEdition)
  if (!req.psEdition && manifest?.compatiblePSEditions && manifest.compatiblePSEditions.length > 0) {
    const allowed = manifest.compatiblePSEditions.map((e) => e.toLowerCase());
    if (!allowed.includes(runtime.edition.toLowerCase())) {
      const targetEd: PsEdition | undefined = allowed.includes('core') ? 'Core' : allowed.includes('desktop') ? 'Desktop' : undefined;
      return {
        compatible: false,
        requiredEdition: targetEd,
        reason: `Module '${manifest.name}' declares CompatiblePSEditions = @('${manifest.compatiblePSEditions.join("', '")}'), but active runtime is ${runtime.label}.`,
      };
    }
  }

  // 4. Manifest PowerShellVersion
  const manVer = parsePsVersion(manifest?.powerShellVersion);
  if (!reqVer && manVer && rtVer && versionLt(rtVer, manVer.major, manVer.minor)) {
    return {
      compatible: false,
      minVersion: manVer,
      requiredEdition: manVer.major >= 6 ? 'Core' : undefined,
      reason: `Module '${manifest!.name}' requires PowerShell ${formatPsVersion(manVer)}+, but active runtime is ${runtime.label}.`,
    };
  }

  return { compatible: true };
}

/** Finds the highest-priority installed runtime matching a script's `#Requires` and manifest constraints. */
export function findBestMatchingRuntime(
  runtimes: readonly PsRuntimeInfo[],
  req: RequiresInfo,
  manifest?: ManifestInfo,
): PsRuntimeInfo | undefined {
  const sorted = sortRuntimes(runtimes, req.psEdition ?? 'auto');
  return sorted.find((r) => checkRuntimeCompatibility(r, req, manifest).compatible);
}

/** Orders discovered runtimes according to preferred edition (`auto` prefers PowerShell 7+ stable first). */
export function sortRuntimes(
  runtimes: readonly PsRuntimeInfo[],
  preferredEdition: 'auto' | 'Core' | 'Desktop' = 'auto',
): PsRuntimeInfo[] {
  const score = (r: PsRuntimeInfo): number => {
    let s = 0;
    if (preferredEdition === 'Desktop') {
      s += r.edition === 'Desktop' ? 100 : 0;
    } else {
      s += r.edition === 'Core' ? 100 : 0;
    }
    if (!r.isPreview) s += 20;
    if (r.arch !== 'x86') s += 10;
    if (r.version) {
      const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(r.version);
      if (m) s += Number(m[1]) * 2 + Number(m[2]) * 0.1 + (m[3] ? Number(m[3]) * 0.001 : 0);
    }
    if (/windowsapps[\\/]/i.test(r.executable)) s -= 0.0001;
    return s;
  };
  return [...runtimes].sort((a, b) => score(b) - score(a));
}
