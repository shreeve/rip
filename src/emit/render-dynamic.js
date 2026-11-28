// The dynamic half of the render DSL, called from render.js's walk:
// render scopes and locals, block factories, narrowing, conditionals,
// switches, loops, transitions, refs and binds.

import { isIdentifierName } from '../ident.js';
import { isList, isNode, isNone, isStruct, mkNode, wordOf } from '../sexpr.js';
import { isChildren, thisField, isValuePair, childStart, optionalGuard, isBlock, isObjectShape } from './tree.js';
import { RENDER_BINDING_HEADS } from './helpers.js';
import { referencesNames } from './walks.js';
import { emitLeaf, emitLeafAs, emitWordAt, expr, mark, needsGrouping, noteVocabulary, positionedError, rowIdOf, withExpression } from './core.js';
import { bareRewrite, firstAwaitIn, isRenderLoopName, loopBindingsOf, memberIsReactive, renderSyncError, resolveBareRead } from './reactive.js';
import { runtimeName } from './scope.js';
import { checkMatchSwitch, hasMatchArms, matchArmSexpr } from './match.js';
import { checkSetupLocalRefs, isRenderBinding, newBlockName, newRenderVar, renderChildBlock, renderEffect, renderExpr, renderLine, renderPlaceholder, renderReactive, renderVarKind, replayCreates, replaySetups, walkChildStmts, withRecordContext } from './render.js';

