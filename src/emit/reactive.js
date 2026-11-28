// Reactive declarations and the reactive frames: which names are state,
// computed, readonly or members, how their reads and writes lower, and
// the declarations and effects that create them.

import { isCall, isNode, isNone, isStruct, mkNode, wordOf } from '../sexpr.js';
import { isAssignHead, EMPTY_FRAME } from './helpers.js';
import { branchStmts, isFunc, isIf, isLoopNode, isUpdate, thisField, isObjectShape, isBlock, isModuleImportNode } from './tree.js';
import { containsAwait, containsYield, emitLeaf, emitWordAt, expr, isEffectDecl, isReactiveDecl, isReadonlyDecl, mark, needsGrouping, positionedError, positionedErrorAt, positionedErrorInMark, registerVoidValue, rowIdOf, withExpression } from './core.js';
import { hoistLine, isPattern, liveStmts, runtimeName, scopedHoist } from './scope.js';
import { emitConstHead } from './assign.js';
import { funcBlock, implicitReturn } from './functions.js';

// What an object pattern's pair writes: a keyed pair its value; a
// shorthand, void or default pair, and a spread, the node it holds first.
const pairTarget = (pair) => (pair[0] === ':' && pair[1].shorthand !== true && pair[1].void !== true ? pair[3] : pair[2]);

// A destructuring pattern, for naming what a declaration cannot bind.
const isPatternNode = (x) => isNode(x) && (x[0] === 'object' || x[0] === 'array');

// Pattern nodes whose write target is the node they hold first.
const WRAPPED_TARGETS = new Set(['rest', '...', 'default', '=', 'cast', 'satisfies']);

// Does a frame bind `name` — as a reactive name, a plain binding or
// parameter, or a component member?
const binds = (f, name) => f.reactive.has(name) || f.bound.has(name) || (f.members !== undefined && f.members.has(name));

// Open a reactive frame for a scope (paired with a cx.scopes push
// at every function/program scope; loop/catch frames are
// binding-only and push no scope). Returns every const-declared
// name the scope's declarations bind — reactive names, effect
// dispose handles, AND readonly names — so the caller can extend
// its scope-name set (a nested function assigning one must not
// shadow-hoist it). Handles and readonly names enter the frame's
// BOUND set, never the reactive set: both are plain consts (reads
// never unwrap), and each shadows any outer reactive name it
// re-binds. Exported plain names get their OWN set rather than
// either, because the write guard has to tell them apart from every
// other const to name the spellings that DO change; they
// deliberately stay out of the returned scope names, so an inner
// function's assignment to the name still binds its own local.
export function pushReactiveFrame(cx, stmts, bound, owner = null) {
  const f = frameOf(cx, stmts, owner);
  cx.rframes.push({
    reactive: f.reactive,
    computed: f.computed,
    // Kept as their own sets, not only folded into `bound`: a read of one
    // answers with the kind its declaration minted, so the scope has to be
    // able to say which spelling declared the name.
    readonly: f.readonly,
    handles: f.handles,
    bound: new Set([...bound, ...f.own.keys()]),
    classes: f.classes,
    importSpecs: f.importSpecs,
    exportedConst: f.exportedConst,
  });
  return new Set([...f.reactive.keys(), ...f.handles.keys(), ...f.readonly.keys()]);
}

// The frame facts of the scope `owner` opens, or (with no owner node)
// of the scope whose statement list is `stmts`, found by its first
// node with an id. A list of words alone declares nothing.
function frameOf(cx, stmts, owner) {
  let key = owner === null ? null : rowIdOf(cx, owner);
  if (key !== null) key = `o${key}`;
  else {
    const first = stmts.find((s) => rowIdOf(cx, s) !== null);
    if (first === undefined) return EMPTY_FRAME;
    key = `s${rowIdOf(cx, first)}`;
  }
  const f = cx.facts.frames.get(key);
  if (f === undefined) throw new Error('emitter: a scope opens that analysis never met');
  return f;
}

// A binding-only frame (loop variables, catch bindings): the names
// shadow outer reactive names for the wrapped emission. They are
// DECLARATIONS of the block they head (`block` is what inScope
// reads): a function nested in the block that assigns one writes the
// block's binding — the iteration's own `let`, the handler's
// parameter — and never declares a local over it.
export function withBindings(cx, names, fn) {
  cx.rframes.push({ reactive: new Set(), bound: new Set(names), block: true });
  fn();
  cx.rframes.pop();
}

