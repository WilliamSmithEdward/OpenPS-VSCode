/**
 * PowerShell 5.1 through 7.5 AST definitions and generic, allocation-light walkers.
 * Every node carries UTF-16 character offsets [start, end).
 */

export interface Span {
  start: number;
  end: number;
}

/**
 * Detaches V8 SlicedStrings (>= 13 chars) from their parent source text so
 * persisted index metadata never pins multi-MB file contents in the heap.
 */
export function detachString(s: string): string {
  return s.length < 13 ? s : Buffer.from(s, 'utf16le').toString('utf16le');
}

export function detachOpt(s: string | undefined): string | undefined {
  return s === undefined ? undefined : detachString(s);
}

export interface ParseError extends Span {
  message: string;
}

export interface Comment extends Span {
  kind: 'line' | 'block' | 'requires';
  text: string;
}

export interface Token extends Span {
  kind:
    | 'keyword'
    | 'ident'
    | 'variable'
    | 'splat'
    | 'param'
    | 'dashOp'
    | 'number'
    | 'string'
    | 'op'
    | 'eof';
  text: string;
  lineBreakBefore: boolean;
  expandable?: boolean;
  here?: boolean;
}

export interface ScriptDoc {
  uri: string;
  text: string;
  root: ScriptBlockNode;
  tokens: Token[];
  comments: Comment[];
  errors: ParseError[];
  tooDeep: boolean;
}

export interface AttributeArg extends Span {
  kind: 'AttributeArg';
  name?: string;
  value?: Expr;
}

export interface AttributeNode extends Span {
  kind: 'Attribute';
  name: string;
  nameSpan: Span;
  args: AttributeArg[];
}

export interface ParameterNode extends Span {
  kind: 'Parameter';
  name: string;
  nameSpan: Span;
  type?: TypeNode;
  attributes: AttributeNode[];
  defaultValue?: Expr;
}

export interface ParamBlockNode extends Span {
  kind: 'ParamBlock';
  paramKeywordSpan?: Span;
  trailingCommaSpan?: Span;
  attributes: AttributeNode[];
  params: ParameterNode[];
}

export interface NamedBlockNode extends Span {
  kind: 'NamedBlock';
  blockKind: 'begin' | 'process' | 'end' | 'dynamicparam' | 'clean';
  statements: Stmt[];
}

export interface ScriptBlockNode extends Span {
  kind: 'ScriptBlock';
  usings: UsingStmt[];
  attributes: AttributeNode[];
  paramBlock?: ParamBlockNode;
  namedBlocks: NamedBlockNode[];
  statements: Stmt[];
}

export interface UsingStmt extends Span {
  kind: 'UsingStmt';
  usingKind: 'module' | 'namespace' | 'assembly' | 'command';
  target: string;
  targetSpan: Span;
}

export interface FunctionDecl extends Span {
  kind: 'FunctionDecl';
  declKind: 'function' | 'filter' | 'workflow' | 'configuration';
  scope?: string;
  name: string;
  nameSpan: Span;
  headerParams: ParameterNode[];
  body: ScriptBlockNode;
  helpComment?: Comment;
}

export interface ClassProperty extends Span {
  kind: 'ClassProperty';
  name: string;
  nameSpan: Span;
  type?: TypeNode;
  attributes: AttributeNode[];
  isStatic: boolean;
  isHidden: boolean;
  defaultValue?: Expr;
}

export interface ClassMethod extends Span {
  kind: 'ClassMethod';
  name: string;
  nameSpan: Span;
  returnType?: TypeNode;
  params: ParameterNode[];
  attributes: AttributeNode[];
  isStatic: boolean;
  isHidden: boolean;
  isConstructor: boolean;
  baseArgs?: Expr[];
  body: ScriptBlockNode;
}

export interface ClassDecl extends Span {
  kind: 'ClassDecl';
  name: string;
  nameSpan: Span;
  bases: TypeNode[];
  attributes: AttributeNode[];
  properties: ClassProperty[];
  methods: ClassMethod[];
}

export interface EnumMember extends Span {
  kind: 'EnumMember';
  name: string;
  nameSpan: Span;
  value?: Expr;
}

export interface EnumDecl extends Span {
  kind: 'EnumDecl';
  name: string;
  nameSpan: Span;
  underlyingType?: TypeNode;
  attributes: AttributeNode[];
  members: EnumMember[];
}

export interface IfBranch extends Span {
  condition: Expr;
  body: ScriptBlockNode;
}