// A string or number literal's first character.
const LITERAL_START = /^["'\d]/;

// The current loop variable names, innermost scope's whole stack.
function loopVarNames(cx) {
  const names = new Set();
  for (const v of cx.rstate.sink.loopStack) {
    names.add(v.itemVar);
    names.add(v.indexVar);
  }
  return names;
}

// A create-phase closure (a listener) that reads a loop variable stays
// current only through p()'s param re-binding, which runs only when
// p() does — so a row block holding one must not go static.
export function noteRowClosure(cx, value) {
  const sink = cx.rstate.sink;
  if (sink.kind !== 'loop') return;
  const names = loopVarNames(cx);
  if (names.size > 0 && referencesNames(value, names, cx.stores)) sink.forceNonStatic = true;
}

// A render expression captured for LATER emission must not read an
// ENCLOSING render scope's locals — each factory is its own JS
// function (a compiled read would be a ReferenceError, or would
// re-read the name as markup). Names the current scope re-binds
// are its own and pass.
export function checkCrossScopeLocals(cx, expr, node) {
  const R = cx.rstate;
  if (!R) return;
  const loopVars = loopVarNames(cx);
  const visible = (n) => R.sink.locals.has(n) || loopVars.has(n);
  for (let r = R.sink.parent; r !== null; r = r.parent) {
    if (r.locals.size === 0) continue;
    const hidden = new Set([...r.locals].filter((n) => !visible(n)));
    if (hidden.size > 0 && referencesNames(expr, hidden, cx.stores)) {
      throw positionedError(cx, node,
        'emitter: this expression reads a render local of an ENCLOSING render scope — each dynamic block (a ' +
        'conditional branch, a loop body) is its own factory function, and render locals never cross that boundary; ' +
        'declare the local inside this block, or use a member', cx.rstate.node);
    }
  }
}

// A render local: `name = expr` declares a create-phase `let` (a
// create-time snapshot), compound forms mutate. Returns null — no DOM
// child.
export function renderBinding(cx, stmt) {
  const [op, , target, value] = stmt;
  const name = wordOf(target);
  const rec = cx.rstate.sink;
  const control = firstAwaitIn(cx, value);
  if (control !== null) throw renderSyncError(cx, control);
  if (name.startsWith('__')) {
    throw positionedError(cx, stmt,
      `emitter: render local '${name}' — double-underscore names are the compiler/runtime namespace inside render ` +
      '(factory scaffolding and injected helpers live there)');
  }
  if (rec.loopStack.some((v) => v.itemVar === name || v.indexVar === name)) {
    throw positionedError(cx, stmt,
      `emitter: '${name}' is a loop variable — a render local cannot re-declare or assign it; give the local another name`);
  }
  if (op === '=') {
    if (!rec.locals.has(name)) {
      rec.locals.add(name);
      rec.bindings.add(name);
      rec.localDecls.set(name, stmt);
      if (rec.kind !== 'class') rec.vars.add(name);
    }
  } else if (!rec.locals.has(name)) {
    throw positionedError(cx, stmt,
      `emitter: compound assignment to '${name}' — no render local of that name is declared in this render scope ` +
      '(`name = expr` declares one)');
  }
  checkCrossScopeLocals(cx, value, stmt);
  renderLine(cx, stmt, () => {
    mark(cx, stmt, 'target', () => cx.b.emit(name));
    cx.b.emit(` ${op} `);
    mark(cx, stmt, 'value', () => withExpression(cx, () => expr(cx, value)));
  });
  return null;
}

// At a render scope's close, a local never read anywhere in the
// scope's statements is DEAD — and the spelling that produces one is
// almost always an element line (`li = item` means a local named
// `li`, never an <li>).
export function closeRenderScope(cx, rec) {
  if (rec.localDecls.size === 0) return;
  const reads = new Set();
  const walk = (x) => {
    const word = wordOf(x);
    if (word !== undefined) {
      reads.add(word);
      return;
    }
    const start = childStart(x);
    if (start < 0) return;
    if (isNode(x)) {
      // A binding's own target slot is a declaration, not a read.
      if (RENDER_BINDING_HEADS.has(x[0]) && x.length === 4 && x[1].void !== true && wordOf(x[2]) !== undefined) {
        walk(x[3]);
        return;
      }
      // NAME positions are never reads: a pair's word KEY (`div x:
      // "attr"` must not count as a read of local `x`) and a member
      // PROPERTY slot. Dynamic keys and computed accesses are nodes
      // and walk normally.
      if (x[0] === ':' && x.length === 4 && wordOf(x[2]) !== undefined) {
        walk(x[3]);
        return;
      }
      if ((x[0] === '.' || x[0] === '?.') && x.length === 4 && wordOf(x[3]) !== undefined) {
        walk(x[2]);
        return;
      }
    }
    for (let i = start; i < x.length; i++) walk(x[i]);
  };
  for (const s of rec.stmts) walk(s);
  for (const [name, decl] of rec.localDecls) {
    if (!reads.has(name)) {
      throw positionedError(cx, decl,
        `emitter: render local '${name}' is never read — a dead local renders NOTHING (if this line meant an ` +
        `element with expression text, spell it \`${name}\` + indented \`= expr\`: inside render \`${name} = expr\` ` +
        'declares a local named the tag)', cx.rstate.node);
    }
  }
}

// A block's top-level nodes: a fragment's children, else its root.
export function blockNodes(cx, rec) {
  return cx.rstate.fragChildren.get(rec.root) ?? [rec.root];
}

// Every bare word a subtree spells that could be an IDENTIFIER
// reference — liberal (a false hit only moves a minted scaffold
// name to its next candidate, never changes meaning), except the
// pure NAME positions that can never reference: plain pair KEYS and
// member PROPERTY slots (always behind a dot — skipping them keeps
// the scaffold bytes stable when an attribute or property spells
// `show`/`anchor`). The reserved-name mechanism: emitted SCAFFOLD
// names (`ctx`, `__fr`, `__o`, the p() re-bind params, the swap's
// consts, a listener's event param) must never capture a name the
// user's code references — fixed names would silently collide.
export function collectLeafNames(x, set) {
  const word = wordOf(x);
  if (word !== undefined) {
    if (isIdentifierName(word)) set.add(word);
    return;
  }
  const start = childStart(x);
  if (start < 0) return;
  if (isNode(x) && x[0] === ':' && x.length === 4 && wordOf(x[2]) !== undefined) {
    collectLeafNames(x[3], set);
    return;
  }
  if (isNode(x) && (x[0] === '.' || x[0] === '?.') && x.length === 4 && wordOf(x[3]) !== undefined) {
    collectLeafNames(x[2], set);
    return;
  }
  for (let i = start; i < x.length; i++) collectLeafNames(x[i], set);
}

// Mint a scaffold name that collides with nothing in `used`; the
// pick joins `used` so sibling scaffold names stay distinct.
export function mintName(base, used) {
  let name = base;
  while (used.has(name)) name = `${name}_`;
  used.add(name);
  return name;
}

// A listener's event parameter, minted against the handler's reads: a
// loop variable or member named `e` stays the handler's.
export function eventParamName(handler) {
  const used = new Set();
  collectLeafNames(handler, used);
  return mintName('e', used);
}

// A child component opens its receiver's projection by name. A
// receiver held on the component is reached through `ctx` from any
// factory; one that is a LOCAL of a factory (a component constructed
// per row) is out of scope in the sibling methods walked inside its
// projection. So every factory between this child and the receiver's
// owner takes the receiver as a parameter after the loop names, the
// way they thread: its call site, inside the enclosing factory,
// passes the name that is in scope there.
export function threadProjectionHost(cx, held) {
  if (held === null || held.startsWith('this.')) return;
  for (let rec = cx.rstate.sink; rec && rec.hostParams !== undefined && !rec.vars.has(held); rec = rec.parent) {
    if (rec.hostParams.includes(held)) continue;
    rec.hostParams.push(held);
    rec.paramNames.push(held);
  }
}

// Walk a factory body (a conditional branch, a loop body) into its
// own RECORD: fresh local scope, `ctx` self, emission deferred to
// the factory method. Loop callers extend `loopEntry`.
function walkFactory(cx, part, kind, originNode, loopEntry = null) {
  const R = cx.rstate;
  const parent = R.sink;
  const name = newBlockName(cx);
  const ownVars = loopEntry !== null ? [loopEntry.itemVar, loopEntry.indexVar] : [];
  // Header assembly with RENAME-THREADING (the duplicate-parameter
  // hazard): an outer loop variable SHADOWED by an own var (or by an
  // earlier outer) cannot repeat in the header — factories are
  // strict-mode class methods, so the duplicate
  // parameter (`function b(ctx, x, j, x, i)`) is a load-time
  // SyntaxError. Only the SHADOWED position renames (its name is
  // unreachable in this scope — the shadow owns the spelling); a
  // legitimate outer capture keeps its name, so body reads stay
  // honest. The rename threads through this record's loopStack, so
  // deeper factories and reconcile call sites pass the value under
  // the name VISIBLE here; the minted name dodges everything the
  // body spells.
  const headerSet = new Set(ownVars);
  const bodySpells = new Set();
  collectLeafNames(part, bodySpells);
  // Rename hazards accumulate DOWN the factory chain: once a loop
  // name is remapped anywhere above, both spellings are ambiguous in
  // every deeper scope (the original resolves to the wrong binding,
  // the minted name may capture an unrelated one) — the loop's
  // iterable thunk (iterThunkName) refuses an iterable that spells
  // either, so its re-emission never lands on a crosswise binding.
  const renameHazardNames = new Set(parent.renameHazardNames ?? []);
  const remap = (n) => {
    if (!headerSet.has(n)) {
      headerSet.add(n);
      return n;
    }
    let cand = `${n}_`;
    while (headerSet.has(cand) || bodySpells.has(cand)) cand += '_';
    headerSet.add(cand);
    renameHazardNames.add(n);
    renameHazardNames.add(cand);
    return cand;
  };
  const visibleOuter = parent.loopStack.map((v) => ({ ...v, itemVar: remap(v.itemVar), indexVar: remap(v.indexVar) }));
  const outerVars = visibleOuter.flatMap((v) => [v.itemVar, v.indexVar]);
  const loopStack = loopEntry !== null ? [...visibleOuter, loopEntry] : visibleOuter;
  const rec = {
    kind, name, parent, self: 'ctx',
    // OWN vars FIRST, then the threaded outer names — the runtime's
    // calling convention: __reconcile invokes `factory(ctx, item, i,
    // ...outer)` and `block.p(ctx, item, i, ...outer)`. The order is
    // load-bearing: reversed, nested-loop parameters bind CROSSWISE
    // — the inner item arrives in the outer-row slot.
    paramNames: [...ownVars, ...outerVars],
    // Projection receivers threaded in after the loop names
    // (threadProjectionHost) — filled while the body walks, read by
    // the call sites and emitFactory once it has.
    hostParams: [],
    frameVar: '__fr', ownerVar: '__o',
    creates: [], setups: [], vars: new Set(),
    locals: new Set(), localDecls: new Map(),
    bindings: new Set([...outerVars, ...ownVars]),
    refs: [], loopStack, stmts: [],
    forceNonStatic: false, root: null, isStatic: false, originNode,
    hasKids: false, kidsVar: null, renameHazardNames,
    // Which of this loop's own variables ('item', 'index') an emitted
    // read resolved to (noteLoopVarRead).
    readVars: new Set(),
    // The chains this block's reads may treat as non-null on the TS
    // face: every enclosing branch's tested chains plus this one's.
    narrowed: [...(parent.narrowed ?? []), ...(cx._narrowNext ?? [])],
  };
  cx._narrowNext = null;
  if (loopEntry !== null) loopEntry.owner = rec;
  R.records.push(rec);
  const prevSlot = R.transitionSlot;
  R.transitionSlot = kind === 'branch' ? { record: rec, el: null } : null;
  R.sink = rec;
  // Same double duty as withRecordContext's frame: `bindings` is exactly
  // the loop item/index names, bound for shadowing, loopVars for the
  // token correction's recording.
  cx.rframes.push({ reactive: new Set(), bound: rec.bindings, loopVars: rec.bindings, loopBindings: loopBindingsOf(rec) });
  try {
    // A postfix conditional's body is its one-statement list.
    const stmts = isBlock(part) ? part.slice(2) : isList(part) ? part : [part];
    rec.stmts = stmts;
    rec.root = stmts.length === 0 ? null : walkChildStmts(cx, stmts);
    if (rec.root === null) {
      rec.root = newRenderVar(cx, 'empty');
      renderLine(cx, null, () => cx.b.emit(`${rec.root} = document.createComment('')`));
    }
  } finally {
    cx.rframes.pop();
    R.sink = parent;
    R.transitionSlot = prevSlot;
  }
  closeRenderScope(cx, rec);
  rec.isStatic = kind === 'loop' && rec.setups.length === 0 && !rec.forceNonStatic;
  // The factory's scaffold names mint AFTER the walk, against every
  // name the body binds or spells — a loop variable named `ctx`,
  // `fr`, or `o` must never collide with the self param, the patch
  // frame, or the owner token (a collision is invalid JS or a
  // first-patch TypeError).
  const used = new Set([...rec.bindings, ...rec.locals, ...rec.vars]);
  collectLeafNames(rec.stmts, used);
  rec.self = mintName('ctx', used);
  rec.frameVar = mintName('__fr', used);
  rec.ownerVar = mintName('__o', used);
  // Child-component instances the block constructs: the array is block
  // state; d() unmounts them.
  if (rec.hasKids) rec.kidsVar = mintName('_factoryChildren', used);
  return rec;
}

// The claims a branch condition proves for its body — each top-level
// `and` operand the face can restate: a chain (`found`, `session.user`,
// `@stash.user.profile`, a loop variable's `step.timer`), an equality
// of a chain against a literal (a switch arm's `it.kind === "a"`), or
// an `or` of such claims (an arm's test list). Anything else — a call,
// an index, an optional link, a render local at the root, a comparison
// the checker does not narrow on — proves nothing the face can spell.
// A claim records each chain root's binding at the condition site (a
// loop variable's owning record, or null for a member), so a record
// that rebinds the name drops the claim instead of restating it
// against the wrong value (activeNarrowed).
function narrowConjuncts(cx, cond) {
  if (isNode(cond) && cond[0] === '&&' && cond.length === 4) {
    return [...narrowConjuncts(cx, cond[2]), ...narrowConjuncts(cx, cond[3])];
  }
  const roots = [];
  return collectClaimRoots(cx, cond, roots) ? [{ node: cond, roots }] : [];
}

// Fills `roots` with the chain roots of a candidate claim; false where
// any part of it is not a shape a claim admits.
function collectClaimRoots(cx, x, roots) {
  if (isNode(x) && x[0] === '||' && x.length === 4) {
    return collectClaimRoots(cx, x[2], roots) && collectClaimRoots(cx, x[3], roots);
  }
  if (isNode(x) && (x[0] === '==' || x[0] === '!=') && x.length === 4) {
    if (isNarrowLiteral(x[3])) return collectClaimRoots(cx, x[2], roots);
    if (isNarrowLiteral(x[2])) return collectClaimRoots(cx, x[3], roots);
    return false;
  }
  const bare = wordOf(x) !== undefined;
  if (!bare && !isDotChain(x)) return false;
  let rootNode = x;
  while (isStruct(rootNode)) rootNode = rootNode[2];
  const root = wordOf(rootNode);
  // A `this`-rooted chain needs no root record; bare `this` is no claim.
  if (root === 'this') return !bare;
  if (!isIdentifierName(root) || renderVarKind(cx, root) === 'local') return false;
  const entry = loopEntryOf(cx, root);
  if (entry === null && bareRewrite(cx, root) === null) return false;
  roots.push({ name: root, owner: entry === null ? null : entry.owner, which: entry === null ? null : entry.itemVar === root ? 'item' : 'index' });
  return true;
}

// A literal a chain may be compared against in a claim: a string, a
// number (negated or not), or one of the keyword literals.
function isNarrowLiteral(x) {
  const word = wordOf(x);
  if (word === undefined) return isNode(x) && x[0] === '-' && x.length === 3 && /^\d/.test(wordOf(x[2]) ?? '');
  return LITERAL_START.test(word) || word === 'true' || word === 'false' || word === 'null' || word === 'undefined';
}

// The loop-stack entry whose item or index variable `name` reads as
// at the current sink, innermost first; null for anything else.
function loopEntryOf(cx, name) {
  const stack = cx.rstate?.sink.loopStack ?? [];
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].itemVar === name || stack[i].indexVar === name) return stack[i];
  }
  return null;
}