// How does a bare identifier READ here? One innermost-first walk
// over the reactive frames decides: 'reactive' (a `:=`/`~=` name —
// unwraps to `.value`), 'member-reactive' / 'member' (a component
// member — rewrites to `this.name.value` / `this.name` — the reactive
// rewrite's component-scope twin), or null (a plain name). Locals and params
// shadow members; members shadow module names — within one frame
// the reactive set wins (the declaration IS the binding).
export function resolveBareRead(cx, name) {
  const f = binderOf(cx, name);
  if (f === null) return null;
  if (f.reactive.has(name)) return 'reactive';
  if (f.bound.has(name)) return null;
  return f.memberReactive.has(name) ? 'member-reactive' : 'member';
}

// The innermost reactive frame that binds `name`, or null: every
// resolution below reads the answering frame's own sets.
export function binderOf(cx, name) {
  for (let i = cx.rframes.length - 1; i >= 0; i--) if (binds(cx.rframes[i], name)) return cx.rframes[i];
  return null;
}

// Is a bare `name` a `:=`/`~=` binding here (a read unwraps to `.value`)?
export function isReactiveName(cx, name) {
  return resolveBareRead(cx, name) === 'reactive';
}

// A render rejection at a tag word: the word's own leaf span on the
// face, else the open mark.
export function renderAmbiguity(cx, node, message) {
  const word = wordOf(node);
  const own = word !== undefined && isNode(node) ? cx.face.tsMappedLeafSpan(cx, node, word) : null;
  if (own !== null) return positionedErrorAt(own[0], own[1], message);
  return positionedErrorInMark(cx, node, message, cx.rstate?.node);
}

// A member chain rooted at a name that is both a tag and a component
// member or module binding (`summary.total`, `i.icon`) reads either
// way; render locals and loop variables shadow the tag by rule, and
// everything else bound rejects rather than guess.
export function rejectBoundTagRoot(cx, node, tag) {
  if (bindsName(cx, tag)) {
    throw renderAmbiguity(cx, node,
      `emitter: '${tag}' names both an element and a binding here, so this chain could build a <${tag}> or read the binding — ` +
      `put \`= …\` on its own line under the element for the value, or rename the binding to use the element`);
  }
}

// Does any reactive frame bind `name` (reactive, plain, or member)?
export function bindsName(cx, name) {
  return binderOf(cx, name) !== null;
}

// The innermost frame whose `own` set (`classes`, `loopVars`,
// `importSpecs`) holds `name`, or null when another binding of the
// spelling answers first: an inner binding that re-uses the spelling
// is not the outer class, loop variable or import. The frame's own set
// is asked before its `bound`, because a render factory frame carries
// its loop bindings in both.
export function frameOwning(cx, name, own) {
  for (let i = cx.rframes.length - 1; i >= 0; i--) {
    const f = cx.rframes[i];
    if (f[own] !== undefined && f[own].has(name)) return f;
    if (binds(f, name)) return null;
  }
  return null;
}

// Marks the loop variable a read of `name` resolves to as read, on its
// loop's factory record.
export function noteLoopVarRead(cx, name) {
  const binding = frameOwning(cx, name, 'loopVars')?.loopBindings?.get(name);
  if (binding !== undefined) binding.owner.readVars.add(binding.which);
}

// A factory record's loop variables by their visible names, each with
// the factory record of the loop that declares it.
export function loopBindingsOf(rec) {
  const bindings = new Map();
  for (const entry of rec.loopStack) {
    if (entry.owner === undefined) continue;
    bindings.set(entry.itemVar, { owner: entry.owner, which: 'item' });
    bindings.set(entry.indexVar, { owner: entry.owner, which: 'index' });
  }
  return bindings;
}

// Is `name` a RENDER loop's item/index binding here?
export function isRenderLoopName(cx, name) {
  return frameOwning(cx, name, 'loopVars') !== null;
}

// The module `name` was imported from and its original exported name,
// or null when `name` is not an import here.
export function importSpecOf(cx, name) {
  return frameOwning(cx, name, 'importSpecs')?.importSpecs.get(name) ?? null;
}

// The computed (`~=`) subset of the innermost frame that binds
// `name`: a computed derives — it has no legal write.
export function isComputedName(cx, name) {
  const f = binderOf(cx, name);
  return f !== null && f.reactive.has(name) && f.computed !== undefined && f.computed.has(name);
}

// A readonly (`=!`) name, in-file or seeded, at the innermost frame
// that binds `name`. Every write to one rejects at COMPILE time,
// before any of the entry's side effects, except a pattern element
// naming a SEEDED readonly: that keeps the runtime backstop
// (checkPatternNameWrites; pinned in the ambient-bindings tests).
export function isAmbientReadonly(cx, name) {
  const f = binderOf(cx, name);
  return f !== null && !f.reactive.has(name) && (f.ambientReadonly?.has(name) || f.readonly?.has(name)) === true;
}

// Does `name` resolve to the REPL's ambient seed — no frame of the
// program binds it before the seed frame does?
export function isSeededName(cx, name) {
  return binderOf(cx, name)?.ambientReadonly !== undefined;
}

