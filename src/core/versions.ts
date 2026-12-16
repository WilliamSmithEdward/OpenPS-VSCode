/**
 * PowerShell 5.1 through 7.5 syntax version compatibility checks.
 * Flags constructs requiring a newer PowerShell version than the active target,
 * highlighting tight operator spans.
 */
import type { ParseError, ScriptDoc } from './ast';
import { walk } from './ast';
import type { ManifestInfo } from './manifest';
import { parseRequires } from './manifest';

export interface VersionProblem extends ParseError {
  code: 'ps-version';
  requiredVersion: string;
}

export interface PsVersion {
  major: number;
  minor: number;
}

export function parsePsVersion(text: string | undefined): PsVersion | undefined {
  if (typeof text !== 'string' || !text) return undefined;
  const m = /(\d+)(?:\.(\d+))?/.exec(text.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: m[2] ? Number(m[2]) : 0 };
}

export function versionLt(a: PsVersion, major: number, minor: number): boolean {
  return a.major < major || (a.major === major && a.minor < minor);
}

export function formatPsVersion(v: PsVersion): string {
  return `${v.major}.${v.minor}`;
}

export interface EffectiveTargetInfo {
  version: PsVersion;
  source: string;
}

export function effectiveTargetVersionInfo(
  doc: ScriptDoc,
  configured?: string,
  manifest?: ManifestInfo,
  detectedRuntime?: string,
): EffectiveTargetInfo | undefined {
  const fromSetting = parsePsVersion(configured);
  if (fromSetting) return { version: fromSetting, source: 'setting' };
  const req = parseRequires(doc.comments);
  const fromReq = parsePsVersion(req.version);
  if (fromReq) return { version: fromReq, source: '#Requires' };
  if (req.psEdition === 'Desktop') return { version: { major: 5, minor: 1 }, source: '#Requires -PSEdition Desktop' };
  const fromManifest = parsePsVersion(manifest?.powerShellVersion);
  const fromRuntime = parsePsVersion(detectedRuntime);
  if (req.psEdition === 'Core') {
    if (fromManifest && !versionLt(fromManifest, 6, 0)) return { version: fromManifest, source: `${manifest!.name}.psd1` };
    if (fromRuntime && !versionLt(fromRuntime, 6, 0)) return { version: fromRuntime, source: 'active runtime' };
    return { version: { major: 7, minor: 0 }, source: '#Requires -PSEdition Core' };
  }
  if (fromManifest) return { version: fromManifest, source: `${manifest!.name}.psd1` };
  if (fromRuntime) return { version: fromRuntime, source: 'active runtime' };
  return undefined;
}

export function effectiveTargetVersion(
  doc: ScriptDoc,
  configured?: string,
  manifest?: ManifestInfo,
  detectedRuntime?: string,
): PsVersion | undefined {
  return effectiveTargetVersionInfo(doc, configured, manifest, detectedRuntime)?.version;
}

