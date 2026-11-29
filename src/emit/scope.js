// Statement lists and scopes: pattern names, erased statements, the
// analysis-driven hoist and its line, temporaries, and the control
// context loops and functions open.

import { isNode, isNone, wordOf } from '../sexpr.js';
import { isErasedStmt, isTypedWrapper } from './tree.js';
import { mark, positionedError, roleRow, rowIdOf } from './core.js';

// Every name bound by a destructuring pattern (array/object targets,
// nested patterns, defaults, rests). Elisions bind nothing. Analysis
// has already rejected every pattern that cannot bind
// (analyze.js's patternNames), so this only collects.
export function patternNames(cx, p, out = []) {
  const word = wordOf(p);
  if (word !== undefined) { out.push(word); return out; }
  if (!isNode(p) || isNone(p)) return out;
  const [h, a] = p;
  if (h === 'array') for (let i = 2; i < p.length; i++) patternNames(cx, p[i], out);
  else if (h === 'object') {
    for (let i = 2; i < p.length; i++) {
      const pair = p[i];
      if (pair[0] === ':' && pair[1].void !== true) patternNames(cx, pair[1].shorthand === true ? pair[2] : pair[3], out);
      else if ((pair[0] === '=' && pair[1].void !== true) || pair[0] === '...') patternNames(cx, pair[2], out);
    }
  } else if (h === 'rest' || h === '...' || h === 'default' || (h === '=' && a.void !== true) ||
    h === 'cast' || h === 'satisfies' || h === 'typed-var') patternNames(cx, p[2], out);
  return out;
}

// True for an object or array destructuring pattern node.
export function isPattern(x) {
  return isNode(x) && (x[0] === 'object' || x[0] === 'array');
}

// A module carries ONE default export; the second rejects here —
// the emitted module would fail to instantiate, which is the loud
// error in the wrong place.
export function rejectDuplicateDefault(cx, stmts) {
  let seen = null;
  for (const s of stmts) {
    if (!isNode(s) || s[0] !== 'export-default') continue;
    if (seen !== null) {
      throw positionedError(cx, s, "emitter: duplicate 'export default' — a module has exactly one default export", seen);
    }
    seen = s;
  }
}

// The module's class-DECLARATION names (`class Box`, exported or
// not). Interface merging joins a same-module interface only to a
// class declaration — an expression-form class (`A = class`) binds a
// variable, which no interface merges with.
export function classDeclNames(stmts) {
  const out = new Set();
  for (const s of stmts) {
    if (!isNode(s)) continue;
    const t = s[0] === 'export' && isNode(s[2]) ? s[2] : s;
    const name = t[0] === 'class' ? wordOf(t[2]) : undefined;
    if (name !== undefined) out.add(name);
  }
  return out;
}

// Whole statements that ERASE — `type`/`interface` declarations
// (["type-decl", {}, type]), bare typed forward declarations (the typed-var
// wrapper in statement position), and bodiless typed-def OVERLOAD
// signatures (["def-sig", {}, name, params, type] — read only by
// declaration emission) — compile to NOTHING. The emission-path filter:
// live statements come back, and each erased one records zero-width
// cover rows at the current output position, so its source span still
// resolves through bestAtSource. An overload signature is COHERENT only
// when a def of the same name follows it in the same statement list — a
// sig with no implementation would ship a phantom declaration (its
// erasure leaves nothing to back it), so it rejects here instead.
//
// TS-face side channel: a def-sig registers on its implementing def
// (pendingSigs — the def's emission prints the overload rows
// adjacent to itself). Each statement comes back in the dialect the
// caller handed it in.
export function liveStmts(cx, list) {
  const live = [];
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (isErasedStmt(s)) {
      if (s[0] === 'def-sig') {
        const name = wordOf(s[2]);
        const impl = list
          .slice(i + 1)
          .map((later) => (isNode(later) && later[0] === 'export' ? later[2] : later))
          .find((later) => isNode(later) && later[0] === 'def' && later.length === 5 && wordOf(later[2]) === name);
        if (!impl) {
          throw positionedError(cx, s,
            `emitter: overload signature 'def ${name}' has no implementation — ` +
            `a bodiless typed def must be followed by 'def ${name}' with a body in the same block`,
          );
        }
        cx.face.tsQueueOverloadSig(cx, impl, s);
      }
      erasedRows(cx, s);
    } else {
      live.push(s);
    }
  }
  return live;
}