// The component-member KIND a bare name resolves to here (state /
// computed / readonly / prop / plain / method / accept) — null when
// a local, param, or reactive declaration shadows it, or when no
// enclosing component declares it. The walk mirrors resolveBareRead.
function memberKindOf(cx, name) {
  const f = binderOf(cx, name);
  return f === null || f.reactive.has(name) || f.bound.has(name) ? null : f.members.get(name);
}

// The kind of `this.<name>` against the INNERMOST component — a
// `this.`/`@` spelling never shadows (the receiver is explicit).
export function thisMemberKindOf(cx, name) {
  if (thisRebound(cx)) return null;
  for (let i = cx.rframes.length - 1; i >= 0; i--) {
    const f = cx.rframes[i];
    if (f.members !== undefined) return f.members.has(name) ? f.members.get(name) : null;
  }
  return null;
}

// Does a write TARGET land on `this.rest` or inside it? The view is
// one object held by two hands — the cell the render reads and the
// `_rest` map the runtime forwards from — so replacing the cell's
// value parts the hands for the instance's life, and mutating through
// it notifies neither. Every spelling that reaches the view is a
// write to it: the member itself, any chain rooted there, and the
// same shapes inside a destructuring pattern.
function targetsRestView(t) {
  if (!isNode(t)) return false;
  // A pair's value sits after its key; a spread's is its only child.
  if (t[0] === 'array') return t.slice(2).some((e) => targetsRestView(e));
  if (t[0] === 'object') return t.slice(2).some((e) => targetsRestView(e[3] ?? e[2]));
  if (t[0] === 'default' || t[0] === 'rest') return targetsRestView(t[2]);
  for (let n = t; isNode(n) && (n[0] === '.' || n[0] === '[]' || n[0] === '?.' || n[0] === 'optindex') && n.length === 4; n = n[2]) {
    if (n[0] === '.' && wordOf(n[2]) === 'this' && wordOf(n[3]) === 'rest') return true;
  }
  return false;
}

// Under `extends`, `rest` is provided, never declared: nothing above
// a read says the name exists, and only the member rewrite makes a
// bare `rest` reach the synthesized view. The sigil is its one
// spelling — `@rest` names what the runtime supplies, as `@stash` and
// `@router` do. A local the author binds as `rest` is their own name
// and shadows the view (memberKindOf answers null there).
export function checkBareRest(cx, node, name) {
  if (name !== 'rest' || memberKindOf(cx, name) !== 'rest') return;
  throw positionedErrorInMark(cx, node,
    'emitter: `rest` is provided by `extends`, not declared here — spell it `@rest`, as with `@stash` and `@router`');
}

// Component-member write guards — called with an assignment/update
// TARGET before emission. A readonly ('=!') member has no legal
// write anywhere after _init, so the write rejects at the site; a
// plain ('=') member write RECORDS for the silent-freeze check at
// component close (render reads of a plain member never re-run).
export function checkMemberWrite(cx, node, target) {
  if (cx.cframes.length === 0) return;
  if (thisMemberKindOf(cx, 'rest') === 'rest' && targetsRestView(target)) {
    throw positionedError(cx, node,
      'emitter: `@rest` is the runtime-owned view of the caller\'s undeclared props and is never assigned — ' +
      'set the attribute on the element in render, or declare the name as a prop the caller supplies');
  }
  // A destructuring write lands on each member it assigns, bare or
  // `@`: each is written as surely as by `c = …`.
  if (isPattern(target)) {
    for (const [name, kind] of patternMemberTargets(cx, target)) checkMemberKindWrite(cx, node, name, kind);
    return;
  }
  const word = wordOf(target);
  if (word !== undefined) {
    checkBareRest(cx, node, word);
    checkMemberKindWrite(cx, node, word, memberKindOf(cx, word));
    return;
  }
  const field = thisField(target);
  if (field !== null) checkMemberKindWrite(cx, node, field, thisMemberKindOf(cx, field));
}

// The members a destructuring target assigns, as [name, kind] — each
// bare name and each `@name` leaf; a default value is a read.
function patternMemberTargets(cx, p, out = []) {
  const word = wordOf(p);
  if (word !== undefined) {
    out.push([word, memberKindOf(cx, word)]);
    return out;
  }
  if (!isNode(p) || isNone(p)) return out;
  const h = p[0];
  const field = thisField(p);
  if (field !== null) out.push([field, thisMemberKindOf(cx, field)]);
  else if (h === 'array') for (let i = 2; i < p.length; i++) patternMemberTargets(cx, p[i], out);
  // A keyed pair writes its value; a shorthand or void pair, a default
  // pair and a spread write the name they hold first.
  else if (h === 'object') for (let i = 2; i < p.length; i++) patternMemberTargets(cx, pairTarget(p[i]), out);
  else if (WRAPPED_TARGETS.has(h)) patternMemberTargets(cx, p[2], out);
  return out;
}

