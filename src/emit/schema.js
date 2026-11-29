// Schema emission.
//
// A schema node's value is the descriptor the lexer pass parsed
// (src/schema.js). Emission is one `__schema({...})` call — the
// byte-pinned descriptor literal — with callable/transform/ensure
// bodies compiled from the trees the parse built for them (the schema
// entry's code), each in a context of its own (subContext) whose
// builder records the body's rows as it emits them. The parent splices
// each body, rows and all, where the literal places it, and maps each
// descriptor word to the source bytes the reader read it from: every
// row is recorded at emission, none found by reading generated text.
// The whole call is one generated manifestation of the schema node
// ($self, with the body role as a cover row).

import { relationOf, schemaCodeSites, SCHEMA_TREES } from '../schema.js';
import { isNode, isNone, mkNode } from '../sexpr.js';
import { isComprehensionNode, isLoopNode } from './tree.js';
import { containsAwait, containsYield, emitLeaf, expr, mark, positionedError, statement, subContext, withDeclaredName } from './core.js';
import { pushReactiveFrame } from './reactive.js';
import { hoistLine, scopedHoist } from './scope.js';
import { implicitReturn } from './functions.js';

// A schema body reaches the face only as descriptor string literals,
// which carry no symbol — so nothing in it is a typed position of its
// own. Its types do live in the companion alias this block emits, so
// each entry pairs its SOURCE span with the generated offset of its own
// member there, and the editor answers from that.
// The label is the entry's own tag, naming the construct the body
// declared rather than the `property` the alias spells it as.
export const SCHEMA_BODY_KINDS = { field: 'field', computed: 'computed', derived: 'derived', method: 'method' };

// A directive whose first argument NAMES a schema — an `@mixin` target,
// a relation's target — with the word the author wrote for it: null
// for any other entry, and for a target the parse did not read as one
// identifier token.
export function schemaBodyReference(e) {
  if (e.tag !== 'directive' || e.argTokens?.[0]?.kind !== 'IDENTIFIER' || typeof e.argTokens[0].start !== 'number') return null;
  const word = e.argTokens[0].value;
  if (e.name === 'mixin') return { name: word, start: e.argTokens[0].start, accessor: null };
  const rel = relationOf(e);
  if (rel === null || rel.target !== word) return null;
  return { name: word, start: e.argTokens[0].start, accessor: rel.accessor };
}

// ["schema", {}, ["schema-body", {}, descriptor, dsl]].
export function schemaExpr(cx, node) {
  const body = node[2];
  const descriptor = isNode(body) && body[0] === 'schema-body' ? body[2] : null;
  if (!descriptor || typeof descriptor !== 'object' || !Array.isArray(descriptor.entries)) {
    throw positionedError(cx, node, 'emitter: schema node without a descriptor — the lexer pass owns SCHEMA_BODY values');
  }
  // A FUNCTION-scope binding of `__schema` shadows the runtime
  // exactly where this declaration's call needs it — an accident
  // with no working reading (the bring-your-own-factory hatch is
  // module-scope suppression). scopes[0] is program scope;
  // deeper entries are function scopes.
  if (cx.scopes.slice(1).some((s) => s.has('__schema'))) {
    throw positionedError(cx, node,
      "emitter: a function-scope binding of '__schema' shadows the schema runtime where this " +
      "schema declaration needs it — rename the local, or bind '__schema' at MODULE scope to " +
      'supply your own factory (the suppression hatch)',
    );
  }
  const schemaName = cx.schemaBinding;
  // The schema type story (face only): callable bodies gain TS-only
  // `this` parameters per their real calling convention, and the
  // binding's value gains a TS-only cast to its declared type —
  // inference-independent, so the face types the binding identically
  // under every runtimeDelivery.
  const story = cx.face.tsSchemaStoryOf(cx, node);
  const fns = new Map();
  for (const site of schemaBodies(cx, descriptor, body[3])) {
    if (site.value) {
      fns.set(site.index, schemaValueCode(cx, site));
      continue;
    }
    const fn = schemaFnCode(cx, site, story);
    // A plain @ensure reads its check's result as truthy-or-not, so a
    // check that awaits — compiled async, answering with a Promise —
    // would always pass. Only @ensure! awaits.
    if (site.entry.tag === 'ensure' && !site.entry.async && fn.isAsync) {
      schemaFail(`@ensure: this check awaits, so it answers with a promise a plain @ensure reads as passing — declare it '@ensure!' to await it`, site.tokens[0]?.start ?? site.entry.start);
    }
    fns.set(site.index, fn);
  }
  const nodeId = cx.stores.idOf(node);
  cx.face.tsSchemaDeclaration(cx, node, descriptor, fns, schemaName, story);
  mark(cx, node, '$self', () => {
    cx.b.emit('__schema(');
    mark(cx, node, 'body', () => {
      for (const seg of cx.face.tsSchemaSegments(cx, node, descriptor, schemaName, fns, story)) {
        if (typeof seg === 'string') cx.b.emit(seg);
        else if (seg.body !== undefined) cx.face.tsSpliceBody(cx, seg.body);
        else if (seg.word !== undefined) cx.face.tsSchemaWord(cx, seg, nodeId);
        else cx.face.tsSchemaSegment(cx, seg, nodeId, story);
      }
    });
    cx.b.emit(')');
    cx.face.tsSchemaValueCast(cx, story);
  });
}

// A schema rejection: throws `schema: <message>`, with the token offset
// on `err.start`.
function schemaFail(message, at) {
  const err = new Error(`schema: ${message}`);
  err.start = at;
  throw err;
}