// Zero-width mapping rows for an erased statement, anchored at the
// current output offset: the honest record that this span emits
// nothing here (mappingKind 'cover' by construction — the empty
// emitted slice never equals the source).
function erasedRows(cx, stmt) {
  mark(cx, stmt, '$self', () => {});
  const roles =
    stmt[0] === 'type-decl' ? ['declaration'] :
    stmt[0] === 'def-sig' ? ['name', 'params', 'returnType', 'typeParams'] :
    ['target', 'annotation'];
  for (const role of roles) mark(cx, stmt, role, () => {});
}

// Does an enclosing scope declare `name`? Function and program scopes
// answer through cx.scopes (hoists, parameters, imports, const
// declarations); a block that heads its own bindings (a loop's
// variables, a catch binding) pushes no scope and answers through its
// binding-only reactive frame.
export function inScope(cx, name) {
  return cx.scopes.some((s) => s.has(name)) ||
    cx.rframes.some((f) => f.block === true && f.bound.has(name));
}

// Index analysis's facts — hoists, field plans, reactive frames,
// predicate bits, module bindings, type-only imports, app accessors, and
// the component and class models — for each scope to find as it emits.
export function useAnalysis(cx, facts) {
  cx.facts.predicates = facts.predicateBits;
  cx.facts.schemaBound = facts.schemaBound;
  cx.facts.moduleBound = facts.moduleBound;
  cx.facts.typeOnlyImports = facts.typeOnlyImports;
  cx.facts.appAccessors = facts.appAccessors;
  cx.facts.components = facts.components;
  cx.facts.classes = facts.classes;
  for (const h of facts.hoists) {
    if (h.list === null) cx.facts.programHoist = h;
    else if (h.key !== null) {
      if (cx.facts.hoists.has(h.key)) throw new Error('emitter: two hoisting scopes share a statement');
      cx.facts.hoists.set(h.key, h);
    }
  }
  for (const f of facts.fieldPlans) cx.facts.fieldPlans.set(cx.stores.idOf(f.value), f);
  for (const f of facts.scopes) {
    if (f.checkOnly) continue;
    const first = f.ownerId === null ? f.stmtIds.find((id) => id !== null) : undefined;
    const key = f.ownerId !== null ? `o${f.ownerId}` : first !== undefined ? `s${first}` : null;
    if (key === null) continue;
    if (cx.facts.frames.has(key)) throw new Error('emitter: two scopes share a frame key');
    cx.facts.frames.set(key, f);
  }
}

// A function scope's hoist: its entries — the targets analysis found
// no enclosing scope binding and the temps its chains and reference
// plans need, by name — less the targets that declare in place, and
// every name the scope declares, its parameters' included. `facts`
// defaults to the scope whose statement list is `stmts`.
export function scopedHoist(cx, stmts, params = [], facts = hoistOf(cx, stmts)) {
  const node = factNodes(cx, stmts, facts?.first);
  let entries = hoistEntries(cx, facts, node);
  const names = new Set(entries.map(([n]) => n));
  for (const p of params) for (const n of patternNames(cx, p)) names.add(n);
  entries = applyDeclareInPlace(cx, entries, facts, node);
  cx.face.tsAttachSchemaConsts(cx, entries, stmts);
  return { entries, names };
}

// The facts of the scope whose statement list is `stmts`, found by the
// list's first node with an id: a statement belongs to one scope. A
// list of words alone hoists nothing.
export function hoistOf(cx, stmts) {
  for (const s of stmts) {
    const id = rowIdOf(cx, s);
    if (id === null) continue;
    const facts = cx.facts.hoists.get(id);
    if (facts === undefined) throw new Error('emitter: a scope hoists that analysis never met');
    return facts;
  }
  return null;
}

// The node a fact names, among the nodes of `list` that emit: a
// lowering that re-reads a subtree (optionalAssign's key) emits a copy,
// whose nodes alias the originals' ids, and the copy's temps and
// declarations are its own. `first` is the node the facts key by.
export function factNodes(cx, list, first) {
  const own = (x) => x;
  if (first == null || list.some((s) => s === first)) return own;
  const copy = new Map();
  const walk = (x) => {
    if (!Array.isArray(x)) return;
    const id = rowIdOf(cx, x);
    if (id !== null && !copy.has(id)) copy.set(id, x);
    for (const el of x) walk(el);
  };
  for (const s of list) walk(s);
  return (x) => {
    const node = copy.get(cx.stores.idOf(x));
    if (node === undefined) throw new Error('emitter: an analysis fact names a node the copied scope lacks');
    return node;
  };
}