export function versionErrors(doc: ScriptDoc, target: PsVersion | undefined): VersionProblem[] {
  if (!target || doc.errors.length > 0 || doc.tooDeep) return [];
  const out: VersionProblem[] = [];

  const need60 = versionLt(target, 6, 0);
  const need62 = versionLt(target, 6, 2);
  const need70 = versionLt(target, 7, 0);
  const need71 = versionLt(target, 7, 1);
  const need73 = versionLt(target, 7, 3);
  if (!need60 && !need62 && !need70 && !need71 && !need73) return out;

  const targetStr = formatPsVersion(target);

  // Leading pipe on a new line (`Get-Process\n| Sort-Object`) requires PowerShell 7.0+
  if (need70) {
    for (const tok of doc.tokens) {
      if (tok.kind === 'op' && tok.text === '|' && tok.lineBreakBefore) {
        out.push({
          start: tok.start,
          end: tok.end,
          code: 'ps-version',
          requiredVersion: '7.0',
          message: `Leading pipeline operator '|' on a new line requires PowerShell 7.0 or later (target is ${targetStr}).`,
        });
      }
    }
  }

  walk(doc.root, (node, parent) => {
    if (need60 && (node.kind === 'PipelineStmt' || node.kind === 'ExprStmt' || node.kind === 'AssignStmt') && node.backgroundOpSpan) {
      out.push({
        start: node.backgroundOpSpan.start,
        end: node.backgroundOpSpan.end,
        code: 'ps-version',
        requiredVersion: '6.0',
        message: `Background job operator '&' requires PowerShell 6.0 or later (target is ${targetStr}).`,
      });
    }

    if (need62 && node.kind === 'EnumDecl' && node.underlyingType) {
      out.push({
        start: node.underlyingType.start,
        end: node.underlyingType.end,
        code: 'ps-version',
        requiredVersion: '6.2',
        message: `Typed enum underlying type '${node.underlyingType.text}' requires PowerShell 6.2 or later (target is ${targetStr}).`,
      });
    }
    if (need70 && node.kind === 'TernaryExpr') {
      out.push({
        start: node.start,
        end: node.end,
        code: 'ps-version',
        requiredVersion: '7.0',
        message: `Ternary operator '? :' requires PowerShell 7.0 or later (target is ${targetStr}).`,
      });
      return;
    }

    if (need70 && node.kind === 'PipelineChainStmt') {
      out.push({
        start: node.opSpan.start,
        end: node.opSpan.end,
        code: 'ps-version',
        requiredVersion: '7.0',
        message: `Pipeline chain operator '${node.operator}' requires PowerShell 7.0 or later (target is ${targetStr}).`,
      });
      return;
    }

    if (need70 && node.kind === 'BinaryExpr' && (node.operator === '??' || node.operator === '??=')) {
      out.push({
        start: node.opSpan.start,
        end: node.opSpan.end,
        code: 'ps-version',
        requiredVersion: '7.0',
        message: `Null-coalescing operator '${node.operator}' requires PowerShell 7.0 or later (target is ${targetStr}).`,
      });
      return;
    }

    if (need70 && node.kind === 'AssignStmt' && node.operator === '??=') {
      out.push({
        start: node.opSpan.start,
        end: node.opSpan.end,
        code: 'ps-version',
        requiredVersion: '7.0',
        message: `Null-coalescing assignment '??=' requires PowerShell 7.0 or later (target is ${targetStr}).`,
      });
      return;
    }

    if (need70 && node.kind === 'CommandExpr') {
      const cmdLower = node.name.toLowerCase();
      if (cmdLower === 'foreach-object' || cmdLower === '%' || cmdLower === 'foreach') {
        for (const arg of node.args) {
          const pLower = arg.paramName?.toLowerCase();
          if ((pLower === 'parallel' || pLower === 'throttlelimit' || pLower === 'asjob') && arg.paramSpan) {
            out.push({
              start: arg.paramSpan.start,
              end: arg.paramSpan.end,
              code: 'ps-version',
              requiredVersion: '7.0',
              message: `ForEach-Object -${arg.paramName} requires PowerShell 7.0 or later (target is ${targetStr}).`,
            });
          }
        }
      }
      return;
    }

    if (need60 && node.kind === 'LiteralExpr' && node.litKind === 'string' && node.expandable) {
      const subSpans: Array<{ start: number; end: number }> = [];
      if (node.parts) {
        for (const p of node.parts) {
          if (p.kind === 'SubExpr') {
            subSpans.push({ start: p.start - node.start, end: p.end - node.start });
          }
        }
      }
      let subIdx = 0;
      const raw = node.raw;
      for (let i = 0; i < raw.length - 1; i++) {
        while (subIdx < subSpans.length && i >= subSpans[subIdx].end) subIdx++;
        if (subIdx < subSpans.length && i >= subSpans[subIdx].start) {
          i = subSpans[subIdx].end - 1;
          continue;
        }
        if (raw.charCodeAt(i) !== 96) continue;
        const next = raw.charCodeAt(i + 1);
        if (next === 101) {
          // ANSI escape `` `e ``
          out.push({
            start: node.start + i,
            end: node.start + i + 2,
            code: 'ps-version',
            requiredVersion: '6.0',
            message: `ANSI escape sequence '\`e' requires PowerShell 6.0 or later (target is ${targetStr}).`,
          });
          i++;
        } else if (next === 117 && raw.charCodeAt(i + 2) === 123) {
          // Bounded 1..6 hex-digit scan before `}` so malformed `` `u{ `` repeats stay strictly O(N)
          let p = i + 3;
          const maxEnd = Math.min(raw.length, i + 9);
          while (p < maxEnd) {
            const c = raw.charCodeAt(p);
            if ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)) p++;
            else break;
          }
          if (p > i + 3 && p < raw.length && raw.charCodeAt(p) === 125) {
            out.push({
              start: node.start + i,
              end: node.start + p + 1,
              code: 'ps-version',
              requiredVersion: '6.0',
              message: `Unicode escape sequence '${raw.slice(i, p + 1)}' requires PowerShell 6.0 or later (target is ${targetStr}).`,
            });
            i = p;
          }
        } else {
          i++; // skip escaped char (including `` `` ``)
        }
      }
    }

    if (need70 && node.kind === 'LiteralExpr' && node.litKind === 'number' && parent?.kind !== 'CommandArg') {
      if (/^0b/i.test(node.raw)) {
        out.push({
          start: node.start,
          end: node.end,
          code: 'ps-version',
          requiredVersion: '7.0',
          message: `Binary literal '${node.raw}' requires PowerShell 7.0 or later (target is ${targetStr}).`,
        });
      } else if (node.raw.includes('_')) {
        out.push({
          start: node.start,
          end: node.end,
          code: 'ps-version',
          requiredVersion: '7.0',
          message: `Numeric digit separator in '${node.raw}' requires PowerShell 7.0 or later (target is ${targetStr}).`,
        });
      } else {
        const noMult = node.raw.replace(/(?:kb|mb|gb|tb|pb)$/i, '');
        if (/(?:ul|us|uy|u|n|y|s)$/i.test(noMult)) {
          out.push({
            start: node.start,
            end: node.end,
            code: 'ps-version',
            requiredVersion: '7.0',
            message: `Numeric type suffix in '${node.raw}' requires PowerShell 7.0 or later (target is ${targetStr}).`,
          });
        }
      }
      return;
    }

    if (need71 && node.kind === 'MemberExpr' && node.isNullConditional) {
      out.push({
        start: node.opSpan.start,
        end: node.opSpan.end,
        code: 'ps-version',
        requiredVersion: '7.1',
        message: `Null-conditional member access '?.' requires PowerShell 7.1 or later (target is ${targetStr}).`,
      });
    }

    if (need73 && node.kind === 'MemberExpr' && node.typeArgs && node.typeArgs.length > 0) {
      out.push({
        start: node.typeArgs[0].start,
        end: node.typeArgs[node.typeArgs.length - 1].end,
        code: 'ps-version',
        requiredVersion: '7.3',
        message: `Generic method type arguments require PowerShell 7.3 or later (target is ${targetStr}).`,
      });
    }

    if (need71 && node.kind === 'IndexExpr' && node.isNullConditional) {
      out.push({
        start: node.opSpan.start,
        end: node.opSpan.end,
        code: 'ps-version',
        requiredVersion: '7.1',
        message: `Null-conditional indexing '?[' requires PowerShell 7.1 or later (target is ${targetStr}).`,
      });
      return;
    }

    if (need73 && node.kind === 'NamedBlock' && node.blockKind === 'clean') {
      out.push({
        start: node.start,
        end: Math.min(node.end, node.start + 5),
        code: 'ps-version',
        requiredVersion: '7.3',
        message: `The 'clean' named block requires PowerShell 7.3 or later (target is ${targetStr}).`,
      });
    }
  });

  return out;
}