// A schema descriptor's code sites with their parsed programs — ONE
// enumeration (schemaCodeSites) shared by emission (schemaExpr) and
// analyze.js's delivery walk, so a new callable class can never join
// one and silently miss the other. The `on:` adapter is a VALUE
// expression, not a callable body, but it is a tree the module emits,
// so the delivery walk and the temp-name collector see it too.
// Each site's tree is the descriptor's (SCHEMA_TREES), recorded in
// `schemaCode` by its tokens. A projection folded from a schema
// carries no DSL of its own: its sites are its source's, which the
// fold only finds in an earlier top-level statement, so the source
// has recorded them by the time the projection emits.
function schemaBodies(cx, descriptor, dsl) {
  const trees = isNone(dsl) ? null : descriptor[SCHEMA_TREES];
  return schemaCodeSites(descriptor).map((site) => {
    if (trees !== null) {
      const tree = trees?.get(site.tokens);
      if (tree === undefined) throw new Error(`emitter: a schema's code site has no tree (entry ${site.index})`);
      cx.schemaCode.set(site.tokens, tree[3]);
    }
    const program = cx.schemaCode.get(site.tokens);
    if (!isNode(program)) throw new Error('emitter: a schema code site has no parsed body — the parse owns every SCHEMA_CODE payload');
    return { ...site, program, stmts: program.slice(2) };
  });
}

// Compile a code site to a parenthesized function expression in its
// own context: single-statement bodies compact to one line
// (`(function() { return X; })`), multi-statement bodies take the
// ordinary block form at indent 0. Each declared parameter emits under
// its own node — its name, and on the face its annotation
// (tsSchemaParamType), each mapping to its own bytes — and the body
// under the site's program. The face's other annotations — the
// calling convention's `this`, the JS-arity `?`, a transform's
// `it: any`, an ensure predicate's data type — are TypeScript no source
// spells, emitted TS-only where they belong (tsSchemaInsert).
function schemaFnCode(cx, site, story) {
  const { entry: e, index, stmts } = site;
  const params = stmts.length === 0 ? [] : site.params;
  const names = params.map((p) => p.name);
  const sub = subContext(cx);
  const bodyNode = stmts.length === 1 ? stmts[0] : mkNode('block', ...stmts);
  const isAsync = stmts.length > 0 && containsAwait(cx, bodyNode);
  const isGen = stmts.length > 0 && containsYield(cx, bodyNode);
  // The compact body hoists exactly like the block form — a single
  // statement can still assign (`(y = 5) and y`, a match write's `_`),
  // and the emitted function is a real (strict module) scope where an
  // undeclared write throws.
  const { entries, names: scoped } = scopedHoist(sub, stmts, names);
  for (const n of pushReactiveFrame(sub, stmts, scoped)) scoped.add(n);
  sub.scopes.push(scoped);
  const thisType = story?.thisTypes.get(index) ?? null;
  const ensureType = e.tag === 'ensure' ? story?.ensureTypes?.get(index) ?? null : null;
  const insertAfter = (p, k) => (e.tag === 'field' ? ': any'
    : e.tag === 'ensure' ? (k === 0 && ensureType !== null ? `: ${ensureType}` : null)
      : p.type === null && p.optional ? '?' : null);
  sub.b.emit(`(${isAsync ? 'async ' : ''}function${isGen ? '*' : ''}(`);
  if (thisType !== null) cx.face.tsSchemaInsert(sub, `this: ${thisType}${params.length ? ', ' : ''}`, story);
  params.forEach((p, k) => {
    if (k > 0) sub.b.emit(', ');
    if (p.param === undefined) sub.b.emit(p.name);
    else {
      mark(sub, p.param, '$self', () => {
        withDeclaredName(sub, () => emitLeaf(sub, p.param[2], p.name));
        if (p.type !== null && e.tag !== 'ensure') cx.face.tsSchemaParamType(sub, p);
      });
    }
    const t = insertAfter(p, k);
    if (t !== null) cx.face.tsSchemaInsert(sub, t, story);
  });
  sub.b.emit(') ');
  mark(sub, site.program, '$self', () => {
    if (stmts.length === 0) sub.b.emit('{}');
    else if (stmts.length === 1) {
      const stmt = stmts[0];
      sub.b.emit('{ ');
      if (entries.length) {
        hoistLine(sub, entries);
        sub.b.emit(' ');
      }
      if (isLoopNode(stmt) || isComprehensionNode(stmt)) statement(sub, stmt, 0);
      else implicitReturn(sub, stmt, 0);
      sub.b.emit(' }');
    } else {
      sub.b.emit('{\n');
      if (entries.length) {
        sub.b.emit('  ');
        hoistLine(sub, entries, '  ');
        sub.b.emit('\n');
      }
      stmts.forEach((stmt, i) => {
        sub.b.emit('  ');
        if (i === stmts.length - 1) implicitReturn(sub, stmt, 1);
        else statement(sub, stmt, 1, true);
        sub.b.emit('\n');
      });
      sub.b.emit('}');
    }
  });
  sub.b.emit(')');
  return { sub, isAsync };
}

// Compile a VALUE-expression code site (the `on:` adapter) — one
// expression, emitted in value context in the enclosing scope (no
// function wrapper, no fresh frame).
function schemaValueCode(cx, site) {
  if (site.stmts.length !== 1) {
    schemaFail(`'on:' takes one adapter expression`, site.tokens[0].start);
  }
  const sub = subContext(cx);
  mark(sub, site.program, '$self', () => expr(sub, site.stmts[0]));
  return { sub, isAsync: false };
}