// A write to a component member by kind: computed and readonly reject;
// a plain member's first write is recorded (innermost component frame's
// `plainWrites`) for the member-kind inference; null kind is no member.
function checkMemberKindWrite(cx, node, name, kind) {
  if (kind === null) return;
  if (kind === 'computed') rejectComputedMemberWrite(cx, node, name);
  if (kind === 'readonly') {
    throw positionedError(cx, node,
      `emitter: cannot assign to readonly member '${name}' — a '=!' member never changes after _init; ` +
      "a member that changes is state (':=')");
  }
  if (kind === 'plain') {
    const f = cx.cframes[cx.cframes.length - 1];
    if (!f.plainWrites.has(name)) f.plainWrites.set(name, node);
  }
}

// A computed member (`~=`) derives from its dependencies: there is no
// write, and the runtime's read-only container would throw at the
// assignment, the loud error in the wrong place.
function rejectComputedMemberWrite(cx, node, name) {
  throw positionedError(cx, node,
    `emitter: cannot assign to computed '${name}' — a '~=' member derives from its dependencies; write to those instead`);
}

// A render read of a plain ('=') member — the other half of the
// silent-freeze pair.
export function notePlainRenderRead(cx, name, viaThis = false) {
  if (cx.rstate == null || cx.cframes.length === 0) return;
  const kind = viaThis ? thisMemberKindOf(cx, name) : memberKindOf(cx, name);
  if (kind !== 'plain') return;
  cx.cframes[cx.cframes.length - 1].renderPlainReads.add(name);
}

// The read/write rewrite decision for a bare identifier in the
// emission stream — reactive names AND component members. BINDING
// patterns (params, loop variables) are new names, never reads;
// TARGET patterns assign into the container (`[a.value, b] = pair`).
export function bareRewrite(cx, name) {
  if (cx.inPattern && cx.bindingPattern) return null;
  return resolveBareRead(cx, name);
}

// Is `this.<name>` a REACTIVE member of the innermost enclosing
// component? ThisProperty reads/writes never shadow (the `this.` is
// explicit), and `this` always means the INNERMOST component — outer
// frames never answer.
export function memberIsReactive(cx, name) {
  if (thisRebound(cx)) return false;
  const f = cx.cframes[cx.cframes.length - 1];
  return f !== undefined && f.memberReactive.has(name);
}

// Is emission inside a component body (a component frame is open)?
export function inComponent(cx) {
  return cx.cframes.length > 0;
}

// Inside an object-literal method or a class body, `this` is the
// object or instance, not the innermost component: `@x` reads the
// receiver's own property, and no component member is reachable
// through `this`.
function thisRebound(cx) {
  // A render factory spells the component as its ctx parameter, `this`
  // included, so no boundary inside it moves the receiver.
  if (cx.renderSelf !== null) return false;
  const n = cx.thisBoundaries.length;
  return n > 0 && cx.thisBoundaries[n - 1] === cx.cframes.length && cx.cframes.length > 0;
}

// Run `fn` with `this` rebound to an object literal or class body, so
// `@x` inside reads the receiver and no component member (see thisRebound).
export function withThisBoundary(cx, fn) {
  cx.thisBoundaries.push(cx.cframes.length);
  try { return fn(); } finally { cx.thisBoundaries.pop(); }
}

// An unwrapped reactive read: `count` → `count.value`.
export function reactiveRead(cx, name, leaf = null) {
  cx.face.tsReadName(cx, name, leaf);
  cx.b.emit('.value');
}

// A component method read as a value — passed, stored, mapped — keeps
// its instance: it reads as the instance's bound function (`_bound`).
// A reference position (asReference) reads the method itself.
export function boundMethodRead(cx, name, kind) {
  const callee = cx.calleeName;
  cx.calleeName = null;
  return kind === 'method' && callee !== name && !cx.inTarget;
}

// Emit the instance's bound function: `this._bound("name")`, or the
// render factory's ctx spelling of `this`.
export function emitBoundMethod(cx, name, leaf = null) {
  const self = cx.renderSelf ?? 'this';
  cx.face.tsCastBoundMethod(cx, self, name, () => {
    cx.b.emit(self + '._bound("');
    if (leaf !== null) emitLeaf(cx, leaf, name);
    else emitWordAt(cx, name, null);
    cx.b.emit('")');
  });
}

// Emit a reference position — a call's callee, a member access's
// object (`go.call(…)`, `go.length`), a delete's operand — where a bare
// or `@` method name is the method itself, not a value read.
export function asReference(cx, callee, fn) {
  const name = wordOf(callee) ?? thisField(callee);
  const prev = cx.calleeName;
  cx.calleeName = name;
  try { fn(); } finally { cx.calleeName = prev; }
}