// A scope's hoist entries, by name: its targets, then the temps its
// chains and reference plans need. The temps mint here, in the order
// analysis lists them, as the scope begins to emit.
export function hoistEntries(cx, facts, node = (x) => x) {
  const entries = [];
  if (facts === null) return entries;
  for (const [name, decl] of facts.entries) entries.push([name, node(decl), 'target']);
  for (const mid of facts.chains) {
    const n = node(mid);
    entries.push([chainTemp(cx, n), n, '$self']);
  }
  pushPlanTemps(cx, entries, facts.plans, node);
  if (entries.length > 1) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  cx.face.tsHoistEntries(cx, entries, facts, node);
  return entries;
}

// ---- Declare-in-place --------------------------------------------
//
// A hoisted binding with no initializer is an evolving `let` to
// TypeScript: wrong-typed reassignment is never an error, `typeof`
// reads `undefined`, and a write-only local hovers `any` — the
// declaration/initialization split suppresses everything a real
// initializer would teach the checker. For the names analysis's
// declare-in-place scan proves safe, the emitter therefore declares
// AT the first write (`let x = …`) instead of hoisting — in BOTH
// faces identically, so strip-parity holds by construction.
//
// Safe means unobservable: the name's textually first occurrence IS
// that write (values walk before targets, so a self-referential
// first write disqualifies itself), the write is a statement of the
// declaring scope or of a block laid out in place below it whose
// every occurrence the block holds, and no occurrence of the name
// sits inside a hoisted `def`. A direct read or an earlier closure's
// read is textually before the write; a function expression, class,
// or component textually AFTER the write cannot run before it; a
// hoisted `def` is the ONE construct callable from above its own
// statement, so any name its body touches keeps the hoist. The block
// rules are analyze.js's (`inPlace`).
//
// A destructuring pattern declares in place under the same rules,
// decided per STATEMENT: `let {a, b} = v` binds all of its names or
// none, so every name the pattern binds must qualify, and the pattern
// must be one a `let` can spell — plain names only, a rest last, no
// member element. A name such a pattern declares
// takes no annotation from a later write: TypeScript annotates a
// pattern only whole, so the annotation would have no manifestation,
// and the emitter rejects the write instead — the honest spelling
// renames the element and declares the typed name from it. Split from
// its declaration a pattern is an assignment EXPRESSION to
// TypeScript: a shorthand element is an object-literal property whose
// type is the evolving base, a rest element never narrows, and an
// array literal loses the tuple the binding pattern would keep — so
// the hoisted form hovers `(property) name: any` at the very
// position that declares the name.
//
// The decisions land in `declaresInPlace` and `inlineOwners` (the
// Context's), which assign() reads.

// Take a scope's targets that declare in place off its hoist line, and
// register each one's declaring statement in declaresInPlace for
// assign(). A declare-in-place name is still scope-declared, so callers
// build the scope's names before this.
export function applyDeclareInPlace(cx, entries, facts, node = (x) => x) {
  if (facts === null || facts.facts === null) return entries;
  const scan = facts.captures;
  const ownerToDecl = new Map();
  const kept = entries.filter(([name, , role]) => {
    if (role !== 'target' || !scan.get(name)?.inPlace) return true;
    const f = scan.get(name);
    const decl = node(f.decl);
    cx.declaresInPlace.add(decl);
    // An uninitialized `let` types each read by flow narrowing, which
    // reaches same-function reads alone (no type query, no nested scope
    // or schema body), and accepts any later write.
    if (!f.nested && !f.rewritten && f.annotated === null && f.typeFrames === null && f.schemaFrames === null) cx.splitDeclares.add(decl);
    // A bare typed forward's annotation re-homes inline at the write
    // (TS-face presentation only). A pattern takes none: analysis keeps
    // a pattern that binds an annotated name on the hoist line.
    const owner = entries.annotations?.get(name);
    if (!isPattern(decl[2]) && owner !== undefined && owner !== decl) {
      cx.inlineOwners.set(decl, owner);
      ownerToDecl.set(owner, decl);
    }
    return false;
  });
  kept.annotations = entries.annotations;
  kept.schemaConsts = entries.schemaConsts;
  kept.directives = reanchorDirectives(cx, entries.directives, ownerToDecl);
  // The names whose first write is a class expression: the set
  // hoistLine repaints.
  kept.classBindings = new Set(facts.classBindings);
  cx.face.tsHoistComponentTypes(cx, kept, scan, node);
  kept.pinnable = pinCandidates(cx, facts, node);
  return kept;
}