function isDotChain(n) {
  if (!isNode(n) || n[0] !== '.' || n.length !== 4) return false;
  const property = wordOf(n[3]);
  if (property === undefined || property[0] === '"') return false;
  const o = wordOf(n[2]);
  if (o !== undefined) return o === 'this' || isIdentifierName(o);
  return isDotChain(n[2]);
}

// Conditional rendering: an anchor comment + one factory per branch
// + a swap effect in the enclosing setup phase. Else-if chains are
// NESTED if-nodes in the else slot, so the branch factory's recursion
// handles them.
export function renderCond(cx, node, markNode = node) {
  // A switch's synthetic if-chain re-enters here per else-link with
  // the DEFAULT markNode (the minted chain node, no store id) — the
  // author's switch node threads through _chainMarkNode so every
  // link's diagnostics map to the statement the author wrote.
  if (rowIdOf(cx, markNode) === null && cx._chainMarkNode) markNode = cx._chainMarkNode;
  const [, , cond, thenPart] = node;
  const elsePart = isNone(node[4]) ? null : node[4];
  checkSetupLocalRefs(cx, cond, markNode);
  checkCrossScopeLocals(cx, cond, markNode);
  const anchorVar = newRenderVar(cx, 'anchor');
  renderLine(cx, null, () => cx.b.emit(`${anchorVar} = document.createComment('if')`));
  cx._narrowNext = narrowConjuncts(cx, cond);
  const thenRec = walkFactory(cx, thenPart, 'branch', markNode);
  const prevChain = cx._chainMarkNode;
  if (isNode(elsePart) && elsePart[0] === 'if' && rowIdOf(cx, elsePart) === null) {
    cx._chainMarkNode = markNode;
  }
  const elseRec = elsePart !== null ? walkFactory(cx, elsePart, 'branch', markNode) : null;
  cx._chainMarkNode = prevChain;
  const hasRef = thenRec.refs.length > 0 || (elseRec !== null && elseRec.refs.length > 0);
  const sink = cx.rstate.sink;
  // Both branches are called with one argument list, so each takes
  // every receiver either one threads, in one order.
  if (elseRec !== null) {
    for (const [from, to] of [[thenRec, elseRec], [elseRec, thenRec]]) {
      for (const held of from.hostParams) {
        if (to.hostParams.includes(held)) continue;
        to.hostParams.push(held);
        to.paramNames.push(held);
      }
    }
    elseRec.hostParams.sort((a, b) => thenRec.hostParams.indexOf(a) - thenRec.hostParams.indexOf(b));
    elseRec.paramNames.splice(elseRec.paramNames.length - elseRec.hostParams.length, elseRec.hostParams.length, ...elseRec.hostParams);
  }
  const outer = [...sink.loopStack.flatMap((v) => [v.itemVar, v.indexVar]), ...thenRec.hostParams];
  sink.setups.push({
    kind: 'raw',
    // A directive above the render conditional rides its setup line —
    // markNode is the AUTHOR's node (a render switch lowers through a
    // synthetic if-chain; only markNode is in the directive map).
    node: markNode,
    fn: (pad) => emitCondSetup(cx, pad, markNode, node, anchorVar, thenRec, elseRec, hasRef, outer),
  });
  return anchorVar;
}

// `switch` folds into the if-chain: each
// `when` becomes `disc === test` (OR-joined for test lists); a
// subjectless switch takes the tests bare. The minted nodes carry
// no store rows — marks fall back to the switch node itself.
export function renderSwitch(cx, node) {
  const [, , disc, whens, dflt] = node;
  if (hasMatchArms(whens)) checkMatchSwitch(cx, node);
  const either = (a, t) => (a === null ? t : mkNode('||', a, t));
  let chain = isNone(dflt) ? null : dflt;
  for (let i = whens.length - 1; i >= 0; i--) {
    const [, , tests, body] = whens[i];
    const cond = isNone(disc)
      ? tests.reduce(either, null)
      : tests.map((t) => matchArmSexpr(disc, t)).reduce(either, null);
    chain = mkNode('if', cond, body, chain ?? mkNode('none'));
  }
  if (chain === null || chain[0] !== 'if') {
    // A when-less switch (default only, or empty) has no swap to
    // build — its body renders unconditionally.
    return chain === null ? renderPlaceholder(cx) : renderChildBlock(cx, chain);
  }
  return renderCond(cx, chain, node);
}