// A component-member read/write: `count` → `this.count.value`
// (reactive) / `note` → `this.note` (plain) — the reactive rewrite's
// component-scope twin.
export function memberRead(cx, name, reactive, leaf = null) {
  if (thisRebound(cx)) {
    throw positionedErrorInMark(cx, name,
      `emitter: component member '${name}' is not reachable here — inside an object-literal method or a class body \`this\` is the object, not the component; read it into a local outside, or write the pair with \`=>\` to keep the component`);
  }
  if (!reactive && boundMethodRead(cx, name, memberKindOf(cx, name))) return emitBoundMethod(cx, name, leaf);
  cx.b.emit((cx.renderSelf ?? 'this') + '.');
  const span = cx.face.tsReadName(cx, name, leaf);
  // A reactive read's SOURCE span joins the value-first channel
  // (memberDecls): the author wrote a bare read and the lowering
  // appended `.value`, so a hover here answers the VALUE type, the
  // same presentation the declaration serves — RULINGS.md's
  // member-read row. A consumer holding an instance never passes
  // through this rewrite, so consumer positions keep the container.
  if (reactive) cx.face.tsNoteValueRead(cx, span);
  if (reactive) cx.b.emit('.value');
}

// ["state", {}, target, value] | ["computed", {}, target, value] — the
// reactive declarations, statement position only (guarded by the
// dispatch's isReactiveDecl and the expression-path rejection).
//
//   count := e        → const count = __state(e);
//   total ~= e        → const total = __computed(() => e);
//   total ~= <block>  → const total = __computed(() => { … });
//
// Mapping story (the bidirectional-mapping showcase): $self covers the whole
// lowering; target is exact on the name (both here and, for typed
// forms, under the annotation's cover); operator is the
// side-band role — its RoleStore span is the `:=`/`~=` token, its
// generated manifestation the emitted `=` (a cover row by
// construction: the glyphs differ). The `__state(` / `__computed(()
// => ` glyphs are the lowering's own text — inside $self, outside
// every child role (cover rows over the lowering, exact rows
// on user expressions).
export function reactiveDecl(cx, node, ind) {
  const [head, , targetNode, value] = node;
  const op = head === 'state' ? ':=' : '~=';
  const target = wordOf(targetNode);
  if (target === undefined) {
    throw positionedError(cx, node, `emitter: a reactive declaration takes a plain name — '<target> ${op} …' cannot declare a ${isPatternNode(targetNode) ? 'destructuring pattern' : 'member or index target'}`);
  }
  // The lowering CALLS the runtime name the declaration would bind —
  // no working reading exists (the declared-boundary class).
  if ((head === 'state' && target === '__state') || (head === 'computed' && target === '__computed')) {
    throw positionedError(cx, node, `emitter: '${target} ${op} …' would bind the very runtime name its own lowering calls (const ${target} = ${target}(…) — a TDZ self-reference); rename the variable`);
  }
  // A computed body evaluates SYNCHRONOUSLY (the runtime computes
  // lazily and caches — there is no async
  // computed). Nested functions keep their own awaits/yields.
  if (head === 'computed' && containsAwait(cx, value)) {
    throw positionedError(cx, node, "emitter: a computed ('~=') body cannot await — computeds evaluate synchronously (make it a state written by an effect)");
  }
  if (head === 'computed' && containsYield(cx, value)) {
    throw positionedError(cx, node, "emitter: a computed ('~=') body cannot yield — computeds evaluate synchronously");
  }
  // A typed declaration's annotation role (side-band) covers the
  // whole emitted declaration — its only generated manifestation;
  // mark() is a no-op for the untyped rows.
  mark(cx, node, 'annotation', () => mark(cx, node, '$self', () => {
    cx.b.emit('const ');
    // The name's generated span, recorded as it is written. A `:=` name is
    // WRITABLE in rip (`clicks = 5` → `clicks.value = 5`) though the cell it
    // binds is `const`; a `~=` name is not. `export count := 0` routes through
    // here too, so exports record identically.
    const nameStart = cx.b.offset;
    mark(cx, node, 'target', () => cx.b.emit(target));
    if (head === 'state') cx.face.tsNoteMutable(cx, nameStart);
    cx.face.tsNoteKind(cx, node, 'target', head === 'state' ? 'state' : 'computed');
    cx.face.tsReactiveAnnotation(cx, node, head, value);
    cx.b.emit(' ');
    mark(cx, node, 'operator', () => cx.b.emit('='));
    cx.b.emit(' ');
    if (head === 'state') {
      cx.b.emit(runtimeName(cx, '__state'));
      cx.face.tsEnforceType(cx, node);
      cx.b.emit('(');
      // The initializer is an operand position (value context:
      // compounds group — `__state((1 + 2))`).
      mark(cx, node, 'value', () => withExpression(cx, () => operandExpr(cx, value)));
      cx.b.emit(')');
    } else {
      cx.b.emit(runtimeName(cx, '__computed'));
      cx.face.tsEnforceType(cx, node);
      cx.b.emit('(() => ');
      mark(cx, node, 'value', () => withExpression(cx, () => computedBody(cx, node, value, ind)));
      cx.b.emit(')');
    }
  }));
  cx.b.emit(';');
}