// Directives that rode a forward whose annotation re-homed inline
// re-anchor to the declaring statement (tsWithDirectives emits them
// above it, same place-or-decline rule); the rest stay hoist-line
// directives.
function reanchorDirectives(cx, directives, ownerToDecl) {
  if (!directives?.length || !ownerToDecl.size) return directives;
  const kept = [];
  for (const d of directives) {
    const decl = d.forwardOwner !== undefined ? ownerToDecl.get(d.forwardOwner) : undefined;
    if (decl === undefined) {
      kept.push(d);
      continue;
    }
    const dirs = cx.tsDirectiveMap.get(decl) ?? [];
    dirs.push(d);
    cx.tsDirectiveMap.set(decl, dirs);
  }
  return kept;
}

// Pin candidates: still-hoisted, unannotated names with a nested
// occurrence — exactly the shape that breaks TS's evolving inference
// (TS7034: evolving serves only same-function references) — and a
// known first write to probe. The key is computed ONCE and carried,
// never recomputed at the emission site: it is derived from the name,
// the value slice and the accessor path, and a second site that
// reproduced two of those three would look right and silently pin
// nothing.
function pinCandidates(cx, facts, node) {
  const pinnable = new Map();
  for (const [name, first, path] of facts.pinnable) {
    const write = node(first);
    const key = pinKey(cx, name, write, path);
    pinnable.set(name, { node: write, key });
    cx.pinWrites.add(write);
    cx.pinnables.push({ name, node: write, path, key });
  }
  return pinnable;
}

// The pin cache key for a hoisted name: `${name}@${hash}` over the
// first write's VALUE source slice — stable while unrelated edits
// shift offsets, invalidated exactly when the defining expression
// changes (djb2; collisions merely share a correctly-typed pin).
function pinKey(cx, name, node, path = '') {
  const row = roleRow(cx, node, 'value');
  if (!row || row.sourceStart == null || cx.b.source === null) return null;
  // The path joins the hash: a pattern's siblings share one assign node,
  // so hashing the value slice alone would give them ONE key and the
  // cache would serve whichever landed first to all of them.
  const slice = path + '\u0000' + cx.b.source.slice(row.sourceStart, row.sourceEnd);
  let h = 5381;
  for (let i = 0; i < slice.length; i++) h = ((h * 33) ^ slice.charCodeAt(i)) >>> 0;
  return `${name}@${h.toString(36)}`;
}

// Each hoisted name is a second generated manifestation of its first
// assignment's `target` role, so declaration
// positions map with zero heuristics. Chain temps carry '$self' —
// the declared name manifests the chain's MID operand (a cover row).
//
// TS face (the hoisted-let strategy): a name whose scope carries
// a recorded annotation — a typed declaration's or a bare typed
// forward's — declares as `let x: T`, so its WRITE sites type
// against the real annotation; unannotated names stay bare and ride
// TypeScript's evolving-`let` inference. Chain temps are the
// emitter's own and never annotate.
//
// A bare typed FORWARD declares with the definite-assignment
// assertion (`let y!: T`): the annotation carries no declaration-
// site initializer, so plain `let y: T` would opt the name into
// TypeScript's definite-assignment analysis and raise TS2454 on
// read-before-assign patterns that are LEGAL Rip (hoisted reads
// yield undefined) — a diagnostic the unannotated twin never draws.
// Editor diagnostics must not contradict legal Rip semantics.
// The `!` is a TS-only strippable byte outside the annotation's
// mark, so the annotation row stays exact and the strip invariant
// holds. Annotated ASSIGNMENTS (`x: T = v`) keep the plain `let
// x: T` — their declaration statement assigns.
//
// Directives above bare typed forwards print directly above
// the hoist line — the line their diagnostics land on (`pad` is the
// indentation the caller already emitted, restored after each
// directive's newline) — ONLY when the line declares a single name.
// TypeScript's suppression is line-granular: on a multi-name hoist
// line one directive would also swallow the SIBLING names'
// unrelated errors, silently — imprecise, so it declines
// (place-or-decline) and every error stays visible.
export function hoistLine(cx, entries, pad = '') {
  if (entries.length === 1) cx.face.tsDirectiveLines(cx, entries.directives, pad);
  cx.b.emit('let ');
  entries.forEach(([name, node, role], i) => {
    if (i > 0) cx.b.emit(', ');
    cx.face.tsHoistName(cx, entries, name, node, role);
  });
  cx.b.emit(';');
}

