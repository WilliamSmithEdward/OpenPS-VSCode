/**
 * Parsers for external PSScriptAnalyzer (`Invoke-ScriptAnalyzer`) JSON reports
 * and formatter rewrite diffs.
 */
import type { TextEdit } from './format';

export interface ExternalCorrection {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  text: string;
  description: string;
}

export interface ExternalDiagnostic {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: 'error' | 'warning' | 'information';
  code: string;
  message: string;
  source: string;
  corrections?: ExternalCorrection[];
}

function safeStr(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return fallback;
}

function safeFiniteNum(v: unknown, fallback: number): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function safePosInt(v: unknown, fallback: number): number {
  const n = Math.floor(safeFiniteNum(v, fallback));
  return n >= 1 ? n : fallback;
}

function mapPssaSeverity(raw: unknown): 'error' | 'warning' | 'information' {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 2) return 'error';
    if (raw === 1) return 'warning';
    return 'information';
  }
  const s = safeStr(raw).toLowerCase();
  if (s === 'error' || s === 'parseerror') return 'error';
  if (s === 'warning') return 'warning';
  return 'information';
}

/** Parses `Invoke-ScriptAnalyzer ... | ConvertTo-Json -Depth 4` output. */
export function parseScriptAnalyzerJson(jsonText: string, fallbackFile = ''): ExternalDiagnostic[] {
  const clean = jsonText.charCodeAt(0) === 0xfeff ? jsonText.slice(1) : jsonText;
  const trimmed = clean.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const out: ExternalDiagnostic[] = [];
  for (const item of records) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const message = safeStr(r.Message).trim();
    if (!message) continue;
    const ext = r.Extent && typeof r.Extent === 'object' ? (r.Extent as Record<string, unknown>) : undefined;
    const startLine = Math.max(0, safePosInt(ext?.StartLineNumber ?? r.Line, 1) - 1);
    const startCol = Math.max(0, safePosInt(ext?.StartColumnNumber ?? r.Column, 1) - 1);
    const endLine = Math.max(startLine, safePosInt(ext?.EndLineNumber, startLine + 1) - 1);
    const rawEndCol = Math.max(0, safePosInt(ext?.EndColumnNumber, startCol + 1) - 1);
    const endCol = endLine === startLine ? Math.max(startCol, rawEndCol) : rawEndCol;

    const rawCorrections = Array.isArray(r.SuggestedCorrections)
      ? r.SuggestedCorrections
      : r.SuggestedCorrections && typeof r.SuggestedCorrections === 'object'
        ? [r.SuggestedCorrections]
        : [];
    const ruleName = safeStr(r.RuleName, 'PSScriptAnalyzer') || 'PSScriptAnalyzer';
    const corrections: ExternalCorrection[] = [];
    for (const c of rawCorrections) {
      if (!c || typeof c !== 'object') continue;
      const cr = c as Record<string, unknown>;
      const cStartLine = Math.max(0, safePosInt(cr.StartLineNumber, startLine + 1) - 1);
      const cStartCol = Math.max(0, safePosInt(cr.StartColumnNumber, startCol + 1) - 1);
      const cEndLine = Math.max(cStartLine, safePosInt(cr.EndLineNumber, endLine + 1) - 1);
      const cRawEndCol = Math.max(0, safePosInt(cr.EndColumnNumber, endCol + 1) - 1);
      const cEndCol = cEndLine === cStartLine ? Math.max(cStartCol, cRawEndCol) : cRawEndCol;
      corrections.push({
        startLine: cStartLine,
        startColumn: cStartCol,
        endLine: cEndLine,
        endColumn: cEndCol,
        text: safeStr(cr.Text),
        description: safeStr(cr.Description, `Fix ${ruleName}`).trim() || `Fix ${ruleName}`,
      });
    }

    const scriptPath = typeof r.ScriptPath === 'string' && r.ScriptPath.trim() ? r.ScriptPath.trim() : '';
    const scriptName = typeof r.ScriptName === 'string' && r.ScriptName.trim() ? r.ScriptName.trim() : '';
    out.push({
      file: scriptPath || scriptName || fallbackFile,
      line: startLine,
      column: startCol,
      endLine,
      endColumn: endCol,
      severity: mapPssaSeverity(r.Severity),
      code: ruleName,
      message,
      source: 'PSScriptAnalyzer',
      corrections: corrections.length > 0 ? corrections : undefined,
    });
  }
  return out;
}

/** Minimal prefix/suffix diff edit for external stdin formatters. */
export function rewriteEdits(original: string, formatted: string): TextEdit[] {
  if (original === formatted) return [];
  let prefix = 0;
  const minLen = Math.min(original.length, formatted.length);
  while (prefix < minLen && original.charCodeAt(prefix) === formatted.charCodeAt(prefix)) {
    prefix++;
  }
  let origEnd = original.length;
  let fmtEnd = formatted.length;
  while (origEnd > prefix && fmtEnd > prefix && original.charCodeAt(origEnd - 1) === formatted.charCodeAt(fmtEnd - 1)) {
    origEnd--;
    fmtEnd--;
  }
  return [{ start: prefix, end: origEnd, newText: formatted.slice(prefix, fmtEnd) }];
}