export interface IfStmt extends Span {
  kind: 'IfStmt';
  branches: IfBranch[];
  elseBody?: ScriptBlockNode;
}

export interface SwitchClause extends Span {
  kind: 'SwitchClause';
  isDefault: boolean;
  condition?: Expr;
  body: ScriptBlockNode;
}

export interface SwitchStmt extends Span {
  kind: 'SwitchStmt';
  flags: string[];
  subject: Expr;
  clauses: SwitchClause[];
}

export interface ForStmt extends Span {
  kind: 'ForStmt';
  init?: Expr;
  condition?: Expr;
  iterator?: Expr;
  body: ScriptBlockNode;
}

export interface ForEachStmt extends Span {
  kind: 'ForEachStmt';
  variable: VarExpr;
  collection: Expr;
  isParallel: boolean;
  body: ScriptBlockNode;
}

export interface WhileStmt extends Span {
  kind: 'WhileStmt';
  condition: Expr;
  body: ScriptBlockNode;
}

export interface DoStmt extends Span {
  kind: 'DoStmt';
  isUntil: boolean;
  body: ScriptBlockNode;
  condition: Expr;
}

export interface CatchClause extends Span {
  kind: 'CatchClause';
  types: TypeNode[];
  body: ScriptBlockNode;
}

export interface TryStmt extends Span {
  kind: 'TryStmt';
  body: ScriptBlockNode;
  catches: CatchClause[];
  finallyBody?: ScriptBlockNode;
}

export interface TrapStmt extends Span {
  kind: 'TrapStmt';
  type?: TypeNode;
  body: ScriptBlockNode;
}

export interface DataStmt extends Span {
  kind: 'DataStmt';
  name?: string;
  body: ScriptBlockNode;
}

export interface ReturnStmt extends Span {
  kind: 'ReturnStmt';
  value?: Expr;
}

export interface ThrowStmt extends Span {
  kind: 'ThrowStmt';
  value?: Expr;
}

export interface FlowStmt extends Span {
  kind: 'FlowStmt';
  flowKind: 'break' | 'continue' | 'exit';
  label?: Expr;
}

export interface PipelineStmt extends Span {
  kind: 'PipelineStmt';
  elements: Expr[];
  backgroundOpSpan?: Span;
}

export interface PipelineChainStmt extends Span {
  kind: 'PipelineChainStmt';
  operator: '&&' | '||';
  opSpan: Span;
  left: Stmt;
  right: Stmt;
}

export interface AssignStmt extends Span {
  kind: 'AssignStmt';
  operator: string;
  opSpan: Span;
  target: Expr;
  value: Expr;
  backgroundOpSpan?: Span;
}

export interface ExprStmt extends Span {
  kind: 'ExprStmt';
  expr: Expr;
  backgroundOpSpan?: Span;
}

export type Stmt =
  | UsingStmt
  | FunctionDecl
  | ClassDecl
  | EnumDecl
  | IfStmt
  | SwitchStmt
  | ForStmt
  | ForEachStmt
  | WhileStmt
  | DoStmt
  | TryStmt
  | TrapStmt
  | DataStmt
  | ReturnStmt
  | ThrowStmt
  | FlowStmt
  | PipelineStmt
  | PipelineChainStmt
  | AssignStmt
  | ExprStmt;

export interface CommandArg extends Span {
  kind: 'CommandArg';
  paramName?: string;
  paramSpan?: Span;
  value?: Expr;
  isSplat?: boolean;
  isRedirection?: boolean;
}

export interface CommandExpr extends Span {
  kind: 'CommandExpr';
  invocationOp?: '&' | '.';
  name: string;
  nameSpan: Span;
  nameExpr?: Expr;
  args: CommandArg[];
}

export interface VarExpr extends Span {
  kind: 'VarExpr';
  name: string;
  scope?: string;
  isSplat?: boolean;
  raw: string;
}

export interface IdentExpr extends Span {
  kind: 'IdentExpr';
  name: string;
}

export interface LiteralExpr extends Span {
  kind: 'LiteralExpr';
  litKind: 'number' | 'string' | 'bool' | 'null';
  raw: string;
  value: string | number | boolean | null;
  expandable?: boolean;
  here?: boolean;
  parts?: Expr[];
}

export interface TypeNode extends Span {
  kind: 'TypeNode';
  text: string;
  baseName: string;
  baseNameSpan: Span;
  typeArgs: TypeNode[];
  isArray: boolean;
}

