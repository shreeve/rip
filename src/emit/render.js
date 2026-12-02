// The render DSL: one lowering, walked in two phases.
//
// _create() builds the static DOM through document calls; _setup()
// holds the reactive bindings — one __effect per dynamic text/
// attribute/class site (fine-grained: no vdom, no re-render).
// Dynamic constructs (conditionals, loops) compile to BLOCK
// FACTORIES — class methods returning the runtime's {c,m,p,d,
// _first,_s} handle — driven by swap/reconcile effects in _setup.
// The walk is TWO-PHASE: it first collects every emission as a
// closure into per-scope RECORDS (the class scope plus one record
// per factory — a factory is discovered mid-walk but emits after
// _setup, and class-mode render locals need a `let` line ahead of
// lines already walked), then replays them through the builder, so
// mapping rows land at real generated offsets. A render child with no
// reading rejects positioned; nothing in a render body is silently
// dropped.

import { isIdentifierName, isCustomElementName } from '../ident.js';
import { isComponentName, componentPathText, componentPathRoot, COMPONENT_NAME_HINT, MODIFIERS, MODIFIER_CALLS } from '../render.js';
import { SVG_ONLY_TAGS, BOOLEAN_ATTRS } from '../dom.js';
import { mintName, RENDER_FUNC_CHILD, RENDER_LOCAL_HIDDEN } from './names.js';
import { isCall, isList, isNode, isNone, isPlainCall, isStruct, mkNode, wordOf } from '../sexpr.js';
import { isAssignHead, PATTERN_LITERALS, isHtmlTag } from './helpers.js';
import { isComprehensionNode, isFunc, isSpread, isChildren, thisField, isRenderBinding, renderReading, isBlock, isObjectShape, isValuePair, optionalGuard, templateClasses } from './tree.js';
import { collectLeafNames, referencesNames } from './walks.js';
import { emitKeyLeaf, emitKeyWord, emitLeaf, emitLeafAs, emitQuotedWord, emitWordAt, expr, hostGlobal, isEffectDecl, isReactiveDecl, isReadonlyDecl, isStringLiteral, lexicallyBound, mark, needsGrouping, noteShorthandClasses, noteVocabulary, positionedError, positionedErrorAt, rowIdOf, takeTsDirectives, withExpression, withField } from './core.js';
import { asReference, bareRewrite, firstAwaitIn, frameOwning, importSpecOf, isRenderLoopName, loopBindingsOf, memberIsReactive, operandExpr, renderAmbiguity, renderSyncError, resolveBareRead, thisComponentFrame } from './reactive.js';
import { inScope, loopTempName, runtimeName } from './scope.js';
import { checkMatchSwitch, hasMatchArms, matchArmSexpr, matchChain, switchFrame, whenChain } from './match.js';
import { SVG_NS } from './components.js';
import { RUNTIMES } from './runtimes.js';
import { isChainNodeOf } from './chains.js';
import { ownMatchWrite } from './analyze.js';

// A bare `null` or `undefined` child renders nothing: an empty branch,
// or no node at all.
const isNothing = (word) => word === 'null' || word === 'undefined';
// A word's bare spelling: the lexer writes every plain string literal
// as `"…"`, and a hyphenated attribute key is one such leaf.
export const unquote = (word) => word.startsWith('"') && word.endsWith('"') ? word.slice(1, -1) : word;
// The prop a minted `__bind_x__` key (the `<=>` rewrite) binds, or null.
export const bindTarget = (key) => key.startsWith('__bind_') && key.endsWith('__') ? key.slice(7, -2) : null;
// A render binding spelled in the compiler's own namespace.
const reservedRenderName = (what, name) => `emitter: ${what} '${name}' — double-underscore names are the ` +
  'compiler/runtime namespace inside render (factory scaffolding and injected helpers live there)';
// The ways a child component can receive `children`, as a duplicate names them.
const CHILDREN_SPELLINGS = {
  prop: 'an explicit `children:` prop', body: 'element body content', slot: 'a nested `slot`',
};
// `class` and `className` are one attribute: a set holding either holds both.
const pairClassKeys = (keys) => {
  if (keys.has('class') || keys.has('className')) { keys.add('class'); keys.add('className'); }
};
// A `key:` pair anywhere but the first element of a render loop's body.
const LOOP_KEY_ELSEWHERE = "emitter: `key:` identifies loop rows — it is read only on the FIRST element of a `for` body inside " +
  'render; anywhere else it would leak into the DOM as an attribute';