// A body's hoisted `let` line, on its own line one indent inside `ind`.
export function bodyHoistLine(cx, hoist, ind) {
  if (hoist.length === 0) return;
  cx.b.emit('  '.repeat(ind + 1));
  hoistLine(cx, hoist, '  '.repeat(ind + 1));
  cx.b.emit('\n');
}

// One hoisted name, marked as the declaration it manifests.
export function hoistName(cx, name, node, role, owner) {
  // A bare typed forward is the name's DECLARATION, and it erases in
  // place — so this line is its only generated manifestation, and the
  // name marks the forward's own `target` role rather than the first
  // write's. The annotation beside it already comes from that node; the
  // two halves of `let chosen!: number` are one source declaration and
  // map as one. An annotated ASSIGNMENT is its own declaration
  // statement and keeps the first-write manifestation unchanged.
  // Conditioned on the forward carrying a `target` ROW: a wrapper
  // synthesized at emit time has none, and mark() would then drop the name
  // silently rather than fall back to the write's row.
  const ownerId = owner !== null ? cx.stores.idOf(owner) : null;
  if (ownerId !== null && isTypedWrapper(owner) && cx.stores.role(ownerId, 'target') !== null) {
    mark(cx, owner, 'target', () => cx.b.emit(name));
    return;
  }
  // A name bound by a PATTERN (`{ host, port: portNumber } = …`) or
  // beside another (`for x, i in …`) has a role that covers more
  // than its own bytes; the hoist marks the name's own occurrence
  // inside that role, so the declaration TypeScript lands on maps
  // to the name and not to the whole pattern.
  const id = cx.stores.idOf(node);
  const r = id !== null ? cx.stores.role(id, role) : null;
  const roleText = r?.sourceStart != null && cx.b.source !== null ? cx.b.source.slice(r.sourceStart, r.sourceEnd) : null;
  const own = roleText !== null && roleText !== name ? cx.face.tsLeafSpansIn(cx, node, name, r.sourceStart, r.sourceEnd)[0] : undefined;
  if (own !== undefined) cx.b.markSpan(id, 'identifier', own[0], own[1], () => cx.b.emit(name));
  else mark(cx, node, role, () => cx.b.emit(name));
}

// The temp caching a chain's middle operand, minted once per operand.
function chainTemp(cx, mid) {
  let name = cx.temps.byNode.get(mid);
  if (name === undefined) {
    name = freshTempName(cx);
    cx.temps.byNode.set(mid, name);
  }
  return name;
}

// Each plan's temps as hoist entries.
export function pushPlanTemps(cx, entries, plans, node) {
  for (const plan of plans) {
    const n = node(plan.node);
    const temps = planTemps(cx, n, plan);
    for (const name of [temps.recv, temps.obj, temps.key]) if (name !== null) entries.push([name, n, '$self']);
  }
}

// A reference plan's temps, minted once per assignment. An optional
// assignment or a synthesized compound re-reads parts of its target,
// so each part that is not repeat-safe binds once to a temp its scope
// hoists: a `let`, never an IIFE parameter, so `yield`, `await` and
// the guard's short-circuit stay in the source function's control
// context.
function planTemps(cx, node, plan) {
  let temps = cx.refPlans.get(node);
  if (temps === undefined) {
    const mint = (base) => {
      const name = loopTempName(cx, base);
      cx.temps.used.add(name);
      return name;
    };
    temps = { recv: plan.recv ? mint('_ref') : null, obj: plan.obj ? mint('_o') : null, key: plan.key ? mint('_k') : null };
    cx.refPlans.set(node, temps);
  }
  return temps;
}