export interface BinaryExpr extends Span {
  kind: 'BinaryExpr';
  operator: string;
  opSpan: Span;
  left: Expr;
  right: Expr;
}

export interface UnaryExpr extends Span {
  kind: 'UnaryExpr';
  operator: string;
  opSpan?: Span;
  prefix: boolean;
  operand: Expr;
}

export interface TernaryExpr extends Span {
  kind: 'TernaryExpr';
  condition: Expr;
  whenTrue: Expr;
  whenFalse: Expr;
}

export interface CastExpr extends Span {
  kind: 'CastExpr';
  type: TypeNode;
  expr: Expr;
}

export interface AttributedExpr extends Span {
  kind: 'AttributedExpr';
  attributes: AttributeNode[];
  expr: Expr;
}

export interface MemberExpr extends Span {
  kind: 'MemberExpr';
  object: Expr;
  member: string;
  memberSpan: Span;
  memberExpr?: Expr;
  typeArgs?: TypeNode[];
  opSpan: Span;
  isStatic: boolean;
  isNullConditional: boolean;
  isCall: boolean;
  args: Expr[];
}

export interface IndexExpr extends Span {
  kind: 'IndexExpr';
  object: Expr;
  index: Expr;
  opSpan: Span;
  isNullConditional: boolean;
}

export interface HashEntry extends Span {
  kind: 'HashEntry';
  key: string;
  keySpan: Span;
  keyExpr?: Expr;
  keyIsStatic: boolean;
  keyLitKind?: 'string' | 'number';
  value: Expr;
}

export interface HashtableExpr extends Span {
  kind: 'HashtableExpr';
  entries: HashEntry[];
}

export interface ArrayExpr extends Span {
  kind: 'ArrayExpr';
  elements: Expr[];
  explicit: boolean;
}

export interface SubExpr extends Span {
  kind: 'SubExpr';
  body: ScriptBlockNode;
}

export interface ParenExpr extends Span {
  kind: 'ParenExpr';
  expr?: Expr;
  pipeline?: Stmt;
}

export interface ScriptBlockExpr extends Span {
  kind: 'ScriptBlockExpr';
  body: ScriptBlockNode;
}

export interface PipelineExpr extends Span {
  kind: 'PipelineExpr';
  elements: Expr[];
}

/** Wraps a control-flow or assignment statement used in expression position (e.g. `$x = if (...) { 1 }`). */
export interface StmtExpr extends Span {
  kind: 'StmtExpr';
  stmt: Stmt;
}

export type Expr =
  | CommandExpr
  | VarExpr
  | IdentExpr
  | LiteralExpr
  | TypeNode
  | BinaryExpr
  | UnaryExpr
  | TernaryExpr
  | CastExpr
  | AttributedExpr
  | MemberExpr
  | IndexExpr
  | HashtableExpr
  | ArrayExpr
  | SubExpr
  | ParenExpr
  | ScriptBlockExpr
  | PipelineExpr
  | StmtExpr;

export type AstNode =
  | ScriptBlockNode
  | NamedBlockNode
  | ParamBlockNode
  | ParameterNode
  | AttributeNode
  | AttributeArg
  | ClassProperty
  | ClassMethod
  | EnumMember
  | SwitchClause
  | CatchClause
  | CommandArg
  | HashEntry
  | Stmt
  | Expr;

