import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compileErrors } from './compile.js';
import { formatPowerShell } from './format.js';
import { globToRegExp } from './glob.js';
import { parseHelpComment } from './helpdoc.js';
import { lex } from './lexer.js';
import { parse } from './parser.js';
import { parseScriptAnalyzerJson } from './tools.js';
import { parsePsVersion, versionErrors } from './versions.js';

const RUNS = Math.max(100, Number(process.env.OPENPS_PROPERTY_RUNS ?? 200) || 200);

const psTokenArb = fc.constantFrom(
  'function', 'Get-Item', 'param(', '[string]', '[string[]]', '$x', '$_', '=', '1', '.5', '0x0D',
  "'str'", '"$x"', '"$x: y"', '@{', 'a', ';', '}', '@(', ')', '|', 'Where-Object', 'foreach', '{',
  '-eq', '$null', '&&', '||', '?', ':', '??', '??=', '?.', '?[', 'class', 'enum', 'configuration',
  'if', 'else', 'try', 'catch', 'switch', 'while', '\n', ' ', './a.ps1', '$a.$b', '[a-z]*', 'C#',
  "# comment\n", "<# .SYNOPSIS\n hi #>\n", "@'\nhere\n'@\n", '-Path', '-Force', '2>&1', '--% /c',
  '&', '-isplit', ',', '10MB', '42u', '[System.String, mscorlib]', '“smart”', '‘single’',
);

const psProgramArb = fc.array(psTokenArb, { minLength: 0, maxLength: 60 }).map((parts) => parts.join(' '));

describe('Property-based parser and formatter fuzzing', () => {
  it('never throws on arbitrary strings across lex, parse, compile, version, helpdoc, glob, and PSSA parsers', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (input) => {
        const lexed = lex(input);
        expect(lexed.tokens[lexed.tokens.length - 1].kind).toBe('eof');
        const doc = parse(input, 'file:///fuzz.ps1');
        compileErrors(doc);
        versionErrors(doc, parsePsVersion('5.1'));
        parseHelpComment(input);
        parseScriptAnalyzerJson(input);
        const re = globToRegExp(input);
        expect(re).toBeInstanceOf(RegExp);
      }),
      { numRuns: RUNS },
    );
  }, 120_000);

  it('never throws and always preserves exact token stream in formatPowerShell', () => {
    fc.assert(
      fc.property(psProgramArb, (src) => {
        const formatted = formatPowerShell(src);
        if (formatted !== undefined) {
          const orig = lex(src).tokens;
          const next = lex(formatted).tokens;
          expect(next.length).toBe(orig.length);
          for (let i = 0; i < orig.length; i++) {
            expect(next[i].kind).toBe(orig[i].kind);
            expect(next[i].text).toBe(orig[i].text);
          }
        }
      }),
      { numRuns: RUNS },
    );
  }, 120_000);

  it('escapes glob metacharacters inside brace alternations cleanly', () => {
    const re = globToRegExp('src/*.{ps1,a+,b(1),c*}');
    expect(re.test('src/test.ps1')).toBe(true);
    expect(re.test('src/test.a+')).toBe(true);
    expect(re.test('src/test.b(1)')).toBe(true);
  });
});
