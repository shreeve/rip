// The render DSL: the static walk and the two-phase record/replay that
// drives it (_create, _setup, factory records), tags, attributes, text,
// events and composition. The dynamic constructs it dispatches to —
// scopes, factories, conditionals, loops — live in render-dynamic.js.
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
import { isComponentName, componentPathText, componentPathRoot } from '../render.js';
import { SVG_ONLY_TAGS, BOOLEAN_ATTRS } from '../dom.js';
import { RENDER_FUNC_CHILD, RENDER_LOCAL_HIDDEN } from './names.js';
import { isCall, isList, isNode, isNone, isPlainCall, isStruct, wordOf } from '../sexpr.js';
import { isAssignHead, RENDER_BINDING_HEADS, PATTERN_LITERALS, isHtmlTag } from './helpers.js';
import { isComprehensionNode, isFunc, isIf, isSpread, isChildren, thisField, clsxTagExpr, templateClasses, isBlock, isObjectShape } from './tree.js';
import { referencesNames } from './walks.js';
import { emitKeyLeaf, emitKeyWord, emitLeaf, emitLeafAs, emitQuotedWord, emitWordAt, expr, isEffectDecl, isReactiveDecl, isReadonlyDecl, isStringLiteral, mark, needsGrouping, noteShorthandClasses, noteVocabulary, positionedError, rowIdOf, takeTsDirectives, withExpression } from './core.js';
import { asReference, bindsName, loopBindingsOf, memberIsReactive, rejectBoundTagRoot, renderAmbiguity, resolveBareRead } from './reactive.js';
import { inScope, loopTempName, runtimeName } from './scope.js';
import { SVG_NS } from './components.js';
import { blockNodes, checkCrossScopeLocals, checkUserSpelledBind, closeRenderScope, collectLeafNames, emitFactory, eventParamName, mintName, noteRowClosure, renderBind, renderBinding, renderCond, renderLoop, renderRef, renderSwitch, renderTransition, threadProjectionHost } from './render-dynamic.js';
import { isChainNodeOf } from './chains.js';

// An attribute key's bare spelling: a hyphenated key is one string leaf
// whose word keeps its quotes.
// A bare `null` or `undefined` child renders nothing: an empty branch,
// or no node at all.
const isNothing = (word) => word === 'null' || word === 'undefined';
export const unquoteKey = (key) => key.startsWith('"') && key.endsWith('"') ? key.slice(1, -1) : key;
// The prop a minted `__bind_x__` key (the `<=>` rewrite) binds, or null.
export const bindTarget = (key) => key.startsWith('__bind_') && key.endsWith('__') ? key.slice(7, -2) : null;
// The ways a child component can receive `children`, as a duplicate names them.
const CHILDREN_SPELLINGS = {
  prop: 'an explicit `children:` prop', body: 'element body content', slot: 'a nested `slot`',
};
// `class` and `className` are one attribute: a set holding either holds both.
const pairClassKeys = (keys) => {
  if (keys.has('class') || keys.has('className')) { keys.add('class'); keys.add('className'); }
};