// A chain temp is a `let` hoisted at its owning scope, live for that
// whole scope, so its name is reserved for the module: no later mint
// (a loop header, a reference plan, a middle-rest source) can take it.
function freshTempName(cx) {
  let name;
  do {
    name = cx.temps.n === 0 ? '_ref' : `_ref${cx.temps.n}`;
    cx.temps.n++;
  } while (cx.temps.used.has(name));
  cx.temps.used.add(name);
  return name;
}

// Loop temporaries (`_i`, `_step`) dodge the module's spelled
// identifiers against the same used set as chain temps, walking the
// numbered family from the base spelling (`_i` → `_i1` → `_i2`).
// loopTempName itself reserves nothing; a caller reserves the name
// for the module (`temps.used.add`) or for its live range (liveTemp).
// A catch-pattern parameter (`_err`) needs neither: the destructure
// opening its handler is its only read, so the handler may reuse it.
export function loopTempName(cx, base) {
  let name = base;
  for (let n = 1; cx.temps.used.has(name); n++) name = `${base}${n}`;
  return name;
}

// A minted name dodges every temp LIVE where it is minted. A
// construct's scaffold temp (a loop header's `_ref`/`_i`/`_step`, an
// accumulator, a pick parameter) is live while the construct emits —
// its body included, which may mint temps of its own. liveTemp mints
// and reserves the name until the innermost enclosing liveScope
// closes, so a temp minted inside the body takes another spelling
// while sibling constructs still share one. A temp whose declaration
// outlives its construct reserves in the scope that holds the
// declaration (returnifyLoop's `_result` in a case clause). Each
// entry remembers the set it joined: a scratch capture
// (capturedExprText) swaps `temps.used` for a copy, and releasing
// from the wrong set would drop a name the module reserved.
export function liveTemp(cx, base) {
  const name = loopTempName(cx, base);
  liveReserve(cx, name);
  return name;
}

// Reserve a fixed emitter binding until the enclosing liveScope
// closes; a name already reserved stays as it was.
export function liveReserve(cx, name) {
  if (cx.temps.used.has(name)) return;
  cx.temps.used.add(name);
  cx.liveTemps.push([cx.temps.used, name]);
}

// Runs `fn` and releases every temp name liveTemp/liveReserve reserved
// inside it when it returns or throws. `kind` ('construct' or 'body')
// is recorded on cx.liveKinds while it runs.
export function liveScope(cx, fn, kind = 'construct') {
  const liveFloor = cx.liveTemps.length;
  cx.liveKinds.push(kind);
  try { return fn(); } finally {
    cx.liveKinds.pop();
    for (const [used, name] of cx.liveTemps.splice(liveFloor)) used.delete(name);
  }
}

// Loop/switch context for the bare `break`/`continue` legality
// check: bodies emitted inside this wrapper may carry a `break`, and
// a loop's may carry a `continue`; a switch arm is not a loop. A
// loop's wrapper is also the live scope of its own temps (liveTemp):
// its header and accumulator temps stay reserved until the whole loop
// has emitted. A case clause opens none — its temps belong to the
// switch's block, which every clause shares.
export function inCtrl(cx, fn, loop = true) {
  cx.ctrlDepth++;
  if (loop) cx.loopDepth++;
  try { if (loop) liveScope(cx, fn); else fn(); } finally {
    cx.ctrlDepth--;
    if (loop) cx.loopDepth--;
  }
}

// A function body starts outside every loop and switch: a `break` or
// `continue` in a closure cannot reach the loop the closure sits in.
// It is also a live scope of its own: a body's temps never land in
// the switch block the function sits in.
export function freshCtrl(cx, fn) {
  const ctrl = cx.ctrlDepth, loops = cx.loopDepth;
  cx.ctrlDepth = 0;
  cx.loopDepth = 0;
  try { return liveScope(cx, fn, 'body'); } finally {
    cx.ctrlDepth = ctrl;
    cx.loopDepth = loops;
  }
}

// Every runtime identifier the compiler itself emits is registered
// in RUNTIME_TABLE.generatedNames, and its runtime delivered, before
// emission begins. Source bindings may keep the public spelling for
// their own references; generated calls always use the collision-free
// module alias.
export function runtimeName(cx, name) {
  const alias = cx.runtimeAliases.get(name);
  if (alias === undefined) {
    throw new Error(`emitter invariant: generated runtime name '${name}' is not registered, or analysis did not deliver its runtime`);
  }
  return alias;
}