// Loop rendering: `for … in` over an anchor comment + one row
// factory + a reconcile effect.
export function renderLoop(cx, node) {
  const [, , varNodes, iter, step, guard, body] = node;
  if (!isNone(step)) {
    throw positionedError(cx, node,
      'emitter: a `by` step has no render reading — the reconciler patches whole collections; step the collection itself: `items.filter((x, i) -> i % 2 == 0)`');
  }
  if (!isNone(guard)) {
    throw positionedError(cx, node,
      'emitter: a `when` guard has no render reading — the reconciler patches whole collections; filter the collection itself: `for x in items.filter((x) -> cond)`');
  }
  const vars = varNodes.map(wordOf);
  if (vars.length > 2 || vars.some((v) => v === undefined)) {
    throw positionedError(cx, node,
      'emitter: a render loop takes plain item and index variables (`for item, i in items`) — destructuring loop ' +
      'variables have no factory-parameter reading here; destructure inside the body');
  }
  if (vars.length === 2 && vars[0] === vars[1]) {
    throw positionedError(cx, node,
      `emitter: a render loop cannot bind '${vars[0]}' as BOTH item and index — one name cannot hold two row facts; name them apart (\`for item, i in items\`)`);
  }
  for (const v of vars) {
    if (v.startsWith('__')) {
      throw positionedError(cx, node,
        `emitter: render loop variable '${v}' — double-underscore names are the compiler/runtime namespace inside ` +
        'render (factory scaffolding and injected helpers live there)');
    }
  }
  checkSetupLocalRefs(cx, iter, node);
  checkCrossScopeLocals(cx, iter, node);
  const itemVar = vars[0];
  let indexVar = vars[1] ?? null;
  if (indexVar === null) {
    // Pick an index name that collides with nothing: outer loop
    // vars, the item var, any `for` var or render local anywhere in
    // the body subtree (the nested factories thread it as a
    // positional parameter) — AND any candidate the body spells at
    // all: loop variables shadow tags, so an auto-picked `i` would
    // silently swallow an `<i>` element line.
    const used = new Set(loopVarNames(cx));
    used.add(itemVar);
    collectRenderBodyBindings(body, used);
    const spells = (x, name) => {
      const word = wordOf(x);
      if (word !== undefined) return word === name;
      const start = childStart(x);
      if (start < 0) return false;
      for (let i = start; i < x.length; i++) if (spells(x[i], name)) return true;
      return false;
    };
    for (const candidate of ['i', 'j', 'k', 'l', 'm', 'n']) {
      if (!used.has(candidate) && !spells(body, candidate)) {
        indexVar = candidate;
        break;
      }
    }
    indexVar = indexVar ?? `__rip_idx${cx.rstate.sink.loopStack.length}`;
  }
  const anchorVar = newRenderVar(cx, 'anchor');
  renderLine(cx, null, () => cx.b.emit(`${anchorVar} = document.createComment('for')`));
  const reactiveSource = renderReactive(cx, iter);
  const keyExpr = extractLoopKey(cx, body, node);
  const keySpan = keyExpr !== null ? (cx.rstate.keySpan ?? null) : null;
  if (keyExpr !== null) {
    checkSetupLocalRefs(cx, keyExpr, node);
    checkCrossScopeLocals(cx, keyExpr, node);
  }
  const rec = walkFactory(cx, body, 'loop', node, { itemVar, indexVar, reactiveSource, iter, node });
  if (keyExpr !== null) {
    // The keyFn emits in the ENCLOSING setup scope with (item, i)
    // params — a render local declared inside the loop BODY does
    // not exist there (a live keyFn compiled that way would throw
    // at mount). Checked before the row-derivation rule so the
    // diagnosis names the real problem.
    if (rec.locals.size > 0 && referencesNames(keyExpr, rec.locals, cx.stores)) {
      throw positionedError(cx, node,
        'emitter: a `key:` expression must be evaluable in the loop HEADER scope — it reads a render local declared ' +
        'inside the loop body, which lives in the row factory (derive the key from the item inline: `key: item.id`)');
    }
    // A key is the ROW's identity: a keyFn that never reads the
    // loop's item or index cannot be injective over the rows —
    // constant keys die at the runtime's duplicate-key rejection,
    // and an undeclared root (`key: missing.id`) is a mount-time
    // ReferenceError far from here.
    if (!referencesNames(keyExpr, new Set([itemVar, indexVar]), cx.stores)) {
      throw positionedError(cx, node,
        `emitter: a loop key must derive from the row — this \`key:\` expression never reads '${itemVar}'` +
        `${vars.length === 2 ? ` or '${indexVar}'` : ''} (a row-independent key cannot identify rows)`);
    }
  }
  const hasRef = rec.refs.length > 0;
  const sink = cx.rstate.sink;
  const outer = [...sink.loopStack.flatMap((v) => [v.itemVar, v.indexVar]), ...rec.hostParams];
  sink.setups.push({
    kind: 'raw',
    node, // a directive above the render loop rides its setup line
    fn: (pad) => emitLoopSetup(cx, pad, node, anchorVar, iter, rec, keyExpr, itemVar, indexVar, hasRef, outer, keySpan),
  });
  return anchorVar;
}

// `for` vars and render-local declarations anywhere in a subtree —
// the auto-index collision set.
function collectRenderBodyBindings(x, set) {
  const start = childStart(x);
  if (start < 0) return;
  if (isNode(x) && x[0] === 'loop' && isList(x[2])) {
    for (const v of x[2]) if (wordOf(v) !== undefined) set.add(wordOf(v));
  } else if (isNode(x) && x[0] === '=' && x.length === 4 && x[1].void !== true && wordOf(x[2]) !== undefined) {
    set.add(wordOf(x[2]));
  }
  for (let i = start; i < x.length; i++) collectRenderBodyBindings(x[i], set);
}

// The `key:` extraction: the pair lives on the FIRST renderable
// statement of the loop body — its direct attribute objects or its
// children block's top-level objects (the indented-attribute
// spelling). The pair is SUPPRESSED (never mutated out of the tree —
// the node-id join needs its subtree reachable) so it never emits:
// keys are reconcile identities, never DOM attributes.
function extractLoopKey(cx, body, loopNode) {
  const stmts = isBlock(body) ? body.slice(2) : [body];
  const first = stmts.find((s) => !isRenderBinding(s));
  if (!isStruct(first)) return null;
  const scanObject = (obj) => {
    for (let i = 2; i < obj.length; i++) {
      const pair = obj[i];
      if (isValuePair(pair) && wordOf(pair[2]) === 'key') {
        noteVocabulary(cx, 'render-channel', 'key', pair);
        // The word's own span, for the served record the loop setup
        // writes once the keyFn has emitted (the key's type lives there).
        cx.rstate.keySpan = cx.face.tsWordSpanIn(cx, 'key', pair);
        cx.rstate.suppressedPairs.add(pair);
        return pair[3];
      }
    }
    return null;
  };
  for (const arg of first.slice(2)) {
    if (isObjectShape(arg)) {
      const found = scanObject(arg);
      if (found !== null) return found;
    } else if (isChildren(arg) && isBlock(arg[2])) {
      for (const child of arg[2].slice(2)) {
        if (isObjectShape(child)) {
          const found = scanObject(child);
          if (found !== null) return found;
        }
      }
    }
  }
  return null;
}

// The threaded outer loop variables a nested block's factory and p()
// receive, as an echo: the names restate the enclosing factory's own
// params, so a rename of the loop variable drops their edits rather
// than refusing over them.
function emitOuterLoopArgs(cx, outer) {
  if (outer.length === 0) return;
  cx.b.emit(', ');
  cx.b.echo(() => cx.b.emit(outer.join(', ')));
}

