// Accessor/call chains — iterative spine emission.
//
// member/index/optindex/optcall/call all recurse through their HEAD
// child (object/callee), and long chains (`a.b().c().d()…`) are
// depth-N trees of exactly these kinds — ordinary code makes them
// deep, so the descent is a LOOP (the nesting rule: the expr() nesting
// bound never rejects a flat chain). Every chain kind is 'primary'
// tier — head position never groups it — so the spine emits with no
// parens and the begin/tail phases reproduce the recursive bytes,
// mark order, and inTarget/deopt state transitions exactly.

import { isCall, isSuperCall, isDynamicImport, isDammit, isMaybeDammit, isPlainCall, isOptCall, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { guardOperand, isRubyNew, isUpdate, optionalGuard, rereadsPickSource, slicesRange } from './tree.js';
import { beginMark, chainHeadSlot, containsAwait, containsYield, emitLeaf, endMark, expr, grouped, head, headGroups, isIntegerLiteral, jsTier, mark, needsGrouping, operand, positionedError, positionedErrorInMark, pureSpine, replResolver, withExpression } from './core.js';
import { asReference, boundMethodRead, emitBoundMethod, memberIsReactive, notePlainRenderRead, renderSyncGuard, thisMemberKindOf } from './reactive.js';
import { refPlan } from './assign.js';
import { inScope, liveReserve, liveScope, liveTemp } from './scope.js';
import { dammit, maybeDammit, ownKeyText, regexIndex } from './operators.js';
import { negativeLiteralKey } from './literals.js';
import { superCall } from './classes.js';
import { rejectClassCall } from './render.js';

// A return GUARD: `x or return e`. The return must target the
// enclosing function, so no expression lowering exists — the guard
// is a statement rewrite, and every value-position use rejects.
export function returnGuard(x) {
  const right = guardOperand(x);
  return isNode(right) && right[0] === 'return';
}

// STATEMENT guards: `x or continue` / `x and break` / `x ?? debugger`.
// The right operand is the bare word (lexer STATEMENT token), not
// a node. Same statement rewrite as returnGuard.
export function stmtGuard(x) {
  const word = wordOf(guardOperand(x));
  return word === 'continue' || word === 'break' || word === 'debugger';
}

// True when `x` is a node that continues a spine through its head child
// (member, index, optional call, or a plain call on a node callee);
// see core.js chainHeadSlot for the exact kinds.
export function isChainNodeOf(x) {
  return isNode(x) && chainHeadSlot(x) !== null;
}

// Emits a whole chain `node` (any chainHeadSlot kind) as one spine
// walk. Begin phase opens marks outermost → innermost; tail phase
// emits each link's suffix innermost → outermost (`.name`, `[key]`,
// `?.(args)`, `(args)`). Only the outermost accessor keeps inTarget.
// Throws positioned for `super.x` outside a method and an optional
// call of `.new`.
export function chain(cx, node) {
  checkEmitRead(cx, node);
  cx.face.tsNoteProvidedRead(cx, node);
  rejectJoinedClassRead(cx, node);
  if (node[0] === '.' && node.length === 4 && wordOf(node[2]) === 'this') {
    const name = wordOf(node[3]);
    if (boundMethodRead(cx, name, thisMemberKindOf(cx, name))) {
      mark(cx, node, '$self', () => emitBoundMethod(cx, name, node[3]));
      return;
    }
  }
  const spine = [node];
  while (true) {
    const cur = spine[spine.length - 1];
    const child = cur[chainHeadSlot(cur)];
    if (!isChainNodeOf(child)) break;
    spine.push(child);
  }
  const frames = [];
  // Begin phase, outermost → innermost: open $self, run the checks
  // and state saves each kind performs before its head child, and
  // open the head-role mark (spine children never group — primary
  // tier). The innermost frame emits its head child through the
  // ordinary head() path instead (terminals group normally there).
  for (let j = 0; j < spine.length; j++) {
    const n = spine[j];
    const linkHead = n[0];
    const isInner = j === spine.length - 1;
    const kind = (linkHead === '.' || linkHead === '?.') && n.length === 4 ? 'member'
      : (linkHead === '[]' || linkHead === 'optindex') && n.length === 4 ? 'index'
      : isOptCall(n) ? 'optcall'
      : 'call';
    // An optional call of `.new` has no reading: the `.new` call is
    // the construction, JavaScript refuses `new X?.()`, and the
    // spelling does not say whether the soak guards the constructor
    // or the instance.
    if (kind === 'optcall' && isRubyNew(n[2])) {
      throw positionedError(cx, n,
        'emitter: an optional call of `.new` has no reading — construction is never optional. ' +
        'To construct only when the class exists, test it (`if X? then X.new(…)`); ' +
        'to soak the INSTANCE, construct first (`X.new()?(…)`)');
    }
    const f = { role: false, kind };
    frames.push(f);
    if (kind === 'member') {
      // `super.prop` has no home outside a class method; emitted
      // blindly it is invalid JS at top level.
      if (wordOf(n[2]) === 'super' && !cx.methodName) {
        throw positionedError(cx, n, 'emitter: super outside a class method');
      }
      f.self = beginMark(cx, n, '$self');
      // Only the OUTERMOST accessor is the write position — the
      // object spine below it is a read (`a[-1].b = 5` reads
      // `a.at(-1)`).
      f.savedTarget = cx.inTarget;
      cx.inTarget = false;
      // An INTEGER literal receiver groups: `2.toFixed` reads the
      // dot as a decimal point, so the member needs `(2).toFixed`
      // (a float, exponent, hex, or bigint literal has no such
      // ambiguity).
      if (isInner) asReference(cx, n[2], () => grouped(cx, n, 'object', n[2], headGroups(cx, n[2]) || isIntegerLiteral(wordOf(n[2]))));
      else f.role = beginMark(cx, n, 'object');
    } else if (kind === 'index') {
      // isWrite reads the state BEFORE this accessor clears it;
      // the optional spelling latches the deopt state at entry
      // (emitKey toggles deopt only inside its own save/restore).
      f.isWrite = cx.inTarget || cx.inPattern;
      f.opt = linkHead === 'optindex' && !cx.deopt;
      f.self = beginMark(cx, n, '$self');
      f.savedTarget = cx.inTarget;
      cx.inTarget = false;
      if (isInner) asReference(cx, n[2], () => head(cx, n, 'object', n[2]));
      else f.role = beginMark(cx, n, 'object');
    } else {
      // A call: ["call", attrs, callee, ...args].
      rejectClassCall(cx, n);
      f.self = beginMark(cx, n, '$self');
      if (isInner) asReference(cx, n[2], () => head(cx, n, 'callee', n[2]));
      else f.role = beginMark(cx, n, 'callee');
    }
  }
  // Tail phase, innermost → outermost.
  for (let j = spine.length - 1; j >= 0; j--) {
    const n = spine[j];
    const f = frames[j];
    endMark(cx, f.role);
    if (f.kind === 'member') {
      cx.inTarget = f.savedTarget;
      memberTail(cx, n);
    } else if (f.kind === 'index') {
      indexTail(cx, n, f.opt, f.isWrite);
      cx.inTarget = f.savedTarget;
    } else if (f.kind === 'optcall') {
      cx.b.emit('?.');
      argList(cx, n, true);
    } else {
      cx.face.tsRegisterCheckedArgs(cx, n);
      argList(cx, n);
    }
    endMark(cx, f.self);
  }
}

// The `.name` half of a member link (the chain tail).
function memberTail(cx, n) {
  const form = n[0];
  const name = wordOf(n[3]);
  const ofThis = wordOf(n[2]) === 'this';
  // A string-literal PROPERTY (`@"a-b"` — a string-named member's
  // read) has no dot spelling: it brackets.
  if (name[0] === '"') {
    mark(cx, n, 'operator', () => cx.b.emit(form === '?.' && !cx.deopt ? '?.' : ''));
    mark(cx, n, 'property', () => cx.b.emit(`[${name}]`));
  } else {
    mark(cx, n, 'operator', () => cx.b.emit(cx.deopt && form === '?.' ? '.' : form));
    mark(cx, n, 'property', () => {
      // A SYNTHESIZED member — one a lowering builds at emit time — has
      // no store row, so no frame opens here and the property would
      // inherit the statement's cover. Its name leaf still maps to its
      // own token. A real member already owns an exact row from its own
      // frame.
      const nameStart = cx.b.offset;
      if (cx.stores.idOf(n) === null) emitLeaf(cx, n[3], name);
      else cx.b.emit(name);
      cx.face.tsNoteMemberName(cx, n, name, nameStart, ofThis);
    });
  }
  // Component scope: `@member` (this.member) reads and writes
  // its signal's `.value` when the member is reactive — chains
  // read through the unwrap (`@user.name` → this.user.value.name).
  if (ofThis && memberIsReactive(cx, name)) {
    // The name's SOURCE span joins the value-first channel: the
    // author wrote `@member` and the lowering appended `.value`,
    // so a hover here answers the VALUE type — the same contract
    // memberRead records for the bare spelling (RULINGS.md's
    // member-read row).
    cx.face.tsNotePropertyValueRead(cx, n);
    cx.b.emit('.value');
  }
}

// A call's parenthesized argument list (elements 3…) under its args
// role. An optional call (`f?.(…)`, `f?!`) keeps a pick argument's own
// parens — `h?.(({a: o.a}))` is valid JS and the byte battery pins it.
export function argList(cx, node, optional = false) {
  mark(cx, node, 'args', () => {
    cx.b.emit('(');
    for (let i = 3; i < node.length; i++) {
      if (i > 3) cx.b.emit(', ');
      if (optional) cx.face.tsArgument(cx, node[i]);
      else callArg(cx, node[i]);
    }
    cx.b.emit(')');
  });
}

// A member read `a.b` / `a?.b`: records the render-read of `@name`
// outside a write target, then emits through chain().
export function member(cx, node) {
  if (node[0] === '.' && wordOf(node[2]) === 'this' && !cx.inTarget) {
    notePlainRenderRead(cx, wordOf(node[3]), true);
  }
  chain(cx, node);
}

// Only the template gate joins a digit run into a name (`p-4`), and only
// for an element's class; such a name read as a property means the line
// was a value after all, and `label.w-1.toFixed(2)` would be invalid
// JavaScript. It rejects, asking for the spaces subtraction needs.
// A call's callee and a member's object both sit at element 2.
function rejectJoinedClassRead(cx, node) {
  for (let link = node; isNode(link); link = link[2]) {
    const name = link[0] === '.' || link[0] === '?.' ? wordOf(link[3]) : undefined;
    if (name !== undefined && /-[0-9]/.test(name)) {
      throw positionedError(cx, link,
        `emitter: \`.${name}\` is read as a value here, where \`-\` is subtraction — write it with spaces ` +
        `(\`${name.replace(/-/g, ' - ')}\`), or give the element its class with \`class: '${name}'\``);
    }
    if (!isCall(link) && link[0] !== '.' && link[0] !== '?.') break;
  }
}

// A child notifies its parent through a callback prop; nothing on the
// instance dispatches an event, so a chain rooted at `@emit` names no
// member unless the component declares one. A call descends through
// its callee, a member chain through its object slot; the root is
// whatever neither shape opens.
function checkEmitRead(cx, node) {
  if (!(cx.cframes.length > 0) || thisMemberKindOf(cx, 'emit') !== null) return;
  let root = node;
  while (isNode(root)) {
    if (isCall(root)) root = root[2];
    else if ((root[0] === '.' || root[0] === '?.') && isStruct(root[2])) root = root[2];
    else break;
  }
  if (!isNode(root) || root[0] !== '.' || wordOf(root[2]) !== 'this' || wordOf(root[3]) !== 'emit') return;
  throw positionedError(cx, root,
    'emitter: `@emit` is not a component member — a child notifies its parent through a callback prop: declare `@onSaved?: () => void` and call `onSaved?()`');
}

// ['.{}'|'?.{}', {}, source, ...['pickitem', {}, key, target, default|none]]
// — the pick operator: `o.{a, b: c, d = e}` lowers to an
// always-parenthesized object literal reading the source per key —
// `({a: o.a, c: o.b, d: (o.d ?? e)})`. Defaults fire on NULLISH
// (`??` — deliberately broader than JS destructuring's
// undefined-only) and group as operands. A bare name or `this` reads
// inline per key; every other source evaluates ONCE into its reference
// plan's temp, `(_ref = h(), {a: _ref.a})` (getters and reactive
// tracking observe each read). The optional head short-circuits a
// nullish source to `undefined`. The target/pattern forms reject.
// `bare` strips the self-parenthesization in CALL-ARGUMENT position
// (`f(o.{a})` → `f({a: o.a})` — the byte batteries pin the shape); a
// captured source's comma sequence keeps its parens.
export function pick(cx, node, bare = false) {
  const [form, , source, ...items] = node;
  if (cx.inPattern || cx.inTarget) {
    throw positionedError(cx, node, 'emitter: a pick expression is not an assignment target — it lowers to a fresh object literal (`({…}) = value` would be invalid JS)');
  }
  const optional = form === '?.{}';
  const simple = rereadsPickSource(source);
  // The arrow a captured source falls back to cannot carry an await or a
  // yield, and a pick means the same wherever it stands, so a captured
  // source's defaults never await or yield.
  if (!simple) {
    for (const item of items) {
      const def = item[4];
      if (isNone(def)) continue;
      if (containsAwait(cx, def)) {
        throw positionedError(cx, item, 'emitter: a pick default cannot await when the source needs single evaluation — bind the source first', node);
      }
      if (containsYield(cx, def)) {
        throw positionedError(cx, item, 'emitter: a pick default cannot yield when the source needs single evaluation — bind the source first', node);
      }
    }
  }
  const body = (emitRef) => mark(cx, node, 'items', () => {
    items.forEach((item, i) => {
      if (i > 0) cx.b.emit(', ');
      const [, , srcKey, dstKey, def] = item;
      const dst = wordOf(dstKey);
      mark(cx, item, '$self', () => {
        // A picked or renamed-to '__proto__' destination is caller
        // DATA — it materializes as an own key, never the
        // prototype-set literal form.
        mark(cx, item, 'target', () => cx.b.emit(ownKeyText(dst, dst)));
        cx.b.emit(': ');
        if (!isNone(def)) cx.b.emit('(');
        emitRef();
        cx.b.emit('.');
        mark(cx, item, 'key', () => cx.b.emit(wordOf(srcKey)));
        if (!isNone(def)) {
          cx.b.emit(' ?? ');
          withExpression(cx, () => operand(cx, item, 'default', def));
          cx.b.emit(')');
        }
      });
    });
  });
  mark(cx, node, '$self', () => {
    if (!simple) return capturedPick(cx, node, optional, body);
    if (optional) {
      if (!bare) cx.b.emit('(');
      mark(cx, node, 'source', () => expr(cx, source));
      cx.b.emit(' == null ? undefined : {');
    } else cx.b.emit(bare ? '{' : '({');
    // Each per-key re-read of the source emits under the SOURCE role,
    // like the guard's read: the copies then map to the one occurrence
    // the author wrote, and a rename of it reaches every copy.
    body(() => mark(cx, node, 'source', () => expr(cx, source)));
    cx.b.emit(bare ? '}' : '})');
  });
}

// A pick whose source binds once: to its reference plan's hoisted
// temp, or, where the planner hoists none (a parameter default, a
// render template's read), to an arrow's parameter.
function capturedPick(cx, node, optional, body) {
  const source = node[2];
  const temp = refPlan(cx, node).recv;
  if (temp !== null) {
    cx.b.emit(`(${temp} = `);
    mark(cx, node, 'source', () => withExpression(cx, () => expr(cx, source)));
    cx.b.emit(optional ? `, ${temp} == null ? undefined : {` : ', {');
    body(() => cx.b.emit(temp));
    cx.b.emit('})');
    return;
  }
  // The parameter is live while the per-key defaults emit, and dodges a
  // bound `_` (the last match), which a default's match write reaches.
  liveScope(cx, () => {
    if (inScope(cx, '_')) liveReserve(cx, '_');
    const p = liveTemp(cx, '_');
    cx.b.emit(optional ? `((${p}) => ${p} == null ? undefined : ({` : `((${p}) => ({`);
    body(() => cx.b.emit(p));
  });
  cx.b.emit('}))(');
  withExpression(cx, () => grouped(cx, node, 'source', source, needsGrouping(source, 'operand')));
  cx.b.emit(')');
}

// One call argument: a checked ask's literal takes its TS-only wrap
// (tsCheckedArg), a pick emits bare, and everything else is a plain
// argument.
export function callArg(cx, arg) {
  if (cx.face.tsCheckedArg(cx, arg)) return;
  if (isNode(arg) && (arg[0] === '.{}' || arg[0] === '?.{}') && arg.length >= 4) return pick(cx, arg, true);
  cx.face.tsArgument(cx, arg);
}

// The key half of index/optindex emission (the chain tail). `opt`
// selects the optional spellings (`?.[`, `?.at(`); an optional link
// on a deopt spine emits its plain form. Index KEYS leave the deopt
// spine (a `?.` inside a computed key is a read, valid in an
// assignment target). A range key lowers to .slice().
function indexTail(cx, node, opt, isWrite) {
  const key = node[3];
  if (!opt && slicesRange(node)) {
    mark(cx, node, 'key', () => slice(cx, key));
  } else if (negativeLiteralKey(key)) {
    // `.at(-n)` is a CALL — it has no assignment-target form.
    if (isWrite) {
      throw positionedError(cx, node, 'emitter: a negative-literal index cannot be an assignment target (reads lower to .at(-n), and a call is not assignable)');
    }
    cx.b.emit(opt ? '?.at(' : '.at(');
    mark(cx, node, 'key', () => {
      cx.b.emit('-');
      cx.b.emit(wordOf(key[2]));
    });
    cx.b.emit(')');
  } else {
    cx.b.emit(opt ? '?.[' : '[');
    const deopt = cx.deopt;
    cx.deopt = false;
    mark(cx, node, 'key', () => expr(cx, key));
    cx.deopt = deopt;
    cx.b.emit(']');
  }
}

// ["[]", {}, object, key] — computed member; a regex-literal key is
// the match read (`text[/re/]`), never a property lookup.
export function index(cx, node) {
  if (node.length === 4 && wordOf(node[3])?.[0] === '/') {
    return regexIndex(cx, node, node[2], node[3], null);
  }
  chain(cx, node);
}

// A range key's `.slice()`: an inclusive end adds 1 — folded into the
// literal when the end is numeric, spelled `+e + 1 || 9e9` otherwise —
// and an open end drops its argument.
function slice(cx, range) {
  const [dots, , from, to] = range;
  cx.b.emit('.slice(');
  mark(cx, range, 'from', () => (isNone(from) ? cx.b.emit('0') : expr(cx, from)));
  if (!isNone(to)) {
    const end = wordOf(to);
    cx.b.emit(', ');
    if (dots === '...') {
      mark(cx, range, 'to', () => expr(cx, to));
    } else if (end !== undefined && /^\d+$/.test(end)) {
      mark(cx, range, 'to', () => cx.b.emit(String(Number(end) + 1)));
    } else {
      // The end is the operand of a unary `+`: an end looser than a
      // unary groups (`+(n + 1) + 1`, never `+n + 1 + 1`), and so do an
      // update and a unary plus, which would fuse into `++`.
      cx.b.emit('+');
      const fuses = isUpdate(to) || (isNode(to) && to[0] === '+' && to.length === 3);
      grouped(cx, range, 'to', to, fuses || (jsTier(to) !== 'unary' && needsGrouping(to, 'operand')));
      cx.b.emit(' + 1 || 9e9');
    }
  }
  cx.b.emit(')');
}

// ["call", attrs, callee, ...args]. The keyword callees and the
// awaited forms keep their own paths; every other call emits through
// the chain driver.
export function call(cx, node) {
  if (isDynamicImport(node)) return dynamicImport(cx, node);
  if (isSuperCall(node)) return superCall(cx, node);
  if (isDammit(node)) return dammit(cx, node);
  if (isMaybeDammit(node)) return maybeDammit(cx, node);
  const callee = node[2];
  // A call of `rest` reaching CALL emission inside a pattern sits in a
  // position the `rest x` sugar does not cover (array() owns the one
  // legal position, a binding pattern's tail): an object pair value
  // (`{k: rest v}`) or a target pattern. Emitting `rest(v)` here would
  // be a silent miscompile either way.
  if (wordOf(callee) === 'rest' && cx.inPattern) {
    throw positionedError(cx, node, cx.bindingPattern
      ? 'emitter: a `rest` element is only legal at an array pattern\'s tail'
      : "emitter: Cannot use 'rest' expression as a destructuring target (destructuring rest is spelled '...name')");
  }
  if (isPlainCall(node) && isDammit(callee)) return dammitCalleeCall(cx, node, callee);
  // Ruby-style construction: `X.new(args)` is `new X(args)` — the
  // `.new` member CALL is the constructor invocation (a bare
  // `X.new` property read stays a read).
  if (isPlainCall(node) && isRubyNew(callee)) {
    mark(cx, node, '$self', () => {
      // The `.new` word IS the construction keyword it lowers to.
      mark(cx, callee, 'property', () => cx.b.emit('new'));
      cx.b.emit(' ');
      rubyNewTarget(cx, callee);
      argList(cx, node);
    });
    return;
  }
  chain(cx, node);
}

// A dammit callee awaits the CALL, not the callee: `f! 1, 2` →
// `await f(1, 2)` — the await surrounds the whole invocation, so
// no callee grouping is needed. A PARENTHESIZED dammit sealed the
// await-call inside its parens; outer args belong to THIS call
// (`(f!)(a)` → `(await f())(a)`, not `await f(a)`).
function dammitCalleeCall(cx, node, callee) {
  renderSyncGuard(cx, node);
  rejectClassCall(cx, node, callee[2]);
  if (callee.parenthesized) {
    mark(cx, node, '$self', () => {
      cx.b.emit('(');
      dammit(cx, callee);
      cx.b.emit(')');
      argList(cx, node);
    });
    return;
  }
  const target = callee[2];
  const constructing = isRubyNew(target);
  mark(cx, node, '$self', () => {
    // The keyword rides the dammit's operator role, as the bare
    // dammit's does: TS80007's position resolves to the `!`.
    mark(cx, callee, 'operator', () => cx.b.emit('await'));
    cx.b.emit(' ');
    // The `.new` word IS the construction keyword it lowers to.
    if (constructing) {
      mark(cx, target, 'property', () => cx.b.emit('new'));
      cx.b.emit(' ');
    }
    mark(cx, callee, '$self', () => {
      if (constructing) mark(cx, callee, 'callee', () => rubyNewTarget(cx, target));
      else asReference(cx, target, () => head(cx, callee, 'callee', target));
    });
    argList(cx, node);
  });
}

// ["call", attrs, "import", url, options?] — dynamic import; the
// `await` attribute is `import!(url)`.
function dynamicImport(cx, node) {
  if (cx.options.browserModule) {
    throw positionedErrorInMark(cx, node, 'emitter: dynamic import is not supported in a browser App module — use a static import so Rip can publish and resolve the dependency');
  }
  mark(cx, node, '$self', () => {
    if (node[1].await === true) {
      renderSyncGuard(cx, node);
      mark(cx, node, 'operator', () => cx.b.emit('await'));
      cx.b.emit(' ');
    }
    // repl mode: a dynamic import evaluates inside an async function
    // whose module context is the REPL's own, so a specifier that
    // should resolve against the user's cwd would silently anchor
    // elsewhere. The first argument routes through the minted
    // resolver — `import(<R>(spec))` — which handles COMPUTED
    // specifiers too (the operand still evaluates exactly once; the
    // resolver only maps the resulting string).
    if (cx.options.repl && (node.length === 4 || node.length === 5)) {
      cx.b.emit(`import(${replResolver(cx)}(`);
      mark(cx, node, 'args', () => {
        callArg(cx, node[3]);
        cx.b.emit(')');
        if (node.length === 5) {
          cx.b.emit(', ');
          callArg(cx, node[4]);
        }
      });
      cx.b.emit(')');
      return;
    }
    mark(cx, node, 'callee', () => cx.b.emit('import'));
    argList(cx, node);
  });
}

// The constructor operand of an `X.new(…)` link (`link[2]`), emitted
// under the link's `object` role after `new`. Pure spines stand bare;
// a self-sealing form emits as is; any other struct groups, and a
// soaking one seals as `(x ?? undefined)`.
export function rubyNewTarget(cx, link) {
  const ctor = link[2];
  mark(cx, link, 'object', () => {
    // A PURE spine (names, members, indexes, no soak) stands bare:
    // `a.B.new(c)` is `new a.B(c)`. Any other constructor expression
    // groups: `new` consumes the FIRST argument list it reaches, so a
    // call in the constructor position (`getClass().new(x)`) must
    // parenthesize or `new` would construct the getter.
    if (isStruct(ctor) && pureSpine(cx, ctor) && !optionalGuard(ctor)) {
      if (ctor[0] === '.' || ctor[0] === '?.') member(cx, ctor);
      else call(cx, ctor);
    } else if (cx.face.tsSealsItself(cx, ctor)) {
      expr(cx, ctor);
    } else if (isStruct(ctor)) {
      cx.b.emit('(');
      expr(cx, ctor);
      // A soaking target cannot be constructed THROUGH: JavaScript
      // refuses `new a?.b()`, so the spine seals into a value. Parens
      // alone are what the spec asks for, but bun's module parser
      // refuses a parenthesized optional chain under `new`, so the
      // coalesce is the seal; a short-circuited chain is undefined
      // either way, and constructing it throws.
      cx.b.emit(optionalGuard(ctor) ? ' ?? undefined)' : ')');
    } else expr(cx, ctor);
  });
}