// `value` in operand position: parenthesized when its precedence
// needs it, or (with `objects`) when it is an object literal, whose
// bare `{` would open an arrow's block body.
export function operandExpr(cx, value, objects = false) {
  const wrap = needsGrouping(value, 'operand') || (objects && isObjectShape(value));
  if (wrap) cx.b.emit('(');
  expr(cx, value);
  if (wrap) cx.b.emit(')');
}

// A computed's or an effect's block body as the braced body of the
// arrow the caller opened: its own scope and reactive frame, hoists,
// and the implicit return of its last expression (an effect's is its
// cleanup).
export function blockFunctionBody(cx, owner, block, ind, effectTail) {
  const stmts = liveStmts(cx, block.slice(2));
  const { entries, names } = scopedHoist(cx, block.slice(2), []);
  for (const n of pushReactiveFrame(cx, stmts, names)) names.add(n);
  cx.scopes.push(names);
  funcBlock(cx, owner, block, stmts, ind, entries, false, effectTail);
  cx.scopes.pop();
  cx.rframes.pop();
}

// The computed body: a multi-statement Block emits as a braced
// function body; everything else inlines as the arrow's expression
// body. A single-statement Block reads through expr's
// comma-expression path (`(1 + 2)`).
export function computedBody(cx, node, value, ind) {
  if (isBlock(value) && value.length > 3) {
    blockFunctionBody(cx, node, value, ind, false);
    return;
  }
  operandExpr(cx, value, true);
}

// ["readonly", {}|{void}, target, value] — the readonly declaration,
// statement position only (guarded by the dispatch's isReadonlyDecl
// and the expression-path rejection).
//
//   x =! e  →  const x = e;
//
// A plain const — no runtime call (JS itself
// enforces the reassignment; writes emit bare against the const and
// hit JS's own TypeError, the handle precedent). The value is
// an operand position (compounds group — `const x = (1 + 2);`)
// and unwraps reactive reads like any expression
// (`ro =! count` → `const ro = count.value;` — a value SNAPSHOT,
// the readonly contract).
//
// Mapping story (the reactive mapping pattern): $self covers the whole
// lowering; target is exact on the name; operator is the
// side-band role — its RoleStore span is the `=!` token, its
// generated manifestation the emitted `=` (a cover row by
// construction: the glyphs differ); a typed twin's annotation role
// covers the whole declaration.
export function readonlyDecl(cx, node, ind) {
  const [, attrs, targetNode, value] = node;
  if (attrs.void === true) registerVoidValue(cx, value, node);
  const target = wordOf(targetNode);
  if (target === undefined) {
    throw positionedError(cx, node, `emitter: a readonly declaration takes a plain name — '<target> =! …' cannot declare a ${isPatternNode(targetNode) ? 'destructuring pattern' : 'member or index target'}`);
  }
  mark(cx, node, 'voidMarker', () => mark(cx, node, 'annotation', () => mark(cx, node, '$self', () => {
    emitConstHead(cx, node, target, 'readonly');
    mark(cx, node, 'value', () => withExpression(cx, () => operandExpr(cx, value)));
  })));
  cx.b.emit(';');
}

// ["effect", {}, target|none, body] — the effect statement.
//
//   ~> expr           → __effect(() => { return expr; });
//   ~> <block>        → __effect(() => { … });
//                       (either form returns its last expression — the
//                       CLEANUP channel — unless that is a statement)
//   ~> -> body        → __effect((function() { … }));  (arrow value
//   h ~> => body      → const h = __effect(() => …);    passes through
//                       AS the effect function)
//   h ~> body         → const h = __effect(…);          (the dispose
//                       handle — a plain const, never reactive)
//
// An awaiting body emits an ASYNC arrow riding the runtime's
// async semantics (per-run AbortSignal, stale guards).
//
// Mapping story: $self covers the whole lowering; the bound form's
// target is exact and its operator role (the side-band label on
// the dropped EFFECT token) covers the emitted `=` (the reactive
// pattern); the BARE form's operator covers the emitted `__effect`
// name — the `~>` glyph's only generated manifestation. The body
// (`value` role) covers the synthesized wrapper; user statements
// inside stay exact.
export function effectStatement(cx, node, ind) {
  const [, , targetNode, body] = node;
  const target = isNone(targetNode) ? null : wordOf(targetNode);
  if (target === undefined) {
    throw positionedError(cx, node, `emitter: an effect handle takes a plain name — '<target> ~> …' cannot bind a ${isPatternNode(targetNode) ? 'destructuring pattern' : 'member or index target'}`);
  }
  // The lowering CALLS the runtime name the handle would bind — no
  // working reading exists (the declared-boundary class).
  if (target === '__effect') {
    throw positionedError(cx, node, `emitter: '__effect ~> …' would bind the very runtime name its own lowering calls (const __effect = __effect(…) — a TDZ self-reference); rename the handle`);
  }
  mark(cx, node, 'annotation', () => mark(cx, node, '$self', () => {
    if (target !== null) {
      emitConstHead(cx, node, target, 'effect');
      effectValue(cx, node, body, ind, false);
    } else {
      effectValue(cx, node, body, ind, true);
    }
  }));
  cx.b.emit(';');
}