// A string or number literal's first character.
const LITERAL_START = /^["'\d]/;

// ── Records and replay ────────────────────────────────────────────────

export function renderBody(cx, renderStmt, ind, frame) {
  const pad = '  '.repeat(ind + 1);
  const ipad = pad + '  ';
  const prev = cx.rstate;
  const classRecord = {
    kind: 'class', name: null, parent: null, self: null,
    creates: [], setups: [], vars: null,
    locals: new Set(), localDecls: new Map(), bindings: new Set(),
    refs: [], loopStack: [], stmts: [],
    forceNonStatic: false, root: null, originNode: renderStmt,
    renameHazardNames: new Set(), matchCreate: false,
  };
  cx.rstate = {
    elCount: 0, textCount: 0, blockCount: 0, svgDepth: 0,
    fragChildren: new Map(), tags: new Map(), svgEls: new Set(), elementHeads: new Set(),
    pendingClassArgs: null, pendingClassEl: null, pendingClassKeys: null,
    pad: ipad, frame, node: renderStmt,
    records: [], sink: classRecord, classRecord,
    transitionSlot: null, suppressedPairs: new Set(),
    slotSeen: false, scopeDepth: cx.scopes.length,
    match: ownMatchWrite(renderStmt[2]) !== null,
  };
  // ── Phase 1: the walk (collection only — no emission) ──
  const body = renderStmt[2];
  const stmts = isBlock(body) ? body.slice(2) : [body];
  classRecord.stmts = stmts;
  cx.rframes.push({ reactive: new Set(), bound: classRecord.bindings });
  let rootVar;
  try {
    rootVar = walkRenderRoot(cx, stmts);
  } finally {
    cx.rframes.pop();
  }
  closeRenderScope(cx, classRecord);
  // ── Phase 2: replay through the builder ──
  cx.b.emit(pad);
  cx.face.tsPrivate(cx);
  cx.b.emit('_create() {\n');
  mark(cx, renderStmt, '$self', () => mark(cx, renderStmt, 'body', () => {
    withRecordContext(cx, classRecord, () => {
      if (classRecord.locals.size > 0) {
        cx.b.emit(`${ipad}let ${[...classRecord.locals].join(', ')};\n`);
      }
      if ((classRecord.matchCreate = createsMatch(cx, classRecord))) cx.b.emit(`${ipad}let _;\n`);
      replayCreates(cx, classRecord, ipad);
    });
    cx.b.emit(`${ipad}return ${rootVar};\n`);
  }));
  cx.b.emit(`${pad}}\n`);
  if (classRecord.setups.length > 0) {
    cx.b.emit(pad);
    cx.face.tsPrivate(cx);
    cx.b.emit('_setup() {\n');
    withRecordContext(cx, classRecord, () => replaySetups(cx, classRecord, ipad));
    cx.b.emit(`${pad}}\n`);
  }
  for (const rec of cx.rstate.records) emitFactory(cx, rec, ind, renderStmt);
  cx.rstate = prev;
}

// The render-root walk: the renderable counting — binding
// statements (render locals) emit as JS lines and contribute no DOM
// child, so a lone element beside bindings still returns itself and
// an all-bindings body returns a comment placeholder.
function walkRenderRoot(cx, stmts) {
  if (stmts.length === 0 || (stmts.length === 1 && wordOf(stmts[0]) === 'null')) {
    // `render null` — a component with no DOM of its own.
    return 'null';
  }
  const rootVar = walkChildStmts(cx, stmts);
  // A multi-root fragment empties on insertion — capture the real
  // top-level nodes now so unmount can detach them (the runtime's
  // _nodes contract).
  if (cx.rstate.fragChildren.has(rootVar)) {
    renderLine(cx, null, () => cx.b.emit(`this._nodes = [...${rootVar}.childNodes]`));
  }
  return rootVar;
}

// Replay context: a record's deferred closures emit member reads
// through its self prefix (`ctx` in factories) and resolve its
// locals/loop variables as plain bindings (they shadow members —
// the one-walk rule).
export function withRecordContext(cx, rec, fn) {
  const prevSelf = cx.renderSelf;
  const prevRecord = cx.renderRecord;
  cx.renderSelf = rec.self;
  cx.renderRecord = rec;
  pushReplayFrame(cx, rec);
  try {
    fn();
  } finally {
    cx.rframes.pop();
    cx.renderSelf = prevSelf;
    cx.renderRecord = prevRecord;
  }
}

// A record's binding frame. Its `bindings` (the loop variables, own and
// threaded, and the render locals) feed two roles: `bound` shadows outer
// names, `loopVars` marks the emissions the token correction records
// (tsNoteNameSpan).
function recordFrame(rec) {
  return { reactive: new Set(), bound: rec.bindings, loopVars: rec.bindings, loopBindings: loopBindingsOf(rec) };
}

// While the walk records a block, its bindings only shadow: the
// function that declares them is not emitted yet.
function pushWalkFrame(cx, rec) {
  cx.rframes.push({ ...recordFrame(rec), block: false });
}

// A replay emits INTO the function whose `let`s and parameters the
// bindings are, so they are declarations to inScope there: a handler
// that assigns one writes it and declares no local.
function pushReplayFrame(cx, rec) {
  cx.rframes.push({ ...recordFrame(rec), block: true });
}

function replayCreates(cx, rec, pad) {
  // The pad, readable by a create fn that emits MULTI-LINE (the
  // child-component ctor with per-prop directive lines) — saved and
  // restored so a nested replay cannot leave a stale pad behind.
  const prevPad = cx.replayPad;
  const prevSite = cx.matchSite;
  cx.matchSite = matchSite(cx, rec.matchCreate);
  try {
    for (const { node, fn, semi, indent = '' } of rec.creates) {
      const linePad = pad + indent;
      cx.replayPad = linePad;
      cx.face.tsRenderDirectives(cx, node, linePad);
      cx.b.emit(linePad);
      mark(cx, node, '$self', fn);
      cx.b.emit(semi ? ';\n' : '\n');
    }
  } finally {
    cx.replayPad = prevPad;
    cx.matchSite = prevSite;
  }
}

function replaySetups(cx, rec, pad) {
  const prevSite = cx.matchSite;
  for (const s of rec.setups) {
    cx.matchSite = matchSite(cx, s.match === true);
    if (s.kind === 'effect') {
      cx.face.tsRenderDirectives(cx, s.node, pad);
      cx.b.emit(pad);
      mark(cx, s.node, '$self', () => {
        cx.b.emit(`${runtimeName(cx, '__effect')}(() => { `);
        if (s.match) cx.b.emit('let _; ');
        withNarrowedReads(cx, () => {
          cx.face.tsNarrowGuard(cx);
          s.fn();
        });
        cx.b.emit(' })');
      });
      cx.b.emit(';\n');
    } else {
      cx.face.tsRenderDirectives(cx, s.node, pad);
      s.fn(pad);
    }
  }
  cx.matchSite = prevSite;
}

// Emission under the active record's narrowed reads: the chains its
// enclosing branches tested, which the face may read as non-null.
const withNarrowedReads = (cx, fn) => withField(cx, 'narrowedReads', cx.face.tsNarrowedReadNames(cx), fn);

// One generated line inside _create/_setup (or a factory's c()):
// pad, an optional $self manifestation for the owning render node
// (one-to-many — a node's create line, append line, and effect line
// each carry a row), the statement semicolon outside the mark.
// Collected into the active record; emitted at replay.
function renderLine(cx, node, fn, semi = true) {
  cx.rstate.sink.creates.push({ node, fn, semi });
}

// ── Last-match sites ──────────────────────────────────────────────────
// In a render holding a match write (analyze.js ownMatchWrite), `_` is per
// SITE, a generated function: _create or c(), one effect, one block
// head's effect, and each closure the runtime runs later — a child's
// prop cell, a listener (a handler, a bind's write-back). A site that
// writes declares `_` (_create and c() at their top, an effect, a head or
// a prop cell inside its arrow; a listener cannot, so its write rejects),
// and a `_` read sees only a write before it in its own site. A branch
// that reads the `_` its `if` condition wrote is another function than
// the condition's swap effect, so that read rejects (matchRead). A render
// with no match write reads `_` from the enclosing scope, as any
// expression does.
const holdsMatch = (cx, x) => cx.rstate.match && x != null && ownMatchWrite(x) !== null;
// The render children whose create line writes none of their expressions.
const OWN_LINE_KINDS = new Set(['element', 'if', 'switch', 'loop']);
// Does a create line of `rec` write a match? A line whose node holds one,
// unless the node's create line writes none of it: an element's or a
// block's, or a live site's, whose line only makes what its effect writes.
function createsMatch(cx, rec) {
  if (!cx.rstate.match) return false;
  const live = new Set(rec.setups.map((s) => s.node));
  return rec.creates.some(({ node }) => !live.has(node) && node != null && !OWN_LINE_KINDS.has(renderReading(node).kind) && holdsMatch(cx, node));
}
// `declared` null: a site that cannot declare `_` (a listener).
const matchSite = (cx, declared) => (cx.rstate.match ? { declared, wrote: false } : null);
// The name `_` is the last-match binding in a render that writes it.
const rejectMatchName = (cx, name, node, what) => {
  if (name === '_' && cx.rstate.match) {
    throw positionedError(cx, node, `emitter: a ${what} cannot be named \`_\` in a render that writes \`_\` — there \`_\` is the last match; choose another name`);
  }
};
// A function inside the site that declares its own `_` owns its writes and reads.
const ownsMatch = (cx) => cx.scopes.slice(cx.rstate.scopeDepth).some((s) => s.has('_'));

// A match write: it lands where its site declared `_`.
export function matchWritten(cx, node) {
  const site = cx.matchSite;
  if (site === null || ownsMatch(cx)) return;
  if (site.declared === null) {
    throw positionedError(cx, node, 'emitter: a handler cannot write `_` outside its own function — the expression runs ' +
      'at each event, apart from the render; write the match inside the handler (`@click: -> …`)');
  }
  if (!site.declared) throw new Error('emitter: a render match write landed in a site that declares no `_`');
  site.wrote = true;
}

// A `_` read: it follows a match write of its own site.
export function matchRead(cx, node) {
  const site = cx.matchSite;
  if (site === null || ownsMatch(cx)) return;
  // A function written in the render runs when called, apart from its site.
  if (site.wrote && cx.scopes.length === cx.rstate.scopeDepth) return;
  throw wordError(cx, node,
    'emitter: `_` here holds no match — in a render that writes `_`, the matches claim the name, and each generated function and each function written there has its own `_`, ' +
    'set only by a match written before this point in it, never an enclosing `_` (rename an import or binding called ' +
    '`_`): each live text, attribute, condition, loop head, child prop and event handler is a site, and so is each ' +
    'branch and loop body; name the match as a member, which stays live: `m ~= name.match(/a(b)/)`, then `if m` and ' +
    '`span m[1]`');
}

// A node slot of the active record: a field of the instance in class
// scope, a `let` of the factory otherwise. Elements and text nodes
// number apart.
function newRenderVar(cx, hint = 'el') {
  return recordVar(cx, `_${hint}${cx.rstate.elCount++}`);
}

function newRenderText(cx) {
  return recordVar(cx, `_t${cx.rstate.textCount++}`);
}

function recordVar(cx, name) {
  const rec = cx.rstate.sink;
  if (rec.kind === 'class') return `this.${name}`;
  rec.vars.add(name);
  return name;
}

// A comment node: the `''` placeholder a root position with nothing to
// render stands as (`empty`), or an if/for block's anchor.
function renderComment(cx, hint, text) {
  const c = newRenderVar(cx, hint);
  renderLine(cx, null, () => cx.b.emit(`${c} = ${hostGlobal(cx, 'document')}.createComment('${text}')`));
  return c;
}

function newBlockName(cx) {
  // Block factories are class methods — a member spelling the next
  // name, or the face's `_iter` thunk beside it (iterThunkName),
  // would collide, so numbering skips it.
  let name;
  do {
    name = `create_block_${cx.rstate.blockCount++}`;
  } while (cx.rstate.frame.members.has(name) || cx.rstate.frame.members.has(`${name}_iter`));
  return name;
}

// Queue a `__effect(() => { … });` line for the active record's
// setup phase (_setup in class scope, p() in a factory). `checkExpr`
// is the effect's source expression when one exists: a CLASS-scope
// effect lives in _setup while render locals live in _create — a
// read across that boundary is a mount-time ReferenceError, so it
// rejects here (factory scopes share one closure; no check).
function renderEffect(cx, node, fn, checkExpr) {
  if (checkExpr !== undefined) checkSetupLocalRefs(cx, checkExpr, node);
  cx.rstate.sink.setups.push({ kind: 'effect', node, fn, match: holdsMatch(cx, checkExpr ?? node) });
}

// ── Scope and visibility ──────────────────────────────────────────────

// How does a bare name read inside the CURRENT render scope —
// 'local' (a render local of this scope), 'loop'/'loop-reactive' (a
// loop item/index variable, live when its collection is reactive)?
// Returns null for everything else. A name that is NOT in this
// scope but IS a render local of an ENCLOSING render scope REJECTS
// when `node` is given: locals never cross a factory boundary (each
// factory is its own JS function, so the read would ship a
// ReferenceError).
function renderVarKind(cx, name, node) {
  const R = cx.rstate;
  if (!R) return null;
  if (R.sink.locals.has(name)) return 'local';
  const entry = loopEntryOf(cx, name);
  if (entry !== null) return entry.reactiveSource ? 'loop-reactive' : 'loop';
  if (node !== undefined) {
    for (let r = R.sink.parent; r; r = r.parent) {
      if (r.locals.has(name)) throw positionedError(cx, node, RENDER_LOCAL_HIDDEN(name), cx.rstate.node);
    }
  }
  return null;
}

// The loop-stack entry whose item or index variable `name` reads as
// at the current sink, innermost first; null for anything else.
function loopEntryOf(cx, name) {
  const stack = cx.rstate.sink.loopStack;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].itemVar === name || stack[i].indexVar === name) return stack[i];
  }
  return null;
}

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
function noteRowClosure(cx, value) {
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
function checkCrossScopeLocals(cx, value, node) {
  const R = cx.rstate;
  if (!R) return;
  let loopVars = null;
  for (let r = R.sink.parent; r !== null; r = r.parent) {
    if (r.locals.size === 0) continue;
    loopVars ??= loopVarNames(cx);
    const hidden = new Set([...r.locals].filter((n) => !R.sink.locals.has(n) && !loopVars.has(n)));
    if (hidden.size > 0 && referencesNames(value, hidden, cx.stores)) {
      throw positionedError(cx, node,
        'emitter: this expression reads a render local of an ENCLOSING render scope — each dynamic block (a ' +
        'conditional branch, a loop body) is its own factory function, and render locals never cross that boundary; ' +
        'declare the local inside this block, or use a member', cx.rstate.node);
    }
  }
}

// A class-scope emission that lands in _setup (an effect body, a
// conditional's condition, a loop's collection, a keyFn) cannot
// read a render local — locals are `let`s inside _create's function
// scope.
function checkSetupLocalRefs(cx, value, node) {
  const rec = cx.rstate.sink;
  if (rec.kind !== 'class' || rec.locals.size === 0) return;
  if (referencesNames(value, rec.locals, cx.stores)) {
    throw positionedError(cx, node ?? value,
      'emitter: a render local cannot appear in a LIVE binding or a dynamic block head at the render top level — ' +
      'locals live in _create() and reactive machinery lives in _setup() (a compiled read here would be a ' +
      'mount-time ReferenceError); bind the value to a member instead', isStruct(value) ? value : cx.rstate.node);
  }
}

// A dynamic block's head (a condition, a collection, a key) emits in the
// enclosing scope's setup phase, after its own factory exists.
function checkBlockHead(cx, value, node) {
  rejectValueMarks(cx, value, node, '');
  checkSetupLocalRefs(cx, value, node);
  checkCrossScopeLocals(cx, value, node);
}

// A render local: `name = expr` declares a create-phase `let` (a
// create-time snapshot), compound forms mutate. Returns null — no DOM
// child.
function renderBinding(cx, stmt) {
  const [op, , target, value] = stmt;
  const name = wordOf(target);
  const rec = cx.rstate.sink;
  const control = firstAwaitIn(cx, value);
  if (control !== null) throw renderSyncError(cx, control);
  if (name.startsWith('__')) {
    throw positionedError(cx, stmt, reservedRenderName('render local', name));
  }
  rejectMatchName(cx, name, stmt, 'render local');
  if (loopEntryOf(cx, name) !== null) {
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
// `li`, never an <li>). An element's tag word reads no binding.
function closeRenderScope(cx, rec) {
  if (rec.localDecls.size === 0) return;
  const reads = new Set();
  collectLeafNames(rec.stmts, reads, 'skip-keys-and-targets', cx.rstate.elementHeads);
  for (const [name, decl] of rec.localDecls) {
    if (!reads.has(name)) {
      throw positionedError(cx, decl,
        `emitter: render local '${name}' is never read — a dead local renders NOTHING (if this line meant an ` +
        `element with expression text, spell it \`${name}\` + indented \`= expr\`: inside render \`${name} = expr\` ` +
        'declares a local named the tag)', cx.rstate.node);
    }
  }
}

// Does a render expression read anything reactive — a component
// member, a module-level `:=`/`~=` name, a deeper chain rooted at
// `this`, a plain member, or a module binding (signal-backed
// getters: a mutation's `pending`, a router's `navigating`), a
// component-method call (`@m()` or bare `m()`), or a loop
// item/index variable over a reactive collection? Module-level
// reactive names bind LIVE here (a one-time read would go silently
// stale), and index variables patch live (staying correct across
// keyed reorders). Over-wrapping a static chain in __effect runs it
// once, harmless.
function renderReactive(cx, sexpr) {
  const word = wordOf(sexpr);
  if (word !== undefined) {
    const kind = renderVarKind(cx, word);
    if (kind !== null) return kind === 'loop-reactive';
    const r = resolveBareRead(cx, word);
    return r === 'reactive' || r === 'member-reactive';
  }
  // A schema's code runs when its callables do, never in the binding.
  if (!isStruct(sexpr) || sexpr[0] === 'schema') return false;
  const field = thisField(sexpr);
  if (field !== null) return memberIsReactive(cx, field);
  if (sexpr[0] === '.' && sexpr.length === 4 && chainRootsLive(cx, sexpr[2])) return true;
  if ((sexpr[0] === '.' || sexpr[0] === '[]') && sexpr.length === 4 && chainRootsAtLiveLoopVar(cx, sexpr)) return true;
  if (isPlainCall(sexpr)) {
    const method = thisField(sexpr[2]);
    if (method !== null && cx.cframes.length > 0 && cx.cframes[cx.cframes.length - 1].members.has(method)) return true;
    const callee = wordOf(sexpr[2]);
    if (callee !== undefined && renderVarKind(cx, callee) === null && resolveBareRead(cx, callee) === 'member') return true;
  }
  // A node's head and attribute record are not reads.
  for (let i = isNode(sexpr) ? 2 : 0; i < sexpr.length; i++) if (renderReactive(cx, sexpr[i])) return true;
  return false;
}

// Is the plain member/index chain `n` rooted at `this`, a plain member,
// or a binding? A render local or a static loop row is a snapshot by
// construction, so its chain is not a root here.
function chainRootsLive(cx, n) {
  while (isNode(n) && (n[0] === '.' || n[0] === '[]') && n.length === 4) n = n[2];
  const name = wordOf(n);
  if (name === 'this') return true;
  if (name === undefined || renderVarKind(cx, name) !== null) return false;
  const r = resolveBareRead(cx, name);
  return r === 'member' || (r === null && (inScope(cx, name) || cx.facts.moduleBound.has(name)));
}

// Is the chain `n`, optional links included, rooted at a loop variable
// over a reactive collection?
function chainRootsAtLiveLoopVar(cx, n) {
  while (isNode(n) && (n[0] === '.' || n[0] === '[]' || n[0] === '?.' || n[0] === 'optindex') && n.length === 4) n = n[2];
  const name = wordOf(n);
  return name !== undefined && renderVarKind(cx, name) === 'loop-reactive';
}

// A value expression inside a render line — operand grouping, the
// component member rewrites live on the normal expr path. Returns
// the generated span of the expression INSIDE any grouping parens:
// TypeScript reports an argument's mismatch on the bare expression,
// parens skipped, so that is the span a relation site records.
export function renderExpr(cx, value) {
  let span = null;
  withExpression(cx, () => {
    const wrap = needsGrouping(value, 'operand');
    if (wrap) cx.b.emit('(');
    const start = cx.b.offset;
    expr(cx, value);
    span = [start, cx.b.offset];
    if (wrap) cx.b.emit(')');
  });
  return span;
}

// ── Dispatch and text ─────────────────────────────────────────────────

// `component` names the child component the spread sits on; null
// anywhere else in a render.
function renderSpreadError(cx, spread, component = null) {
  return positionedError(cx, spread, component !== null
    ? 'emitter: a spread has no reading on a child component — pass each prop as a named pair; to forward the ' +
      `caller's undeclared props onto '${component}', declare the wrapper \`component extends ${component}\` and ` +
      'construct it in the render'
    : 'emitter: a spread has no render reading — an element takes named attribute pairs, and `= expr` renders ONE value',
  cx.rstate.node);
}

// How a bare word reads at a render child position — the one answer
// every word site (a root or block line, an element's inline or
// own-line child, a child component's child) maps to its emission.
// In precedence order:
//   'nothing'    `null` / `undefined`: no node
//   'literal'    a quoted string, `true`/`false`/`this`, any spelling
//                that is no identifier or tag (renderWord rejects
//                `this`: the component is no text)
//   'local', 'loop', 'loop-reactive'   a render local or loop variable,
//                which shadows every reading below
//   'reactive'   a reactive name or reactive member: live text
//   'member'     a plain member: text
//   'component'  a component name: it mounts (a render line spells one
//                as a call; an inline branch body leaves it a word)
//   'value'      any other value binding: text, even one spelled like
//                a tag or `slot` — a name the program binds means its
//                value; a bare one whose binding only ever stores a
//                component (a spelling that cannot mount) rejects
//                rather than render the class
//   'slot'       `slot`: the received children
//   'tag'        an HTML or SVG tag or a custom element (`tag#id` too)
//   'unbound'    an identifier naming no value in scope
// The reading says what the word names; its position says what it
// builds (the four-slot rule). Alone on its line a tag word or `slot` is
// markup, and one the program binds rejects (rejectBoundMarkup); after an
// element's head a word is the line's text, and a tag word naming nothing
// rejects (rejectUnboundText). What 'unbound' does is the site's: a root or
// block line rejects (renderWord), `probe` rejects (renderNode), an
// element's child becomes its boolean attribute (renderBareAttribute), and
// a child component's identifier child reading 'unbound', 'literal' or
// 'tag', after its head or on its own line, becomes a boolean prop.
// Source parentheses make a component or tag name a value: it reads its
// binding, never markup, and rejects when it binds nothing.
// `scoped`: a render local of an enclosing scope rejects at `leaf`.
function wordReading(cx, leaf, scoped = true) {
  const word = wordOf(leaf);
  if (isNothing(word)) return 'nothing';
  const base = word.split('#')[0];
  if (/^["'`]/.test(word) || PATTERN_LITERALS.has(word) || !(isIdentifierName(base) || isHtmlTag(base))) return 'literal';
  // The `div` a bare `.` line mints names no binding.
  if (minted(cx, leaf)) return 'tag';
  const kind = base === word ? renderVarKind(cx, word, scoped ? leaf : undefined) : null;
  if (kind !== null) return kind;
  rejectUnmountable(cx, leaf, word);
  const r = resolveBareRead(cx, word);
  if (r === 'reactive' || r === 'member-reactive') return 'reactive';
  if (r === 'member') return 'member';
  if (isComponentName(word)) {
    if (!leaf.parenthesized) return 'component';
    if (!valueBound(cx, word)) throw unboundWordError(cx, leaf, word, `(globalThis.${word})`);
  }
  if (valueBound(cx, word)) return 'value';
  if (leaf.parenthesized && isHtmlTag(base)) throw unboundWordError(cx, leaf, word, `(globalThis.${word})`);
  if (word === 'slot') return 'slot';
  return isHtmlTag(base) ? 'tag' : 'unbound';
}

// A word whose binding only ever stores a component of this module, in
// a spelling that cannot mount, would render the class as text, call it
// without `new`, or build the tag it is spelled like: it rejects at the
// word, bare (a reactive binding too) or heading the line `call` (`p#id`
// too). A render local or a loop variable answers first. An optional call
// of a mountable name (`Card? x: 1`) calls the class too.
function rejectUnmountable(cx, leaf, word, call = null) {
  const name = word.split('#')[0];
  if (leaf.parenthesized) return;
  const own = renderVarKind(cx, name) !== null;
  if (!own && frameOwning(cx, name, 'ctors')?.ctors.get(name) === 'component') {
    if (!isComponentName(name)) {
      throw wordError(cx, leaf, `emitter: '${name}' is a component, but a template reads this spelling as a value (${COMPONENT_NAME_HINT})`);
    }
    if (call?.[1].opt === true) {
      const fix = respelledCall(cx, call, name);
      throw wordError(cx, leaf, `emitter: '${name}' is a component, and an optional call runs its class without \`new\` — ` +
        (fix === null ? 'drop the `?` to mount it' : `a component mounts as \`${fix}\``));
    }
  }
}

// A call of a word whose binding only ever stores a class or a component
// of this module runs the class without `new`, which throws, so it rejects
// with the construction spelling; `@Inner(…)` does the same for a
// component member. A nearer binding of the name (a render local or loop
// variable, a parameter, a local) answers first. A write through an
// instance (`app.Inner = f`) is out of the proof's sight, the accepted
// cost of the member rule. A handler's advice names a function that
// constructs one per event.
export function rejectClassCall(cx, call, at = call[2]) {
  const member = thisField(at);
  const name = member ?? wordOf(at);
  if (name === undefined || (member === null && renderVarKind(cx, name) !== null)) return;
  const kind = (member !== null ? thisComponentFrame(cx) : frameOwning(cx, name, 'ctors'))?.ctors.get(name);
  if (kind === undefined) return;
  const callee = member === null ? name : textOf(cx, at);
  const its = kind === 'class' ? 'the' : 'its';
  const fix = respelledCall(cx, call, `${callee}.new`, at);
  const make = fix === `${callee}.new` ? `${callee}.new()` : fix ?? `${callee}.new(…)`;
  const what = `emitter: '${callee}' is a ${kind}, and`;
  if (cx.handler === call) throw wordError(cx, at, `${what} a handler that calls it runs ${its} class without \`new\` — write \`-> ${make}\` to construct one per event`);
  throw wordError(cx, at, `${what} calling it runs ${its} class without \`new\` — write \`${make}\` to construct one`);
}

// A one-line call respelled with its callee `callee` and any optional
// mark dropped (`Card? x: 1` → `Card x: 1`, `P(1)` → `P.new(1)`); null
// when the exact spelling is out of reach (a multi-line call, a
// parenthesized callee). `at` is the callee's node (the word under an
// awaited callee's `!`).
function respelledCall(cx, call, callee, at = call[2]) {
  const rest = cx.b.source.slice(spanOf(cx, at)[1], spanOf(cx, call)[1]);
  return at.parenthesized || rest.includes('\n') ? null : callee + rest.replace(/^\?\.?/, '');
}

// Does `name` bind a value here? A name an `import type` binds is a
// type: the import is erased, so a read of it would throw.
function valueBound(cx, name) {
  return lexicallyBound(cx, name) && importSpecOf(cx, name)?.typeOnly !== true;
}

// Does a member path's root name something here: a render local or loop
// variable, a component member, or a binding in scope or at module level?
function pathRootBound(cx, root) {
  return renderVarKind(cx, root) !== null || resolveBareRead(cx, root) !== null || inScope(cx, root) ||
    cx.facts.moduleBound.has(root);
}

// The readings that build markup rather than text.
const MARKUP_READINGS = new Set(['slot', 'component', 'tag']);

// The node a word child renders as, by its reading; null for nothing.
// Emission by reading: literal/local/loop/member/value -> static text;
// loop-reactive and reactive -> live text; slot -> the received children;
// tag -> an element; unbound -> rejects; component -> mounts it.
// An unbound word reaches here only where no element owns the line (a
// render root, a block's root), so no attribute can take it.
function renderWord(cx, leaf, word, reading) {
  switch (reading) {
    case 'nothing':
      return null;
    case 'literal':
      if (word === 'this') throw wordError(cx, leaf, 'emitter: `this` is the component, not text — render a member with `= @name`');
      // `true`/`false` are their spelling as text: a string literal,
      // which the face's createTextNode(string) accepts.
      if (word === 'true' || word === 'false') return renderStaticText(cx, null, () => emitQuotedWord(cx, leaf, word), 'literal');
      return renderStaticText(cx, null, () => (/^["'`]/.test(word) ? cx.b.emit(word) : expr(cx, leaf)), 'literal');
    case 'local': case 'loop':
      return renderStaticText(cx, null, () => emitLeaf(cx, leaf, word));
    case 'loop-reactive':
      return renderLiveText(cx, null, () => emitLeaf(cx, leaf, word));
    case 'reactive':
      return renderLiveText(cx, null, () => emitWordRead(cx, leaf));
    case 'member':
      return renderStaticText(cx, null, () => emitWordRead(cx, leaf));
    case 'value':
      return renderStaticText(cx, null, () => expr(cx, leaf));
    case 'component':
      return renderChildComponent(cx, leaf, word, []);
    case 'slot':
      return renderSlot(cx, leaf, []);
    case 'tag':
      return renderElement(cx, leaf, templateClasses(leaf));
    case 'unbound':
      throw unboundWordError(cx, leaf, word);
  }
}

// A word read the lowering may spell longer than the word (`count` as
// `this.count.value`); the face marks it over the word, so a complaint
// about the whole read lands on it.
function emitWordRead(cx, leaf) {
  cx.face.tsWordRead(cx, leaf, () => expr(cx, leaf));
}

// An unbound word reads nothing, as markup or as a value. `read` is the
// form that reads the global at the word's site: `= word` on a render
// line, `globalThis.word` inside a parenthesized value, and
// `(globalThis.Word)` for a parenthesized component name, whose bare
// path would read as a component.
function unboundWordError(cx, leaf, word, read = `= ${word}`) {
  return wordError(cx, leaf, `emitter: '${word}' names no element, component or value in scope — Rip knows the HTML ` +
    `and SVG elements its DOM vocabulary lists; write \`"${word}"\` for the text, or ` +
    `\`${read}\` to read a global`);
}

// A rejection at a render word: positioned at the word's own NodeStore
// span, on either face.
function wordError(cx, leaf, message) {
  const id = isNode(leaf) ? cx.stores.idOf(leaf) : null;
  const span = id === null ? null : cx.stores.selfSpan(id);
  return span ? positionedErrorAt(span[0], span[1], message) : positionedError(cx, null, message, cx.rstate?.node);
}

// A tag word, `slot`, or a selector builds markup by its spelling, so one
// whose root the program binds (`bound`) rejects rather than silently stop
// reading the binding: alone on its line, or heading markup with
// `content` (text or call arguments: `code "hi"`, `data.get "x"`). With
// only attributes or a block it is the element. `= x` renders the value,
// and parentheses make it one.
function rejectBoundMarkup(cx, node, root, bound, content = false) {
  if (!bound || node.parenthesized || !isHtmlTag(root)) return;
  const [start] = spanOf(cx, node), src = cx.b.source, value = textOf(cx, node).split('\n')[0].trim();
  const fix = src.slice(src.lastIndexOf('\n', start - 1) + 1, start).trim() === '' ? `= ${value}` : `(${value})`;
  const message = content
    ? `emitter: \`${root}\` is a binding; write \`${fix}\` to call it, or rename the binding — a tag word heading markup builds a <${root}>`
    : `emitter: \`${root}\` is a binding; write \`${fix}\` for its value — a tag word alone on its line builds a <${root}>`;
  throw wordOf(node) !== undefined ? wordError(cx, node, message) : positionedError(cx, node, message, cx.rstate.node);
}

// `@event.prevent` after an element's or component's head is a listener
// written without its handler, unless `event` is a member, whose property
// it then reads. Source parentheses and a function hold code, where it is
// a plain read.
function rejectModifierRead(cx, x) {
  if (!isNode(x) || x.parenthesized || isFunc(x)) return;
  const event = x[0] === '.' && x.length === 4 ? thisField(x[2]) : null;
  const mod = event === null ? undefined : wordOf(x[3]);
  if (MODIFIERS.has(mod) && thisComponentFrame(cx)?.members.has(event) === false) {
    throw positionedError(cx, x, `emitter: \`@${event}.${mod}\` reads \`${event}\`, which is no member here; event modifiers are not ` +
      `supported — handle it in the listener: \`@${event}: (e) -> ${MODIFIER_CALLS[mod] ?? ''}…\``, cx.rstate.node);
  }
  const parts = isCall(x) && tightCall(cx, x) ? [x[2]] : x.slice(2);
  for (const part of parts) rejectModifierRead(cx, part);
}

// After an element's or component's head, a word, member chain or call is
// the line's text, whatever it spells; a call with no arguments alone on its
// line, and a parenthesized selector or tag call, are values. One whose tag-spelled root names nothing rejects rather
// than read a global. `at` is 'inline', 'line' or 'paren'.
function rejectUnboundText(cx, node, root, at) {
  const text = textOf(cx, node).split('\n')[0];
  const message = at === 'inline'
    ? `emitter: '${root}' names nothing here, and \`${text}\` after the head is the line's text — put it on a line of its own to nest a <${root}>`
    : at === 'line' ? `emitter: '${root}' names nothing here, and \`${text}\` calls it — drop the \`()\` to build a <${root}>`
    : `emitter: '${root}' names nothing here, and the parentheses make \`${text}\` a value — drop them to build a <${root}>`;
  throw wordOf(node) !== undefined ? wordError(cx, node, message) : positionedError(cx, node, message, cx.rstate.node);
}

// A text value's bare word reads what a render word reads: an operand,
// an argument or a spaced call's callee that names nothing here rejects
// rather than read a global — after a head it most likely meant markup
// (`p ok and a`; `button disabled "Go"`, an attribute and text). A name
// a delivered runtime injects (`kind`, `zip`, `getContext`) and the
// last-match `_` are bound; a type-only import is not, its import being
// erased. Value spellings read a global as code does: a path's root
// (`window.x`, `Math.max(…)`), a tight call's callee or a template's tag
// (`parseInt(s)`), a component-spelled word (`NaN`, `String(x)`, and so
// any capitalized name), and the operand `typeof` or `?` probes. A
// function, comprehension, loop or class binds names out of this walk's
// sight, and a symbol, regex or type reads none.
const OPAQUE_TEXT_HEADS = new Set(['def', 'class', 'comprehension', 'do-iife', 'loop', 'try', 'schema',
  'symbol', 'regex', 'here-regex', 'pickitem', 'import', 'type-decl']);
function rejectUnboundReads(cx, value, inline) {
  const hit = unboundRead(cx, value);
  if (hit === null) return;
  const word = wordOf(hit), text = textOf(cx, value).split('\n')[0];
  if (importSpecOf(cx, word)?.typeOnly === true) {
    throw wordError(cx, hit, `emitter: '${word}' is a type-only import, which the output erases, so the text \`${text}\` reads nothing — import it as a value`);
  }
  const after = cx.b.source.slice(spanOf(cx, hit)[1], spanOf(cx, value)[1]), rest = after.trim();
  const spaced = isCall(value) && value[2] === hit && /^[ \t]/.test(after) && value.slice(3).every((a) => wordOf(a) !== undefined || a[0] === 'str');
  const attr = `for the \`${word}\` attribute and the text write \`${word}, ${rest}\` (or \`${word}: true, ${rest}\`), or `;
  const fix = !spaced ? `write \`globalThis.${word}\` to read a global`
    : `${inline ? attr : ''}write \`globalThis.${word}(${rest})\` to call a global`;
  throw wordError(cx, hit, `emitter: '${word}' names nothing here, so the text \`${text}\` reads nothing — ${fix}`);
}
function unboundRead(cx, x) {
  if (!isNode(x)) return isList(x) ? x.reduce((hit, c) => hit ?? unboundRead(cx, c), null) : null;
  const h = x[0];
  if (h === 'name') {
    const word = wordOf(x);
    const bound = word === '_' || (pathRootBound(cx, word) ? importSpecOf(cx, word)?.typeOnly !== true
      : RUNTIMES.some((rt) => cx.facts.runtimes.has(rt.key) && rt.names.includes(word)));
    return isIdentifierName(word) && !isComponentName(word) && !minted(cx, x) && !bound ? x : null;
  }
  if (OPAQUE_TEXT_HEADS.has(h) || isFunc(x)) return null;
  const root = (r) => (wordOf(r) === undefined ? r : null);
  const kids = (h === '.' || h === '?.' || h === '.{}' || h === '?.{}') ? [root(x[2])]
    : tightCall(cx, x) || h === 'tagged-template' ? [root(x[2]), ...x.slice(3)]
    : (h === '[]' || h === 'optindex') && x.length === 4 ? [root(x[2]), x[3]]
    : h === ':' && x.length === 4 ? [isStruct(x[2]) ? x[2] : null, x[3]]
    : (h === 'typeof' || h === '?') && x.length === 3 ? [root(x[2])]
    : isAssignHead(h) || h === 'cast' || h === 'satisfies' || h === 'typed-var' ? [x[h.endsWith('=') ? 3 : 2]]
    : x.slice(2);
  return unboundRead(cx, kids);
}

// Every tag starts its own line: after a head, a tag-spelled word, chain or
// call (`x`, reading `r`) is the line's text, so one carrying what only an
// element takes (an id, classes, attributes, a branch or children) rejects.
// A tight call is a value call (`span caption(Object)`): only those reject
// among its arguments. A spaced one's words are text or reject naming the
// word (`p a b`, `p a disabled` with `b`, `disabled` unbound), and a tag
// word with its own text there gets the same check. Its root naming
// nothing rejects as text that reads nothing. `outer` heads the call.
const BRANCH_KINDS = new Set(['if', 'switch', 'loop', 'slot']);
function rejectInlineMarkup(cx, x, r, outer = x) {
  const tight = tightCall(cx, x);
  const markup = (a) => isObjectShape(a) || isChildren(a) || (wordOf(a) === undefined && isNode(a) &&
    (tight ? BRANCH_KINDS.has(renderReading(a).kind) : !['text', 'element'].includes(renderReading(a).kind)));
  if (r.id !== undefined || r.classExprs !== undefined || r.args.some(markup)) {
    // A bound word whose only markup is its children may have meant its value.
    const value = outer === x && r.id === undefined && r.classExprs === undefined && pathRootBound(cx, r.tag) &&
      r.args.every((a) => isChildren(a) || !markup(a));
    const text = r.args.filter((a) => !isChildren(a)).map((a) => textOf(cx, a)).join(', ');
    throw ownLineError(cx, outer, value ? `, or write \`${textOf(cx, x[2])}(${text})\` for its value` : '');
  }
  if (!pathRootBound(cx, r.tag)) rejectUnboundText(cx, x, r.tag, 'inline');
  if (tight) return;
  for (const a of r.args) {
    const word = wordOf(a);
    const reading = word === undefined ? null : wordReading(cx, a);
    if (reading === 'tag') rejectUnboundText(cx, a, word, 'inline');
    if (reading === 'unbound') {
      throw wordError(cx, a, `emitter: '${word}' names nothing here, so the text \`${textOf(cx, x).split('\n')[0]}\` reads ` +
        `nothing — put \`${ownLineHead(cx, outer)}\` on its own indented line to give it the \`${word}\` attribute`);
    }
    if (reading === 'component' || reading === 'slot') throw ownLineError(cx, outer);
    const ar = word === undefined && isNode(a) ? renderReading(a) : null;
    if (ar?.kind === 'element') rejectInlineMarkup(cx, a, ar, outer);
  }
}

// The one-tag rejection for `x`, a tag or component heading markup after a
// head; `fix` adds a fix-it. A dynamic-class head is named whole.
function ownLineHead(cx, x) {
  const head = textOf(cx, isCall(x) ? x[2] : x);
  return head.endsWith('.') ? textOf(cx, x).split('\n')[0] : head;
}
function ownLineError(cx, x, fix = '') {
  const r = renderReading(x);
  return wordError(cx, tagLeaf(x, r.tag) ?? (isCall(x) ? x[2] : x), 'emitter: every tag starts its own line — put ' +
    `\`${ownLineHead(cx, x)}\` on its own indented line to nest it${fix} (after the head a word is the line's text, ` +
    'which takes no attributes or children)');
}

// Nothing mounts after a head; a component-spelled word there naming
// nothing is a global meant as text (`span Infinity`).
function inlineComponentError(cx, x, leaf = x) {
  const word = wordOf(leaf);
  return pathRootBound(cx, word) ? ownLineError(cx, x) : unboundWordError(cx, leaf, word, `(globalThis.${word})`);
}

// The main render-tree dispatch, by the node's reading (renderReading).
// Returns the created node's var name, or null for a statement with no
// DOM child (a render local). `probe` asks the same dispatch without
// emitting: true when the node would render as markup, false when as
// text; a rejection still throws. `inline`: the node follows an element's
// or component's head, where a tag-spelled word, chain or call is text;
// elsewhere it stands on a line of its own.
function renderNode(cx, sexpr, probe = false, inline = false) {
  if (isSpread(sexpr)) throw renderSpreadError(cx, sexpr);
  const word = wordOf(sexpr);
  if (word !== undefined) {
    const reading = wordReading(cx, sexpr);
    if (probe) {
      if (reading === 'unbound') throw unboundWordError(cx, sexpr, word, `globalThis.${word}`);
      return MARKUP_READINGS.has(reading);
    }
    if (inline && reading === 'component') throw inlineComponentError(cx, sexpr);
    rejectBoundMarkup(cx, sexpr, word, VALUE_READINGS.has(reading));
    return renderWord(cx, sexpr, word, reading);
  }
  if (!isNode(sexpr)) {
    throw positionedError(cx, sexpr, 'emitter: unsupported render child');
  }
  const head = isCall(sexpr) ? wordOf(sexpr[2]) : undefined;
  if (head !== undefined) rejectUnmountable(cx, sexpr[2], head, sexpr);
  // Bare `@prop` as a child: never implicit text.
  const field = thisField(sexpr);
  if (field !== null) {
    throw positionedError(cx, sexpr,
      `emitter: bare \`@${field}\` is not rendered as text — use \`= @${field}\` to render it`);
  }
  // A parenthesized component path is a value, like a parenthesized
  // component name; its root must name something, as a mounted path's
  // does, or be `globalThis`, the spelling of a global read.
  const memberTag = sexpr.parenthesized ? componentPathText(sexpr) : null;
  if (memberTag !== null) {
    const root = componentPathRoot(memberTag);
    if (root !== 'globalThis' && !pathRootBound(cx, root)) {
      throw positionedError(cx, sexpr, `emitter: '${root}' names nothing in scope, so \`(${memberTag})\` reads no value — ` +
        `write \`(globalThis.${memberTag})\` to read a global`, cx.rstate.node);
    }
  }
  if (sexpr.parenthesized && !probe) {
    const { tag } = templateClasses(isCall(sexpr) ? sexpr[2] : sexpr);
    if (tag !== null && isHtmlTag(tag) && !pathRootBound(cx, tag)) rejectUnboundText(cx, sexpr, tag, 'paren');
  }
  const r = renderReading(sexpr);
  switch (r.kind) {
    case 'binding': return probe || renderBinding(cx, sexpr);
    case 'if': return probe || renderCond(cx, sexpr);
    case 'switch': return probe || renderSwitch(cx, sexpr);
    case 'loop': return probe || renderLoop(cx, sexpr);
    case 'slot': return probe || renderSlot(cx, sexpr, r.args);
    case 'component':
      // After a head nothing mounts: a tight call with no attribute is text
      // (`span Card(1)` calls `Card`, a render local's or a class's, which
      // rejects without `new`), and any other component or path rejects.
      if (inline && tightCall(cx, sexpr) && !r.args.some(isObjectShape)) break;
      if (inline) throw sexpr.length === 3 && wordOf(sexpr[2]) !== undefined ? inlineComponentError(cx, sexpr, sexpr[2]) : ownLineError(cx, sexpr);
      return probe || renderChildComponent(cx, sexpr, r.name, r.args);
    case 'element': {
      // A tag word or selector heads an element by its spelling; after a
      // head it is text (rejectInlineMarkup). A call with no arguments alone
      // on its line is a value too (`a.toUpperCase()`).
      if (inline) {
        rejectInlineMarkup(cx, sexpr, r);
        break;
      }
      const chain = sexpr[0] === '.' && r.classExprs === undefined;
      const spelled = r.id === undefined && !minted(cx, tagLeaf(sexpr, r.tag));
      if (r.classExprs === undefined && tightCall(cx, sexpr) && r.args.length === 0 && spelled) {
        if (!probe && !pathRootBound(cx, r.tag)) rejectUnboundText(cx, sexpr, r.tag, 'line');
        break;
      }
      // A selector alone on its line whose root the program binds rejects,
      // and so does a head with text or call arguments rooted at a render
      // local or loop variable, or a selector rooted at any binding: each
      // read a value or rejected before. A member, module or import word
      // heading an element with text stays its element. (An `#id` has no
      // value reading, and a minted `div` no binding.)
      const content = r.args.some((a) => !isObjectShape(a) && !isChildren(a)) &&
        (r.classes.length > 0 || renderVarKind(cx, r.tag) !== null);
      if ((chain || content) && spelled && pathRootBound(cx, r.tag)) {
        if (probe) return false;
        rejectBoundMarkup(cx, sexpr, r.tag, true, content);
      }
      return probe || renderElement(cx, sexpr, r);
    }
  }
  const headStr = sexpr[0];
  // Any OTHER assignment shape at a child position has no render
  // reading: a member write belongs in a handler.
  if (isAssignHead(headStr) && sexpr.length === 4) {
    throw positionedError(cx, sexpr,
      'emitter: an assignment at a render child position must declare a render local (`name = expr` / compound forms ' +
      'on a plain name) — member and chain writes have no render reading here; put the write in a handler or method');
  }
  // A parenthesized branch is a value (`p (if ok then a else 0)`), so
  // one whose branch the dispatch reads as markup has no reading.
  const branch = (headStr === 'if' || headStr === 'switch') && sexpr.parenthesized ? markupBranch(cx, sexpr) : null;
  if (branch !== null) {
    throw positionedError(cx, branch, 'emitter: a parenthesized branch is a value, and this branch reads as render ' +
      'markup — drop the parentheses and write the branch as a block to render it', sexpr);
  }
  // The loop shapes with no reconcile reading reject loudly, named.
  const over = headStr === 'loop' && sexpr.length === 7 ? sexpr[1].over : null;
  if (over === 'of') {
    throw positionedError(cx, sexpr,
      'emitter: `for … of` (object iteration) has no reconcile reading inside render — ' +
      '__reconcile expects an array and crashes at mount; iterate entries instead: ' +
      '`for pair in Object.entries(obj)`');
  }
  if (over === 'as') {
    throw positionedError(cx, sexpr,
      'emitter: an async loop has no render reading — reconciliation is synchronous; collect the items into a state ' +
      'member and loop over it');
  }
  if (isComprehensionNode(sexpr) || headStr === 'while' || over === 'forever' || over === 'times') {
    throw positionedError(cx, sexpr,
      'emitter: only `for … in` drives list rendering — while/loop/comprehensions have no reconcile reading inside ' +
      'render');
  }
  if (isEffectDecl(cx, sexpr) || isReactiveDecl(cx, sexpr) || isReadonlyDecl(cx, sexpr)) {
    throw positionedError(cx, sexpr,
      'emitter: declarations and effects have no render-body reading — declare members in the component body, above render');
  }
  if (headStr === 'text') return !probe && renderTextExpr(cx, sexpr[2], sexpr);
  if (isFunc(sexpr)) throw positionedError(cx, sexpr, RENDER_FUNC_CHILD, cx.rstate.node);
  return !probe && renderTextExpr(cx, sexpr, null, inline);
}

// The first branch value of an if/switch that the render lowering
// would read as markup on a line of its own, or null.
function markupBranch(cx, x) {
  const branches = x[0] === 'if' ? [x[3], x[4]] : [...x[3].map((w) => w[3]), x[4]];
  for (const v of branches.flatMap((b) => (isBlock(b) ? b.slice(2) : isList(b) ? b : isNone(b) ? [] : [b]))) {
    const nested = isNode(v) && (v[0] === 'if' || v[0] === 'switch');
    const found = nested ? markupBranch(cx, v) : renderNode(cx, v, true) ? v : null;
    if (found !== null) return found;
  }
  return null;
}

// A statement list at a root position (the render body, a factory
// body, a child component's projection): 0 renderables → comment
// placeholder; 1 → itself; n → a DocumentFragment. `build` renders one
// statement and answers its node's var, or null when it renders none.
function walkRootStmts(cx, stmts, build) {
  const renderables = stmts.reduce((n, s) => n + (isRenderBinding(s) || isNothing(wordOf(s)) ? 0 : 1), 0);
  if (renderables < 2) {
    let only = null;
    for (const stmt of stmts) only = build(stmt) ?? only;
    // A counted renderable always builds a node, so only 0 takes the placeholder.
    return only ?? renderComment(cx, 'empty', '');
  }
  const frag = newRenderVar(cx, 'frag');
  renderLine(cx, null, () => cx.b.emit(`${frag} = ${hostGlobal(cx, 'document')}.createDocumentFragment()`));
  const children = [];
  for (const stmt of stmts) {
    const childVar = build(stmt);
    if (childVar == null) continue;
    renderLine(cx, null, () => cx.b.emit(`${frag}.appendChild(${childVar})`));
    children.push(childVar);
  }
  cx.rstate.fragChildren.set(frag, children);
  return frag;
}

// A block's own statements. The transition slot (a branch's
// first-element claim) closes after the block's FIRST renderable: only
// the block's _first can carry a working directive.
function walkChildStmts(cx, stmts) {
  const R = cx.rstate;
  return walkRootStmts(cx, stmts, (stmt) => {
    const v = renderNode(cx, stmt);
    if (v != null && R.transitionSlot !== null && R.transitionSlot.record === R.sink) R.transitionSlot = null;
    return v;
  });
}

// A block of template children (a conditional branch, a loop body).
// Non-blocks render as one child; a postfix conditional's plain
// [statement] wrapper unwraps.
function renderChildBlock(cx, body) {
  if (isBlock(body)) return walkChildStmts(cx, body.slice(2));
  return renderNode(cx, body) ?? renderComment(cx, 'empty', '');
}

// A text child's value, by the one text rule: null and undefined render
// nothing, any other value its string (`0`, `false`) — `value ?? ''`, which
// the DOM converts. `kind` 'literal' is a quoted or numeric literal or an
// interpolated string, never nullish and its own text; 'lone' is a string
// that is one interpolation (`"#{x}"`), emitted as that value. The face
// checks the value as text (tsTextValue).
function emitTextValue(cx, emitValue, kind) {
  cx.face.tsTextValue(cx, emitValue, kind === 'lone');
  if (kind !== 'literal') cx.b.emit(" ?? ''");
}

// A text node written once: `t = document.createTextNode(<value>)`.
function renderStaticText(cx, node, emitValue, kind = null) {
  const t = newRenderText(cx);
  renderLine(cx, node, () => {
    cx.b.emit(`${t} = ${hostGlobal(cx, 'document')}.createTextNode(`);
    emitTextValue(cx, emitValue, kind);
    cx.b.emit(')');
  });
  return t;
}

// A text node bound live: created empty, its data written by an effect
// (checkExpr as renderEffect takes it).
function renderLiveText(cx, node, emitValue, checkExpr, kind = null) {
  const t = newRenderText(cx);
  renderLine(cx, node, () => cx.b.emit(`${t} = ${hostGlobal(cx, 'document')}.createTextNode('')`));
  renderEffect(cx, node, () => {
    cx.b.emit(`${t}.data = `);
    emitTextValue(cx, emitValue, kind);
    cx.b.emit(';');
  }, checkExpr);
  return t;
}

// The interpolation of a string that is one interpolation and nothing
// else (`"#{x}"`), or null.
function loneInterpolation(x) {
  if (!isNode(x) || x[0] !== 'str') return null;
  const parts = x.slice(2).filter((c) => isList(c) || (!isNone(c) && wordOf(c).length > 2));
  return parts.length === 1 && isList(parts[0]) && parts[0].length === 1 ? parts[0] : null;
}

// Text from an expression: a live binding when anything reactive is
// read, a one-time write otherwise. `owner` is the `= expr` line, whose
// value role the face marks around the expression — its span IS the
// expression, so a bare member/reactive read re-marks an EXACT row
// inside the effect. Only that line reads a global bare; `inline` text
// follows a head.
function renderTextExpr(cx, value, owner = null, inline = false) {
  const node = owner ?? (isStruct(value) ? value : null);
  rejectValueMarks(cx, value, node);
  checkCrossScopeLocals(cx, value, node ?? cx.rstate.node);
  if (owner === null) rejectUnboundReads(cx, value, inline);
  const lone = loneInterpolation(value);
  const kind = lone !== null ? 'lone' : isStringLiteral(value) || /^[0-9]/.test(wordOf(value) ?? '') ? 'literal' : null;
  const read = lone === null ? () => renderExpr(cx, value)
    : () => mark(cx, value, '$self', () => mark(cx, lone, '$self', () => renderExpr(cx, lone[0])));
  const emitValue = owner === null ? read : () => mark(cx, owner, 'value', read);
  return renderReactive(cx, value) ? renderLiveText(cx, node, emitValue, value, kind) : renderStaticText(cx, node, emitValue, kind);
}

// A mark the token pass left on a template line has no reading in a
// value, where the line calls or reads a binding rather than building an
// element: a directive key (`~name`, `x <=> y`), a `.__clsx` member
// minted on a value (`v.( … )`; a bare minted `__clsx(…)` is the
// runtime's), and a children block or `->` (on an element's own line,
// whatever its head binds, so a bound head rejects). Every value position
// asks: a text line (`site` undefined), an attribute or prop value (`site`
// its `key: `), and a block head (`site` '': a condition, a loop source,
// a loop `key:`).
function rejectValueMarks(cx, value, node, site, top = value) {
  if (!Array.isArray(value)) return;
  const key = value[0] === ':' && value.length === 4 ? wordOf(value[2]) : undefined;
  if (key === '__transition__' || (key !== undefined && bindTarget(key) !== null)) {
    const not = site === undefined ? '; for a bitwise not, write the line as `= …`' : key === '__transition__' ? `; for a bitwise not, write \`${site}(${textOf(cx, top)})\`` : '';
    throw positionedError(cx, value, `emitter: a template directive has no reading in a value — it goes on an element or a component${not}`, node);
  }
  if (value[0] === '.' && value.length === 4 && wordOf(value[3]) === '__clsx' && minted(cx, value[3])) {
    throw positionedError(cx, value[3], "emitter: `.( … )` sets an element's classes, and this line reads a value — set `class:` on an element", node);
  }
  const children = isCall(value) ? value.slice(3).find(isChildren) : undefined;
  if (children !== undefined) {
    // The fix-it parenthesizes a one-line arrow as the call's argument, in
    // place: a line of its own as `= …`, an argument as `(…)`.
    const src = cx.b.source, [, callee] = spanOf(cx, value[2]), [, end] = spanOf(cx, value), [start, stop] = spanOf(cx, top);
    const arrow = src.slice(callee, end).trim();
    const call = `${src.slice(start, callee)}(${arrow})${src.slice(end, stop)}`;
    const line = src.slice(src.lastIndexOf('\n', start - 1) + 1, start).trim() === '';
    let root = value[2];
    while (isNode(root) && root[0] === '.' && root.length === 4) root = root[2];
    const callable = wordOf(root) === undefined || wordOf(root) === 'this' || pathRootBound(cx, wordOf(root));
    const fix = callable && arrow.startsWith('->') && !src.slice(start, stop).includes('\n') ? ` — write \`${line ? `= ${call}` : `(${call})`}\` to call it` : '';
    throw positionedError(cx, children, `emitter: a block or \`->\` here falls inside a value, as an argument of \`${textOf(cx, value[2])}\`${fix}`, node);
  }
  for (const c of value) rejectValueMarks(cx, c, node, site, top);
}

// A node's source span and text. A word the token pass minted (`.card`
// reads `div.card`) is one its span does not spell.
const spanOf = (cx, x) => cx.stores.selfSpan(cx.stores.idOf(x));
const textOf = (cx, x) => cx.b.source.slice(...spanOf(cx, x));
const minted = (cx, leaf) => leaf !== null && textOf(cx, leaf) !== wordOf(leaf);
// A call whose `(` the source writes against its callee (`span(…)`).
const tightCall = (cx, x) => isCall(x) && cx.b.source[spanOf(cx, x[2])?.[1]] === '(';

// ── Elements ──────────────────────────────────────────────────────────

// Under `extends <tag>`, the FIRST class-scope element of the
// extended tag is the rest-forwarding target (class scope only, first
// match wins; factories never bind it).
function isInheritedTarget(cx, tag) {
  const R = cx.rstate;
  return R.frame.extendsTag === tag && R.sink.kind === 'class' && R.frame.inheritedBound !== true;
}

// On the inherited element, the line's `class` and `style` merge with
// the caller's unless the body reads that key back through `@rest`,
// which makes the key the author's: their list or object decides.
// Automatic mode ends the line's class write with the rest view's
// `class` read and merges the caller's style by key through the
// runtime, as an effect either way, since the caller's value may be
// reactive or arrive through `_updateProp` (a rest write touches the
// view). The key stays in `_inheritedOwn`: rest never writes it on
// its own road, so the element has one class writer and one style
// writer.
function mergesRestKey(cx, el, key) {
  const R = cx.rstate;
  return R.frame.extendsTag !== null && R.frame.inheritedEl === el && !R.frame.restReads.has(key);
}

// The rest view's read of a merging key, as `@rest.<key>` lowers it.
function emitRestRead(cx, key) {
  cx.b.emit(`${cx.renderSelf ?? 'this'}.rest.value.${key}`);
}

// Under `extends <Component>`, the same two keys merge on the value
// the host line passes down: `class` becomes `[line, @rest.class]`
// and `style` the runtime merge of the line's object with the
// caller's, and the host then merges that one value with its own line
// as it does any caller's. The value snapshots and re-pushes through
// the updater effect, since the rest read is reactive; a container
// never passes here, as the merge would hold it unread inside a list.
// Answers which merge the key takes, or null.
function hostMergeKey(cx, cleanKey) {
  const R = cx.rstate;
  if (R.frame.extendsComponent === null) return null;
  if (cleanKey === 'class' || cleanKey === 'className') return R.frame.restReads.has('class') ? null : 'class';
  if (cleanKey === 'style') return R.frame.restReads.has('style') ? null : 'style';
  return null;
}

function emitHostMerge(cx, merge, value) {
  if (merge === 'class') {
    cx.b.emit('[');
    renderExpr(cx, value);
    cx.b.emit(', ');
    emitRestRead(cx, 'class');
    cx.b.emit(']');
  } else {
    cx.b.emit(`${cx.renderSelf ?? 'this'}._mergeRestStyle(`);
    renderExpr(cx, value);
    cx.b.emit(')');
  }
}

// On the inherited element, a key the element's own line sets (`own`)
// is the line's: rest never writes it, at mount or on a later update,
// as under a component host. Listeners are not keys here — the line's
// and the caller's both run. `class` and `style` merge instead
// (mergesRestKey).
function bindInheritedTarget(cx, node, tag, el, own) {
  const R = cx.rstate;
  if (!isInheritedTarget(cx, tag)) return;
  R.frame.inheritedBound = true;
  R.frame.inheritedEl = el;
  renderLine(cx, node, () => cx.b.emit(`this._inheritedEl = ${el}`));
  if (own.length > 0) {
    renderLine(cx, node, () => cx.b.emit(`this._inheritedOwn = new ${hostGlobal(cx, 'Set')}([${own.map((k) => JSON.stringify(k)).join(', ')}])`));
  }
  renderLine(cx, node, () => cx.b.emit('this._applyRestToInheritedEl()'));
}

// The attribute objects an element's arguments carry: on its line, and
// at the top of its children block (the indented-attribute spelling).
function attrObjects(args) {
  const objects = [];
  for (const arg of args) {
    if (isObjectShape(arg)) objects.push(arg);
    else if (isChildren(arg) && isBlock(arg[2])) for (const child of arg[2].slice(2)) if (isObjectShape(child)) objects.push(child);
  }
  return objects;
}

// The attribute keys an element's line sets: its pairs, on the line
// or in its body, plus what the selector spells. `class` and
// `className` are one attribute.
function elementOwnKeys(hasClass, args, id) {
  const keys = new Set();
  if (id) keys.add('id');
  if (hasClass) keys.add('class');
  // Every pair with a word key; a spread has none.
  for (const obj of attrObjects(args)) {
    for (const pair of obj.slice(2)) {
      const key = pair.length === 4 ? wordOf(pair[2]) : undefined;
      if (key !== undefined) keys.add(unquote(key));
    }
  }
  for (const k of ['ref', 'key']) keys.delete(k);
  for (const k of [...keys]) if (k.startsWith('__')) keys.delete(k);
  pairClassKeys(keys);
  return [...keys];
}

// The leaf that spells a tag: the root of the head (a bare word, a
// call's callee, a class chain's first word), when its word is the tag.
function tagLeaf(node, tag) {
  let leaf = isCall(node) ? node[2] : node;
  while (isNode(leaf) && leaf[0] === '.' && leaf.length === 4) leaf = leaf[2];
  return wordOf(leaf) === tag ? leaf : null;
}

// The element prologue: mint the var, record the tag, claim the
// branch-root transition slot, and create the (NS-forked) element with
// its tag-word intrinsics row. Returns { el, isSvg }.
function renderElementPrologue(cx, node, tag) {
  // `total-count` with every part bound reads as subtraction as well
  // as a custom element; the lexer cannot see bindings, so the
  // ambiguity rejects here rather than silently picking the tag.
  if (isCustomElementName(tag) && tag.split('-').every((n) => renderVarKind(cx, n) !== null || lexicallyBound(cx, n))) {
    throw renderAmbiguity(cx, node,
      `emitter: '${tag}' reads as a custom element, but every part of it names a binding here, so it could be a subtraction — ` +
      `write the arithmetic spaced or as \`= ${tag.split('-').join(' - ')}\`, or rename a binding to use the element`);
  }
  const R = cx.rstate;
  const el = newRenderVar(cx);
  R.tags.set(el, tag);
  R.elementHeads.add(tagLeaf(node, tag));
  // The branch-root transition claim: the FIRST top-level element of
  // a conditional branch is the block's _first — the node the swap's
  // enter/leave transitions run on. Its own attribute objects may
  // carry `__transition__`; anywhere else the directive rejects.
  if (R.transitionSlot !== null && R.transitionSlot.record === R.sink && R.transitionSlot.el === null) {
    R.transitionSlot.el = el;
  }
  const isSvg = R.svgDepth > 0 || SVG_ONLY_TAGS.has(tag);
  if (isSvg) R.svgEls.add(el);
  // The inherited target under `asChild` is the projected element,
  // handed back by the runtime in place of a fresh tag; every line
  // after this one writes to whichever element the fork chose.
  const adopts = isInheritedTarget(cx, tag);
  renderLine(cx, node, () => {
    const self = cx.renderSelf ?? 'this';
    cx.b.emit(`${el} = `);
    if (adopts) cx.b.emit(`${self}._asChild ? ${self}._adoptChild() : `);
    if (isSvg) cx.b.emit(`${hostGlobal(cx, 'document')}.createElementNS('${SVG_NS}', `);
    else cx.b.emit(`${hostGlobal(cx, 'document')}.createElement(`);
    // The TAG word's face position is a string literal — no symbol
    // to hover — so its span joins the intrinsics channel and the
    // editor serves the ruled answer from the record (a selector-
    // carrying head claims nothing: its words share one lexer token).
    const span = emitQuotedWord(cx, tagLeaf(node, tag), tag);
    if (span !== null) cx.face.tsNoteIntrinsicTag(cx, span, tag, isSvg);
    cx.b.emit(')');
  });
  return { el, isSvg };
}

// The id, the inherited-target binding, and the data-part stamp (the
// component's first element).
function renderElementBasics(cx, node, tag, el, id, own) {
  const R = cx.rstate;
  if (id) renderLine(cx, node, () => cx.b.emit(`${el}.id = '${id}'`));
  bindInheritedTarget(cx, node, tag, el, own);
  if (R.frame.name !== null && R.elCount === 1 && R.sink.kind === 'class') {
    renderLine(cx, node, () => cx.b.emit(`${el}.setAttribute('data-part', '${R.frame.name}')`));
  }
}

// Open an element's class merge: its `class:` pairs, on the line or in
// its body, join `args` (strings or emitters) as `__clsx` arguments
// instead of writing on their own. Key spans scope WITH the merge, so a
// nested element's merging pairs never deposit into this one's list.
// Returns the enclosing merge, for closeClassMerge.
function openClassMerge(cx, el, args) {
  const R = cx.rstate;
  const outer = { args: R.pendingClassArgs, el: R.pendingClassEl, keys: R.pendingClassKeys };
  R.pendingClassArgs = args;
  R.pendingClassEl = el;
  R.pendingClassKeys = null;
  return outer;
}

function closeClassMerge(cx, outer) {
  const R = cx.rstate;
  R.pendingClassArgs = outer.args;
  R.pendingClassEl = outer.el;
  R.pendingClassKeys = outer.keys;
}

// An element: prologue and basics, children and attributes, then its
// classes. `classes` are the selector's (`div.a.b`); `classExprs`, on a
// dynamic-class element (`div.( … )`) only, are its class expressions.
function renderElement(cx, node, { tag, id, args = [], classes = [], classExprs = null }) {
  noteShorthandClasses(cx, classes, node);
  const R = cx.rstate;
  const { el, isSvg } = renderElementPrologue(cx, node, tag);
  const hasClasses = classExprs !== null || classes.length > 0;
  renderElementBasics(cx, node, tag, el, id, elementOwnKeys(hasClasses, args, id));
  const renderChildren = () => {
    if (isSvg) R.svgDepth++;
    renderChildrenOf(cx, el, args, node);
    if (isSvg) R.svgDepth--;
  };
  if (!hasClasses) {
    renderChildren();
    return el;
  }
  const road = classExprs === null ? selectorClassRoad(cx, el, isSvg, classes) : dynamicClassRoad(cx, node, classes, classExprs);
  // `class:` pairs and the rest view join the road's parts while the
  // children walk.
  const outer = openClassMerge(cx, el, road.parts);
  renderChildren();
  if (mergesRestKey(cx, el, 'class')) R.pendingClassArgs.push(() => emitRestRead(cx, 'class'));
  const parts = R.pendingClassArgs;
  if (road.plainWrite !== null && parts.length === 1) {
    renderLine(cx, node, road.plainWrite);
  } else if (parts.length > 0) {
    // The merged write goes through the tag's own receiver, so it lands
    // on a typed `className`: the position a merged `class:` key's hover
    // reads, giving the answer the unmerged spelling gives.
    emitClassEffect(cx, node, cx.face.tsElReceiver(cx, el).emit, isSvg, parts, R.pendingClassKeys ?? []);
  }
  closeClassMerge(cx, outer);
  return el;
}

// A selector element's classes are one literal, written plainly unless
// something merges into it.
function selectorClassRoad(cx, el, isSvg, classes) {
  const list = classes.join(' ');
  return {
    parts: [`'${list}'`],
    plainWrite: () => cx.b.emit(isSvg ? `${el}.setAttribute('class', '${list}')` : `${el}.className = '${list}'`),
  };
}

// A dynamic-class element always writes through `__clsx`, each selector
// class its own part beside the expressions.
function dynamicClassRoad(cx, node, classes, classExprs) {
  for (const e of classExprs) checkCrossScopeLocals(cx, e, node);
  return {
    parts: [...classes.map((c) => `'${c}'`), ...classExprs.map((e) => () => renderExpr(cx, e))],
    plainWrite: null,
  };
}

// One `__clsx` class write through `recv`: `.className = __clsx(…)`, or
// SVG's setAttribute. A part is a quoted class string or an emitter;
// each merged `class:` key's span records against the write.
function emitClassEffect(cx, node, recv, isSvg, parts, keys) {
  renderEffect(cx, node, () => {
    const clsx = runtimeName(cx, '__clsx');
    recv();
    const gen = cx.b.offset + 1;
    cx.b.emit(isSvg ? `.setAttribute('class', ${clsx}(` : `.className = ${clsx}(`);
    for (const k of keys) cx.face.tsNoteIntrinsic(cx, k.span, isSvg ? 'attr' : 'classkey', gen, isSvg ? 'class' : k.key);
    parts.forEach((p, i) => {
      if (i > 0) cx.b.emit(', ');
      if (typeof p === 'string') cx.b.emit(p);
      else p();
    });
    cx.b.emit(isSvg ? '));' : ');');
  });
}

function renderAppend(cx, el, v) {
  renderLine(cx, null, () => {
    const guard = v === cx.rstate.frame?.asChildSlot ? `if (!${cx.renderSelf ?? 'this'}._asChild) ` : '';
    cx.b.emit(`${guard}${el}.appendChild(${v})`);
  });
}

// R1: a line's block or `->` belongs to its head, never to a trailing word
// that reads as markup. Such a word owns it when the children are its call's
// only argument, which its spelling decides, or when the token pass handed a
// block past it with no comma the program wrote (`li a` + block is
// `li a, -> …`), where a bound word is the text; either rejects. A nested
// component keeps a block after its own arguments (`p Card "t"` + block).
const VALUE_READINGS = new Set(['local', 'loop', 'loop-reactive', 'reactive', 'member', 'value']);
function rejectBlockOwners(cx, args, head) {
  const spelled = (x) => !x.parenthesized && (wordOf(x) !== undefined
    ? isHtmlTag(wordOf(x)) || isComponentName(wordOf(x)) : ['element', 'component'].includes(renderReading(x).kind));
  args.forEach((a, k) => {
    const next = args[k + 1];
    const handed = isChildren(next) && wordOf(a) !== undefined && !cx.b.source.slice(spanOf(cx, a)[1], spanOf(cx, next)[0]).includes(',');
    const owner = isPlainCall(a) && a.length === 4 && isChildren(a[3]) ? (spelled(a[2]) ? a[2] : null)
      : handed && !a.parenthesized && MARKUP_READINGS.has(wordReading(cx, a, false)) ? a : null;
    if (owner !== null) {
      // Under an element nested on the line (`p a.btn i`), both words need lines of their own.
      const callee = isCall(head) ? head[2] : head, [at] = spanOf(cx, callee), src = cx.b.source;
      const before = src.slice(src.lastIndexOf('\n', at - 1) + 1, at).trim();
      const nest = before === '' || before === '.' ? `start a line with \`${textOf(cx, owner)}\`` : `give \`${textOf(cx, callee)}\` and \`${textOf(cx, owner)}\` lines of their own`;
      throw wordError(cx, owner, `emitter: a block or \`->\` belongs to the head of its line, not to \`${textOf(cx, owner)}\` — ${nest} to nest it there`);
    }
  });
}

// The shared child/attribute walk for element argument lists.
function renderChildrenOf(cx, el, args, owner) {
  rejectBlockOwners(cx, args, owner);
  for (let k = 0; k < args.length; k++) {
    const arg = args[k];
    if (isFunc(arg)) {
      // A spelled `(v) -> …` here is usually a chain continuation
      // re-read as render syntax.
      if (arg[2].length > 0) {
        throw positionedError(cx, arg,
          'emitter: a parameterized function is not a render child — element children arrows carry no parameters ' +
          '(an indented `.method (v) -> …` continuation re-reads as a NEW element inside render; put the chain on one ' +
          'line or bind it in a method)', cx.rstate.node);
      }
      throw positionedError(cx, arg, RENDER_FUNC_CHILD, cx.rstate.node);
    }
    if (isChildren(arg)) {
      const block = arg[2];
      for (let j = 2; j < block.length; j++) {
        const child = block[j];
        if (isObjectShape(child)) {
          renderAttributes(cx, el, child);
        } else if (wordOf(child) !== undefined) {
          renderElementWord(cx, el, block, j, owner, false);
        } else {
          rejectModifierRead(cx, child);
          const v = renderNode(cx, child);
          if (v != null) renderAppend(cx, el, v);
        }
      }
      continue;
    }
    if (isObjectShape(arg)) {
      renderAttributes(cx, el, arg);
      continue;
    }
    if (wordOf(arg) !== undefined) {
      renderElementWord(cx, el, args, k, owner, true);
      continue;
    }
    if (arg != null) {
      rejectModifierRead(cx, arg);
      renderAppend(cx, el, renderNode(cx, arg, false, true));
    }
  }
}

// The element's tag name: which attribute vocabulary an element's
// keys answer to (var names are allocation-ordered; the frame
// records tags).
export function renderTagOf(cx, el) {
  return cx.rstate.tags.get(el) ?? 'div';
}

// A bare identifier CHILD resolving to NOTHING in scope is boolean-
// attribute shorthand for the enclosing element, on both bare roads
// — the inline word (`button disabled`) and the word on its own line
// under the element (`button` / `  disabled`). The arm is TOTAL: the
// readings above it (an in-scope value, a tag, a component) have all
// declined, so the name is an attribute, whatever it spells — never
// a TAG. A non-hyphen word outside the tag tables names no custom
// element (the platform requires the hyphen, and a hyphenated word
// parses as subtraction here), so an element built from it would be
// a DOM node no face can see, out of what is usually a misspelled
// attribute (`readOnly` → `<readOnly>`); the attribute reading of the
// same word is inert markup the typed surface rejects on the word.
//
// WHETHER THE VOCABULARY HOLDS IT is the typed surface's question,
// never emission's: the name is a string-literal union member there,
// admitted from the same tables this file reads (the lockstep test
// pins the two equal). Emission rejects nothing here, because the JS
// face rejects no other name either — `= someUndefinedName` compiles
// to a runtime ReferenceError, and `notAnAttr: 'x'` to markup, both
// silently. A gate here would be the one name question the untyped
// road answers, and it would answer the least costly one. What the
// ts face gets instead is the author's span on the emitted name —
// the call's own complaint lands on the word, and the editor reaches
// the word's records through it — and the rows the pair road keeps
// for a key: the attribute row the hover reads, then, for a name
// outside the vocabulary, the row that re-words the rejection.
function renderBareAttribute(cx, el, name, siblings, k, owner) {
  const recv = cx.face.tsElReceiver(cx, el);
  const word = wordOf(siblings[k]);
  const at = word !== undefined && isNode(siblings[k]) ? cx.face.tsMappedLeafSpan(cx, siblings[k], word) : null;
  const ownerId = at === null ? null : rowIdOf(cx, owner);
  // The empty string is the boolean-attribute serialization (the
  // docs spell it) — `true` would write name="true", the same DOM
  // state but not the documented markup, and a literal "true" value
  // on a non-boolean attribute. '' satisfies the widened attribute
  // type, so no quieting cast rides.
  renderLine(cx, null, () => {
    recv.emit();
    // The method the attribute row points at stands one byte past
    // the dot the call opens with.
    const gen = cx.b.offset + 1;
    cx.b.emit('.setAttribute(');
    cx.face.tsNoteAttr(cx, 'bare', recv, at, el, name, gen);
    // The name is a bare WORD in source and a string literal in the
    // emission: a caller-supplied span is the only way the word's
    // position reaches the bytes the lowering wrote.
    const leaf = wordOf(siblings[k]) === name ? siblings[k] : null;
    if (ownerId !== null) {
      cx.b.markSpan(ownerId, 'identifier', at[0], at[1], () => emitQuotedWord(cx, leaf, name));
    } else emitQuotedWord(cx, leaf, name);
    cx.b.emit(", '')");
  });
}

// A bare word child of an element, `siblings[k]`: `inline` (`p name`)
// or on its own line under the element. A word naming nothing is the
// element's boolean attribute; a tag word is the element it spells on its
// own line and rejects inline, where a word is text; every other reading
// renders as renderWord's node.
function renderElementWord(cx, el, siblings, k, owner, inline) {
  const leaf = siblings[k];
  const word = wordOf(leaf);
  const reading = wordReading(cx, leaf);
  if (reading === 'unbound') return renderBareAttribute(cx, el, word, siblings, k, owner);
  if (inline && reading === 'tag') rejectUnboundText(cx, leaf, word, 'inline');
  if (inline && reading === 'component') throw inlineComponentError(cx, leaf);
  if (!inline) rejectBoundMarkup(cx, leaf, word, VALUE_READINGS.has(reading));
  if (reading !== 'nothing') renderAppend(cx, el, renderWord(cx, leaf, word, reading));
}

// ── Attributes ────────────────────────────────────────────────────────

// Move the directives attached to an attribute object onto its first
// pair, ahead of any the pair already carries.
export function rehomeDirectives(cx, obj, firstPair) {
  const attached = takeTsDirectives(cx, obj);
  cx.tsDirectiveMap.set(firstPair, [...attached, ...(cx.tsDirectiveMap.get(firstPair) ?? [])]);
}

// `{ const __v<annotation> = <value>` — the scratch const a nullable
// attribute or a style write tests. Its NAME is the pair's relation
// site: the value initializes it against the admitted type, and TS2322
// stands on the declaration name while the initializer's own
// complaints stay on the author's bytes. Returns the minted name.
function emitScratchConst(cx, value, site, annotate) {
  const scratch = loopTempName(cx, '__v');
  cx.b.emit('{ const ');
  const at = cx.b.offset;
  cx.b.emit(scratch);
  site([at, cx.b.offset]);
  annotate();
  cx.b.emit(' = ');
  renderExpr(cx, value);
  return scratch;
}

// Attributes, events, and class merges on one element.
function renderAttributes(cx, el, objExpr) {
  const R = cx.rstate;
  // A directive above the FIRST attribute line attaches to the props
  // OBJECT (same start, and the attachment pre-pass sorts the object
  // before its first pair) — but an element's replay lines carry the
  // PAIR nodes, so re-home it onto the first pair for the replay
  // consumption every other attribute line already gets. Re-homing
  // is line-preserving or nothing: only the first pair may take it,
  // and only when that pair emits a replay line of its own. A first
  // pair with no line to govern — an extracted loop `key:`, a
  // `class:` merging into the element's clsx call, a factory-side
  // `ref:` riding m() — DECLINES (place-or-decline: the comment
  // stays an ordinary Rip comment) rather than govern a sibling
  // line the author never wrote it above.
  cx.face.tsRehomeAttrDirectives(cx, el, objExpr);
  for (const pair of objExpr.slice(2)) {
    if (isSpread(pair)) throw renderSpreadError(cx, pair);
    if (!isNode(pair) || pair.length !== 4) {
      throw positionedError(cx, pair, 'emitter: unsupported attribute form in render', objExpr);
    }
    // An extracted loop `key:` pair — consumed by the keyFn, never
    // an attribute.
    if (R.suppressedPairs.has(pair)) continue;
    const [, , keyNode, value] = pair;

    // A factory-scoped value must not read an enclosing render
    // scope's locals — EVERY attribute position rejects, not just
    // text/condition sites.
    checkCrossScopeLocals(cx, value, pair);
    rejectValueMarks(cx, value, pair, `${textOf(cx, keyNode)}: `);

    // WHERE A PAIR'S DIAGNOSTIC LANDS. A complaint that exists only
    // because of the pair — the value against the key's admitted type —
    // lands on the KEY, where JSX puts an attribute's type error and
    // where a reader of markup looks; a complaint the value would draw
    // in any position (name resolution, member access, its own syntax
    // or type errors) is about the value and keeps its bytes. The roads
    // below lower into different TypeScript shapes, and each spells the
    // relation at a different generated position — the scratch const's
    // `__v` name, a property write's left-hand side, the `satisfies`
    // keyword, a call's argument, a props-object key, the handler
    // cast — so each road records its RELATION SITE(S) here, in
    // GENERATED coordinates, beside the key's source span; the
    // diagnostics road re-anchors exactly a diagnostic standing on a
    // recorded site (packages/vscode/src/diagnostics.js). A site is
    // recorded at the moment its bytes emit — the roads run inside
    // deferred closures, and the offset is only known then.
    const rec = cx.face.tsPairRelationRecord(cx, pair);
    const site = (span) => { if (rec !== null && span !== null && span[1] > span[0]) rec.sites.push(span); };

    // Event binding: `@name: handler`. A dispatch through a bare
    // member name calls the method on the instance (`ctx` inside
    // factories — the factory methods run unbound). The event param
    // mints against the handler's reads (eventParamName).
    const eventName = thisField(keyNode);
    if (eventName !== null) {
      noteRowClosure(cx, value);
      const ev = eventParamName(value);
      // The receiver surface makes the event NAME a typed position
      // (the event-map overload: completions, hover, and the custom-
      // name fallback — src/ts/dom-types.js); the handler's own
      // typing rides the casts below, host element included.
      const recv = cx.face.tsElReceiver(cx, el);
      const known = cx.face.tsEventTypeText(cx, [eventName], recv.hostText);
      cx.face.tsNoteEventKey(cx, keyNode, eventName, known, el);
      rejectClassHandler(cx, value);
      renderLine(cx, pair, () => {
        const self = cx.renderSelf ?? 'this';
        // The wrapper's own param is lowering plumbing — explicit
        // `any`; the typed cast on the handler expression is where
        // the event type lands.
        cx.face.tsListenerHead(cx, el, keyNode, eventName, ev, recv.emit);
        cx.face.tsScaffoldType(cx);
        cx.b.emit(`) => ${runtimeName(cx, '__batch')}(() => `);
        const handler = wordOf(value);
        if (handler !== undefined && renderVarKind(cx, handler) === null &&
            cx.cframes[cx.cframes.length - 1].members.has(handler)) {
          // A bare member-name handler is checked against the
          // event's real function type when the event is in the
          // vocabulary — a method whose declared parameter cannot
          // take this event draws the cast diagnostic on the
          // handler's own bytes (a custom event keeps `any`: no
          // claim to check against).
          cx.face.tsCastMemberHandler(cx, known, site, () => {
            cx.b.emit(`${self}.`);
            emitLeaf(cx, value, handler);
          });
          cx.b.emit(`(${ev})`);
        } else {
          // The typed cast lands where contextual typing reaches an
          // unannotated parameter and arity forgiveness holds
          // (tsHandlerCastType). A custom event's literal takes
          // `(e: any)` so the bare param stays quiet under
          // noImplicitAny WITHOUT a claim (custom events are legal DOM —
          // src/dom.js); a 2+-param or annotated literal keeps `as any`.
          const evType = cx.face.tsHandlerCastType(cx, value, known, known ?? 'any');
          cx.b.emit('(');
          site(cx.face.tsHandlerCast(cx, () => handlerExpr(cx, value), evType));
          cx.b.emit(`)(${ev})`);
        }
        cx.b.emit('))');
      });
      continue;
    }

    let key = wordOf(keyNode);
    if (key === undefined) {
      throw positionedError(cx, pair, 'emitter: computed attribute keys are not supported in render', objExpr);
    }
    // A hyphenated key (`aria-busy`, `data-kind`) is ONE string leaf
    // whose value keeps the quotes; the roads emit the bare spelling,
    // mapped to the key's own token (emitKeyLeaf).
    key = unquote(key);

    // Only the CHANNEL words the lowering spends whole join the
    // render-channel census (`__transition__`, the `ref` key word, a
    // bind's minted key, a loop's `key:`): nothing at those positions
    // survives into the face as the word the user wrote. An attribute,
    // property, boolean, presence, or class KEY owns its exact
    // generated row, so it answers natively — completions, hover, and
    // diagnostics at the word's own position. A component USE takes
    // the other path, where a prop name is the props surface's own
    // declared member (RULINGS.md).
    if (key === '__transition__') {
      noteVocabulary(cx, 'render-channel', key, pair);
      renderTransition(cx, el, pair, value);
      continue;
    }
    if (key === 'ref') {
      // The channel's key word is spent; the NAME it binds answers —
      // the wrap gives the cell bytes a real face position, and the
      // value-first channel serves the binding's own type there
      // (RULINGS.md, the ref rows).
      noteVocabulary(cx, 'render-channel', key, pair);
      renderRef(cx, el, pair, value, site);
      continue;
    }
    const prop = bindTarget(key);
    if (prop !== null) {
      noteVocabulary(cx, 'render-channel', key, pair);
      checkUserSpelledBind(cx, pair);
      // The two-way channel's own halves: the bind TARGET (the prop
      // being bound, which the lowering rewrites into the
      // `__bind_x__` props slot) and the NAME bound to it, which the
      // same cover describes as that slot rather than as itself.
      // The target is recorded under its REWRITTEN spelling: the lexer
      // turned `value <=>` into the `__bind_value__` key, whose leaf
      // spans the source `value`.
      // Looking for the source word instead finds the RHS when a bind
      // names the same word on both sides (`value <=> value`).
      renderBind(cx, el, pair, prop, value, objExpr, site);
      continue;
    }
    if (key === 'key') {
      throw positionedError(cx, pair, LOOP_KEY_ELSEWHERE, objExpr);
    }

    if (key === 'class' || key === 'className') {
      // The write's target, after the receiver. On SVG the class key
      // rides setAttribute (className is not assignable there), so it
      // answers from the record like any other attribute-road key. On
      // HTML it is a real property access and the property road already
      // answers.
      const emitClassTarget = (isSvg) => {
        if (isSvg) {
          const gen = cx.b.offset + 1;
          cx.b.emit(".setAttribute('");
          const span = emitKeyLeaf(cx, keyNode, 'class');
          cx.face.tsNoteIntrinsic(cx, span, 'attr', gen, 'class');
        } else {
          cx.b.emit('.');
          cx.face.tsPropertyRoadKey(cx, () => emitKeyLeaf(cx, keyNode, 'className'));
        }
      };
      const isSvg = R.svgDepth > 0;
      const merges = mergesRestKey(cx, el, 'class');
      if (R.pendingClassArgs !== null && R.pendingClassEl === el) {
        checkSetupLocalRefs(cx, value, pair);
        cx.face.tsNoteMergedClassKey(cx, pair, key);
        // A `__clsx` argument is the pair's relation site — and the
        // value's own expression, so a whole-span complaint of the
        // value's own stands there too; the diagnostics road tells
        // them apart by the complaint's family.
        R.pendingClassArgs.push(() => site(renderExpr(cx, value)));
      } else if (renderReactive(cx, value) || merges) {
        const recv = cx.face.tsElReceiver(cx, el);
        renderEffect(cx, pair, () => {
          const clsx = runtimeName(cx, '__clsx');
          recv.emit();
          emitClassTarget(isSvg);
          cx.b.emit(isSvg ? `', ${clsx}(` : ` = ${clsx}(`);
          // The `__clsx` argument (see the merge road above).
          site(renderExpr(cx, value));
          if (merges) { cx.b.emit(', '); emitRestRead(cx, 'class'); }
          cx.b.emit(isSvg ? '));' : ');');
        }, value);
      } else {
        const compound = isStruct(value);
        const recv = cx.face.tsElReceiver(cx, el);
        renderLine(cx, pair, () => {
          // The relation site by shape: an HTML write of a plain value
          // is a property assignment (TS2322 on its left-hand side);
          // the SVG call and the `__clsx` wrap take the value as an
          // argument (see the merge road above).
          const lhsStart = cx.b.offset;
          recv.emit();
          emitClassTarget(isSvg);
          if (isSvg) {
            cx.b.emit("', ");
          } else {
            if (!compound) site([lhsStart, cx.b.offset]);
            cx.b.emit(' = ');
          }
          if (compound) cx.b.emit(`${runtimeName(cx, '__clsx')}(`);
          const valueSpan = renderExpr(cx, value);
          if (isSvg || compound) site(valueSpan);
          if (compound) cx.b.emit(')');
          // The open is branched, so the close is too: SVG opened a CALL, HTML an assignment.
          if (isSvg) cx.b.emit(')');
        });
      }
      continue;
    }

    // The property road: a reactive `value:`/`checked:` and the content
    // properties write the element property itself, STRICT under the
    // receiver surface (the tag's own property type: `value: 42` on an
    // input is a number into a string property).
    const contentKey = key === 'innerHTML' || key === 'textContent' || key === 'innerText';
    if (contentKey || key === 'value' || key === 'checked') {
      const reactive = renderReactive(cx, value);
      if (reactive || contentKey) {
        const recv = cx.face.tsElReceiver(cx, el);
        const emitAssign = () => {
          // A property write's left-hand side is the pair's relation
          // site — TS2322 stands on the whole receiver-and-property.
          const lhsStart = cx.b.offset;
          recv.emit();
          cx.b.emit('.');
          cx.face.tsPropertyRoadKey(cx, () => emitKeyWord(cx, keyNode, key));
          site([lhsStart, cx.b.offset]);
          cx.b.emit(' = ');
          renderExpr(cx, value);
        };
        if (reactive) {
          renderEffect(cx, pair, () => {
            emitAssign();
            // A nullish `value` is the empty field, never the word. A
            // string or template literal is never nullish, and `??` after
            // one is TS2869 on bytes the author never wrote.
            if (key === 'value' && !isStringLiteral(value)) cx.b.emit(" ?? ''");
            cx.b.emit(';');
          }, value);
        } else {
          renderLine(cx, pair, emitAssign);
        }
        continue;
      }
    }

    if (BOOLEAN_ATTRS.has(key)) {
      // The author VALUE is a truthiness position by the road's own
      // semantics (`!!expr` / `if (expr)`) — governed, never
      // constrained; the KEY answers through the receiver surface.
      const recv = cx.face.tsElReceiver(cx, el);
      // The key's ruled hover carries its type outright: this road
      // spells presence, and its two lowerings (a toggle under a
      // reactive value, a guarded set under a static one) would
      // otherwise describe one key two ways. The span is the key's own
      // CLAIM, so a value repeating the key (`disabled: @rest.disabled`)
      // still lands on the key. A boolean name the tag does not take
      // keeps the re-wording row behind it, as every other road does.
      const emitBooleanKey = () => cx.face.tsNoteAttr(cx, 'boolean', recv, emitKeyLeaf(cx, keyNode, key), el, key);
      if (renderReactive(cx, value)) {
        renderEffect(cx, pair, () => {
          recv.emit();
          cx.b.emit(".toggleAttribute('");
          emitBooleanKey();
          cx.b.emit("', !!");
          // A boolean attribute admits a BOOLEAN, not any truthy value:
          // `!!` would take anything, so the author's expression states
          // its own type here, grouped because `satisfies` binds looser
          // than `!!`.
          cx.face.tsCheckBoolean(cx, site, true, () => renderExpr(cx, value));
          cx.b.emit(');');
        }, value);
      } else {
        renderLine(cx, pair, () => {
          cx.b.emit('if (');
          // The guard's own parens already group the expression.
          cx.face.tsCheckBoolean(cx, site, false, () => withExpression(cx, () => expr(cx, value)));
          cx.b.emit(') ');
          recv.emit();
          cx.b.emit(".setAttribute('");
          emitBooleanKey();
          cx.b.emit("', '')");
        });
      }
      continue;
    }

    // A style OBJECT has no attribute serialization — a browser's
    // setAttribute stringifies it to `[object Object]` — so `style:`
    // has its own road, one for every spelling: `__style(el, value)`,
    // the runtime's one style writer (the rest seam applies through the
    // same one), which sets a string as the attribute, writes an object
    // by key while clearing the keys the last object set, and removes
    // on null. The value checks against the attribute's own type through
    // the scratch const's annotation (the absence fork's shape), and the
    // key's hover answers that type from a record, since no instantiated
    // call stands beside it to read it off.
    if (key === 'style') {
      const recv = cx.face.tsElReceiver(cx, el);
      const merges = mergesRestKey(cx, el, 'style');
      const write = () => {
        const scratch = emitScratchConst(cx, value, site, () => cx.face.tsScratchType(cx, recv, key, keyNode));
        cx.b.emit(`; ${runtimeName(cx, '__style')}(`);
        recv.emit();
        // The merge reads the rest view's `style` inside the effect and
        // refuses a key both sides set.
        cx.b.emit(merges ? `, ${cx.renderSelf ?? 'this'}._mergeRestStyle(${scratch})); }` : `, ${scratch}); }`);
      };
      if (merges || renderReactive(cx, value)) renderEffect(cx, pair, write, value);
      else renderLine(cx, pair, write, false);
      if (rec !== null) cx.face.tsNoteAttr(cx, 'style', recv, rec.key, el, key);
      continue;
    }
    // An anchor's `href:` given as a syntactic route literal wraps in
    // `__ripRoute(...)` — TS-only, so the shipping bytes are the
    // untouched value — and checks against the project's route union.
    // Armed only when the caller discovered routes; the wrap replaces
    // nothing at runtime.
    const routeWrap = key === 'href' && cx.rstate.tags.get(el) === 'a' && cx.face.tsArmRoute(cx, value);
    // The receiver surface types the KEY (its exact row is already
    // recorded below) and, through the generic setAttribute, the
    // VALUE — the widened `propertyType | string` road. Only where
    // no surface exists does a value-quieting `as any` ride.
    const recv = cx.face.tsElReceiver(cx, el);
    // NULLISH IS ABSENCE on the attribute road: a value that reaches
    // `null`/`undefined` removes the attribute instead of stringifying
    // into it, so `aria-busy: @loading` on an absent optional prop
    // writes no attribute rather than the four letters `null`. The
    // author states the value; the road states what an absent one
    // means. A value whose SPELLING cannot reach either — a quoted
    // string, a number, a boolean literal, or an interpolation, which
    // always yields a string — keeps the direct call. The test reads
    // the value alone and never the face's own wraps: the JS emission
    // and its TS face must fork identically, or stripping the face
    // leaves two shapes that cannot reconcile.
    const valueWord = wordOf(value);
    const nullable = !(
      (valueWord !== undefined && (!isIdentifierName(valueWord) || valueWord === 'true' || valueWord === 'false')) ||
      (isNode(value) && value[0] === 'str')
    );
    // Value checking anchors on the author's bytes through the scratch
    // const's tsOnly annotation: the value expression initializes `__v`
    // against the attribute's type widened by the absence arm, and the
    // narrowed `__v` then satisfies the setAttribute call by itself.
    // An unsurfaced receiver has no attribute type to check against and
    // keeps the quiet-TS-only doctrine's silence.
    // The attribute KEY's ruled hover is served from this record. The
    // key's own face position is a string literal — no symbol, nothing
    // for tsgo to describe — but the call it names is generic over the
    // key, so the INSTANTIATED method beside it spells the value type
    // this attribute admits. The record carries where that method
    // stands; the editor reads the type off it.
    // The record's two halves arrive in either order and from either
    // arm: the absence fork spells the key twice, and the FIRST spelling
    // takes the source claim while only the setAttribute arm names a
    // value type. So each half is captured where it happens and the row
    // goes in once, when both are known.
    let attrSpan = null, attrGen = null, attrRecorded = false;
    const recordAttrKey = () => {
      if (!attrRecorded && attrSpan !== null && attrGen !== null) attrRecorded = cx.face.tsNoteAttr(cx, routeWrap ? 'route' : 'attr', recv, attrSpan, el, key, attrGen);
    };
    // The method the record points at stands one byte past the dot the
    // call opens with.
    const emitSetAttribute = () => {
      attrGen = cx.b.offset + 1;
      cx.b.emit(".setAttribute('");
      recordAttrKey();
    };
    // The key's own CLAIMED span — never a search for its spelling,
    // which a value repeating the key (`disabled: @rest.disabled`)
    // makes ambiguous.
    const emitAttrKey = () => {
      const span = emitKeyLeaf(cx, keyNode, key);
      if (attrSpan === null) attrSpan = span;
      recordAttrKey();
    };
    const nullableAnnotation = () => cx.face.tsScratchType(cx, recv, key);
    // The direct call, for a value that cannot be nullish. The receiver
    // cast is what makes completions INSIDE the literal work: the
    // scaffold var is `any` (quiet-TS-only doctrine), and inside an
    // any-receiver call tsgo stops computing the argument's contextual
    // string-literal completions.
    const emitDirectSet = (close) => {
      recv.emit();
      emitSetAttribute();
      const keyStart = cx.b.offset;
      emitAttrKey();
      const keyEnd = cx.b.offset;
      cx.b.emit("', ");
      // The call's argument is the pair's relation site (TS2345); a
      // literal or a template draws nothing of its own there.
      cx.face.tsAttrValue(cx, recv, routeWrap, [keyStart, keyEnd], () => site(renderExpr(cx, value)));
      cx.b.emit(close);
    };
    if (renderReactive(cx, value)) {
      if (nullable) {
        renderEffect(cx, pair, () => {
          const scratch = emitScratchConst(cx, value, site, nullableAnnotation);
          cx.b.emit(`; ${scratch} == null ? `);
          recv.emit();
          cx.b.emit(".removeAttribute('");
          emitAttrKey();
          cx.b.emit("') : ");
          recv.emit();
          emitSetAttribute();
          emitAttrKey();
          cx.b.emit(`', ${scratch}); }`);
        }, value);
      } else {
        renderEffect(cx, pair, () => emitDirectSet(');'), value);
      }
    } else if (nullable) {
      // A fresh element holds no attribute yet, so absence needs no
      // removal here — declining the set IS the absence.
      renderLine(cx, pair, () => {
        const scratch = emitScratchConst(cx, value, site, nullableAnnotation);
        cx.b.emit(`; if (${scratch} != null) `);
        recv.emit();
        emitSetAttribute();
        emitAttrKey();
        cx.b.emit(`', ${scratch}); }`);
      }, false);
    } else {
      renderLine(cx, pair, () => emitDirectSet(')'));
    }
  }
}

// A transition directive (`~name` → `__transition__: "name"`): legal
// exactly where a working enter/leave phase exists — the FIRST
// top-level element of a conditional branch, whose node is the
// block's _first (what the swap's __transition calls animate):
// anywhere else the directive would be inert, so it rejects.
function renderTransition(cx, el, pair, value) {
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
  const name = unquote(word);
  renderLine(cx, pair, () => {
    // The handle's contextual type has no `_t` slot, so the face casts `this` (as for `_first`).
    cx.face.tsCast(cx, () => cx.b.emit('this'));
    cx.b.emit(`._t = "${name}"`);
  });
}

// `ref: cell` — bind the live element into a WRITABLE state cell
// (the signal object, never its .value). Static refs write in _create
// (the subtree is connected before any effect first runs —
// glitch-free) and clear through _refCleanups on unmount; dynamic refs
// ride the factory's m()/d().
function renderRef(cx, el, pair, value, site) {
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
function renderBind(cx, el, pair, prop, value, objExpr, site) {
  checkBindTarget(cx, pair, value);
  noteRowClosure(cx, value);
  let inputType = null;
  for (const p of objExpr.slice(2)) {
    const key = p.length === 4 ? wordOf(p[2]) : undefined;
    if ((key === 'type' || key === '"type"') && wordOf(p[3]) !== undefined) {
      inputType = unquote(wordOf(p[3]));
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
    withField(cx, 'matchSite', matchSite(cx, null), () => withExpression(cx, () => expr(cx, value)));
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
function checkUserSpelledBind(cx, pair) {
  const id = rowIdOf(cx, pair);
  const row = id !== null ? cx.stores.role(id, 'key') : null;
  if (!row || row.sourceStart == null || cx.b.source === null) return;
  if (cx.b.source.slice(row.sourceStart, row.sourceEnd).startsWith('__bind_')) {
    throw positionedError(cx, pair,
      "emitter: '__bind_…__:' is the compiler's two-way-binding channel — spell the binding `name <=> container` " +
      '(`__`-prefixed names are the compiler/runtime namespace)', cx.rstate.node);
  }
}

// A listener's handler expression; `cx.handler` names it to the call
// check, whose advice for a handler differs.
function handlerExpr(cx, value) {
  withField(cx, 'matchSite', matchSite(cx, null), () =>
    withField(cx, 'handler', value, () => withExpression(cx, () => asReference(cx, value, () => expr(cx, value)))));
}

// The listener calls a bare word handler with the event, so a class word
// there is a call of its class.
function rejectClassHandler(cx, value) {
  if (wordOf(value) !== undefined) withField(cx, 'handler', value, () => rejectClassCall(cx, value, value));
}

// A listener's event parameter, minted against the handler's reads: a
// loop variable or member named `e` stays the handler's.
function eventParamName(handler) {
  const used = new Set();
  collectLeafNames(handler, used);
  return mintName('e', used);
}

// ── Slots and child components ────────────────────────────────────────

// `slot` — children projection. Under a native tag the slot line
// materializes the received children (a fixed ternary — a Node
// projects, a plain value renders as text, absence leaves a
// comment); under a child component the nested word forwards them
// as that call's `children` prop (renderChildComponent). `children`
// is ONE node, so the projection point is structurally single
// across both spellings: a second slot, a slot inside a loop row,
// and slot arguments all reject loudly (a silent move to the last
// projection point would drop slot arguments).
function claimSlot(cx, markNode) {
  const R = cx.rstate;
  const at = markNode ?? cx.rstate.node;
  if (R.sink.loopStack.length > 0) {
    throw positionedError(cx, at,
      'emitter: `slot` inside a loop row has no working reading — `children` is ONE node, and every row would fight ' +
      'over it; project it once, outside the loop', cx.rstate.node);
  }
  if (R.slotSeen) {
    throw positionedError(cx, at,
      'emitter: a second `slot` in one render — `children` is ONE node, and a second projection point MOVES it out of the first; project it once',
      cx.rstate.node);
  }
  R.slotSeen = true;
  noteVocabulary(cx, 'render-channel', 'slot', at);
}

// The `children` read a slot spelling makes. A declared `@children`
// with no initializer is a reactive cell like every other bare prop
// (the face types it as one), so the read unwraps it the way any
// reactive member read does; an undeclared or `=!` member reads
// plain. The `slot` word answers the children it projects: the
// `children` word of the first read is the typed position
// (RULINGS.md, `slot`).
function emitChildrenRead(cx, slotSpan) {
  cx.b.emit(`${cx.renderSelf ?? 'this'}.`);
  cx.face.tsNoteIntrinsic(cx, slotSpan, 'slot', cx.b.offset);
  cx.b.emit('children');
  if (memberIsReactive(cx, 'children')) cx.b.emit('.value');
}

function renderSlot(cx, node, args) {
  const markNode = isStruct(node) ? node : null;
  if (args.length > 0) {
    throw positionedError(cx, markNode ?? node,
      'emitter: `slot` takes no arguments — fallback content has no ' +
      'reading here (render it through a conditional around the slot)', cx.rstate.node);
  }
  claimSlot(cx, markNode);
  const v = newRenderVar(cx, 'slot');
  // Under `asChild` the projected element is the host, so the slot
  // has no place to go: its append is guarded (renderAppend).
  if (cx.rstate.frame.extendsTag !== null && cx.rstate.sink.kind === 'class') cx.rstate.frame.asChildSlot = v;
  const slotSpan = cx.face.tsWordSpanIn(cx, 'slot', markNode ?? cx.rstate.node);
  // Under a conditional the slot comes and goes with its branch, so it
  // projects through __heldSlot, which lets several root children
  // detach whole; a slot outside one is inserted once.
  if (cx.rstate.sink.kind !== 'class') {
    renderLine(cx, markNode, () => {
      cx.b.emit(`${v} = ${runtimeName(cx, '__heldSlot')}(`);
      emitChildrenRead(cx, slotSpan);
      cx.b.emit(')');
    });
    return v;
  }
  renderLine(cx, markNode, () => {
    const c = `${cx.renderSelf ?? 'this'}.children${memberIsReactive(cx, 'children') ? '.value' : ''}`;
    cx.b.emit(`${v} = `);
    emitChildrenRead(cx, slotSpan);
    const doc = hostGlobal(cx, 'document');
    cx.b.emit(` instanceof ${hostGlobal(cx, 'Node')} ? ${c} : (${c} != null ? ${doc}.createTextNode(${hostGlobal(cx, 'String')}(${c})) : ${doc}.createComment(''))`);
  });
  return v;
}

// A child-component position (`Counter`, `Counter label: x`, `Card`
// + children). Props evaluate in the PARENT scope; a bare reactive
// member or module reactive name passes its CONTAINER (child writes
// reach the parent's state; `<=>` is sugar over the same channel — the
// module-name cell binds LIVE, never a stale snapshot); any other
// expression snapshots, and a reactive one evaluates once through a
// `__prop` cell whose updater pushes each change through `_updateProp`
// (so updates into non-reactive child props are loud at the runtime
// root when the updater arms, and the stale loop-var cell patches
// live). Children build in the CURRENT scope and pass as ONE
// `children` prop (duplicate `children:` keys would silently drop all
// but the last).
// `@event:` pairs listen on the element the child inherits through
// `extends` (a hostless child has no element that means the event,
// and a child notifies its parent through a callback prop).
// Construction failures degrade to a comment placeholder at runtime
// and continue; a NAME that resolves to nothing rejects here — the
// compile-knowable half. Class-mode instances ride `_children` (the
// unmount cascade); factory instances ride the block's minted kids
// array, unmounted in d().
function renderChildComponent(cx, node, name, args) {
  const R = cx.rstate;
  const rec = R.sink;
  const markNode = isStruct(node) ? node : null;
  // A member path arrives as { text, node }: the root resolves as a bare
  // name does, and the dotted text names the child wherever a name would.
  const ref = typeof name === 'string' ? null : name;
  if (ref !== null) name = ref.text;
  const root = ref !== null ? componentPathRoot(ref.text) : name;
  // The name's own leaf: the bare word, or a call's callee.
  const nameLeaf = ref !== null ? null : isCall(node) ? node[2] : node;
  const self = () => cx.renderSelf ?? 'this';
  const emitName = () => (wordOf(nameLeaf) === name ? emitLeaf(cx, nameLeaf, name) : emitWordAt(cx, name, null));
  // The constructor reference's source span, once it emits on the face.
  const use = { span: null };
  const noteUse = (span) => cx.face.tsNoteComponentUse(cx, use, span, name, props);
  // ── The constructor reference ──
  // Loop variables and render locals shadow the module reading (row
  // data can hold a class); members resolve through the instance;
  // module bindings and imports emit bare. The name emits verbatim, so
  // tsgo describes the component's construct signature at the USE site
  // and the editor re-dresses that answer in the author's vocabulary
  // (presentComponentSignatureHover; RULINGS.md, the component-use row).
  let ctorRef;
  if (ref !== null) {
    if (!pathRootBound(cx, root)) {
      throw positionedError(cx, markNode ?? node,
        `emitter: component '${name}' is not defined in this module — a child component's path starts at a module ` +
        `binding, an import, or a component member, and '${root}' is none of these`, cx.rstate.node);
    }
    const pathId = rowIdOf(cx, ref.node) ?? null;
    ctorRef = () => {
      noteUse(pathId !== null ? cx.stores.selfSpan(pathId) : null);
      renderExpr(cx, ref.node);
    };
  } else {
    const local = renderVarKind(cx, name) !== null;
    const r = local ? null : resolveBareRead(cx, name);
    if (!local && r === null && !inScope(cx, name) && !cx.facts.moduleBound.has(name)) {
      throw positionedError(cx, markNode ?? node,
        `emitter: component '${name}' is not defined in this module — a child component must be a module binding, ` +
        'an import, or a component member (an undefined name would degrade to a comment placeholder at mount)', cx.rstate.node);
    }
    ctorRef = () => {
      if (r === 'member' || r === 'member-reactive') cx.b.emit(`${self()}.`);
      noteUse(emitName());
      if (r === 'reactive' || r === 'member-reactive') cx.b.emit('.value');
    };
  }

  // The instance/root slots allocate BEFORE the children walk, which
  // keeps the data-part rule honest: a component whose first renderable
  // is a CHILD component carries no data-part of its own; the child's
  // render carries its own.
  const instVar = newRenderVar(cx, 'inst');
  const elVar = newRenderVar(cx, 'el');
  // Under `extends <Component>`, the FIRST class-scope construction
  // of the host takes rest: spread into its props ahead of the line's
  // own keys, and bound as the instance later rest writes route
  // through (bindInheritedTarget's rule, for a part).
  const isHost = R.frame.extendsComponent === name && rec.kind === 'class' && R.frame.inheritedBound !== true &&
    renderVarKind(cx, root) === null && resolveBareRead(cx, root) === null;
  if (isHost) R.frame.inheritedBound = true;

  // ── The argument walk: props, event bindings, children ──
  const props = [];      // { pair, key, fn } in source order
  // A reactive prop's value: a `__prop` cell, evaluated once while the
  // props build and again only when a dependency changes. Its function
  // body sees none of the narrowing the thunk opens with, and an object
  // literal `value` groups (a bare `{` would open the arrow's block).
  const propCell = (key, value, fn) => () => {
    cx.b.emit(`${runtimeName(cx, '__prop')}('${unquote(key)}', () => `);
    const declared = holdsMatch(cx, value);
    if (declared) cx.b.emit('{ let _; ');
    const narrowed = cx.face.tsNarrowGuard(cx, 'thunk');
    if (declared && !narrowed) cx.b.emit('return ');
    const group = isObjectShape(value);
    if (group) cx.b.emit('(');
    withField(cx, 'matchSite', matchSite(cx, declared), () => cx.face.tsCellValue(cx, value, fn));
    if (group) cx.b.emit(')');
    cx.face.tsNarrowGuardClose(cx, narrowed, 'thunk');
    cx.b.emit(declared ? '; })' : ')');
  };
  const eventBindings = []; // { pair, event, value }

  // Every prop key lands ONCE: duplicate keys would emit one JS
  // object literal where the last silently wins, and on an EXTENDS
  // child a duplicated key can leave TWO live writers racing over the
  // inherited element (the first key's _updateProp effect beside the
  // second's rest application). `__bind_x__` normalizes to `x`: a bind
  // and a plain prop of one name write the same member. `children`
  // collides across SPELLINGS — an explicit `children:` pair, the
  // element body, and a nested `slot` forwarding the received children.
  const seenKeys = new Map();
  let childrenFrom = null;
  const declareKey = (rawKey, pair, spelling = 'prop') => {
    const k = bindTarget(rawKey) ?? rawKey;
    if (seenKeys.has(k)) {
      if (k === 'children') {
        throw positionedError(cx, pair ?? markNode ?? node,
          `emitter: this child component receives \`children\` TWICE — ${CHILDREN_SPELLINGS[childrenFrom]} beside ` +
          `${CHILDREN_SPELLINGS[spelling]}; give the children ONE spelling: the element body (indented or inline), ` +
          'the explicit `children:` prop, or a nested `slot` forwarding the received children', cx.rstate.node);
      }
      throw positionedError(cx, pair ?? markNode ?? node,
        `emitter: duplicate prop '${k}' on a child component — duplicate keys emit one object literal where the ` +
        'last silently wins, and on an extends child the pair leaves two live writers racing over the inherited ' +
        'element; pass one value per prop', cx.rstate.node);
    }
    seenKeys.set(k, pair ?? null);
    if (k === 'children') childrenFrom = spelling;
  };

  const addPair = (pair) => {
    if (isSpread(pair)) throw renderSpreadError(cx, pair, name);
    if (!isNode(pair) || pair.length !== 4) {
      throw positionedError(cx, pair, 'emitter: unsupported attribute form on a child component', markNode ?? cx.rstate.node);
    }
    if (R.suppressedPairs.has(pair)) return; // an extracted loop `key:`
    const [, , keyNode, value] = pair;
    rejectValueMarks(cx, value, pair, `${textOf(cx, keyNode)}: `);
    // `@event: handler` — a listener on the child's root element.
    const event = thisField(keyNode);
    if (event !== null) {
      checkCrossScopeLocals(cx, value, pair);
      eventBindings.push({ pair, event, value });
      return;
    }
    takePropDirectives(pair);
    const key = wordOf(keyNode);
    if (key === undefined) {
      throw positionedError(cx, pair, 'emitter: computed prop keys are not supported on a child component', markNode ?? cx.rstate.node);
    }
    const cleanKey = unquote(key);
    if (cleanKey === '__transition__') {
      throw positionedError(cx, pair,
        'emitter: a transition directive has no child-component reading — the enter/leave phases animate ELEMENTS; ' +
        "put it on the branch's first element, inside the child's own render", cx.rstate.node);
    }
    if (cleanKey === 'ref') {
      throw positionedError(cx, pair,
        'emitter: `ref:` captures ELEMENTS — on a child component it has no reading ' +
        '(a dead prop, silently); put the ref on an element inside the child, or emit the instance ' +
        'through an event', cx.rstate.node);
    }
    if (cleanKey === 'key') {
      throw positionedError(cx, pair, LOOP_KEY_ELSEWHERE, cx.rstate.node);
    }
    declareKey(cleanKey, pair);
    const boundName = bindTarget(cleanKey);
    if (boundName !== null) {
      checkUserSpelledBind(cx, pair);
      // Same channel as an intrinsic bind, by the child-component
      // route: the target under its rewritten spelling (whose leaf
      // spans the source word) and the name bound to it, which the
      // pair's cover describes as the minted props slot rather than as
      // itself.
      noteVocabulary(cx, 'render-channel', cleanKey, pair);
    }
    const merge = isHost && boundName === null ? hostMergeKey(cx, cleanKey) : null;
    if (merge !== null) {
      checkCrossScopeLocals(cx, value, pair);
      props.push({ pair, key, fn: propCell(key, null, () => emitHostMerge(cx, merge, value)) });
      return;
    }
    const container = childContainerRef(cx, value);
    if (container !== null) {
      props.push({ pair, key, fn: container });
      return;
    }
    // `__bind_x__` (the `<=>` channel): the RHS must be able to carry a
    // CONTAINER; loop variables, locals, and chains pass through (row
    // data may hold one); a statically-knowable non-container rejects
    // (a one-shot binding would be silently dead).
    if (boundName !== null) {
      const dead = (what, fix) => positionedError(cx, pair,
        `emitter: \`${boundName} <=> …\` on a child component shares a reactive CONTAINER, and ${what}; ${fix}`,
        cx.rstate.node);
      const valueWord = wordOf(value);
      if (valueWord !== undefined && renderVarKind(cx, valueWord) === null) {
        const r = resolveBareRead(cx, valueWord);
        if (r === 'member') throw dead(`'${valueWord}' is a plain member`, "declare it with ':=' to share it");
        if (r === null && !inScope(cx, valueWord)) {
          throw dead(`'${valueWord}' is not declared`, 'bind a reactive member or module reactive name');
        }
      }
      if (thisField(value) !== null) {
        throw dead(`'@${thisField(value)}' is not a reactive member`, "declare it with ':=' to share it");
      }
      if (valueWord === undefined && !isChainNodeOf(value)) {
        throw dead('this expression is never a container', 'bind a reactive member or module reactive name');
      }
    }
    checkCrossScopeLocals(cx, value, pair);
    // An `href:` prop on a child component route-checks the same way an
    // intrinsic anchor's does. A component's tag is invisible
    // cross-module, so the PROP NAME is the key — `href` is a URL
    // wherever it appears (a forwarding component types it plain
    // `string`, which would otherwise let every literal escape).
    const routed = cleanKey === 'href' ? cx.face.tsRoutedProp(cx, pair, key, value) : null;
    const prop = routed ?? { pair, key, fn: () => renderExpr(cx, value) };
    // A reactive snapshot's cell is never a bind's, and never a function
    // literal's: its reads run when the CHILD calls the closure, not
    // while the prop is evaluated, so the value cannot change and the
    // cell would register no dependency (renderReactive's scan reaches
    // into the body, but the body does not run inside the cell). The
    // boundary is the function's VALUE position, not its body:
    // `list.map((x) -> other)` invokes its callback while the prop is
    // evaluated, so that read IS a dependency.
    if (boundName === null && !isFunc(value) && renderReactive(cx, value)) prop.fn = propCell(key, value, prop.fn);
    props.push(prop);
  };

  // A bare word resolving to NOTHING is boolean-prop shorthand
  // (`Button outline` ⇒ `outline: true`); in-scope values fall through
  // to the children build as text. It is not refused: if the component
  // declares no such prop, the type layer says so exactly — TS2353,
  // naming the prop and the props type, at the word itself, across
  // files as well as within one — and it can also tell a DECLARED prop
  // from an undeclared one, which a refusal here could not. The word's
  // face row is its own token.
  const addBareWord = (leaf, word) => {
    declareKey(word, null);
    props.push({ pair: null, key: word, span: cx.face.tsMappedLeafSpan(cx, leaf, word), fn: () => cx.b.emit('true') });
  };

  // A directive INSIDE the element body (above a bind/prop line)
  // attaches to the props object (above the FIRST line — same
  // start, and the attachment pre-pass sorts the object first) or
  // to one of its pairs. An EVENT pair keeps its attachment: its
  // addEventListener replay line consumes it like any pair-owned
  // line. A PROP pair's only face manifestation is the ctor call's
  // argument object, so its directives collect here — and their
  // presence switches the ctor emission below to ONE PAIR PER LINE,
  // the only shape under which TypeScript's next-line suppression
  // can govern one prop without blinding its siblings (one shared
  // line would also read every stacked sibling directive but the
  // last as unused, TS2578). Collection runs in BOTH modes — the
  // per-line layout must too, or stripping the face's directive
  // lines would not restore the JS bytes; only the directive
  // lines themselves are ts-gated.
  const propDirs = new Map();  // prop pair → its directives
  const takePropDirectives = (pair) => {
    const attached = takeTsDirectives(cx, pair);
    if (attached === undefined) return;
    propDirs.set(pair, [...(propDirs.get(pair) ?? []), ...attached]);
  };
  const takeProps = (obj) => {
    // Re-homing is line-preserving or nothing: the directive sat
    // above the FIRST pair's line, so only that pair may take it. An
    // extracted loop `key:` first pair never emits a line of its own
    // — DECLINE (the comment stays ordinary) rather than govern a
    // sibling line the author never wrote it above.
    const firstPair = obj[2];
    if (cx.tsDirectiveMap.has(obj) && firstPair !== undefined && !R.suppressedPairs.has(firstPair)) {
      rehomeDirectives(cx, obj, firstPair);
    }
    for (const pair of obj.slice(2)) addPair(pair);
  };

  // First pass: props classify in source order; DOM children
  // collect for the build below (the split — every non-prop arg
  // is child DOM).
  const domItems = [];
  const inlineItems = new Set();
  let forwardSlot = false;
  const classifyChild = (arg, inline) => {
    if (arg == null) return;
    if (isSpread(arg)) throw renderSpreadError(cx, arg, name);
    const word = wordOf(arg);
    const reading = word === undefined ? null : wordReading(cx, arg, false);
    if (reading === 'nothing') return;
    if (word === undefined) rejectModifierRead(cx, arg);
    // A nested `slot` is the received children, forwarded — never
    // a boolean-shorthand prop named `slot`. Alone, it passes the
    // member itself (the children build below); beside body
    // content it materializes into the fragment like any slot line.
    // A `slot` that resolves to a value keeps the shadow-to-text
    // rule (its reading is that value's).
    // Any other identifier naming nothing — `true`/`false`/`this`, or an
    // unbound tag word, after the head or on its own line — is
    // boolean-prop shorthand; the `div` a `.` line mints is the element. A
    // bound tag word alone on its line rejects (rejectBoundMarkup).
    if (reading === 'slot') forwardSlot = true;
    else if (isIdentifierName(word) && (reading === 'unbound' || reading === 'literal' || (reading === 'tag' && !minted(cx, arg)))) return addBareWord(arg, word);
    else if (!inline && word !== undefined) rejectBoundMarkup(cx, arg, word, VALUE_READINGS.has(reading));
    if (inline) inlineItems.add(arg);
    domItems.push(arg);
  };
  // Objects are props, bare words follow the scope rule, everything
  // else is child DOM — on the line and in its indented block alike.
  const take = (arg, inline) => (isObjectShape(arg) ? takeProps(arg) : classifyChild(arg, inline));
  rejectBlockOwners(cx, args, node);
  for (const arg of args) {
    if (isFunc(arg)) {
      throw positionedError(cx, arg, arg[2].length > 0
        ? `emitter: a parameterized function is not a render child — the children of '${name}' arrive as a bare block ` +
          '(a callback the component should run is passed as a named prop)'
        : RENDER_FUNC_CHILD, cx.rstate.node);
    }
    if (isChildren(arg)) arg[2].slice(2).forEach((child) => take(child, false));
    else take(arg, true);
  }

  // ── The children build. A text child keeps the shape; a reactive one
  // binds live. ──
  const buildChild = (arg) => {
    // A word reading as text here: no element, slot or component.
    const reading = wordOf(arg) === undefined ? null : wordReading(cx, arg, false);
    if (reading === null || MARKUP_READINGS.has(reading)) return renderNode(cx, arg, false, inlineItems.has(arg));
    checkCrossScopeLocals(cx, arg, markNode ?? cx.rstate.node);
    const emitValue = () => emitWordRead(cx, arg);
    if (renderReactive(cx, arg)) return renderLiveText(cx, markNode, emitValue, arg);
    return renderStaticText(cx, markNode, emitValue, reading === 'literal' ? 'literal' : null);
  };
  // A body projection is built after the instance exists and under
  // it, so a part constructed inside it has the receiver on its
  // parent chain; the emitting component stays its owner.
  let projection = null;
  const renderables = domItems.filter((a) => !isRenderBinding(a));
  if (renderables.length === 1 && forwardSlot) {
    // The forward: `Section` + nested `slot` is `Section children:
    // @children` — the received children pass through unmaterialized,
    // so the child's own slot decides how a plain value renders.
    declareKey('children', null, 'slot');
    claimSlot(cx, markNode);
    const slotSpan = cx.face.tsWordSpanIn(cx, 'slot', markNode ?? cx.rstate.node);
    for (const arg of domItems) if (wordOf(arg) !== 'slot') buildChild(arg);
    props.push({ pair: null, key: 'children', fn: () => emitChildrenRead(cx, slotSpan) });
  } else if (renderables.length > 0) {
    declareKey('children', null, 'body');
    projection = () => walkRootStmts(cx, domItems, buildChild);
  } else {
    for (const arg of domItems) buildChild(arg);
  }

  // ── The instantiation protocol. Child creation and setup use the
  // runtime's mount transaction, so root and child paths share one
  // state machine and rollback owner. ──
  if (rec.kind !== 'class') rec.hasKids = true;

  const line = (fn) => renderLine(cx, markNode, fn, false);
  // Inside another component's projection the receiver stays current
  // and the emitting component stays owner; outside, the emitting
  // component is both. The projection's own parts get the receiver as
  // its parameter (its slot is written after); a block's parts read the
  // slot, through the current self: inside a block the component is
  // `ctx`, and `this` there is the block.
  // The lines below replay later, under the self of wherever they land,
  // so the spelling is taken at replay.
  const param = cx.projectionParam?.rec === rec ? cx.projectionParam.name : null;
  const held = param ?? cx.projectionHost;
  if (param === null) threadProjectionHost(cx, held);
  let own = null;
  if (isHost) {
    // `class` and `className` are one key: the line passing either owns
    // both, or the rest road would push a caller's other spelling past
    // the merged value the updater just passed.
    const ownKeys = new Set([...seenKeys.keys()].filter((k) => k !== 'children'));
    pairClassKeys(ownKeys);
    own = `[${[...ownKeys].map((k) => JSON.stringify(k)).join(', ')}]`;
  }
  const tail = () => {
    const host = held === null ? 'undefined' : held.startsWith('this.') ? `${self()}.${held.slice(5)}` : held;
    const args = [rec.kind === 'class' ? 'null' : rec.kidsVar, host, own ?? 'null'];
    let n = args.length;
    if (projection === null) while (n > 0 && ['null', 'undefined'].includes(args[n - 1])) n--;
    return args.slice(0, n).map((a) => `, ${a}`).join('');
  };
  // The projection's parameter dodges every name the construct spells.
  const used = new Set(param !== null ? [param] : []);
  if (isStruct(node)) collectLeafNames(node, used);
  const paramName = projection !== null ? mintName('__host', used) : null;
  line(() => {
    cx.b.emit(`[${instVar}, ${elVar}] = ${runtimeName(cx, '__mountChild')}(${self()}, '${name}', () => `);
    // A function body sees none of the narrowing its block's c() opens
    // with, so on the face the thunk opens with the same assertions.
    const narrowed = cx.face.tsNarrowGuard(cx, 'thunk');
    cx.b.emit('new ');
    ctorRef();
    cx.b.emit('(');
    if (props.length === 0) {
      cx.b.emit(isHost ? `{ ...${self()}._rest }` : '{}');
    } else {
      // With directive-carrying pairs, the argument object emits ONE
      // PAIR PER LINE so each directive sits directly above the face
      // line its own pair's diagnostics land on. Without them it keeps
      // the compact single-line form.
      const multi = propDirs.size > 0;
      const inner = cx.replayPad + '  ';
      cx.b.emit(multi ? '{' : '{ ');
      if (isHost) cx.b.emit(multi ? `\n${inner}...${self()}._rest,` : `...${self()}._rest, `);
      props.forEach((p, i) => {
        if (multi) {
          if (i > 0) cx.b.emit(',');
          cx.b.emit('\n');
          const dirs = p.pair !== null ? propDirs.get(p.pair) : undefined;
          cx.face.tsDirectiveLines(cx, dirs, inner, true);
          cx.b.emit(inner);
        } else if (i > 0) cx.b.emit(', ');
        mark(cx, p.pair, '$self', () => {
          // `fn` emits the key and returns its source span.
          const recordAttr = (fn) => {
            const start = cx.b.offset;
            const keySpan = fn();
            // A route-wrapped href prop pairs its key span with the
            // value span its fn records (see addChildProp).
            if ('routeKey' in p) p.routeKey = [start, cx.b.offset];
            cx.face.tsNotePropKey(cx, start, keySpan, p.pair);
          };
          if (cx.face.tsShorthandProp(cx, p, markNode, recordAttr)) return;
          const bound = bindTarget(p.key);
          recordAttr(bound === null
            ? () => (p.pair !== null ? emitLeaf(cx, p.pair[2], p.key) : emitWordAt(cx, p.key, null))
            : () => {
              const gen = cx.b.offset;
              cx.b.emit('__bind_');
              const span = p.pair !== null ? emitLeafAs(cx, p.pair[2], bound) : (cx.b.emit(bound), null);
              cx.face.tsNoteIntrinsic(cx, span, 'bind', gen, bound);
              cx.b.emit('__');
              return span;
            });
          cx.b.emit(': ');
          p.fn();
        });
      });
      cx.b.emit(multi ? `\n${cx.replayPad}}` : ' }');
    }
    cx.b.emit(')');
    cx.face.tsNarrowGuardClose(cx, narrowed, 'thunk');
    cx.b.emit(tail());
    if (projection === null) {
      cx.b.emit(');');
      return;
    }
    cx.b.emit(`, (${paramName}) => {`);
    if (narrowed) cx.face.tsNarrowGuard(cx, 'inline');
  });
  if (projection !== null) {
    const outerHost = cx.projectionHost;
    const outerParam = cx.projectionParam;
    // The projected children are the child's DOM, never the block's
    // _first: the branch's transition slot is suspended while they
    // build, so a `~name` among them rejects as a nested directive (a
    // branch inside the projection opens a slot of its own).
    const outerSlot = R.transitionSlot;
    cx.projectionHost = instVar;
    cx.projectionParam = { rec, name: paramName };
    R.transitionSlot = null;
    const from = rec.setups.length;
    const firstLine = rec.creates.length;
    let childrenVar;
    try {
      childrenVar = projection();
    } finally {
      cx.projectionHost = outerHost;
      cx.projectionParam = outerParam;
      R.transitionSlot = outerSlot;
    }
    line(() => cx.b.emit(`return ${childrenVar};`));
    for (const c of rec.creates.slice(firstLine)) c.indent = `${c.indent ?? ''}  `;
    line(() => cx.b.emit('});'));
    // The projection's setups — its lists, its branches, its text
    // bindings — run only while the child stands: a child whose
    // construction failed is null at its construct site, and the
    // nodes and anchors those setups drive may never have been made.
    // Their error would mask the child's own. A projected child's
    // latch is the exception, in its place: it guards itself, and a
    // child the projection made must leave `mounting` to unmount.
    const guard = (setups) => ({
      kind: 'raw',
      node: null,
      fn: (pad) => {
        cx.b.emit(`${pad}if (${instVar}) {\n`);
        replaySetups(cx, { setups }, `${pad}  `);
        cx.b.emit(`${pad}}\n`);
      },
    });
    let run = [];
    for (const s of rec.setups.splice(from)) {
      if (s.latch !== true) { run.push(s); continue; }
      if (run.length > 0) rec.setups.push(guard(run));
      run = [];
      rec.setups.push(s);
    }
    if (run.length > 0) rec.setups.push(guard(run));
  }

  // `@event:` on a child is a DOM listener on the element the child
  // inherits through `extends`, admitting what a native site admits
  // (a custom name is legal DOM, and a host document may read its own
  // spellings — the TUI's `keydownCapture`), and nothing else: a child
  // with no host has no element to listen on, which the face reports
  // through the child's `__host` (an import's host is unknowable
  // here) and the runtime rejects at the site. A child notifies its
  // parent through a callback prop. The listener param mints against
  // the handler's reads.
  for (const { pair, event, value } of eventBindings) {
    const listener = cx.face.tsChildListener(cx, pair, event, name, ref === null ? use : null);
    const ev = eventParamName(value);
    rejectClassHandler(cx, value);
    renderLine(cx, pair, () => {
      // The wrapper's own param is lowering plumbing — explicit
      // `any` (the handler EXPRESSION is where typing lands).
      const target = `${runtimeName(cx, '__hostOf')}(${instVar}, '${event}')`;
      cx.b.emit(`if (${instVar}) `);
      cx.face.tsListenerHead(cx, target, pair[2], event, ev, listener?.receiver);
      cx.face.tsScaffoldType(cx);
      cx.b.emit(`) => ${runtimeName(cx, '__batch')}(() => (`);
      // The same handler shapes a native site casts to the event's
      // function type take the typed cast here (tsHandlerCast).
      const evType = cx.face.tsHandlerCastType(cx, value, listener?.known ?? null);
      cx.face.tsHandlerCast(cx, () => handlerExpr(cx, value), evType);
      cx.b.emit(`)(${ev})))`);
    });
  }

  // ── Setup: the runtime state machine makes this phase exactly
  // once and returns the authoritative node at the child's position.
  // On failure that is the marker, so every later move/destroy reads
  // the placeholder rather than the detached failed root. ──
  rec.setups.push({
    kind: 'raw',
    latch: true,
    fn: (pad) => {
      cx.b.emit(pad);
      mark(cx, markNode, '$self', () => {
        cx.b.emit(`${elVar} = ${runtimeName(cx, '__setupChild')}(${instVar}, ${elVar}, '${name}'`);
        // _first tracks the setup-returned node ONLY when the child
        // IS the block's first top-level node (c() latched the same
        // var). A child nested inside another element must never
        // hijack _first: the reconciler uses _first as an
        // insertBefore reference against the block's PARENT, and an
        // interior node is no child of it.
        if (rec.kind !== 'class' && blockNodes(cx, rec)[0] === elVar) cx.b.emit(', this');
        cx.b.emit(');');
      });
      cx.b.emit('\n');
    },
  });
  return elVar;
}

// The container-passable spellings: a bare REACTIVE member (`name`
// or `@name`) and a bare module-level reactive name. Locals and
// loop variables shadow (their values pass as row data, never as
// this-member containers).
function childContainerRef(cx, value) {
  const word = wordOf(value);
  if (word !== undefined) {
    if (renderVarKind(cx, word) !== null) return null;
    const r = resolveBareRead(cx, word);
    if (r === 'member-reactive') return cx.face.tsNarrowedContainer(cx, word, () => {
      cx.b.emit(`${cx.renderSelf ?? 'this'}.`);
      // The bind SHARES the container, so this position is the container's
      // — but the author wrote their own binding here, not a consumer's
      // read of an instance, so the name joins the value-first channel and
      // answers the type they bound (RULINGS.md, the name in a bind).
      const span = emitLeaf(cx, value, word);
      cx.face.tsNoteValueRead(cx, span);
      return span;
    });
    if (r === 'reactive') return cx.face.tsNarrowedContainer(cx, word, () => emitLeaf(cx, value, word));
    return null;
  }
  const field = thisField(value);
  if (field !== null && memberIsReactive(cx, field)) {
    return cx.face.tsNarrowedContainer(cx, field, () => {
      cx.b.emit(`${cx.renderSelf ?? 'this'}.`);
      return emitLeaf(cx, value[3], field);
    });
  }
  return null;
}

// A child component opens its receiver's projection by name. A
// receiver held on the component is reached through `ctx` from any
// factory; one that is a LOCAL of a factory (a component constructed
// per row) is out of scope in the sibling methods walked inside its
// projection. So every factory between this child and the receiver's
// owner takes the receiver as a parameter after the loop names, the
// way they thread: its call site, inside the enclosing factory,
// passes the name that is in scope there.
function threadProjectionHost(cx, held) {
  if (held === null || held.startsWith('this.')) return;
  for (let rec = cx.rstate.sink; rec !== null && rec.kind !== 'class' && !rec.vars.has(held); rec = rec.parent) {
    if (rec.hostParams.includes(held)) continue;
    rec.hostParams.push(held);
    rec.paramNames.push(held);
  }
}

// A block's top-level nodes: a fragment's children, else its root.
function blockNodes(cx, rec) {
  return cx.rstate.fragChildren.get(rec.root) ?? [rec.root];
}

// ── Blocks ────────────────────────────────────────────────────────────

// Walk a factory body (a conditional branch, a loop body) into its
// own RECORD: fresh local scope, `ctx` self, emission deferred to
// the factory method. Loop callers extend `loopEntry`; a branch passes
// the claims its condition proves for the body (narrowConjuncts), and an
// else-if link the negations it carries down the chain (renderCond).
function walkFactory(cx, part, kind, originNode, loopEntry = null, claims = [], carried = null) {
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
  // A postfix conditional's body is its one-statement list.
  const stmts = isBlock(part) ? part.slice(2) : isList(part) ? part : [part];
  const spelled = new Set();
  collectLeafNames(stmts, spelled);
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
    while (headerSet.has(cand) || spelled.has(cand)) cand += '_';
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
    refs: [], loopStack, stmts,
    forceNonStatic: false, root: null, isStatic: false, originNode, matchCreate: false,
    hasKids: false, kidsVar: null, renameHazardNames,
    // Every name the factory binds or spells, plus each scaffold name
    // minted against it — filled after the walk; emitFactory's own
    // mints join it.
    takenNames: null,
    // Which of this loop's own variables ('item', 'index') an emitted
    // read resolved to (noteLoopVarRead).
    readVars: new Set(),
    // The chains this block's reads may treat as non-null on the TS
    // face: every enclosing branch's tested chains plus this one's.
    narrowed: [...(parent.narrowed ?? []), ...claims],
    carried,
  };
  if (loopEntry !== null) loopEntry.owner = rec;
  R.records.push(rec);
  const prevSlot = R.transitionSlot;
  R.transitionSlot = kind === 'branch' ? { record: rec, el: null } : null;
  R.sink = rec;
  pushWalkFrame(cx, rec);
  try {
    rec.root = walkChildStmts(cx, stmts) ?? renderComment(cx, 'empty', '');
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
  // first-patch TypeError). The set keeps every pick, so emitFactory's
  // own scaffold mints dodge these too.
  const used = rec.takenNames = new Set([...rec.bindings, ...rec.locals, ...rec.vars, ...spelled]);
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
// `@stash.user.profile`, a loop variable's `step.timer`, an optional link's
// `error.fields?.name`), an existence test (`found?`), an equality of a
// chain against a literal (a switch arm's `it.kind === "a"`), or a `not`,
// `and` or `or` of claims. A negated condition (`unless`, an else branch,
// a `not`) claims each `or` operand's negation instead. Anything else — a
// call, an index, a render local at the root, a comparison the checker
// does not narrow on — proves nothing the face can spell.
// A claim records each chain root's binding at the condition site (a
// loop variable's owning record, or null for a member), so a record
// that rebinds the name drops the claim instead of restating it
// against the wrong value (activeNarrowed).
function narrowConjuncts(cx, cond, negate = false) {
  if (isNode(cond) && cond[0] === '!' && cond.length === 3) return narrowConjuncts(cx, cond[2], !negate);
  if (isNode(cond) && cond[0] === (negate ? '||' : '&&') && cond.length === 4) {
    return [...narrowConjuncts(cx, cond[2], negate), ...narrowConjuncts(cx, cond[3], negate)];
  }
  const roots = [];
  return collectClaimRoots(cx, cond, roots) ? [{ node: negate ? mkNode('!', cond) : cond, roots }] : [];
}

// Fills `roots` with the chain roots of a candidate claim; false where
// any part of it is not a shape a claim admits.
function collectClaimRoots(cx, x, roots) {
  if (isNode(x) && (x[0] === '||' || x[0] === '&&') && x.length === 4) {
    return collectClaimRoots(cx, x[2], roots) && collectClaimRoots(cx, x[3], roots);
  }
  if (isNode(x) && (x[0] === '!' || x[0] === '?') && x.length === 3) return collectClaimRoots(cx, x[2], roots);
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

function isDotChain(n) {
  if (!isNode(n) || (n[0] !== '.' && n[0] !== '?.') || n.length !== 4) return false;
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
function renderCond(cx, node) {
  const [, , cond, thenPart] = node;
  const elsePart = isNone(node[4]) ? null : node[4];
  checkBlockHead(cx, cond, node);
  const anchorVar = renderComment(cx, 'anchor', 'if');
  // An else-if link's record, which holds only the next link, carries the
  // chain's negations down unasserted to the last else: a middle arm proves
  // its own test, a link's test reads its subject unnarrowed as a switch's
  // case labels do, and the face stays linear in the chain's length.
  const link = isNode(elsePart) && elsePart[0] === 'if';
  const negated = [...(cx.rstate.sink.carried ?? []), ...narrowConjuncts(cx, cond, true)];
  const arms = [walkFactory(cx, thenPart, 'branch', node, null, narrowConjuncts(cx, cond))];
  if (elsePart !== null) arms.push(walkFactory(cx, elsePart, 'branch', node, null, link ? [] : negated, link ? negated : null));
  return pushSwap(cx, node, anchorVar, [cond], arms);
}

// A `switch` is ONE swap over its arms, never a chain of nested swaps:
// each nested swap's effect would re-read the subject (rule 2). Its
// effect picks the arm by the ordinary switch lowering (pickArm), which
// reads the subject once; `conds` restates each `when` as a condition
// over the subject (`subject === test`, OR-joined for test lists; a
// subjectless switch's tests bare) for the head checks and the claims.
function renderSwitch(cx, node) {
  const [, , disc, whens, dflt] = node;
  if (hasMatchArms(whens)) checkMatchSwitch(cx, node);
  if (whens.length === 0) return isNone(dflt) ? renderComment(cx, 'empty', '') : renderChildBlock(cx, dflt);
  const conds = whens.map(([, , ts]) => ts.map((t) => (isNone(disc) ? t : matchArmSexpr(disc, t))).reduce((a, t) => mkNode('||', a, t)));
  for (const cond of conds) checkBlockHead(cx, cond, node);
  const anchorVar = renderComment(cx, 'anchor', 'if');
  const arms = whens.map(([, , , body], i) => walkFactory(cx, body, 'branch', node, null, narrowConjuncts(cx, conds[i])));
  if (!isNone(dflt)) arms.push(walkFactory(cx, dflt, 'branch', node, null, conds.flatMap((c) => narrowConjuncts(cx, c, true))));
  return pushSwap(cx, node, anchorVar, conds, arms);
}

// A swap's setup. Every arm is called with one argument list, so each
// takes every receiver any arm threads, in first-seen order.
function pushSwap(cx, node, anchorVar, conds, arms) {
  const hosts = [...new Set(arms.flatMap((rec) => rec.hostParams))];
  for (const rec of arms) {
    rec.paramNames.splice(rec.paramNames.length - rec.hostParams.length, rec.hostParams.length, ...hosts);
    rec.hostParams = [...hosts];
  }
  const sink = cx.rstate.sink;
  const outer = threadedArgs(sink, arms[0]);
  const hasRef = arms.some((rec) => rec.refs.length > 0);
  sink.setups.push({
    kind: 'raw',
    node, // a directive above the render conditional rides its setup line
    match: conds.some((cond) => holdsMatch(cx, cond)),
    flow: 'if',
    anchorVar,
    fn: (pad) => emitCondSetup(cx, pad, node, conds, anchorVar, arms, hasRef, outer, sink.live?.get(anchorVar) ?? null),
  });
  return anchorVar;
}

// A render switch's pick: the statement form's own lowering (a JS
// `switch`, a match arm's bound-once if-chain, a subjectless if-chain)
// with each arm setting `want` to its index, in source order — so the
// subject evaluates once and the face narrows as the statement does.
function pickArm(cx, node, pad, want) {
  const [, , subject, cases, dflt] = node;
  const ind = pad.length / 2;
  let k = 0;
  const arm = () => cx.b.emit(`{ ${want} = ${k++}; }`);
  cx.b.emit(pad);
  mark(cx, node, '$self', () => {
    if (hasMatchArms(cases)) matchChain(cx, node, ind, arm);
    else if (isNone(subject)) whenChain(cx, cases, dflt, arm);
    else switchFrame(cx, node, ind, (body, braced) => cx.b.emit(`${pad}    ${want} = ${k++};\n${pad}    break;\n${braced ? `${pad}  }\n` : ''}`), mark);
  });
  cx.b.emit('\n');
}

// Loop rendering: `for … in` over an anchor comment + one row
// factory + a reconcile effect.
function renderLoop(cx, node) {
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
      throw positionedError(cx, node, reservedRenderName('render loop variable', v));
    }
    rejectMatchName(cx, v, node, 'render loop variable');
  }
  checkBlockHead(cx, iter, node);
  const itemVar = vars[0];
  let indexVar = vars[1] ?? null;
  if (indexVar === null) {
    // Pick an index name that collides with nothing: outer loop vars,
    // the item var, and any word the body spells at all — a `for` var
    // or render local (the nested factories thread the index as a
    // positional parameter), and a tag: loop variables shadow tags, so
    // an auto-picked `i` would silently swallow an `<i>` element line.
    const used = new Set(loopVarNames(cx));
    used.add(itemVar);
    collectLeafNames(body, used, 'every-word');
    indexVar = ['i', 'j', 'k', 'l', 'm', 'n'].find((c) => !used.has(c)) ?? mintName('__rip_idx', used);
  }
  const anchorVar = renderComment(cx, 'anchor', 'for');
  const reactiveSource = renderReactive(cx, iter);
  const keyExpr = extractLoopKey(cx, body);
  const keySpan = keyExpr !== null ? (cx.rstate.keySpan ?? null) : null;
  if (keyExpr !== null) checkBlockHead(cx, keyExpr, node);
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
  const outer = threadedArgs(sink, rec);
  sink.setups.push({
    kind: 'raw',
    node, // a directive above the render loop rides its setup line
    match: holdsMatch(cx, iter) || holdsMatch(cx, keyExpr),
    flow: 'for',
    anchorVar,
    fn: (pad) => emitLoopSetup(cx, pad, node, anchorVar, iter, rec, keyExpr, itemVar, indexVar, hasRef, outer, keySpan, sink.live?.get(anchorVar) ?? null),
  });
  return anchorVar;
}

// The `key:` extraction: the pair lives on the FIRST renderable
// statement of the loop body — its direct attribute objects or its
// children block's top-level objects (the indented-attribute
// spelling). The pair is SUPPRESSED (never mutated out of the tree —
// the node-id join needs its subtree reachable) so it never emits:
// keys are reconcile identities, never DOM attributes.
function extractLoopKey(cx, body) {
  const stmts = isBlock(body) ? body.slice(2) : [body];
  const first = stmts.find((s) => !isRenderBinding(s));
  if (!isStruct(first)) return null;
  for (const obj of attrObjects(first.slice(2))) {
    const pair = obj.slice(2).find((p) => isValuePair(p) && wordOf(p[2]) === 'key');
    if (pair === undefined) continue;
    noteVocabulary(cx, 'render-channel', 'key', pair);
    // The word's own span, for the served record the loop setup
    // writes once the keyFn has emitted (the key's type lives there).
    cx.rstate.keySpan = cx.face.tsWordSpanIn(cx, 'key', pair);
    cx.rstate.suppressedPairs.add(pair);
    return pair[3];
  }
  return null;
}

// A loop variable's DECLARATION is the `for` head's own occurrence of
// it: the span a generated parameter carrying the variable marks, so a
// definition from a read lands on `for person in people`. null when the
// head records no variables. `owner` and `which` name the binding.
function loopVarDecl(cx, loopNode, name, owner, which) {
  const id = loopNode !== undefined ? rowIdOf(cx, loopNode) : null;
  if (id === null || cx.stores.role(id, 'vars')?.sourceStart == null) return null;
  const hit = cx.face.tsLeafSpansIn(cx, loopNode[2], name)[0];
  return hit === undefined ? null : { id, start: hit[0], end: hit[1], owner, which };
}

// What a nested block's factory and p() receive after their own
// variables: the enclosing loop variables visible at the call site,
// then the block's projection receivers.
function threadedArgs(sink, rec) {
  return [...sink.loopStack.flatMap((v) => [v.itemVar, v.indexVar]), ...rec.hostParams];
}

// A loop variable's declaring parameter: marked, and RECORDED, since the
// marked path bypasses emitWordAt, where the record is otherwise made.
// With `asLoopVar` the span joins `loopVars`, which the editor reads to
// retype the occurrence: the author declared a loop variable, not a
// parameter.
function emitLoopVarDecl(cx, decl, name, { asLoopVar }) {
  const at = cx.b.offset;
  cx.b.markSpan(decl.id, 'identifier', decl.start, decl.end, () => cx.b.emit(name));
  if (asLoopVar) cx.loopVars.push([at, cx.b.offset]);
  if (decl.owner !== undefined) cx.loopVarDecls.push({ span: [at, cx.b.offset], owner: decl.owner, which: decl.which });
}

// A scaffold binding's declaration line, explicitly typed on the face
// (tsScaffoldType's `kind`): scaffold state, not user code.
function emitScaffoldDecl(cx, head, init, kind) {
  cx.b.emit(head);
  cx.face.tsScaffoldType(cx, kind);
  cx.b.emit(init === undefined ? ';\n' : ` = ${init};\n`);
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

// The conditional swap block: an `if` picks 'then' or 'else', a switch
// the index of its arm, and the pick swaps the mounted arm. Teardown on
// scope close rides an `__ownerFrame().add(…)` disposer.
function emitCondSetup(cx, pad, markNode, conds, anchorVar, arms, hasRef, outer, live) {
  const self = cx.renderSelf ?? 'this';
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  // The swap's scaffold consts mint against every name the block
  // emits bare — the condition's reads and the threaded outer loop
  // variables. A loop variable named `anchor` or `show` must not be
  // captured by the scaffold (a fixed name would render the wrong
  // branch or throw a TDZ ReferenceError).
  const used = new Set([self, ...outer]);
  collectLeafNames(conds, used);
  const anchor = mintName('anchor', used);
  const cur = live ?? mintName('currentBlock', used);
  const showing = mintName('showing', used);
  const show = mintName('show', used);
  const want = mintName('want', used);
  const leaving = mintName('leaving', used);
  const switched = markNode[0] === 'switch';
  const labels = switched ? arms.map((_, i) => String(i)) : ["'then'", "'else'"];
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
  mark(cx, markNode, '$self', () => {
    cx.b.emit(`${pad}{\n`);
    cx.b.emit(`${p2}const ${anchor} = ${anchorVar};\n`);
    if (live === null) emitScaffoldDecl(cx, `${p2}let ${cur}`, 'null');
    emitScaffoldDecl(cx, `${p2}let ${showing}`, 'null');
    cx.b.emit(`${p2}${runtimeName(cx, '__effect')}(() => {\n`);
    // A dynamic ref inside a branch writes its cell in m(): batch
    // the whole swap so observers see only the final cell value.
    if (hasRef) cx.b.emit(`${p3}${runtimeName(cx, '__batch')}(() => {\n`);
    if (cx.matchSite?.declared) cx.b.emit(`${p3}let _;\n`);
    cx.face.tsNarrowGuard(cx, 'line', p3);
    if (switched) {
      emitScaffoldDecl(cx, `${p3}let ${want}`, 'null');
      pickArm(cx, markNode, p3, want);
    } else {
      cx.b.emit(`${p3}const ${show} = !!(`);
      // $self fallback: without the wrap, a condition's diagnostics
      // fall through to the render-body cover and land lines away from
      // the author's statement.
      mark(cx, markNode, '$self', () => mark(cx, markNode, 'condition', () => renderExpr(cx, conds[0])));
      cx.b.emit(');\n');
      cx.b.emit(`${p3}const ${want} = ${show} ? 'then' : ${arms.length > 1 ? "'else'" : 'null'};\n`);
    }
    cx.b.emit(`${p3}if (${want} === ${showing}) return;\n`);
    cx.b.emit(`${p3}if (${cur}) {\n`);
    cx.b.emit(`${p3}  const ${leaving} = ${cur};\n`);
    cx.b.emit(`${p3}  if (${leaving}._t) { ${leaving}.f(); ${transition}(${leaving}._first, ${leaving}._t, 'leave', () => ${leaving}.d(true)); }\n`);
    cx.b.emit(`${p3}  else { ${leaving}.d(true); }\n`);
    cx.b.emit(`${p3}  ${cur} = null;\n`);
    cx.b.emit(`${p3}}\n`);
    cx.b.emit(`${p3}${showing} = ${want};\n`);
    arms.forEach((rec, i) => {
      cx.b.emit(`${p3}if (${want} === ${labels[i]}) {\n`);
      armLines(rec);
      cx.b.emit(`${p3}}\n`);
    });
    if (hasRef) cx.b.emit(`${p3}});\n`);
    cx.b.emit(`${p2}});\n`);
    cx.b.emit(`${p2}${runtimeName(cx, '__ownerFrame')}().add(() => { if (${cur}) { ${cur}.d(true); ${cur} = null; } });\n`);
    cx.b.emit(`${pad}}\n`);
  });
}

// The loop reconcile block. Its row state (`__s`, or the factory's
// live name when the loop is a block root) holds what __reconcile
// threads across runs; teardown destroys the live blocks on scope
// close.
function emitLoopSetup(cx, pad, node, anchorVar, iter, rec, keyExpr, itemVar, indexVar, hasRef, outer, keySpan, live) {
  const self = cx.renderSelf ?? 'this';
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  // The reconcile scaffold mints against the block's bare emissions:
  // the collection's and keyFn's reads, the loop's own variables
  // (keyFn params), and the threaded outer names.
  const used = new Set([self, itemVar, indexVar, ...outer]);
  collectLeafNames(iter, used);
  if (keyExpr !== null) collectLeafNames(keyExpr, used);
  const state = live ?? mintName('__s', used);
  const each = mintName('__b', used);
  mark(cx, node, '$self', () => {
    cx.b.emit(`${pad}{\n`);
    if (live === null) emitScaffoldDecl(cx, `${p2}const ${state}`, '{ blocks: [], keys: [] }');
    else cx.b.emit(`${p2}${state} = { blocks: [], keys: [] };\n`);
    cx.b.emit(`${p2}${runtimeName(cx, '__effect')}(() => {\n`);
    if (cx.matchSite?.declared) cx.b.emit(`${p3}let _;\n`);
    cx.b.emit(p3);
    if (hasRef) cx.b.emit(`${runtimeName(cx, '__batch')}(() => `);
    const guarded = cx.face.tsNarrowGuard(cx, hasRef ? 'expression' : 'statement');
    cx.b.emit(`${runtimeName(cx, '__reconcile')}(${anchorVar}, ${state}, `);
    withNarrowedReads(cx, () => withExpression(cx, () => expr(cx, iter)));
    cx.b.emit(`, ${self}, ${self}.${rec.name}, `);
    if (keyExpr !== null) {
      // The keyFn's item param takes the same element type as the
      // factory's, through the loop's thunk spelled from this scope's
      // own self (bare when the loop has none — an honest implicit
      // any). The index is the reconciler's counter.
      const keyItemType = cx.face.tsLoopItemTypeText(cx, rec.loopStack.at(-1), self);
      // The key function's parameter is the loop variable.
      const decl = loopVarDecl(cx, node, itemVar, rec, 'item');
      cx.b.emit('(');
      if (decl !== null) emitLoopVarDecl(cx, decl, itemVar, { asLoopVar: true });
      else cx.b.emit(itemVar);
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
          // The `key:` word answers the key's own type, read off the
          // served position around the expression — the same technique
          // a bind uses: the typed position is the expression, and the
          // word is the channel that spends it (RULINGS.md, `key:` in a
          // render loop).
          const gen = cx.face.tsServedValue(cx, '__key', () => operandExpr(cx, keyExpr, true));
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
function emitFactory(cx, rec, ind, renderStmt) {
  const pad = '  '.repeat(ind + 1);
  const p2 = pad + '  ';
  const p3 = p2 + '  ';
  const p4 = p3 + '  ';
  const { self, frameVar, ownerVar } = rec;
  const headerParams = [self, ...rec.paramNames];
  const hasFrame = rec.setups.length > 0;
  // A root that is a conditional's or a loop's anchor has content beside
  // it (a branch after it, rows before it) that is no root of its own.
  // Its live state (the mounted arm, the row state) lives at factory
  // scope, minted against every name the factory binds or spells, so
  // m() can move that content with the anchor, and _first can answer a
  // loop's first row.
  const roots = blockNodes(cx, rec);
  const flows = rec.setups.filter((st) => st.flow !== undefined && roots.includes(st.anchorVar));
  rec.live = new Map(flows.map((st) => [st.anchorVar, mintName(st.anchorVar.replace(/^_anchor/, '_live'), rec.takenNames)]));
  for (const name of rec.live.values()) rec.vars.add(name);
  // The p() re-bind params mint against everything the factory
  // binds or spells, the minted scaffold included — a body
  // referencing `__item` (a module binding) must not be captured.
  const used = rec.takenNames;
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
  // iterable's own, which reports at the reconcile call. The factory
  // parameter that carries a loop variable is its declaration.
  const paramNodes = new Map();
  const declSpans = new Map();
  for (const entry of rec.loopStack) {
    for (const [v, which] of [[entry.itemVar, 'item'], [entry.indexVar, 'index']]) {
      if (entry.node !== undefined) paramNodes.set(v, entry.node);
      const decl = declSpans.has(v) ? null : loopVarDecl(cx, entry.node, v, entry.owner, which);
      if (decl !== null) declSpans.set(v, decl);
    }
  }
  const emitTypedParams = (names, typeOf) => {
    names.forEach((n, i) => {
      if (i > 0) cx.b.emit(', ');
      const emitOne = () => {
        const decl = declSpans.get(n);
        if (decl !== undefined) emitLoopVarDecl(cx, decl, n, { asLoopVar: isRenderLoopName(cx, n) });
        else emitWordAt(cx, n, null);
        if (typeOf !== undefined) cx.face.tsEchoType(cx, typeOf(n, i));
      };
      mark(cx, paramNodes.get(n), '$self', emitOne);
    });
  };
  if (rec.kind === 'loop') cx.face.tsIterThunk(cx, rec, types, pad);
  mark(cx, renderStmt, '$self', () => {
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
      if (rec.kidsVar !== null) emitScaffoldDecl(cx, `${p2}let ${rec.kidsVar}`, '[]', 'list');
      if (hasFrame) emitScaffoldDecl(cx, `${p2}let ${frameVar}`);
      cx.b.emit(`${p2}return {\n`);
      if (rec.isStatic) cx.b.emit(`${p3}_s: true,\n`);
      // c(): build the block's nodes, detached.
      cx.b.emit(`${p3}c() {\n`);
      if ((rec.matchCreate = createsMatch(cx, rec))) cx.b.emit(`${p4}let _;\n`);
      cx.face.tsNarrowGuard(cx, 'line', p4);
      withNarrowedReads(cx, () => replayCreates(cx, rec, p4));
      const nodes = roots;
      // A lone anchor root stands in a fragment, so the content its p()
      // builds before the first m() has a parent to go into.
      if (nodes.length === 1 && rec.live.has(nodes[0])) {
        cx.b.emit(`${p4}${hostGlobal(cx, 'document')}.createDocumentFragment().appendChild(${nodes[0]});\n`);
      }
      // The handle's `_first`/`_t` slots write onto the object
      // literal from inside its own methods — the face casts `this`
      // (the literal's contextual type has only c/m/p/d; the slots
      // are the handle contract's, read as `any` everywhere else). A
      // first root that is a loop's anchor answers `_first` through a
      // getter instead: the loop's first row, else the anchor.
      const firstRows = flows.find((st) => st.anchorVar === nodes[0] && st.flow === 'for');
      if (firstRows === undefined) {
        cx.b.emit(p4);
        cx.face.tsCast(cx, () => cx.b.emit('this'));
        cx.b.emit(`._first = ${nodes[0]};\n`);
      }
      cx.b.emit(`${p3}},\n`);
      if (firstRows !== undefined) {
        const rows = rec.live.get(nodes[0]);
        cx.b.emit(`${p3}get _first() { return ${rows}?.blocks.length ? ${rows}.blocks[0]._first : ${nodes[0]}; },\n`);
      }
      // m(): insert before the anchor; dynamic refs write AFTER
      // insertion so no subscriber observes a detached node.
      cx.b.emit(`${p3}m(target`);
      cx.face.tsScaffoldType(cx);
      cx.b.emit(', anchor');
      cx.face.tsScaffoldType(cx);
      cx.b.emit(') {\n');
      // A root moves with its content: a mounted arm after its anchor,
      // a loop's rows before it.
      for (const child of nodes) {
        const live = rec.live.get(child);
        const flow = live === undefined ? null : flows.find((st) => st.anchorVar === child).flow;
        if (flow === 'for') cx.b.emit(`${p4}if (target && ${live}) for (const __row of ${live}.blocks) __row.m(target, anchor);\n`);
        cx.b.emit(`${p4}if (target) target.insertBefore(${child}, anchor);\n`);
        if (flow === 'if') cx.b.emit(`${p4}if (target && ${live}) ${live}.m(target, anchor);\n`);
      }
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
        cx.b.emit(`${p4}for (const ${kidC} of ${rec.kidsVar}) { try { ${kidC}.unmount?.({removeDOM: detaching}); } catch (${kidE}) { ${hostGlobal(cx, 'console')}.error('[Rip] factory child unmount error:', ${kidE}); } }\n`);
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