// The conditional swap block. Teardown on scope close rides an
// `__ownerFrame().add(…)` disposer.
function emitCondSetup(cx, pad, markNode, node, anchorVar, thenRec, elseRec, hasRef, outer) {
  const self = cx.renderSelf ?? 'this';
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  // The swap's scaffold consts mint against every name the block
  // emits bare — the condition's reads and the threaded outer loop
  // variables. A loop variable named `anchor` or `show` must not be
  // captured by the scaffold (a fixed name would render the wrong
  // branch or throw a TDZ ReferenceError).
  const used = new Set([self, ...outer]);
  collectLeafNames(node[2], used);
  const anchor = mintName('anchor', used);
  const cur = mintName('currentBlock', used);
  const showing = mintName('showing', used);
  const show = mintName('show', used);
  const want = mintName('want', used);
  const leaving = mintName('leaving', used);
  const transition = runtimeName(cx, '__transition');
  const armLines = (rec) => {
    cx.b.emit(`${p3}  ${cur} = ${self}.${rec.name}(${self}`);
    emitOuterLoopArgs(cx, outer);
    cx.b.emit(');\n');
    cx.b.emit(`${p3}  ${cur}.c();\n`);
    cx.b.emit(`${p3}  if (${anchor}.parentNode) ${cur}.m(${anchor}.parentNode, ${anchor}.nextSibling);\n`);
    cx.b.emit(`${p3}  ${cur}.p(${self}`);
    emitOuterLoopArgs(cx, outer);
    cx.b.emit(');\n');
    cx.b.emit(`${p3}  if (${cur}._t) ${transition}(${cur}._first, ${cur}._t, 'enter', undefined);\n`);
  };
  const emitBody = () => {
    cx.b.emit(`${pad}{\n`);
    cx.b.emit(`${p2}const ${anchor} = ${anchorVar};\n`);
    cx.b.emit(`${p2}let ${cur}`);
    cx.face.tsScaffoldType(cx);
    cx.b.emit(' = null;\n');
    cx.b.emit(`${p2}let ${showing}`);
    cx.face.tsScaffoldType(cx);
    cx.b.emit(' = null;\n');
    cx.b.emit(`${p2}${runtimeName(cx, '__effect')}(() => {\n`);
    // A dynamic ref inside a branch writes its cell in m(): batch
    // the whole swap so observers see only the final cell value.
    if (hasRef) cx.b.emit(`${p3}${runtimeName(cx, '__batch')}(() => {\n`);
    cx.face.tsNarrowGuard(cx, 'line', p3);
    cx.b.emit(`${p3}const ${show} = !!(`);
    // $self fallback: a SWITCH lowers through this path with
    // markNode = the switch node, which has no 'condition' role —
    // without the $self wrap the discriminant's diagnostics fall
    // through to the render-body cover and land lines away from
    // the author's statement.
    mark(cx, markNode, '$self', () => mark(cx, markNode, 'condition', () => renderExpr(cx, node[2])));
    cx.b.emit(');\n');
    cx.b.emit(`${p3}const ${want} = ${show} ? 'then' : ${elseRec !== null ? "'else'" : 'null'};\n`);
    cx.b.emit(`${p3}if (${want} === ${showing}) return;\n`);
    cx.b.emit(`${p3}if (${cur}) {\n`);
    cx.b.emit(`${p3}  const ${leaving} = ${cur};\n`);
    cx.b.emit(`${p3}  if (${leaving}._t) { ${leaving}.f(); ${transition}(${leaving}._first, ${leaving}._t, 'leave', () => ${leaving}.d(true)); }\n`);
    cx.b.emit(`${p3}  else { ${leaving}.d(true); }\n`);
    cx.b.emit(`${p3}  ${cur} = null;\n`);
    cx.b.emit(`${p3}}\n`);
    cx.b.emit(`${p3}${showing} = ${want};\n`);
    cx.b.emit(`${p3}if (${want} === 'then') {\n`);
    armLines(thenRec);
    cx.b.emit(`${p3}}\n`);
    if (elseRec !== null) {
      cx.b.emit(`${p3}if (${want} === 'else') {\n`);
      armLines(elseRec);
      cx.b.emit(`${p3}}\n`);
    }
    if (hasRef) cx.b.emit(`${p3}});\n`);
    cx.b.emit(`${p2}});\n`);
    cx.b.emit(`${p2}${runtimeName(cx, '__ownerFrame')}().add(() => { if (${cur}) { ${cur}.d(true); ${cur} = null; } });\n`);
    cx.b.emit(`${pad}}\n`);
  };
  mark(cx, markNode, '$self', emitBody);
}

// The loop reconcile block. `__s` holds the row state __reconcile
// threads across runs; teardown destroys the live blocks on scope
// close.
function emitLoopSetup(cx, pad, node, anchorVar, iter, rec, keyExpr, itemVar, indexVar, hasRef, outer, keySpan = null) {
  const self = cx.renderSelf ?? 'this';
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  // The reconcile scaffold mints against the block's bare emissions:
  // the collection's and keyFn's reads, the loop's own variables
  // (keyFn params), and the threaded outer names.
  const used = new Set([self, itemVar, indexVar, ...outer]);
  collectLeafNames(iter, used);
  if (keyExpr !== null) collectLeafNames(keyExpr, used);
  const state = mintName('__s', used);
  const each = mintName('__b', used);
  mark(cx, node, '$self', () => {
    cx.b.emit(`${pad}{\n`);
    cx.b.emit(`${p2}const ${state}`);
    cx.face.tsScaffoldType(cx);
    cx.b.emit(' = { blocks: [], keys: [] };\n');
    cx.b.emit(`${p2}${runtimeName(cx, '__effect')}(() => {\n`);
    cx.b.emit(p3);
    if (hasRef) cx.b.emit(`${runtimeName(cx, '__batch')}(() => `);
    const guarded = cx.face.tsNarrowGuard(cx, hasRef ? 'expression' : 'statement');
    cx.b.emit(`${runtimeName(cx, '__reconcile')}(${anchorVar}, ${state}, `);
    const prevNarrowed = cx._narrowedReads;
    cx._narrowedReads = cx.face.tsNarrowedReadNames(cx);
    try { withExpression(cx, () => expr(cx, iter)); } finally { cx._narrowedReads = prevNarrowed; }
    cx.b.emit(`, ${self}, ${self}.${rec.name}, `);
    if (keyExpr !== null) {
      // The keyFn's item param takes the same element type as the
      // factory's, through the loop's thunk spelled from this scope's
      // own self (bare when the loop has none — an honest implicit
      // any). The index is the reconciler's counter.
      const keyItemType = cx.face.tsLoopItemTypeText(cx, rec.loopStack.at(-1), self);
      // The key function's parameter is the loop variable: it marks the
      // head's declaration of it, so a definition from the key's read
      // lands on `for person in people`.
      const headId = rowIdOf(cx, node);
      const headVars = headId !== null ? cx.stores.role(headId, 'vars') : null;
      const decl = headVars?.sourceStart != null ? cx.face.tsLeafSpansIn(cx, node[2], itemVar)[0] ?? null : null;
      cx.b.emit('(');
      if (decl) {
        // Marked, and RECORDED: this parameter is the loop binding's
        // declaration, so the editor's correction must reach it. The
        // marked path bypasses emitWordAt, which is where the record is
        // otherwise made.
        const at = cx.b.offset;
        cx.b.markSpan(headId, 'identifier', decl[0], decl[1], () => cx.b.emit(itemVar));
        cx.loopVars.push([at, cx.b.offset]);
        cx.loopVarDecls.push({ span: [at, cx.b.offset], owner: rec, which: 'item' });
      } else cx.b.emit(itemVar);
      cx.face.tsEchoType(cx, keyItemType);
      cx.b.emit(`, ${indexVar}`);
      cx.face.tsScaffoldType(cx, 'index');
      cx.b.emit(') => ');
      // The keyFn's binding frame carries loopVars too: its body reads
      // the loop's own variables, and it is the one generated
      // manifestation of the binding that maps back to the loop HEAD —
      // without it the token correction reaches every position but the
      // binding's own.
      cx.rframes.push({
        reactive: new Set(), bound: new Set([itemVar, indexVar]), block: true, loopVars: new Set([itemVar, indexVar]),
        loopBindings: new Map([[itemVar, { owner: rec, which: 'item' }], [indexVar, { owner: rec, which: 'index' }]]),
      });
      try {
        withExpression(cx, () => {
          const wrap = needsGrouping(keyExpr, 'operand') || isObjectShape(keyExpr);
          // The `key:` word answers the key's own type, read off the
          // served position around the expression — the same technique
          // a bind uses: the typed position is the expression, and the
          // word is the channel that spends it (RULINGS.md, `key:` in a
          // render loop).
          const gen = cx.face.tsServedValue(cx, '__key', () => {
            if (wrap) cx.b.emit('(');
            expr(cx, keyExpr);
            if (wrap) cx.b.emit(')');
          });
          cx.face.tsNoteIntrinsic(cx, keySpan, 'key', gen);
        });
      } finally {
        cx.rframes.pop();
      }
    } else {
      cx.b.emit('null');
    }
    emitOuterLoopArgs(cx, outer);
    cx.b.emit(')');
    if (hasRef) cx.face.tsNarrowGuardClose(cx, guarded);
    if (hasRef) cx.b.emit(')');
    cx.b.emit(';\n');
    cx.b.emit(`${p2}});\n`);
    cx.b.emit(`${p2}${runtimeName(cx, '__ownerFrame')}().add(() => { for (const ${each} of ${state}.blocks) { try { ${each}.d(true); } catch {} } ${state}.blocks = []; ${state}.keys = []; ${state}.items = []; });\n`);
    cx.b.emit(`${pad}}\n`);
  });
}