// A render body's expressions embed inside synchronous generated
// scopes — _create, updater effects, block factories, event listeners
// and their __batch windows — none of which is async or a generator.
// A function VALUE (a handler arrow, a function prop, a callback)
// owns its own control context. The rule is enforced where the
// awaiting forms EMIT: no render emission pushes a function scope, and
// every function value does (emitFunc), so inside a render body the
// scope depth equals the depth the render opened at exactly when the
// form sits in a generated scope. Nothing about render's structure is
// re-derived, so no render shape can disagree with the check.
export function renderSyncGuard(cx, node) {
  const R = cx.rstate;
  if (R && cx.scopes.length === R.scopeDepth) throw renderSyncError(cx, node);
}

// The positioned error renderSyncGuard throws, in a form callers can
// also raise themselves.
export function renderSyncError(cx, node) {
  return positionedError(cx, node,
    "emitter: a render body evaluates synchronously — 'await'/'yield' cannot appear in a render expression " +
    "(text, attributes, props, and event listeners emit into non-async generated scopes); compute the value " +
    "into a member (a state written by an effect), or make the handler a function ('-> await ...')", cx.rstate.node);
}

// The first await/yield an EXPRESSION evaluates in its own scope:
// every function in it is a value and the walk stops there. Formal
// parameters and component member initializers are judged with it. A
// render local's value is too, before its binding is judged: the
// dead-local diagnostic runs at collection, ahead of emission, and
// would otherwise answer for a line whose defect is the await.
export function firstAwaitIn(cx, n) {
  if (!isStruct(n)) return null;
  if (isNode(n)) {
    const head = n[0];
    if (head === 'await' || (isCall(n) && n[1].await === true) || head === 'yield' || head === 'yield-from') return n;
    if (head === 'loop' && n[1].await === true) return n;
    // An effect is a function too: effectValue pushes its scope and
    // emits it async when it awaits. Its NodeStore row identifies the
    // real construct; a BOUND effect in an expression position is left
    // to its own diagnostic. A class body owns its awaits, but its
    // HERITAGE evaluates here.
    if (head === 'class') return firstAwaitIn(cx, n[3]);
    if (isFunc(n) || head === 'def' || isEffectDecl(cx, n)) return null;
  }
  for (let i = isNode(n) ? 2 : 0; i < n.length; i++) {
    const hit = firstAwaitIn(cx, n[i]);
    if (hit !== null) return hit;
  }
  return null;
}

// The `__effect(…)` call itself — shared by the statement form and
// the bare form's expression position (`x = (~> f())` binds the
// disposer). `markOp` marks the operator role over the emitted
// `__effect` name (the bare form; the bound form's operator is its
// `=`).
export function effectValue(cx, node, body, ind, markOp) {
  // The runtime calls the effect function — a generator frame would
  // never run its body. Nested functions keep their own yields.
  if (effectBodyYields(cx, body)) {
    throw positionedError(cx, node, "emitter: an effect ('~>') body cannot yield — the runtime calls the effect function (make the generator a named function the effect calls)");
  }
  const emitName = () => {
    const name = runtimeName(cx, '__effect');
    if (markOp) mark(cx, node, 'operator', () => cx.b.emit(name));
    else cx.b.emit(name);
  };
  // Arrow-valued bodies pass through AS the effect function; the
  // arrow's own emission carries async when its body awaits. `->`
  // groups (`__effect((function() {…}))`); `=>` emits bare.
  if (isFunc(body)) {
    emitName();
    cx.b.emit('(');
    mark(cx, node, 'value', () => withExpression(cx, () => {
      const wrap = body[0] === '->';
      if (wrap) cx.b.emit('(');
      expr(cx, body);
      if (wrap) cx.b.emit(')');
    }));
    cx.b.emit(')');
    return;
  }
  const isAsync = containsAwait(cx, body);
  emitName();
  cx.b.emit(isAsync ? '(async () => ' : '(() => ');
  // A returned function runs before the next run and on dispose; the
  // runtime owns that contract.
  if (isBlock(body)) mark(cx, node, 'value', () => withExpression(cx, () => blockFunctionBody(cx, node, body, ind, true)));
  else effectExpressionBody(cx, node, body, ind);
  cx.b.emit(')');
}