export function eachChild(node: AstNode, fn: (child: AstNode) => void): void {
  switch (node.kind) {
    case 'ScriptBlock':
      for (const u of node.usings) fn(u);
      // Avoid double-visiting leading attributes when already owned by paramBlock
      if (!node.paramBlock) {
        for (const a of node.attributes) fn(a);
      } else {
        fn(node.paramBlock);
      }
      for (const b of node.namedBlocks) fn(b);
      for (const s of node.statements) fn(s);
      return;
    case 'NamedBlock':
      for (const s of node.statements) fn(s);
      return;
    case 'ParamBlock':
      for (const a of node.attributes) fn(a);
      for (const p of node.params) fn(p);
      return;
    case 'Parameter':
      for (const a of node.attributes) fn(a);
      if (node.type) fn(node.type);
      if (node.defaultValue) fn(node.defaultValue);
      return;
    case 'Attribute':
      for (const a of node.args) fn(a);
      return;
    case 'AttributeArg':
      if (node.value) fn(node.value);
      return;
    case 'FunctionDecl':
      for (const p of node.headerParams) fn(p);
      fn(node.body);
      return;
    case 'ClassDecl':
      for (const a of node.attributes) fn(a);
      for (const b of node.bases) fn(b);
      for (const p of node.properties) fn(p);
      for (const m of node.methods) fn(m);
      return;
    case 'ClassProperty':
      for (const a of node.attributes) fn(a);
      if (node.type) fn(node.type);
      if (node.defaultValue) fn(node.defaultValue);
      return;
    case 'ClassMethod':
      for (const a of node.attributes) fn(a);
      if (node.returnType) fn(node.returnType);
      for (const p of node.params) fn(p);
      if (node.baseArgs) {
        for (const b of node.baseArgs) fn(b);
      }
      fn(node.body);
      return;
    case 'EnumDecl':
      for (const a of node.attributes) fn(a);
      if (node.underlyingType) fn(node.underlyingType);
      for (const m of node.members) fn(m);
      return;
    case 'EnumMember':
      if (node.value) fn(node.value);
      return;
    case 'IfStmt':
      for (const b of node.branches) {
        fn(b.condition);
        fn(b.body);
      }
      if (node.elseBody) fn(node.elseBody);
      return;
    case 'SwitchStmt':
      fn(node.subject);
      for (const c of node.clauses) fn(c);
      return;
    case 'SwitchClause':
      if (node.condition) fn(node.condition);
      fn(node.body);
      return;
    case 'ForStmt':
      if (node.init) fn(node.init);
      if (node.condition) fn(node.condition);
      if (node.iterator) fn(node.iterator);
      fn(node.body);
      return;
    case 'ForEachStmt':
      fn(node.variable);
      fn(node.collection);
      fn(node.body);
      return;
    case 'WhileStmt':
      fn(node.condition);
      fn(node.body);
      return;
    case 'DoStmt':
      fn(node.body);
      fn(node.condition);
      return;
    case 'TryStmt':
      fn(node.body);
      for (const c of node.catches) fn(c);
      if (node.finallyBody) fn(node.finallyBody);
      return;
    case 'CatchClause':
      for (const t of node.types) fn(t);
      fn(node.body);
      return;
    case 'TrapStmt':
      if (node.type) fn(node.type);
      fn(node.body);
      return;
    case 'DataStmt':
      fn(node.body);
      return;
    case 'ReturnStmt':
    case 'ThrowStmt':
      if (node.value) fn(node.value);
      return;
    case 'FlowStmt':
      if (node.label) fn(node.label);
      return;
    case 'PipelineStmt':
    case 'PipelineExpr':
      for (const e of node.elements) fn(e);
      return;
    case 'PipelineChainStmt':
      fn(node.left);
      fn(node.right);
      return;
    case 'AssignStmt':
      fn(node.target);
      fn(node.value);
      return;
    case 'ExprStmt':
      fn(node.expr);
      return;
    case 'StmtExpr':
      fn(node.stmt);
      return;
    case 'CommandExpr':
      if (node.nameExpr) fn(node.nameExpr);
      for (const a of node.args) fn(a);
      return;
    case 'CommandArg':
      if (node.value) fn(node.value);
      return;
    case 'LiteralExpr':
      if (node.parts) {
        for (const p of node.parts) fn(p);
      }
      return;
    case 'TypeNode':
      for (const a of node.typeArgs) fn(a);
      return;
    case 'BinaryExpr':
      fn(node.left);
      fn(node.right);
      return;
    case 'UnaryExpr':
      fn(node.operand);
      return;
    case 'TernaryExpr':
      fn(node.condition);
      fn(node.whenTrue);
      fn(node.whenFalse);
      return;
    case 'CastExpr':
      fn(node.type);
      fn(node.expr);
      return;
    case 'AttributedExpr':
      for (const a of node.attributes) fn(a);
      fn(node.expr);
      return;
    case 'MemberExpr':
      fn(node.object);
      if (node.memberExpr) fn(node.memberExpr);
      if (node.typeArgs) {
        for (const t of node.typeArgs) fn(t);
      }
      for (const a of node.args) fn(a);
      return;
    case 'IndexExpr':
      fn(node.object);
      fn(node.index);
      return;
    case 'HashtableExpr':
      for (const e of node.entries) fn(e);
      return;
    case 'HashEntry':
      if (node.keyExpr) fn(node.keyExpr);
      fn(node.value);
      return;
    case 'ArrayExpr':
      for (const e of node.elements) fn(e);
      return;
    case 'SubExpr':
    case 'ScriptBlockExpr':
      fn(node.body);
      return;
    case 'ParenExpr':
      if (node.expr) fn(node.expr);
      if (node.pipeline) fn(node.pipeline);
      return;
    case 'UsingStmt':
    case 'VarExpr':
    case 'IdentExpr':
      return;
  }
}