export function renderBody(cx, renderNode, ind, frame) {
  const pad = '  '.repeat(ind + 1);
  const ipad = pad + '  ';
  const prev = cx.rstate;
  const classRecord = {
    kind: 'class', name: null, parent: null, self: null,
    creates: [], setups: [], vars: null,
    locals: new Set(), localDecls: new Map(), bindings: new Set(),
    refs: [], loopStack: [], stmts: [],
    forceNonStatic: false, root: null, originNode: renderNode,
    renameHazardNames: new Set(),
  };
  cx.rstate = {
    elCount: 0, textCount: 0, blockCount: 0, svgDepth: 0,
    fragChildren: new Map(), tags: new Map(), svgEls: new Set(),
    pendingClassArgs: null, pendingClassEl: null, pendingClassKeys: null,
    pad: ipad, frame, node: renderNode,
    records: [], sink: classRecord, classRecord,
    transitionSlot: null, suppressedPairs: new Set(),
    slotSeen: false, scopeDepth: cx.scopes.length,
  };
  // ── Phase 1: the walk (collection only — no emission) ──
  const body = renderNode[2];
  const stmts = isBlock(body) ? body.slice(2) : [body];
  classRecord.stmts = stmts;
  cx.rframes.push({ reactive: new Set(), bound: classRecord.bindings });
  let rootVar;
  try {
    rootVar = walkRenderRoot(cx, stmts, classRecord);
  } finally {
    cx.rframes.pop();
  }
  closeRenderScope(cx, classRecord);
  // ── Phase 2: replay through the builder ──
  cx.b.emit(pad);
  cx.face.tsPrivate(cx);
  cx.b.emit('_create() {\n');
  mark(cx, renderNode, '$self', () => mark(cx, renderNode, 'body', () => {
    withRecordContext(cx, classRecord, () => {
      if (classRecord.locals.size > 0) {
        cx.b.emit(`${ipad}let ${[...classRecord.locals].join(', ')};\n`);
      }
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
  for (const rec of cx.rstate.records) emitFactory(cx, rec, ind, renderNode);
  cx.rstate = prev;
}

// The render-root walk: the renderable counting — binding
// statements (render locals) emit as JS lines and contribute no DOM
// child, so a lone element beside bindings still returns itself and
// an all-bindings body returns a comment placeholder.
function walkRenderRoot(cx, stmts, record) {
  if (stmts.length === 0 || (stmts.length === 1 && wordOf(stmts[0]) === 'null')) {
    // `render null` — a component with no DOM of its own.
    return 'null';
  }
  const rootVar = walkChildStmts(cx, stmts);
  // A multi-root fragment empties on insertion — capture the real
  // top-level nodes now so unmount can detach them (the runtime's
  // _nodes contract).
  if (record.kind === 'class' && cx.rstate.fragChildren.has(rootVar)) {
    renderLine(cx, null, () => cx.b.emit(`this._nodes = [...${rootVar}.childNodes]`));
  }
  return rootVar;
}

// A statement list at a root position (the render body, a factory
// body): 0 renderables → comment placeholder; 1 → itself; n → a
// DocumentFragment. The transition slot (a branch's first-element
// claim) closes after the FIRST renderable — only the block's
// _first can carry a working directive.
export function walkChildStmts(cx, stmts) {
  const R = cx.rstate;
  const closeSlot = () => {
    if (R.transitionSlot !== null && R.transitionSlot.record === R.sink) R.transitionSlot = null;
  };
  const renderables = stmts.reduce((n, s) => n + (isRenderBinding(s) || isNothing(wordOf(s)) ? 0 : 1), 0);
  if (renderables === 0) {
    for (const stmt of stmts) renderNode(cx, stmt);
    return renderPlaceholder(cx);
  }
  if (renderables === 1) {
    let only = null;
    for (const stmt of stmts) {
      const v = renderNode(cx, stmt);
      if (v != null) {
        only = v;
        closeSlot();
      }
    }
    return only;
  }
  const frag = newRenderVar(cx, 'frag');
  renderLine(cx, null, () => cx.b.emit(`${frag} = document.createDocumentFragment()`));
  const children = [];
  for (const stmt of stmts) {
    const childVar = renderNode(cx, stmt);
    if (childVar == null) continue;
    closeSlot();
    renderLine(cx, null, () => cx.b.emit(`${frag}.appendChild(${childVar})`));
    children.push(childVar);
  }
  cx.rstate.fragChildren.set(frag, children);
  return frag;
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
  // A factory record's `bindings` is exactly its loop item/index names
  // (own plus threaded outer; the class record's is empty), so the same
  // set feeds both roles: `bound` shadows outer names, `loopVars` marks
  // the emissions the token correction records (see tsNoteNameSpan).
  // `block` makes them declarations to inScope: the record's bindings
  // are `let`s and parameters of the function this replay emits into,
  // so a handler that assigns one writes it and declares no local.
  cx.rframes.push({ reactive: new Set(), bound: rec.bindings, block: true, loopVars: rec.bindings, loopBindings: loopBindingsOf(rec) });
  try {
    fn();
  } finally {
    cx.rframes.pop();
    cx.renderSelf = prevSelf;
    cx.renderRecord = prevRecord;
  }
}

export function replayCreates(cx, rec, pad) {
  // The pad, readable by a create fn that emits MULTI-LINE (the
  // child-component ctor with per-prop directive lines) — saved and
  // restored so a nested replay cannot leave a stale pad behind.
  const prevPad = cx.replayPad;
  try {
    for (const { node, fn, semi, indent = '' } of rec.creates) {
      const linePad = pad + indent;
      cx.replayPad = linePad;
      cx.face.tsRenderDirectives(cx, node, linePad);
      cx.b.emit(linePad);
      if (node != null) mark(cx, node, '$self', fn);
      else fn();
      cx.b.emit(semi ? ';\n' : '\n');
    }
  } finally {
    cx.replayPad = prevPad;
  }
}

export function replaySetups(cx, rec, pad) {
  for (const s of rec.setups) {
    if (s.kind === 'effect') {
      cx.face.tsRenderDirectives(cx, s.node, pad);
      cx.b.emit(pad);
      const emitIt = () => {
        cx.b.emit(`${runtimeName(cx, '__effect')}(() => { `);
        const prev = cx._narrowedReads;
        cx._narrowedReads = cx.face.tsNarrowedReadNames(cx);
        try {
          cx.face.tsNarrowGuard(cx);
          s.fn();
        } finally {
          cx._narrowedReads = prev;
        }
        cx.b.emit(' })');
      };
      if (s.node != null) mark(cx, s.node, '$self', emitIt);
      else emitIt();
      cx.b.emit(';\n');
    } else {
      if (s.node != null) cx.face.tsRenderDirectives(cx, s.node, pad);
      s.fn(pad);
    }
  }
}

// One generated line inside _create/_setup (or a factory's c()):
// pad, an optional $self manifestation for the owning render node
// (one-to-many — a node's create line, append line, and effect line
// each carry a row), the statement semicolon outside the mark.
// Collected into the active record; emitted at replay.
export function renderLine(cx, node, fn, semi = true) {
  cx.rstate.sink.creates.push({ node, fn, semi });
}

// A node slot of the active record: a field of the instance in class
// scope, a `let` of the factory otherwise. Elements and text nodes
// number apart.
export function newRenderVar(cx, hint = 'el') {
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

// A text node written once: `t = document.createTextNode(<value>)`.
function renderStaticText(cx, node, emitValue) {
  const t = newRenderText(cx);
  renderLine(cx, node, () => {
    cx.b.emit(`${t} = document.createTextNode(`);
    emitValue();
    cx.b.emit(')');
  });
  return t;
}

// A text node bound live: created empty, its data written by an effect
// (checkExpr as renderEffect takes it).
function renderLiveText(cx, node, emitValue, checkExpr) {
  const t = newRenderText(cx);
  renderLine(cx, node, () => cx.b.emit(`${t} = document.createTextNode('')`));
  renderEffect(cx, node, () => {
    cx.b.emit(`${t}.data = `);
    emitValue();
    cx.b.emit(';');
  }, checkExpr);
  return t;
}

function emitString(cx, emitValue) {
  cx.b.emit('String(');
  emitValue();
  cx.b.emit(')');
}

// The comment a root position with nothing to render stands as.
export function renderPlaceholder(cx) {
  const c = newRenderVar(cx, 'empty');
  renderLine(cx, null, () => cx.b.emit(`${c} = document.createComment('')`));
  return c;
}

export function newBlockName(cx) {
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
export function renderEffect(cx, node, fn, checkExpr) {
  if (checkExpr !== undefined) checkSetupLocalRefs(cx, checkExpr, node);
  cx.rstate.sink.setups.push({ kind: 'effect', node, fn });
}

// A class-scope emission that lands in _setup (an effect body, a
// conditional's condition, a loop's collection, a keyFn) cannot
// read a render local — locals are `let`s inside _create's function
// scope.
export function checkSetupLocalRefs(cx, expr, node) {
  const rec = cx.rstate.sink;
  if (rec.kind !== 'class' || rec.locals.size === 0) return;
  if (referencesNames(expr, rec.locals, cx.stores)) {
    throw positionedError(cx, node ?? expr,
      'emitter: a render local cannot appear in a LIVE binding or a dynamic block head at the render top level — ' +
      'locals live in _create() and reactive machinery lives in _setup() (a compiled read here would be a ' +
      'mount-time ReferenceError); bind the value to a member instead', isStruct(expr) ? expr : cx.rstate.node);
  }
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

// How does a bare name read inside the CURRENT render scope —
// 'local' (a render local of this scope), 'loop'/'loop-reactive' (a
// loop item/index variable, live when its collection is reactive)?
// Returns null for everything else. A name that is NOT in this
// scope but IS a render local of an ENCLOSING render scope REJECTS
// when `node` is given: locals never cross a factory boundary (each
// factory is its own JS function, so the read would ship a
// ReferenceError).
export function renderVarKind(cx, name, node) {
  const R = cx.rstate;
  if (!R) return null;
  if (R.sink.locals.has(name)) return 'local';
  for (let i = R.sink.loopStack.length - 1; i >= 0; i--) {
    const v = R.sink.loopStack[i];
    if (v.itemVar === name || v.indexVar === name) {
      return v.reactiveSource ? 'loop-reactive' : 'loop';
    }
  }
  if (node !== undefined) {
    for (let r = R.sink.parent; r; r = r.parent) {
      if (r.locals.has(name)) throw positionedError(cx, node, RENDER_LOCAL_HIDDEN(name), cx.rstate.node);
    }
  }
  return null;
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
export function renderReactive(cx, sexpr) {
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
  return r === 'member' || (r === null && (inScope(cx, name) || cx.moduleBound.has(name)));
}

// Is the chain `n`, optional links included, rooted at a loop variable
// over a reactive collection?
function chainRootsAtLiveLoopVar(cx, n) {
  while (isNode(n) && (n[0] === '.' || n[0] === '[]' || n[0] === '?.' || n[0] === 'optindex') && n.length === 4) n = n[2];
  const name = wordOf(n);
  return name !== undefined && renderVarKind(cx, name) === 'loop-reactive';
}

// A render local: `name = expr` declares, compound forms mutate.
export function isRenderBinding(stmt) {
  if (!isNode(stmt) || !RENDER_BINDING_HEADS.has(stmt[0]) || stmt.length !== 4 || stmt[1].void === true) return false;
  const name = wordOf(stmt[2]);
  return name !== undefined && isIdentifierName(name);
}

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

// The main render-tree dispatch. Returns the created node's var
// name, or null for a statement with no DOM child (a render local).
// `probe` asks the same dispatch without emitting: true when the node
// would render as markup, false when as text; a rejection still throws.
function renderNode(cx, sexpr, probe = false) {
  // Render-scope locals: `x = expr` declares, compound forms mutate.
  if (isRenderBinding(sexpr)) return probe || renderBinding(cx, sexpr);
  if (isSpread(sexpr)) throw renderSpreadError(cx, sexpr);
  // Any OTHER assignment shape at a child position has no render
  // reading: a member write belongs in a handler.
  if (isNode(sexpr) && isAssignHead(sexpr[0]) && sexpr.length === 4) {
    throw positionedError(cx, sexpr,
      'emitter: an assignment at a render child position must declare a render local (`name = expr` / compound forms ' +
      'on a plain name) — member and chain writes have no render reading here; put the write in a handler or method');
  }
  const word = wordOf(sexpr);
  if (word !== undefined) {
    if (isNothing(word)) return probe ? false : null;
    // Quoted → static text, and so is a literal: it names no element.
    const base = word.split('#')[0];
    if (/^["'`]/.test(word) || PATTERN_LITERALS.has(word) || !(isIdentifierName(base) || isHtmlTag(base))) {
      return !probe && renderStaticText(cx, null, () => cx.b.emit(word));
    }
    // Render locals and loop variables shadow tags and members —
    // an own-line read renders as text (the String() wrap); loop
    // vars over a reactive collection bind LIVE.
    const kind = renderVarKind(cx, word, sexpr);
    if (kind !== null) {
      if (probe) return false;
      return kind === 'loop-reactive'
        ? renderLiveText(cx, null, () => cx.b.emit(word))
        : renderStaticText(cx, null, () => emitString(cx, () => cx.b.emit(word)));
    }
    const r = resolveBareRead(cx, word);
    if (probe) return r !== 'reactive' && r !== 'member-reactive' && r !== 'member';
    // A reactive read → live text binding.
    if (r === 'reactive' || r === 'member-reactive') return renderLiveText(cx, null, () => expr(cx, sexpr));
    if (word === 'slot') {
      return renderSlot(cx, sexpr, []);
    }
    if (isComponentName(word)) {
      return renderChildComponent(cx, sexpr, word, []);
    }
    // A non-reactive member → one-time text.
    if (r === 'member') return renderStaticText(cx, null, () => emitString(cx, () => expr(cx, sexpr)));
    // Anything else is a TAG (custom elements included);
    // `tag#id` splits.
    const [tagStr, idStr] = word.split('#');
    return renderTag(cx, sexpr, tagStr || 'div', [], [], idStr);
  }
  if (!isNode(sexpr)) {
    throw positionedError(cx, sexpr, 'emitter: unsupported render child');
  }

  const headStr = sexpr[0];
  // A plain call is a tag, a component, a slot or the `= expr` text
  // form by its callee.
  const callee = isPlainCall(sexpr) ? sexpr[2] : null;
  const calleeStr = callee !== null ? wordOf(callee) ?? null : null;
  const args = callee !== null ? sexpr.slice(3) : null;

  // Dynamic constructs: conditionals and for-in loops compile to block
  // factories; the loop shapes with no reconcile reading reject loudly,
  // named.
  // A parenthesized branch is a value (`p (if ok then a else 0)`), so
  // one whose branch the dispatch reads as markup has no reading.
  const branch = (headStr === 'if' || headStr === 'switch') && sexpr.parenthesized ? markupBranch(cx, sexpr) : null;
  if (branch !== null) {
    throw positionedError(cx, branch, 'emitter: a parenthesized branch is a value, and this branch reads as render ' +
      'markup — drop the parentheses and write the branch as a block to render it', sexpr);
  }
  if (isIf(sexpr) && !sexpr.parenthesized) {
    return probe || renderCond(cx, sexpr);
  }
  if (headStr === 'switch' && sexpr.length === 5 && !sexpr.parenthesized) {
    return probe || renderSwitch(cx, sexpr);
  }
  const over = headStr === 'loop' && sexpr.length === 7 ? sexpr[1].over : null;
  if (over === 'in') {
    return probe || renderLoop(cx, sexpr);
  }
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
  if (calleeStr === 'slot') {
    return probe || renderSlot(cx, sexpr, args);
  }
  if (calleeStr !== null && isComponentName(calleeStr)) {
    return probe || renderChildComponent(cx, sexpr, calleeStr, args);
  }

  // Bare `@prop` as a child: never implicit text.
  const field = thisField(sexpr);
  if (field !== null) {
    throw positionedError(cx, sexpr,
      `emitter: bare \`@${field}\` is not rendered as text — use \`= @${field}\` to render it`);
  }

  const memberTag = componentPathText(sexpr);
  if (memberTag !== null) return probe || renderChildComponent(cx, sexpr, { text: memberTag, node: sexpr }, []);
  const memberHead = callee !== null ? componentPathText(callee) : null;
  if (memberHead !== null) return probe || renderChildComponent(cx, sexpr, { text: memberHead, node: callee }, args);

  // Tag with classes: `div.card` / `.card` chains. A render local,
  // loop variable, member or binding shadows the tag reading
  // (`summary.total` after `summary := {…}` reads the member).
  if (headStr === '.') {
    const { tag, classes, id } = templateClasses(sexpr);
    if (tag !== null && isHtmlTag(tag) && renderVarKind(cx, tag) === null) {
      rejectBoundTagRoot(cx, sexpr, tag);
      return probe || renderTag(cx, sexpr, tag, classes, [], id);
    }
    // General member chain → text (static or live).
    return !probe && renderTextExpr(cx, sexpr);
  }

  if (headStr === 'text') return !probe && renderTextExpr(cx, sexpr[2], sexpr, true);

  // Call shapes: tag heads with args/children. A render local wins
  // over the tag reading (`code "hi"` after `code = fn` is a call —
  // rendered as text below; locals are plain identifiers, so a
  // `#id`-carrying head can never be one).
  if (calleeStr !== null && isHtmlTag(calleeStr.split('#')[0]) &&
      renderVarKind(cx, calleeStr) === null) {
    const [tagName, id] = calleeStr.split('#');
    return probe || renderTag(cx, sexpr, tagName || 'div', [], args, id);
  }
  if (isStruct(callee)) {
    // `tag.__clsx(...)` call with children: dynamic classes.
    const tagExpr = clsxTagExpr(callee);
    if (tagExpr !== null) {
      const tagWord = wordOf(tagExpr);
      const classExprs = callee.slice(3);
      if (tagWord === undefined) {
        const { tag, classes, id } = templateClasses(tagExpr);
        if (tag !== null && isHtmlTag(tag)) {
          return probe || renderDynamicTag(cx, sexpr, tag, classExprs, args, classes, id);
        }
      } else if (isHtmlTag(tagWord.split('#')[0])) {
        const [tagName, id] = tagWord.split('#');
        return probe || renderDynamicTag(cx, sexpr, tagName || 'div', classExprs, args, [], id);
      }
    }
    const { tag, classes, id } = templateClasses(callee);
    if (tag !== null && isHtmlTag(tag) && renderVarKind(cx, tag) === null) {
      if (classes.length > 0) rejectBoundTagRoot(cx, sexpr, tag);
      if (classes.length > 0 && classes[classes.length - 1] === '__clsx') {
        return probe || renderDynamicTag(cx, sexpr, tag, args, [], classes.slice(0, -1), id);
      }
      return probe || renderTag(cx, sexpr, tag, classes, args, id);
    }
  }
  if (isFunc(sexpr)) throw positionedError(cx, sexpr, RENDER_FUNC_CHILD, cx.rstate.node);
  // General expression → text (static or live).
  return !probe && renderTextExpr(cx, sexpr);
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

// Text from an expression: a live binding when anything reactive is
// read, a one-time String() otherwise. `stringify` (the `= expr`
// path) matches the String() wrap in the effect.
function renderTextExpr(cx, value, owner = null, stringify = false) {
  const node = owner ?? (isStruct(value) ? value : null);
  checkCrossScopeLocals(cx, value, node ?? cx.rstate.node);
  // The `= expr` path marks the text node's value role around the
  // expression — its span IS the expression, so a bare member/reactive
  // read re-marks an EXACT row inside the effect.
  const exprMark = (fn) => {
    if (stringify && owner !== null) mark(cx, owner, 'value', fn);
    else fn();
  };
  if (renderReactive(cx, value)) {
    return renderLiveText(cx, node, () => {
      if (stringify) emitString(cx, () => exprMark(() => renderExpr(cx, value)));
      else renderExpr(cx, value);
    }, value);
  }
  return renderStaticText(cx, node, () => emitString(cx, () => exprMark(() => withExpression(cx, () => expr(cx, value)))));
}

// Under `extends <tag>`, the FIRST class-scope element of the
// extended tag is the rest-forwarding target (class scope only, first
// match wins; factories never bind it).
// A key the element's own line sets is the line's: rest never
// writes it, at mount or on a later update, as under a component
// host. Listeners are not keys here — the line's and the caller's
// both run. `class` and `style` merge instead (mergesRestKey).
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

function bindInheritedTarget(cx, node, tag, el, own) {
  const R = cx.rstate;
  if (!isInheritedTarget(cx, tag)) return;
  R.frame.inheritedBound = true;
  R.frame.inheritedEl = el;
  renderLine(cx, node, () => cx.b.emit(`this._inheritedEl = ${el}`));
  if (own.length > 0) {
    renderLine(cx, node, () => cx.b.emit(`this._inheritedOwn = new Set([${own.map((k) => JSON.stringify(k)).join(', ')}])`));
  }
  renderLine(cx, node, () => cx.b.emit('this._applyRestToInheritedEl()'));
}

// The attribute keys an element's line sets: its pairs, on the line
// or in its body, plus what the selector spells. `class` and
// `className` are one attribute.
function elementOwnKeys(hasClass, args, id) {
  const keys = new Set();
  if (id) keys.add('id');
  if (hasClass) keys.add('class');
  // Every pair with a word key; a spread has none.
  const take = (obj) => {
    for (const pair of obj.slice(2)) {
      const key = pair.length === 4 ? wordOf(pair[2]) : undefined;
      if (key !== undefined) keys.add(unquoteKey(key));
    }
  };
  for (const arg of args) {
    if (isObjectShape(arg)) take(arg);
    else if (isChildren(arg) && isBlock(arg[2])) for (const child of arg[2].slice(2)) if (isObjectShape(child)) take(child);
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

// The element prologue both element walks share: mint the var, record
// the tag, claim the branch-root transition slot, and create the
// (NS-forked) element with its tag-word intrinsics row. Returns
// { el, isSvg }.
function renderElementPrologue(cx, node, tag) {
  // `total-count` with every part bound reads as subtraction as well
  // as a custom element; the lexer cannot see bindings, so the
  // ambiguity rejects here rather than silently picking the tag.
  if (isCustomElementName(tag) && tag.split('-').every((n) => renderVarKind(cx, n) !== null || bindsName(cx, n))) {
    throw renderAmbiguity(cx, node,
      `emitter: '${tag}' reads as a custom element, but every part of it names a binding here, so it could be a subtraction — ` +
      `write the arithmetic spaced or as \`= ${tag.split('-').join(' - ')}\`, or rename a binding to use the element`);
  }
  const R = cx.rstate;
  const el = newRenderVar(cx);
  R.tags.set(el, tag);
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
    if (isSvg) cx.b.emit(`document.createElementNS('${SVG_NS}', `);
    else cx.b.emit(`document.createElement(`);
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

// A static element: prologue and basics, children and attributes, then
// its selector classes — one plain write, or one `__clsx` effect when
// `class:` pairs or the rest view merge in.
function renderTag(cx, node, tag, classes, args, id) {
  noteShorthandClasses(cx, classes, node);
  const R = cx.rstate;
  const { el, isSvg } = renderElementPrologue(cx, node, tag);
  renderElementBasics(cx, node, tag, el, id, elementOwnKeys(classes.length > 0, args, id));
  const outer = classes.length > 0 ? openClassMerge(cx, el, [`'${classes.join(' ')}'`]) : null;
  if (isSvg) R.svgDepth++;
  renderChildrenOf(cx, el, args, node);
  if (isSvg) R.svgDepth--;
  if (outer !== null) {
    if (mergesRestKey(cx, el, 'class')) R.pendingClassArgs.push(() => emitRestRead(cx, 'class'));
    if (R.pendingClassArgs.length === 1) {
      renderLine(cx, node, () => cx.b.emit(isSvg
        ? `${el}.setAttribute('class', '${classes.join(' ')}')`
        : `${el}.className = '${classes.join(' ')}'`));
    } else {
      // Through the tag's own receiver, so the merged write lands on a
      // typed `className` — the position the key's ruled hover reads,
      // and the same answer the unmerged spelling already gives.
      emitClassEffect(cx, node, cx.face.tsElReceiver(cx, el).emit, isSvg, R.pendingClassArgs, R.pendingClassKeys ?? []);
    }
    closeClassMerge(cx, outer);
  }
  return el;
}

// A `.( … )` dynamic-class element: className binds through ONE
// __clsx effect merging selector classes, the call's expressions,
// and any `class:` attribute values.
function renderDynamicTag(cx, node, tag, classExprs, children, staticClasses, id) {
  noteShorthandClasses(cx, staticClasses, node);
  const R = cx.rstate;
  const { el, isSvg } = renderElementPrologue(cx, node, tag);
  renderElementBasics(cx, node, tag, el, id, elementOwnKeys(true, children, id));
  for (const expr of classExprs) checkCrossScopeLocals(cx, expr, node);
  const outer = openClassMerge(cx, el, [
    ...staticClasses.map((c) => `'${c}'`),
    ...classExprs.map((e) => () => renderExpr(cx, e)),
  ]);
  if (isSvg) R.svgDepth++;
  renderChildrenOf(cx, el, children, node);
  if (isSvg) R.svgDepth--;
  if (mergesRestKey(cx, el, 'class')) R.pendingClassArgs.push(() => emitRestRead(cx, 'class'));
  const parts = R.pendingClassArgs;
  // This element's merging pairs recorded their key spans here —
  // claim them against this write (the static walk's merge does the
  // same), or a pair under a dynamic-class element leaks its keys
  // into the next enclosing merge.
  const keys = R.pendingClassKeys ?? [];
  if (parts.length > 0) emitClassEffect(cx, node, () => cx.b.emit(el), isSvg, parts, keys);
  closeClassMerge(cx, outer);
  return el;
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
    for (const k of keys) cx.face.tsNoteIntrinsic(cx, k, isSvg ? 'attr' : 'classkey', gen, isSvg ? 'class' : null);
    parts.forEach((p, i) => {
      if (i > 0) cx.b.emit(', ');
      if (typeof p === 'string') cx.b.emit(p);
      else p();
    });
    cx.b.emit(isSvg ? '));' : ');');
  });
}

// A block of template children (a conditional branch, a loop body).
// Non-blocks render as one child; a postfix conditional's plain
// [statement] wrapper unwraps.
export function renderChildBlock(cx, body) {
  if (!isBlock(body)) return renderNode(cx, body) ?? renderPlaceholder(cx);
  const stmts = body.slice(2);
  return stmts.length === 0 ? renderPlaceholder(cx) : walkChildStmts(cx, stmts);
}

function renderAppend(cx, el, v) {
  renderLine(cx, null, () => {
    const guard = v === cx.rstate.frame?.asChildSlot ? `if (!${cx.renderSelf ?? 'this'}._asChild) ` : '';
    cx.b.emit(`${guard}${el}.appendChild(${v})`);
  });
}

// The shared child/attribute walk for element argument lists.
function renderChildrenOf(cx, el, args, owner) {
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
        } else if (!renderOwnLineWord(cx, el, child, block, j, owner)) {
          const v = renderNode(cx, child);
          if (v == null) continue;
          renderAppend(cx, el, v);
        }
      }
      continue;
    }
    if (isObjectShape(arg)) {
      renderAttributes(cx, el, arg);
      continue;
    }
    const word = wordOf(arg);
    if (isNothing(word)) continue;
    if (word !== undefined) {
      const base = word.split(/[#.]/)[0];
      // Render locals and loop variables shadow the tag reading and
      // the flag shorthand — an in-scope value renders as text (loop
      // vars over a reactive collection bind live).
      const scopeKind = base === word ? renderVarKind(cx, word, arg) : null;
      if (scopeKind !== null) {
        // The name is a source READ — a render loop variable at its use,
        // which RULINGS.md wants answering a plain inferred type.
        const emitName = () => emitLeaf(cx, arg, word);
        const t = scopeKind === 'loop-reactive' ? renderLiveText(cx, null, emitName) : renderStaticText(cx, null, emitName);
        renderLine(cx, null, () => cx.b.emit(`${el}.appendChild(${t})`));
        continue;
      }
      if (isHtmlTag(base || 'div')) {
        const v = renderNode(cx, arg);
        renderAppend(cx, el, v);
        continue;
      }
      if (isComponentName(base) && base === word) {
        const v = renderChildComponent(cx, arg, word, []);
        renderAppend(cx, el, v);
        continue;
      }
      if (isIdentifierName(word) && resolveBareRead(cx, word) === null && !inScope(cx, word)) {
        renderBareAttribute(cx, el, word, args, k, owner);
        continue;
      }
      const quoted = /^["'`]/.test(word);
      const r = quoted ? null : resolveBareRead(cx, word);
      let t;
      if (quoted) t = renderStaticText(cx, null, () => cx.b.emit(word));
      else if (r === 'reactive' || r === 'member-reactive') t = renderLiveText(cx, null, () => expr(cx, arg));
      else if (r === 'member') t = renderStaticText(cx, null, () => emitString(cx, () => expr(cx, arg)));
      else t = renderStaticText(cx, null, () => expr(cx, arg));
      renderLine(cx, null, () => cx.b.emit(`${el}.appendChild(${t})`));
      continue;
    }
    if (arg != null) {
      const v = renderNode(cx, arg);
      renderAppend(cx, el, v);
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
  const tag = renderTagOf(cx, el);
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

// The own-line child that is a bare attribute word (renderBareAttribute)
// — true when it rendered as one. The precedence is the inline road's:
// an in-scope value keeps its text reading, a tag word (`slot` among
// them) and a component name keep their element readings, and only a
// plain identifier resolving to nothing reaches the attribute arm.
// Everything else (quoted text, a call, a chain) is renderNode's.
function renderOwnLineWord(cx, el, child, siblings, k, owner) {
  const word = wordOf(child);
  if (word === undefined || !isIdentifierName(word) || isNothing(word)) return false;
  if (isHtmlTag(word) || isComponentName(word)) return false;
  if (renderVarKind(cx, word, child) !== null) return false;
  if (resolveBareRead(cx, word) !== null || inScope(cx, word)) return false;
  renderBareAttribute(cx, el, word, siblings, k, owner);
  return true;
}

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
function childrenReadText(cx) {
  const s = cx.renderSelf ?? 'this';
  return `${s}.children${memberIsReactive(cx, 'children') ? '.value' : ''}`;
}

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
    const c = childrenReadText(cx);
    cx.b.emit(`${v} = `);
    emitChildrenRead(cx, slotSpan);
    cx.b.emit(` instanceof Node ? ${c} : (${c} != null ? document.createTextNode(String(${c})) : document.createComment(''))`);
  });
  return v;
}

// A child-component position (`Counter`, `Counter label: x`, `Card`
// + children). Props evaluate in the PARENT scope; a bare reactive
// member or module reactive name passes its CONTAINER (child writes
// reach the parent's state; `<=>` is sugar over the same channel — the
// module-name cell binds LIVE, never a stale snapshot); any other
// expression snapshots, and a reactive one drives an `_updateProp`
// effect (so updates into non-reactive child props are loud at the
// runtime root, and the stale loop-var cell patches live). Children
// build in the CURRENT scope and pass as ONE `children` prop
// (duplicate `children:` keys would silently drop all but the last).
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
    if (renderVarKind(cx, root) === null && resolveBareRead(cx, root) === null &&
        !inScope(cx, root) && !cx.moduleBound.has(root)) {
      throw positionedError(cx, markNode ?? node,
        `emitter: component '${name}' is not defined in this module — a child component's path starts at a module ` +
        `binding, an import, or a component member, and '${root}' is none of these`, cx.rstate.node);
    }
    const pathId = rowIdOf(cx, ref.node) ?? null;
    ctorRef = () => {
      noteUse(pathId !== null ? cx.stores.selfSpan(pathId) : null);
      renderExpr(cx, ref.node);
    };
  } else if (renderVarKind(cx, name) !== null) {
    ctorRef = () => noteUse(emitName());
  } else {
    const r = resolveBareRead(cx, name);
    if (r === 'member' || r === 'member-reactive') {
      ctorRef = () => {
        cx.b.emit(`${cx.renderSelf ?? 'this'}.`);
        noteUse(emitName());
        if (r === 'member-reactive') cx.b.emit('.value');
      };
    } else if (r === 'reactive') {
      ctorRef = () => { noteUse(emitName()); cx.b.emit('.value'); };
    } else if (inScope(cx, name) || cx.moduleBound.has(name)) {
      ctorRef = () => noteUse(emitName());
    } else {
      throw positionedError(cx, markNode ?? node,
        `emitter: component '${name}' is not defined in this module — a child component must be a module binding, ` +
        'an import, or a component member (an undefined name would degrade to a comment placeholder at mount)', cx.rstate.node);
    }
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
  const updaters = [];   // { pair, key, value } — reactive snapshots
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
    const cleanKey = unquoteKey(key);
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
      throw positionedError(cx, pair,
        "emitter: `key:` identifies loop rows — it is read only on the FIRST element of a `for` body inside render; " +
        'anywhere else it would leak into the DOM as an attribute', cx.rstate.node);
    }
    // `__bind_x__` (the `<=>` channel): the RHS must be able to
    // carry a CONTAINER — the bare reactive member / module
    // reactive name shares it; loop variables, locals, and chains
    // pass through (row data may hold one); a statically-knowable
    // non-container rejects (a one-shot binding would be silently
    // dead).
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
      const container = childContainerRef(cx, value);
      if (container !== null) {
        props.push({ pair, key, fn: container });
        return;
      }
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
      checkCrossScopeLocals(cx, value, pair);
      props.push({ pair, key, fn: () => renderExpr(cx, value) });
      return;
    }
    const merge = isHost ? hostMergeKey(cx, cleanKey) : null;
    if (merge !== null) {
      checkCrossScopeLocals(cx, value, pair);
      props.push({ pair, key, fn: () => emitHostMerge(cx, merge, value) });
      updaters.push({ pair, key, value, merge });
      return;
    }
    addChildProp(cx, props, updaters, pair, key, cleanKey, value);
  };

  // A bare TEMPLATE-TAG word (or `slot`) under a child component that
  // ALSO names a module value: the element reading and the value
  // reading collide, and the value wins SILENTLY — `Card div` beside
  // `div = "TEXT"` renders the string, no element, no error. Nothing
  // downstream can see it: a value passed as children is well-typed.
  //
  // The word that resolves to NOTHING is not refused here. It becomes
  // boolean-prop shorthand, and if the component declares no such prop
  // the type layer says so exactly — TS2353, naming the prop and the
  // props type, at the word itself, across files as well as within
  // one. That is the same fact this refusal would report, from the
  // instrument that can also tell a DECLARED prop from an undeclared
  // one; refusing ahead of it costs every legitimate `Button link`
  // whose component declares `link`.
  // Render locals and loop variables keep the established
  // shadow-to-text rule; members keep their text reading.
  const rejectTagWord = (owner, word) => {
    throw positionedError(cx, owner,
      `emitter: bare '${word}' under a child component is ambiguous — it names an HTML element AND a ` +
      `value in scope, and the value would win silently; render the value with \`= ${word}\`, ` +
      'or give the element content or attributes',
      cx.rstate.node);
  };
  const addBareWord = (leaf, word) => {
    // A bare word resolving to NOTHING is boolean-prop shorthand
    // (`Button outline` ⇒ `outline: true`); in-scope values fall
    // through to the children build as text. The word's face row is
    // its own token.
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
  const rehomeObjectDirectives = (obj) => {
    if (!cx.tsDirectiveMap.has(obj)) return;
    // Re-homing is line-preserving or nothing: the directive sat
    // above the FIRST pair's line, so only that pair may take it. An
    // extracted loop `key:` first pair never emits a line of its own
    // — DECLINE (the comment stays ordinary) rather than govern a
    // sibling line the author never wrote it above.
    const firstPair = obj[2];
    if (firstPair === undefined || R.suppressedPairs.has(firstPair)) return;
    rehomeDirectives(cx, obj, firstPair);
  };

  // First pass: props classify in source order; DOM children
  // collect for the build below (the split — every non-prop arg
  // is child DOM).
  const domItems = [];
  let forwardSlot = false;
  // A word that names no element or component in scope.
  const isTextChild = (arg) => {
    const word = wordOf(arg);
    return word !== undefined && !((isHtmlTag(word.split(/[#.]/)[0]) || isComponentName(word.split(/[#.]/)[0])) &&
      renderVarKind(cx, word) === null && resolveBareRead(cx, word) === null);
  };
  const classifyChild = (arg) => {
    if (arg == null) return;
    if (isSpread(arg)) throw renderSpreadError(cx, arg, name);
    const word = wordOf(arg);
    if (isNothing(word)) return;
    const isBareWord = word !== undefined && isIdentifierName(word) &&
      renderVarKind(cx, word) === null && resolveBareRead(cx, word) === null;
    if (isBareWord && (isHtmlTag(word) || word === 'slot')
        && (inScope(cx, word) || cx.moduleBound.has(word))) {
      rejectTagWord(markNode ?? cx.rstate.node, word);
    }
    // A nested `slot` is the received children, forwarded — never
    // a boolean-shorthand prop named `slot`. Alone, it passes the
    // member itself (the children build below); beside body
    // content it materializes into the fragment like any slot line.
    // A `slot` that resolves to a value keeps the shadow-to-text
    // rule (isBareWord is false for it).
    if (isBareWord && word === 'slot') {
      forwardSlot = true;
      domItems.push(arg);
      return;
    }
    if (isBareWord && !inScope(cx, word) && !cx.moduleBound.has(word)) {
      addBareWord(arg, word);
      return;
    }
    domItems.push(arg);
  };
  for (const arg of args) {
    if (isObjectShape(arg)) {
      rehomeObjectDirectives(arg);
      for (const pair of arg.slice(2)) addPair(pair);
    } else if (isFunc(arg)) {
      throw positionedError(cx, arg, arg[2].length > 0
        ? `emitter: a parameterized function is not a render child — the children of '${name}' arrive as a bare block ` +
          '(a callback the component should run is passed as a named prop)'
        : RENDER_FUNC_CHILD, cx.rstate.node);
    } else if (isChildren(arg)) {
      // Objects are props, bare words follow the scope rule, everything
      // else is child DOM.
      for (const child of arg[2].slice(2)) {
        if (isObjectShape(child)) {
          rehomeObjectDirectives(child);
          for (const pair of child.slice(2)) addPair(pair);
        } else {
          classifyChild(child);
        }
      }
    } else {
      classifyChild(arg);
    }
  }

  // ── The children build: one child directly; several through a
  // fragment allocated FIRST with interleaved appends. A text child
  // keeps the shape — no String() wrap; a reactive one binds live. ──
  const buildChild = (arg) => {
    if (!isTextChild(arg)) return renderNode(cx, arg);
    checkCrossScopeLocals(cx, arg, markNode ?? cx.rstate.node);
    const emitValue = () => renderExpr(cx, arg);
    return renderReactive(cx, arg) ? renderLiveText(cx, markNode, emitValue, arg) : renderStaticText(cx, markNode, emitValue);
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
  } else if (renderables.length === 1) {
    declareKey('children', null, 'body');
    projection = () => {
      let childrenVar = null;
      for (const arg of domItems) {
        const v = buildChild(arg);
        if (v != null) childrenVar = v;
      }
      return childrenVar;
    };
  } else if (renderables.length > 1) {
    declareKey('children', null, 'body');
    projection = () => {
      const frag = newRenderVar(cx, 'frag');
      renderLine(cx, null, () => cx.b.emit(`${frag} = document.createDocumentFragment()`));
      for (const arg of domItems) {
        const v = buildChild(arg);
        if (v != null) renderLine(cx, null, () => cx.b.emit(`${frag}.appendChild(${v})`));
      }
      return frag;
    };
  } else {
    for (const arg of domItems) buildChild(arg);
  }

  // ── The instantiation protocol. Child creation and setup use the
  // runtime's mount transaction, so root and child paths share one
  // state machine and rollback owner. ──
  if (rec.kind !== 'class') rec.hasKids = true;

  const line = (fn) => renderLine(cx, markNode, fn, false);
  const self = () => cx.renderSelf ?? 'this';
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
  const host = () => held !== null && held.startsWith('this.') ? `${self()}.${held.slice(5)}` : held;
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
    const args = [rec.kind === 'class' ? 'null' : rec.kidsVar, held !== null ? host() : 'undefined', own ?? 'null'];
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
        const emitPair = () => {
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
          if (bound !== null) {
            recordAttr(() => {
              const gen = cx.b.offset;
              cx.b.emit('__bind_');
              const span = p.pair !== null ? emitLeafAs(cx, p.pair[2], bound) : (cx.b.emit(bound), null);
              cx.face.tsNoteIntrinsic(cx, span, 'bind', gen, bound);
              cx.b.emit('__');
              return span;
            });
          } else {
            recordAttr(() => (p.pair !== null ? emitLeaf(cx, p.pair[2], p.key) : emitWordAt(cx, p.key, null)));
          }
          cx.b.emit(': ');
          p.fn();
        };
        if (p.pair !== null && rowIdOf(cx, p.pair) !== null) mark(cx, p.pair, '$self', emitPair);
        else emitPair();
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
    cx.projectionHost = instVar;
    cx.projectionParam = { rec, name: paramName };
    const from = rec.setups.length;
    const firstLine = rec.creates.length;
    let childrenVar;
    try {
      childrenVar = projection();
    } finally {
      cx.projectionHost = outerHost;
      cx.projectionParam = outerParam;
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
      cx.face.tsHandlerCast(cx, () => withExpression(cx, () => asReference(cx, value, () => expr(cx, value))), evType);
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
      const emitLatch = () => {
        cx.b.emit(`${elVar} = ${runtimeName(cx, '__setupChild')}(${instVar}, ${elVar}, '${name}'`);
        // _first tracks the setup-returned node ONLY when the child
        // IS the block's first top-level node (c() latched the same
        // var). A child nested inside another element must never
        // hijack _first: the reconciler uses _first as an
        // insertBefore reference against the block's PARENT, and an
        // interior node is no child of it.
        if (rec.kind !== 'class' && blockNodes(cx, rec)[0] === elVar) cx.b.emit(', this');
        cx.b.emit(');');
      };
      if (markNode !== null) mark(cx, markNode, '$self', emitLatch);
      else emitLatch();
      cx.b.emit('\n');
    },
  });
  for (const { pair, key, value, merge = null } of updaters) {
    renderEffect(cx, pair, () => {
      cx.b.emit(`if (${instVar}) ${instVar}._updateProp('${unquoteKey(key)}', `);
      if (merge !== null) emitHostMerge(cx, merge, value);
      else renderExpr(cx, value);
      cx.b.emit(');');
    }, value);
  }

  return elVar;
}

// An ordinary child-component prop: the bare reactive member /
// module reactive name passes its CONTAINER; everything else snapshots,
// and a reactive snapshot drives an _updateProp effect.
//
// A prop whose value IS a function literal never takes that effect.
// Its reads run when the CHILD calls the closure, not while the prop
// is evaluated, so the value cannot change: the effect would register
// no dependency (renderReactive's scan reaches into the body, but the
// body does not run inside the effect) and re-push an identical
// closure forever. The boundary is the function's VALUE position, not
// its body: `list.map((x) -> other)` invokes its callback while the
// prop is evaluated, so that read IS a dependency and still counts.
function addChildProp(cx, props, updaters, pair, key, cleanKey, value) {
  const container = childContainerRef(cx, value);
  if (container !== null) {
    props.push({ pair, key, fn: container });
    return;
  }
  checkCrossScopeLocals(cx, value, pair);
  // An `href:` prop on a child component route-checks the same way an
  // intrinsic anchor's does. A component's tag is invisible
  // cross-module, so the PROP NAME is the key — `href` is a URL
  // wherever it appears (a forwarding component types it plain
  // `string`, which would otherwise let every literal escape). Only
  // the ctor-object emission wraps; the `_updateProp` re-emission
  // stays unwrapped — the construction site already reported the
  // literal, once.
  const routed = cleanKey === 'href' ? cx.face.tsRoutedProp(cx, pair, key, value) : null;
  props.push(routed ?? { pair, key, fn: () => renderExpr(cx, value) });
  if (!isFunc(value) && renderReactive(cx, value)) updaters.push({ pair, key, value });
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
          site(cx.face.tsHandlerCast(cx, () => withExpression(cx, () => asReference(cx, value, () => expr(cx, value))), evType));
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
    key = unquoteKey(key);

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
      throw positionedError(cx, pair,
        "emitter: `key:` identifies loop rows — it is read only on the FIRST element of a `for` body inside render; " +
        'anywhere else it would leak into the DOM as an attribute', objExpr);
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
      if (R.pendingClassArgs !== null && R.pendingClassEl === el) {
        checkSetupLocalRefs(cx, value, pair);
        cx.face.tsNoteMergedClassKey(cx, pair, key);
        // A `__clsx` argument is the pair's relation site — and the
        // value's own expression, so a whole-span complaint of the
        // value's own stands there too; the diagnostics road tells
        // them apart by the complaint's family.
        R.pendingClassArgs.push(() => site(renderExpr(cx, value)));
      } else if (renderReactive(cx, value) || mergesRestKey(cx, el, 'class')) {
        const isSvg = R.svgDepth > 0;
        const recv = cx.face.tsElReceiver(cx, el);
        const merges = mergesRestKey(cx, el, 'class');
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
        const isSvg = R.svgDepth > 0;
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