// A block factory as a class method: `create_block_N(ctx, …)`
// returning the runtime's handle. Effects created in p() land on a
// fresh nested owner frame (disposed on the next patch and on d);
// p() re-binds the factory params so create-phase closures track the
// current row. Refs write in m() after insertion and compare-and-clear
// in d(detaching) — batched, so parent subscribers see one flush.
export function emitFactory(cx, rec, ind, renderNode) {
  const pad = '  '.repeat(ind + 1);
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  const p4 = p3 + '  ';
  const { self, frameVar, ownerVar } = rec;
  const headerParams = [self, ...rec.paramNames];
  const hasFrame = rec.setups.length > 0;
  // The p() re-bind params mint against everything the factory
  // binds or spells, the minted scaffold included — a body
  // referencing `__item` (a module binding) must not be captured.
  const used = new Set([...rec.bindings, ...rec.locals, ...rec.vars, self, frameVar, ownerVar]);
  if (rec.kidsVar !== null) used.add(rec.kidsVar);
  collectLeafNames(rec.stmts, used);
  const pParams = [self, ...rec.paramNames.map((n) => mintName(`__${n}`, used))];
  // The d() kids-unmount loop's binders.
  const kidC = rec.kidsVar !== null ? mintName('__c', used) : null;
  const kidE = rec.kidsVar !== null ? mintName('__e', used) : null;
  const needsP = !rec.isStatic;
  // The face types the factory's self param `: this` — every call
  // site passes the component instance — so user expressions inside
  // the block body type-check against the real member surface. The
  // handle's p() is an object-literal method where a `this` type is
  // illegal, so a face-only alias carries the instance type in. Loop
  // item params take their loop's element type through its thunk
  // (tsLoopItemTypeText; bare where the loop has none — an implicit
  // `any` the strict gauge keeps reporting), index params are the
  // reconciler's counter, and the c/m/p/d plumbing plus the block's
  // node slots stay explicit `any` (tsScaffoldType's posture: scaffold
  // state, not user code).
  const types = cx.face.tsFactoryTypes(cx, rec, used);
  // A loop-derived param marks with ITS loop's node, so a diagnostic
  // on it (an uninferrable item's implicit any) maps to the loop head
  // the author wrote — the line a directive there governs — never to
  // the render statement the factory's outer cover would collapse it
  // onto. Its type text is an echo: an error there restates the
  // iterable's own, which reports at the reconcile call.
  const paramNodes = new Map();
  rec.loopStack.forEach((entry) => {
    if (entry.node !== undefined) {
      paramNodes.set(entry.itemVar, entry.node);
      paramNodes.set(entry.indexVar, entry.node);
    }
  });
  // A loop variable's DECLARATION is the `for` head's own occurrence of
  // it; the factory parameter that carries it marks that span, so a
  // definition from a body read lands on `for person in people`.
  const declSpans = new Map();
  for (const entry of rec.loopStack) {
    const id = entry.node ? rowIdOf(cx, entry.node) : null;
    const r = id !== null ? cx.stores.role(id, 'vars') : null;
    if (r?.sourceStart == null) continue;
    for (const v of [entry.itemVar, entry.indexVar]) {
      if (typeof v !== 'string' || declSpans.has(v)) continue;
      const hit = cx.face.tsLeafSpansIn(cx, entry.node[2], v)[0];
      if (hit !== undefined) declSpans.set(v, { id, start: hit[0], end: hit[1], owner: entry.owner, which: v === entry.itemVar ? 'item' : 'index' });
    }
  }
  const emitTypedParams = (names, typeOf) => {
    names.forEach((n, i) => {
      if (i > 0) cx.b.emit(', ');
      const emitOne = () => {
        const decl = declSpans.get(n);
        if (decl) {
          // The span still joins `loopVars`, which the editor reads to
          // retype this occurrence: the factory parameter IS the loop
          // variable's declaration, and the author declared a loop
          // variable, not a parameter.
          const at = cx.b.offset;
          cx.b.markSpan(decl.id, 'identifier', decl.start, decl.end, () => cx.b.emit(n));
          if (isRenderLoopName(cx, n)) cx.loopVars.push([at, cx.b.offset]);
          if (decl.owner !== undefined) cx.loopVarDecls.push({ span: [at, cx.b.offset], owner: decl.owner, which: decl.which });
        } else emitWordAt(cx, n, null);
        if (typeOf !== undefined) cx.face.tsEchoType(cx, typeOf(n, i));
      };
      const owner = paramNodes.get(n);
      if (owner !== undefined) mark(cx, owner, '$self', emitOne);
      else emitOne();
    });
  };
  if (rec.kind === 'loop') cx.face.tsIterThunk(cx, rec, types, pad);
  mark(cx, renderNode, '$self', () => {
    withRecordContext(cx, rec, () => {
      cx.b.emit(`${pad}${rec.name}(`);
      emitTypedParams(headerParams, types?.header);
      cx.b.emit(') {\n');
      if (needsP) cx.face.tsFactoryAlias(cx, types, p2, self);
      if (rec.vars.size > 0) {
        cx.b.emit(`${p2}let `);
        [...rec.vars].forEach((v, i) => {
          if (i > 0) cx.b.emit(', ');
          cx.b.emit(v);
          cx.face.tsScaffoldType(cx);
        });
        cx.b.emit(';\n');
      }
      if (rec.kidsVar !== null) {
        cx.b.emit(`${p2}let ${rec.kidsVar}`);
        cx.face.tsScaffoldType(cx, 'list');
        cx.b.emit(' = [];\n');
      }
      if (hasFrame) {
        cx.b.emit(`${p2}let ${frameVar}`);
        cx.face.tsScaffoldType(cx);
        cx.b.emit(';\n');
      }
      cx.b.emit(`${p2}return {\n`);
      if (rec.isStatic) cx.b.emit(`${p3}_s: true,\n`);
      // c(): build the block's nodes, detached.
      cx.b.emit(`${p3}c() {\n`);
      cx.face.tsNarrowGuard(cx, 'line', p4);
      const prevReads = cx._narrowedReads;
      cx._narrowedReads = cx.face.tsNarrowedReadNames(cx);
      try { replayCreates(cx, rec, p4); } finally { cx._narrowedReads = prevReads; }
      const nodes = blockNodes(cx, rec);
      // The handle's `_first`/`_t` slots write onto the object
      // literal from inside its own methods — the face casts `this`
      // (the literal's contextual type has only c/m/p/d; the slots
      // are the handle contract's, read as `any` everywhere else).
      cx.b.emit(p4);
      cx.face.tsCast(cx, () => cx.b.emit('this'));
      cx.b.emit(`._first = ${nodes[0]};\n`);
      cx.b.emit(`${p3}},\n`);
      // m(): insert before the anchor; dynamic refs write AFTER
      // insertion so no subscriber observes a detached node.
      cx.b.emit(`${p3}m(target`);
      cx.face.tsScaffoldType(cx);
      cx.b.emit(', anchor');
      cx.face.tsScaffoldType(cx);
      cx.b.emit(') {\n');
      for (const child of nodes) cx.b.emit(`${p4}if (target) target.insertBefore(${child}, anchor);\n`);
      for (const r of rec.refs) {
        cx.b.emit(p4);
        // The same typed channel the class road wears: the cell
        // bytes wrap in the TS-only `__ripRefCell('<tag>', …)` call
        // and the write casts to the wrap's return (the tag's
        // element, nullable) — a dynamic ref checks exactly like a
        // static one.
        mark(cx, r.node, '$self', () => {
          emitRefWrite(cx, self, r.leaf, r.name, r.elVar, r.typed, r.site);
          cx.b.emit(';');
        });
        cx.b.emit('\n');
      }
      cx.b.emit(`${p3}},\n`);
      // p(): re-bind the row, then dispose-and-recreate the patch
      // frame's effects under the owner push. A re-bind param is the
      // same row datum as the header param it writes into, so its
      // face type is `typeof` that param — one hole reports once
      // when the header param stayed bare, never twice. A static
      // block's p() takes no params: the runtime never calls it
      // (`_s` gates every call), and a parameter spelled with the
      // author's loop-variable name would be a second, unread
      // declaration of that variable, faded onto the `for` head.
      cx.b.emit(`${p3}p(`);
      if (needsP) emitTypedParams(pParams, types?.rebind);
      cx.b.emit(') {\n');
      if (needsP && rec.paramNames.length > 0) {
        cx.b.emit(p4);
        cx.b.echo(() => cx.b.emit(rec.paramNames.map((n, i) => `${n} = ${pParams[i + 1]};`).join(' ')));
        cx.b.emit('\n');
      }
      if (hasFrame) {
        cx.b.emit(`${p4}if (${frameVar}) ${frameVar}.dispose();\n`);
        cx.b.emit(`${p4}const ${ownerVar} = ${runtimeName(cx, '__pushOwner')}(${frameVar} = ${runtimeName(cx, '__ownerFrame')}());\n`);
        cx.b.emit(`${p4}try {\n`);
        replaySetups(cx, rec, p4 + '  ');
        cx.b.emit(`${p4}} finally { ${runtimeName(cx, '__popOwner')}(${ownerVar}); }\n`);
      }
      cx.b.emit(`${p3}},\n`);
      // f(): the block's effects die now while its DOM outlives them
      // through a leave transition, so no binding re-runs against
      // the state that dismissed the block. Branch handles only —
      // the swap is the one caller.
      if (rec.kind === 'branch') {
        cx.b.emit(`${p3}f() {`);
        if (hasFrame) cx.b.emit(` if (${frameVar}) { ${frameVar}.dispose(); ${frameVar} = null; }`);
        cx.b.emit(` },\n`);
      }
      // d(): child components unmount FIRST (the child cascade runs
      // while the block's effects are still live),
      // effects die with the frame, refs clear (real destroys only
      // — a keyed move re-inserts through m() without d()), the DOM
      // detaches.
      cx.b.emit(`${p3}d(detaching`);
      cx.face.tsScaffoldType(cx);
      cx.b.emit(') {\n');
      if (rec.kidsVar !== null) {
        cx.b.emit(`${p4}for (const ${kidC} of ${rec.kidsVar}) { try { ${kidC}.unmount?.({removeDOM: detaching}); } catch (${kidE}) { console.error('[Rip] factory child unmount error:', ${kidE}); } }\n`);
        cx.b.emit(`${p4}${rec.kidsVar} = [];\n`);
      }
      if (hasFrame) cx.b.emit(`${p4}if (${frameVar}) { ${frameVar}.dispose(); ${frameVar} = null; }\n`);
      if (rec.refs.length > 0) {
        cx.b.emit(`${p4}if (detaching) ${runtimeName(cx, '__batch')}(() => {\n`);
        for (const r of rec.refs) {
          cx.b.emit(`${p4}  ${runtimeName(cx, '__detachRef')}(${self}.${r.name}, ${r.elVar});\n`);
        }
        cx.b.emit(`${p4}});\n`);
      }
      for (const child of nodes) cx.b.emit(`${p4}if (detaching) ${runtimeName(cx, '__detach')}(${child});\n`);
      cx.b.emit(`${p3}}\n`);
      cx.b.emit(`${p2}};\n`);
      cx.b.emit(`${pad}}\n`);
    });
  });
}