// A single-expression effect body as the braced body of the arrow the
// caller opened, returning the expression as the cleanup unless it is
// a statement. Still its own function scope: a new name it assigns
// hoists INSIDE the wrapper.
// A component body effect places no schema scope (`placeScope` false).
export function effectExpressionBody(cx, node, body, ind, placeScope = true) {
  const { entries, names } = scopedHoist(cx, [body], []);
  cx.scopes.push(names);
  cx.rframes.push({ reactive: new Set(), bound: names });
  cx.b.emit('{ ');
  if (entries.length) {
    hoistLine(cx, entries);
    cx.b.emit(' ');
  }
  if (placeScope) cx.face.tsPlaceSchemaScope(cx, [body], '');
  if (effectBranchWrites(cx, body)) {
    mark(cx, node, 'value', () => withExpression(cx, () => implicitReturn(cx, body, ind, true)));
    cx.b.emit(' }');
  } else {
    if (!effectTailWrites(cx, body)) cx.b.emit('return ');
    mark(cx, node, 'value', () => withExpression(cx, () => operandExpr(cx, body, true)));
    cx.b.emit('; }');
  }
  cx.scopes.pop();
  cx.rframes.pop();
}

// An effect's tail returns as its cleanup unless the tail is a
// statement: a write (`if open then win.onkeydown = (e) -> …` would
// otherwise register the handler it assigns as the cleanup), an
// update, a loop, or a declaration. Every other tail may produce the
// cleanup — a call (`~> subscribe(x)`), an optional call, a logical
// or conditional expression, `new`, a nested effect's dispose handle
// — and the runtime ignores a result that is not a function.
export function effectTailWrites(cx, stmt) {
  if (!isNode(stmt) || wordOf(stmt) !== undefined) return false;
  const h = stmt[0];
  // A parenthesized sequence (`(a = 0; b = 1)`) is the statement its
  // tail is; a branching tail inside one has no per-arm form there.
  if (isBlock(stmt) && stmt.length > 2) {
    const tail = stmt[stmt.length - 1];
    return effectTailWrites(cx, tail) || effectBranchWrites(cx, tail);
  }
  // A guarded write (`open and win.onkeydown = …`) is the `if` spelled
  // with an operator: its value is the write's.
  if ((h === '&&' || h === '||' || h === '??') && stmt.length === 4) {
    return effectTailWrites(cx, stmt[3]) || effectBranchWrites(cx, stmt[3]);
  }
  if (isAssignHead(h) || isUpdate(stmt)) return true;
  if (isLoopNode(stmt) || h === 'comprehension') return true;
  if (h === 'def' || h === 'class' || h === 'export') return true;
  if (isModuleImportNode(stmt) || isReactiveDecl(cx, stmt) || isReadonlyDecl(cx, stmt)) return true;
  return isEffectDecl(cx, stmt) && !isNone(stmt[2]);
}

// Does a branching tail end in a statement on any arm? Each arm then
// decides its own return (`if active then -> stop() else status =
// 'idle'` returns the first arm's cleanup and runs the second's write).
export function effectBranchWrites(cx, stmt) {
  if (!isNode(stmt)) return false;
  const armTail = (body) => {
    const stmts = branchStmts(body);
    const tail = stmts[stmts.length - 1];
    return effectTailWrites(cx, tail) || effectBranchWrites(cx, tail);
  };
  if (isIf(stmt)) {
    let arm = stmt;
    for (; isIf(arm[4]); arm = arm[4]) if (armTail(arm[3])) return true;
    return armTail(arm[3]) || (!isNone(arm[4]) && armTail(arm[4]));
  }
  if (stmt[0] === 'switch' && stmt.length === 5) {
    return stmt[3].some((w) => armTail(w[3])) || (!isNone(stmt[4]) && armTail(stmt[4]));
  }
  if (stmt[0] === 'try') {
    return armTail(isBlock(stmt[2]) ? stmt[2] : mkNode('block', stmt[2])) ||
      (!isNone(stmt[3]) && armTail(stmt[3][3]));
  }
  return false;
}

// Does an effect's body yield? `body` is a function node or a bare
// expression; a function's own body is the one searched.
export function effectBodyYields(cx, body) {
  return isFunc(body) ? containsYield(cx, body[3]) : containsYield(cx, body);
}