export function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  eachChild(node, (c) => out.push(c));
  return out;
}

/** Iterative pre-order AST walker. Returning `false` prunes a subtree. */
export function walk(root: AstNode, visit: (node: AstNode, parent?: AstNode) => boolean | void): void {
  const stack: Array<{ node: AstNode; parent?: AstNode }> = [{ node: root }];
  const scratch: AstNode[] = [];
  while (stack.length > 0) {
    const { node, parent } = stack.pop()!;
    if (visit(node, parent) === false) continue;
    scratch.length = 0;
    eachChild(node, (c) => scratch.push(c));
    for (let i = scratch.length - 1; i >= 0; i--) {
      stack.push({ node: scratch[i], parent: node });
    }
  }
}

function bsearchSpan<T extends Span>(arr: readonly T[], offset: number): T | undefined {
  const len = arr.length;
  if (len === 0) return undefined;
  if (len <= 16) {
    for (let i = 0; i < len; i++) {
      const k = arr[i];
      if (offset >= k.start && offset <= k.end) return k;
    }
    return undefined;
  }
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const k = arr[mid];
    if (offset < k.start) hi = mid - 1;
    else if (offset > k.end) lo = mid + 1;
    else return k;
  }
  for (let i = Math.max(0, lo - 2); i < Math.min(len, lo + 2); i++) {
    const k = arr[i];
    if (offset >= k.start && offset <= k.end) return k;
  }
  return undefined;
}

/**
 * Finds the child of `node` covering `offset` in true O(log N) for large arrays
 * without allocating or copying child lists.
 */
function childCovering(node: AstNode, offset: number): AstNode | undefined {
  switch (node.kind) {
    case 'ScriptBlock': {
      const u = bsearchSpan(node.usings, offset);
      if (u) return u;
      if (node.paramBlock) {
        if (offset >= node.paramBlock.start && offset <= node.paramBlock.end) return node.paramBlock;
      } else {
        const a = bsearchSpan(node.attributes, offset);
        if (a) return a;
      }
      const nb = bsearchSpan(node.namedBlocks, offset);
      if (nb) return nb;
      return bsearchSpan(node.statements, offset);
    }
    case 'NamedBlock':
      return bsearchSpan(node.statements, offset);
    case 'HashtableExpr':
      return bsearchSpan(node.entries, offset);
    case 'ArrayExpr':
      return bsearchSpan(node.elements, offset);
    case 'EnumDecl':
      return bsearchSpan(node.attributes, offset)
        ?? (node.underlyingType && offset >= node.underlyingType.start && offset <= node.underlyingType.end ? node.underlyingType : undefined)
        ?? bsearchSpan(node.members, offset);
    case 'ClassDecl':
      // Properties and methods are each sorted by start offset individually
      return bsearchSpan(node.attributes, offset)
        ?? bsearchSpan(node.bases, offset)
        ?? bsearchSpan(node.properties, offset)
        ?? bsearchSpan(node.methods, offset);
    case 'ParamBlock':
      return bsearchSpan(node.attributes, offset) ?? bsearchSpan(node.params, offset);
    case 'CommandExpr':
      if (node.nameExpr && offset >= node.nameExpr.start && offset <= node.nameExpr.end) return node.nameExpr;
      return bsearchSpan(node.args, offset);
    case 'SwitchStmt':
      if (offset >= node.subject.start && offset <= node.subject.end) return node.subject;
      return bsearchSpan(node.clauses, offset);
    default: {
      let found: AstNode | undefined;
      eachChild(node, (c) => {
        if (!found && offset >= c.start && offset <= c.end) found = c;
      });
      return found;
    }
  }
}

/**
 * Returns the ancestor chain from `root` down to the innermost node covering `offset`
 * in true O(log N) time with zero per-call child-array allocations.
 */
export function pathAt(root: AstNode, offset: number): AstNode[] {
  const path: AstNode[] = [root];
  let cur: AstNode = root;
  for (let guard = 0; guard < 65536; guard++) {
    const next = childCovering(cur, offset);
    if (!next || next === cur) break;
    path.push(next);
    cur = next;
  }
  return path;
}
