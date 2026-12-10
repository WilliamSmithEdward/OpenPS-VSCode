/**
 * PowerShell compile-time structural rules (runs only on parse-clean ASTs).
 * Flags only rules PowerShell itself always rejects at parse/compile time.
 */
import type { ParseError, ScriptBlockNode, ScriptDoc } from './ast';
import { walk } from './ast';

export interface CompileProblem extends ParseError {
  code: string;
}

export function compileErrors(doc: ScriptDoc): CompileProblem[] {
  if (doc.errors.length > 0 || doc.tooDeep) return [];
  const out: CompileProblem[] = [];

  const checkBlock = (block: ScriptBlockNode) => {
    // 1. `using` statements must only appear at the top of the root script before any other statements
    if (block !== doc.root) {
      for (const u of block.usings) {
        out.push({
          start: u.start,
          end: u.end,
          code: 'compile',
          message: "A 'using' statement can only appear at the top of a script.",
        });
      }
    }
    for (const stmt of block.statements) {
      if (stmt.kind === 'UsingStmt') {
        out.push({
          start: stmt.start,
          end: stmt.end,
          code: 'compile',
          message: block === doc.root
            ? "A 'using' statement must appear before any other statements in a script."
            : "A 'using' statement can only appear at the top of a script.",
        });
      }
    }

    // 2. Duplicate parameter names & trailing commas in param(...)
    if (block.paramBlock) {
      if (block.paramBlock.trailingCommaSpan) {
        out.push({
          start: block.paramBlock.trailingCommaSpan.start,
          end: block.paramBlock.trailingCommaSpan.end,
          code: 'compile',
          message: 'Trailing comma is not allowed in a param() block.',
        });
      }
      const seen = new Set<string>();
      for (const p of block.paramBlock.params) {
        const k = p.name.toLowerCase();
        if (seen.has(k)) {
          out.push({
            start: p.nameSpan.start,
            end: p.nameSpan.end,
            code: 'compile',
            message: `Duplicate parameter '$${p.name}'.`,
          });
        } else {
          seen.add(k);
        }
      }
    }

    // 3. Duplicate named blocks & mixing named blocks with bare statements
    const seenNamed = new Set<string>();
    for (const nb of block.namedBlocks) {
      if (seenNamed.has(nb.blockKind)) {
        out.push({
          start: nb.start,
          end: Math.min(nb.end, nb.start + nb.blockKind.length),
          code: 'compile',
          message: `Duplicate '${nb.blockKind}' block.`,
        });
      } else {
        seenNamed.add(nb.blockKind);
      }
      for (const stmt of nb.statements) {
        if (stmt.kind === 'UsingStmt') {
          out.push({
            start: stmt.start,
            end: stmt.end,
            code: 'compile',
            message: "A 'using' statement can only appear at the top of a script.",
          });
        }
      }
    }
    if (block.namedBlocks.length > 0 && block.statements.length > 0) {
      const firstBare = block.statements[0];
      out.push({
        start: firstBare.start,
        end: Math.min(firstBare.end, firstBare.start + 40),
        code: 'compile',
        message: 'Statements cannot be mixed with begin/process/end/clean/dynamicparam blocks in the same script block.',
      });
    }
  };

  walk(doc.root, (node) => {
    if (node.kind === 'ScriptBlock') {
      checkBlock(node);
      return;
    }

    if (node.kind === 'FunctionDecl' && node.headerParams.length > 0) {
      if (node.body.paramBlock) {
        const kwSpan = node.body.paramBlock.paramKeywordSpan ?? {
          start: node.body.paramBlock.start,
          end: Math.min(node.body.paramBlock.end, node.body.paramBlock.start + 5),
        };
        out.push({
          start: kwSpan.start,
          end: kwSpan.end,
          code: 'compile',
          message: `Function '${node.name}' cannot declare both header parameters and a param() block.`,
        });
      }
      const seen = new Set<string>();
      for (const p of node.headerParams) {
        const k = p.name.toLowerCase();
        if (seen.has(k)) {
          out.push({
            start: p.nameSpan.start,
            end: p.nameSpan.end,
            code: 'compile',
            message: `Duplicate parameter '$${p.name}'.`,
          });
        } else {
          seen.add(k);
        }
      }
      return;
    }

    if (node.kind === 'ClassDecl') {
      const props = new Set<string>();
      for (const prop of node.properties) {
        const k = prop.name.toLowerCase();
        if (props.has(k)) {
          out.push({
            start: prop.nameSpan.start,
            end: prop.nameSpan.end,
            code: 'compile',
            message: `Duplicate property '$${prop.name}' in class '${node.name}'.`,
          });
        } else {
          props.add(k);
        }
      }

      for (const m of node.methods) {
        const seenParams = new Set<string>();
        for (const p of m.params) {
          const k = p.name.toLowerCase();
          if (seenParams.has(k)) {
            out.push({
              start: p.nameSpan.start,
              end: p.nameSpan.end,
              code: 'compile',
              message: `Duplicate parameter '$${p.name}'.`,
            });
          } else {
            seenParams.add(k);
          }
        }
        if (m.isConstructor) {
          walk(m.body, (inner) => {
            if (inner.kind === 'FunctionDecl' || inner.kind === 'ScriptBlockExpr' || inner.kind === 'ClassDecl') return false;
            if (inner.kind === 'ReturnStmt' && inner.value) {
              out.push({
                start: inner.start,
                end: inner.end,
                code: 'compile',
                message: 'Constructors cannot return a value.',
              });
            }
            return;
          });
        }
      }
      return;
    }

    if (node.kind === 'EnumDecl') {
      const seen = new Set<string>();
      for (const mem of node.members) {
        const k = mem.name.toLowerCase();
        if (seen.has(k)) {
          out.push({
            start: mem.nameSpan.start,
            end: mem.nameSpan.end,
            code: 'compile',
            message: `Duplicate enum member '${mem.name}' in enum '${node.name}'.`,
          });
        } else {
          seen.add(k);
        }
      }
      return;
    }

    if (node.kind === 'TryStmt') {
      if (node.catches.length === 0 && !node.finallyBody) {
        out.push({
          start: node.start,
          end: Math.min(node.end, node.start + 3),
          code: 'compile',
          message: "A 'try' statement must have at least one 'catch' or 'finally' block.",
        });
      }
      let sawCatchAll = false;
      for (const c of node.catches) {
        if (sawCatchAll) {
          out.push({
            start: c.start,
            end: Math.min(c.end, c.start + 5),
            code: 'compile',
            message: 'Catch block is unreachable because a catch-all block already precedes it.',
          });
        }
        if (c.types.length === 0) sawCatchAll = true;
      }
      return;
    }

    if ((node.kind === 'MemberExpr' || node.kind === 'IndexExpr') && node.isNullConditional) {
      if (node.object.kind === 'VarExpr' && !node.object.raw.startsWith('${')) {
        const op = node.kind === 'MemberExpr' ? '?.' : '?[';
        const braced = `\${${node.object.raw.slice(1)}}`;
        out.push({
          start: node.object.start,
          end: node.opSpan.end,
          code: 'compile',
          message: `Null-conditional operator '${op}' on variable '${node.object.raw}' requires braces: '${braced}${op}'.`,
        });
      }
      return;
    }

    if (node.kind === 'SwitchStmt') {
      let sawDefault = false;
      for (const cl of node.clauses) {
        if (cl.isDefault) {
          if (sawDefault) {
            out.push({
              start: cl.start,
              end: Math.min(cl.end, cl.start + 7),
              code: 'compile',
              message: "Duplicate 'default' clause in switch statement.",
            });
          }
          sawDefault = true;
        }
      }
    }
  });

  return out;
}