// A transition directive (`~name` → `__transition__: "name"`): legal
// exactly where a working enter/leave phase exists — the FIRST
// top-level element of a conditional branch, whose node is the
// block's _first (what the swap's __transition calls animate):
// anywhere else the directive would be inert, so it rejects.
export function renderTransition(cx, el, pair, value) {
  const R = cx.rstate;
  const slot = R.transitionSlot;
  if (slot === null || slot.record !== R.sink || slot.el !== el) {
    const where = R.sink.kind === 'class'
      ? 'a static element'
      : R.sink.kind === 'loop'
        ? 'a loop body — the reconciler has no enter/leave phase for rows'
        : "a nested position — the swap animates the branch's FIRST node, so a deeper directive would animate an " +
          'element it does not name';
    throw positionedError(cx, pair,
      `emitter: a transition (\`~name\`) runs where a conditional branch enters or leaves, and this directive sits on ${where}; ` +
      'put it on the FIRST top-level element of an if/else branch', cx.rstate.node);
  }
  const word = wordOf(value);
  if (word === undefined || !(word.startsWith('"') || word.startsWith("'"))) {
    throw positionedError(cx, pair,
      'emitter: a transition takes a literal name (`~fade`) — computed transition names have no reading', cx.rstate.node);
  }
  const name = word.replace(/^["']|["']$/g, '');
  renderLine(cx, pair, () => {
    // The handle-slot write's face cast (the `_first` twin above).
    cx.face.tsCast(cx, () => cx.b.emit('this'));
    cx.b.emit(`._t = "${name}"`);
  });
}

// `ref: cell` — bind the live element into a WRITABLE state cell
// (the signal object, never its .value). Static refs write in _create
// (the subtree is connected before any effect first runs —
// glitch-free) and clear through _refCleanups on unmount; dynamic refs
// ride the factory's m()/d().
export function renderRef(cx, el, pair, value, site) {
  const word = wordOf(value);
  const refName = word !== undefined && isIdentifierName(word) ? word : null;
  if (refName === null) {
    throw positionedError(cx, pair,
      'emitter: ref: expects a state cell — declare `el := null` then write `ref: el`', cx.rstate.node);
  }
  const kind = cx.rstate.frame.members.get(refName);
  if (kind !== 'state' && kind !== 'prop') {
    throw positionedError(cx, pair, kind !== undefined
      ? `emitter: ref: target '${refName}' is not a writable state cell — declare it with ':=' (computed '~=' and ` +
        "readonly '=!' members can't hold a ref)"
      : `emitter: ref: target '${refName}' must be a state cell declared with ':=' (e.g. \`${refName} := null\`)`,
      cx.rstate.node);
  }
  const typed = cx.face.tsRefTarget(cx, el, pair, refName);
  if (cx.rstate.sink.kind === 'class') {
    renderLine(cx, pair, () => emitRefWrite(cx, 'this', value, refName, el, typed, site));
    renderLine(cx, pair, () => {
      // The ref NAME maps to its own token on the TS face; JS spells the
      // same bytes plain.
      cx.b.emit(`(this._refCleanups ??= []).push(() => ${runtimeName(cx, '__detachRef')}(this.`);
      emitLeaf(cx, value, refName);
      cx.b.emit(`, ${el}))`);
    });
  } else {
    cx.rstate.sink.refs.push({ name: refName, leaf: value, elVar: el, node: pair, typed, site });
  }
}

// A ref's cell write, `<self>.<name>.value = <el>`. The NAME claims its
// exact row and joins the value-first channel: hover at `ref: inputEl`
// answers the binding's own element type, never the container wrapper
// (RULINGS.md, the ref-name row); the TS face types the write
// (tsRefWrite).
function emitRefWrite(cx, self, leaf, name, elVar, typed, site) {
  cx.face.tsRefWrite(cx, typed, site, elVar, () => {
    cx.b.emit(`${self}.`);
    cx.face.tsNoteValueRead(cx, emitLeaf(cx, leaf, name));
  });
}

// Two-way binding (`value <=> target` → `__bind_value__: target`):
// one effect pushes container → element, one listener pushes
// element → container. Checked binds on change via
// e.target.checked; number/range inputs read
// valueAsNumber; everything else (text, textarea, select) binds on
// input via e.target.value. Chain targets notify their root
// container with `.touch?.()` (a nested write changes no container
// identity).
export function renderBind(cx, el, pair, prop, value, objExpr, site) {
  checkBindTarget(cx, pair, value);
  noteRowClosure(cx, value);
  let inputType = null;
  for (const p of objExpr.slice(2)) {
    const key = p.length === 4 ? wordOf(p[2]) : undefined;
    if ((key === 'type' || key === '"type"') && wordOf(p[3]) !== undefined) {
      inputType = wordOf(p[3]).replace(/^["']|["']$/g, '');
    }
  }
  let event, accessor;
  if (prop === 'checked') {
    event = 'change';
    accessor = 'target.checked';
  } else {
    event = 'input';
    accessor = inputType === 'number' || inputType === 'range' ? 'target.valueAsNumber' : 'target.value';
  }
  renderEffect(cx, pair, () => {
    cx.b.emit(`${el}.`);
    // The `<=>` target's ruled hover is served from this record: the word
    // is a channel word the census declines, and the record names where
    // its type stands — here the element property the bind writes.
    const span = emitLeafAs(cx, pair[2], prop);
    cx.b.emit(' = ');
    // The channel's type is the CELL's, not the element's (docs/TYPES.md:
    // a `<=>` write is typed at the cell), and the element receiver here is
    // a scaffold local with no type to read. So the record points at the
    // served position around the bound expression, whose type is what
    // flows both ways.
    const gen = cx.face.tsServedValue(cx, '__bind', () => withExpression(cx, () => expr(cx, value)));
    cx.face.tsNoteIntrinsic(cx, span, 'bind', gen, prop);
    if (prop === 'value') cx.b.emit(" ?? ''");
    cx.b.emit(';');
  }, value);
  const touch = bindRootTouch(cx, value);
  const ev = eventParamName(value);
  renderLine(cx, pair, () => {
    // The bind's write-back listener is lowering-internal, correct
    // by construction — its param stays explicit `any`.
    cx.b.emit(`${el}.addEventListener('${event}', (${ev}`);
    cx.face.tsEventParam(cx, el, event);
    cx.b.emit(') => { ');
    // The write-back's left-hand side is the pair's relation site: a
    // cell that cannot hold what the element returns draws TS2322
    // there. The target is a verified writable member (checkBindTarget),
    // so no complaint of its own covers the whole span — a chain's
    // missing member reports on that member alone.
    const targetStart = cx.b.offset;
    withExpression(cx, () => expr(cx, value));
    site([targetStart, cx.b.offset]);
    cx.b.emit(` = ${ev}.${accessor};`);
    if (touch !== null) {
      cx.b.emit(' ');
      touch();
      cx.b.emit('.touch?.();');
    }
    cx.b.emit(' })');
  });
}

// The bind target's loudness fork: the target must be ASSIGNABLE and
// reactive-rooted where a container exists.
function checkBindTarget(cx, pair, value) {
  const reject = (msg) => {
    throw positionedError(cx, pair, msg, cx.rstate.node);
  };
  const word = wordOf(value);
  if (word !== undefined) {
    if (!isIdentifierName(word)) {
      reject('emitter: a two-way binding (`<=>`) needs an assignable target — a literal cannot receive the input');
    }
    const kind = renderVarKind(cx, word, pair);
    if (kind !== null) {
      reject(`emitter: a two-way binding cannot target a ${kind === 'local' ? 'render local' : 'loop variable'} — ` +
        'the write would land on a factory parameter and reach nothing; bind a state member or a chain into row data');
    }
    const r = resolveBareRead(cx, word);
    if (r === 'member-reactive' && cx.rstate.frame.members.get(word) === 'computed') {
      reject(`emitter: '<=>' targets '${word}', a computed ('~=') member — a derived value has no writable ` +
        "container (its .value is get-only); bind the state it derives from");
    }
    if (r === 'reactive' || r === 'member-reactive') return;
    if (r === 'member') {
      reject(`emitter: '<=>' targets '${word}', a plain (\`=\`) member — writes would never notify and the display ` +
        "would never update; declare it with ':='");
    }
    reject(`emitter: '<=>' targets '${word}', which is not declared — declare a state member (\`${word} := ""\`) to bind it`);
  }
  const field = thisField(value);
  if (field !== null) {
    if (memberIsReactive(cx, field) && cx.rstate.frame.members.get(field) === 'computed') {
      reject(`emitter: '<=>' targets '@${field}', a computed ('~=') member — a derived value has no writable ` +
        'container; bind the state it derives from');
    }
    if (memberIsReactive(cx, field)) return;
    if (cx.rstate.frame.members.has(field)) {
      reject(`emitter: '<=>' targets '@${field}', a non-reactive member — writes would never notify; declare it with ':='`);
    }
    reject(`emitter: '<=>' targets '@${field}', which is not a declared member`);
  }
  if (optionalGuard(value) !== null) {
    reject('emitter: a two-way binding target cannot carry optional links — the write form would be invalid JS');
  }
  if (isNode(value) && (value[0] === '.' || value[0] === '[]') && value.length === 4) return;
  reject('emitter: a two-way binding (`<=>`) needs an assignable target — a state member or a member/index chain');
}

// The root container a chain-target bind notifies: a reactive
// member (`this.history…`) or a module reactive name. Simple
// targets notify through their own container write — no touch.
function bindRootTouch(cx, value) {
  if (wordOf(value) !== undefined) return null;
  if (isNode(value) && value[0] === '.' && value.length === 4 && wordOf(value[2]) === 'this') return null;
  let n = value;
  while (isNode(n) && (n[0] === '.' || n[0] === '[]') && n.length === 4) {
    const name = thisField(n);
    if (name !== null) {
      if (memberIsReactive(cx, name)) return () => cx.b.emit(`${cx.renderSelf ?? 'this'}.${name}`);
      return null;
    }
    n = n[2];
  }
  const name = wordOf(n);
  if (name !== undefined) {
    if (renderVarKind(cx, name) !== null) return null;
    const r = resolveBareRead(cx, name);
    if (r === 'member-reactive') return () => cx.b.emit(`${cx.renderSelf ?? 'this'}.${name}`);
    if (r === 'reactive') return () => cx.b.emit(name);
  }
  return null;
}

// A user-SPELLED `__bind_x__:` key rejects — the key is the
// compiler's channel for the `<=>` rewrite. The rewrite renames the
// LHS token IN PLACE, so a minted key's recorded span still spells
// the user's own word; a key span that spells `__bind_` was typed
// by the user. Completions scrub the `__` namespace, so accepting the
// spelled form would be an invisible second spelling.
export function checkUserSpelledBind(cx, pair) {
  const id = rowIdOf(cx, pair);
  const row = id !== null ? cx.stores.role(id, 'key') : null;
  if (!row || row.sourceStart == null || cx.b.source === null) return;
  if (cx.b.source.slice(row.sourceStart, row.sourceEnd).startsWith('__bind_')) {
    throw positionedError(cx, pair,
      "emitter: '__bind_…__:' is the compiler's two-way-binding channel — spell the binding `name <=> container` " +
      '(`__`-prefixed names are the compiler/runtime namespace)', cx.rstate.node);
  }
}

