// The emitter's tree readers (src/grammar/grammar.rip `kinds`): a node
// is [head, attrs, ...children], so child k sits at index k + 2. The
// declaration pipeline (src/ts/dts.js) reads the module-edge ones too, so
// both emissions answer from one predicate.

import { isIdentifierName } from '../ident.js';
import { isCall, isList, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { BINOPS, ASSIGNS, COMPARISONS, isHtmlTag } from './helpers.js';
import { COMPONENT_HOOKS } from './names.js';

const UNARY_HEADS = new Set(['-', '+', '!', '~', 'typeof', 'delete']);
const RELATION_HEADS = new Set(['in', 'of', 'instanceof', '!in', '!of', '!instanceof']);

// The semanticKind of a node's NodeStore row; null for a node with no
// row (a lowering's own) or a row the grammar left unkinded.
export const semanticKindIn = (stores, x) => {
  const id = stores.idOf(x);
  return id === null ? null : stores.node(id)?.semanticKind ?? null;
};

// Node-shape predicates test the head AND the arity (`length` counts
// head and attrs): a head with a different arity is another form.
export const isBinary = (x) => isNode(x) && BINOPS.has(x[0]) && x.length === 4;
export const isUnary = (x) => isNode(x) && x.length === 3 && UNARY_HEADS.has(x[0]);
// A plain or compound assignment; the void definition (`save! = ->`) is
// an `=` with the `void` flag.
export const isAssign = (x) => isNode(x) && ASSIGNS.has(x[0]) && x.length === 4;
export const isRelation = (x) => isNode(x) && x.length === 4 && RELATION_HEADS.has(x[0]);
// A membership test the intrinsic `__in` decides: a container literal
// that is an object takes plain JavaScript `in`.
export const isMembership = (x) => isNode(x) && x.length === 4 && (x[0] === 'in' || x[0] === '!in') && !isObjectShape(x[3]);
// A pick source read once per key: a bare name or `this`. Any other
// source binds once to its reference plan's temp.
export const rereadsPickSource = (source) => {
  const word = wordOf(source);
  return word !== undefined && (word === 'this' || isIdentifierName(word));
};
// [if, attrs, condition, then, else]; else is a none node when absent.
export const isIf = (x) => isNode(x) && x[0] === 'if' && x.length === 5;
// [.., attrs, from, to] (`...` exclusive); a node of the same head with a
// different arity is a spread.
export const isRange = (x) => isNode(x) && (x[0] === '..' || x[0] === '...') && x.length === 4;
export const isSpread = (x) => isNode(x) && x[0] === '...' && x.length === 3;
export const isObjectShape = (x) => isNode(x) && x[0] === 'object';
export const isTypedWrapper = (x) => isNode(x) && x[0] === 'typed-var' && x.length === 4;
// A whole statement that compiles to nothing: a type declaration, a bare
// typed forward, an overload signature.
export const isErasedStmt = (s) => isNode(s) && (s[0] === 'type-decl' || isTypedWrapper(s) || (s[0] === 'def-sig' && s.length === 5));
export const isFunc = (x) => isNode(x) && (x[0] === '->' || x[0] === '=>') && x.length === 4;
export const isUpdate = (x) => isNode(x) && (x[0] === '++' || x[0] === '--') && x.length === 3;
export const isTernary = (x) => isNode(x) && x[0] === '?:' && x.length === 5;
export const isBlock = (x) => isNode(x) && x[0] === 'block';
// A symbol (`:name`): its name is text, never a reference — `:it` binds
// no implicit `it`.
export const isSymbol = (x) => isNode(x) && x[0] === 'symbol' && x.length === 3;
// A loop over a source (`in`, `of`, `as`): its vars, iterable, step,
// guard and body sit at 2–6; a comprehension's clause has no body.
export const isSourceLoop = (x) => isNode(x) && x[0] === 'loop' && x.length === 7 &&
  (x[1].over === 'in' || x[1].over === 'of' || x[1].over === 'as');
export const isLoopNode = (x) => isNode(x) && ((x[0] === 'loop' && x.length === 7) || (x[0] === 'while' && x.length === 5));
export const isComprehensionNode = (x) => isNode(x) && x[0] === 'comprehension' && x.length === 4 && isSourceLoop(x[3]);
// `X.new` as a callee is the construction sugar, never a property read.
export const isRubyNew = (x) => isNode(x) && x[0] === '.' && x.length === 4 && wordOf(x[3]) === 'new';
// A comparison whose left operand is a comparison the source did not
// parenthesize: the pair is a chain link (`a < b < c`).
export const isChainLink = (x) => isNode(x) && COMPARISONS.has(x[0]) && x.length === 4 &&
  isNode(x[2]) && COMPARISONS.has(x[2][0]) && x[2].length === 4 && !x[2].parenthesized;
// The postfix spelling of `?:` (`x if c else y`, or the unkinded
// ternary a `return x if c else y` lifts) chains and hoists; the
// operator spelling (`c ? x : y`, kind `ternary`) emits as it parsed.
export const isPostfixTernary = (stores, x) => isTernary(x) && semanticKindIn(stores, x) !== 'ternary';

// The field `@name` / `this.name` names, or null for any other node.
export const thisField = (x) => (isNode(x) && x[0] === '.' && x.length === 4 && wordOf(x[2]) === 'this' ? wordOf(x[3]) ?? null : null);
// A member target: `x` (private) or `@x` (public), as { name, isPublic };
// null for anything else.
export const memberTarget = (t) => {
  const word = wordOf(t);
  if (word !== undefined) return { name: word, isPublic: false };
  const field = thisField(t);
  return field === null ? null : { name: field, isPublic: true };
};

// A component construct by head, arity and NodeStore semanticKind: a
// plumbing list can begin with the names `render`, `offer` or `accept`,
// so the kind decides everywhere (the head-naming convention).
const COMPONENT_ARITY = { component: 4, render: 3, offer: 3, accept: 4 };
export const isComponentKind = (stores, x, kind) =>
  isNode(x) && x[0] === kind && x.length === COMPONENT_ARITY[kind] && semanticKindIn(stores, x) === kind;

// A component body's members, in source order: the one classification
// analysis records (`components` facts), the emitter checks and lowers,
// and both type surfaces read. An entry is
//   { kind, name, isPublic, node, line, value, func, isVoid, offer, reject }
// where `node` declares the member (a colon pair, an offer's payload),
// `line` is the node a rejection blames (the body line; an offered
// state's payload), `name` is undefined when the target names no member,
// and `offer` is the offer around a payload. Kinds follow the line's
// shape alone: render, effect, accept, gate, state, computed, readonly,
// prop (`@x`, `@x?`, `@x: T`), method, hook, plain, `offer` (around
// anything but a state declaration, ahead of its payload's entries) and
// `line` (no category takes it). `reject` is the shape rule an entry
// breaks, or null: line (no member declaration), offer, target (no
// member name), gate-target, gate-public, hook (a hook valued otherwise),
// void (a void marker on a value), bound (a bound effect). The emitter
// rejects in entry order, so the first broken rule in source order is
// the error; a rejected entry still names its member for analysis.
export function componentMembers(stores, body) {
  const out = [];
  const add = (kind, node, t = null, more = {}) =>
    out.push({ kind, name: t?.name, isPublic: t?.isPublic ?? false, node, line: node, value: undefined, func: null, isVoid: false, offer: null, reject: null, ...more });
  const classify = (s, offer) => {
    if (!isNode(s)) return add('line', s, null, { reject: 'line' });
    const h = s[0];
    const kinded = semanticKindIn(stores, s) === h;
    if (isComponentKind(stores, s, 'render')) return add('render', s);
    if (kinded && h === 'effect') return add('effect', s, null, { reject: isNone(s[2]) ? null : 'bound' });
    if (isComponentKind(stores, s, 'offer')) {
      const payload = s[2];
      if (!isNode(payload) || payload[0] !== 'state' || semanticKindIn(stores, payload) !== 'state') add('offer', s, null, { reject: 'offer' });
      return classify(payload, s);
    }
    if (isComponentKind(stores, s, 'accept')) return add('accept', s, { name: wordOf(s[2]), isPublic: false });
    if (kinded && h === 'gate') {
      const t = memberTarget(s[2]);
      return add('gate', s, t, { reject: t === null ? 'gate-target' : t.isPublic ? 'gate-public' : null });
    }
    if (kinded && (h === 'state' || h === 'computed' || h === 'readonly')) {
      const t = memberTarget(s[2]);
      return add(h, s, t, { value: s[3], offer, reject: t === null ? 'target' : null });
    }
    if ((h === '?' && s.length === 3) || isTypedWrapper(s) || thisField(s) !== null) {
      const t = memberTarget(thisField(s) !== null ? s : s[2]);
      return add('prop', s, t, { reject: t?.isPublic ? null : 'line' });
    }
    if (h === '=' && s.length === 4) {
      const t = memberTarget(s[2]);
      if (t === null) return add('line', s, null, { reject: 'line' });
      const func = isFunc(s[3]) ? s[3] : null;
      const isVoid = s[1].void === true;
      const kind = COMPONENT_HOOKS.has(t.name) ? 'hook' : func !== null ? 'method' : 'plain';
      const reject = kind === 'hook' && func === null ? 'hook' : kind === 'plain' && isVoid ? 'void' : null;
      return add(kind, s, t, { value: s[3], func, isVoid, reject });
    }
    if (h !== 'object') return add('line', s, null, { reject: 'line' });
    // A colon-method group: `save: (e) -> …` lines wrap into one object.
    for (let i = 2; i < s.length; i++) {
      const p = s[i];
      const name = isNode(p) ? wordOf(p[2]) : undefined;
      const method = isNode(p) && p[0] === ':' && p[1].shorthand !== true && name !== undefined && isFunc(p[3]);
      add(COMPONENT_HOOKS.has(name) ? 'hook' : 'method', p, { name, isPublic: false },
        { line: s, func: method ? p[3] : null, isVoid: method && p[1].void === true, reject: method ? null : 'line' });
    }
  };
  if (isBlock(body)) for (let i = 2; i < body.length; i++) classify(body[i], null);
  return out;
}
// The leaves of a property path (`a.b.c`), root first: the words
// gateChain reads.
export const chainLeaves = (node) => {
  const out = [];
  let cur = node;
  for (; isNode(cur) && cur[0] === '.' && cur.length === 4 && wordOf(cur[3]) !== undefined; cur = cur[2]) out.push(cur[3]);
  out.push(cur);
  return out.reverse();
};
// A pair that carries a value under its key: `key: value`, or the
// shorthand `{key}` (`key: key`); never a void pair.
export const isValuePair = (x) => isNode(x) && x[0] === ':' && x.length === 4 && x[1].void !== true;
// An element's or a component's children block: ["children", {}, block].
export const isChildren = (x) => isNode(x) && x[0] === 'children' && x.length === 3;
// Where a walk's children start: a node's after its attributes, a list's
// at 0; -1 for a word, the absent marker, or a schema, whose code is its
// own program.
export const childStart = (x) => (!isStruct(x) || (isNode(x) && x[0] === 'schema') ? -1 : isNode(x) ? 2 : 0);

// The OUTERMOST optional link on an assignment target's member/index
// spine (null when the spine has none). Its object is the guard: it
// keeps its own inner optionals, which short-circuit the guard itself,
// while the rewritten target emits every link plain: the guard already
// proved the whole spine non-null.
export function optionalGuard(t) {
  for (; isNode(t) && t.length === 4; t = t[2]) {
    if (t[0] === '?.' || t[0] === 'optindex') return t;
    if (t[0] !== '.' && t[0] !== '[]') return null;
  }
  return null;
}

// The right operand of a logical operator, the slot a control guard
// (`x or return e`) puts its statement in; null for any other node.
export const guardOperand = (x) => (isNode(x) && (x[0] === '||' || x[0] === '&&' || x[0] === '??') && x.length === 4 ? x[3] : null);

// A control guard: a logical operator whose right operand is a return,
// a throw, or a `continue` / `break` / `debugger` word. Its statement
// rewrite emits the left operand inside an `if`.
export function controlGuard(x) {
  const right = guardOperand(x);
  const word = wordOf(right);
  if (word !== undefined) return word === 'continue' || word === 'break' || word === 'debugger';
  return isNode(right) && (right[0] === 'return' || (right[0] === 'throw' && right.length === 3));
}

// A `when` test the match lowering reads: a regex or a range. `case
// /re/:` would compare against a fresh RegExp object and `case [1..3]:`
// against a fresh array, so a switch carrying one lowers to an if/else
// chain.
export function isMatchArm(c) {
  const w = wordOf(c);
  if (w !== undefined) return w.startsWith('/');
  return isNode(c) && (c[0] === 'here-regex' || ((c[0] === '..' || c[0] === '...') && c.length === 4));
}

// The ranges a lowering reads by their bounds and never builds: an index
// key lowers to a slice, a for-in source to a counted loop, and a `when`
// test to a bounds comparison. Every other range value builds its list
// through the __range intrinsic, which analysis delivers from these same
// predicates.
export const slicesRange = (node) => node[0] === '[]' && node.length === 4 && isRange(node[3]);
export const countsRange = (clause) => clause[1].over === 'in' && isRange(clause[3]);
export const testedRanges = (node) => node[3].flatMap((when) => (isNode(when) && when[0] === 'when' ? when[2].filter(isRange) : []));

// The [local, imported] pairs an import statement binds, in source
// order: a default import's local imports 'default', a namespace's '*'.
export function importBindings(x) {
  const out = [];
  for (const spec of [x[2], x[3]]) {
    if (isNone(spec)) continue;
    const w = wordOf(spec);
    if (w !== undefined) { out.push([w, 'default']); continue; }
    if (isNode(spec) && spec[0] === 'as') {
      const name = wordOf(spec[2]);
      const local = wordOf(spec[3]);
      if (name === '*') out.push([local, '*']);
      else out.push([name, name], [local, local]);
      continue;
    }
    for (const s of spec) {
      if (isNode(s) && s[0] === 'as') out.push([wordOf(s[3]), wordOf(s[2])]);
      else out.push([wordOf(s), wordOf(s)]);
    }
  }
  return out;
}

// The names import statements bind in module scope.
export function importedNames(imports) {
  const names = [];
  for (const x of imports) for (const [local] of importBindings(x)) names.push(local);
  return names;
}

// The tag expression of a dynamic-class call `tag.__clsx(…)`, or null.
export function clsxTagExpr(x) {
  if (!isCall(x)) return null;
  const member = x[2];
  return isNode(member) && member[0] === '.' && member.length === 4 && wordOf(member[3]) === '__clsx' ? member[2] : null;
}

// An assignment whose target is the exact prototype-member chain
// `head.prototype.member` (both names plain): {head, member}, else
// null. The shape the `::` spelling produces — the face's augmentation
// emission and the declaration pipeline both key on it.
export function protoMemberTarget(node) {
  if (node[0] !== '=' || node.length !== 4 || node[1].void === true) return null;
  const t = node[2];
  if (!isNode(t) || t[0] !== '.' || t.length !== 4 || wordOf(t[3]) === undefined) return null;
  const o = t[2];
  if (!isNode(o) || o[0] !== '.' || o.length !== 4 || wordOf(o[3]) !== 'prototype' || wordOf(o[2]) === undefined) return null;
  return { head: wordOf(o[2]), member: wordOf(t[3]) };
}

// A promoted parameter's name: `@name`, typed or not — null when the
// param is not a ThisProperty.
export function atParamName(p) {
  const x = isNode(p) && p[0] === 'typed-var' && p.length === 4 ? p[2] : p;
  return thisField(x);
}

// The field a promoted parameter declares — its name and the
// ["typed-var", …] node carrying the annotation, null when the
// parameter is untyped. Reaches through a default (`@level = 1`),
// which wraps the promotion the annotation sits on.
export function atParamField(p) {
  const x = isNode(p) && p[0] === 'default' && p.length === 4 ? p[2] : p;
  const name = atParamName(x);
  if (name === null) return null;
  return { name, typed: isNode(x) && x[0] === 'typed-var' && x.length === 4 ? x : null };
}

// Every `@name = …` an instance method body assigns, in source order,
// deduped by name (a field written twice declares once). A plain
// function is not entered — its `this` is another object; a bound
// arrow is, because its `this` is this instance's. `viaArrow` marks
// the fields only an arrow assigns: TypeScript's own constructor
// inference does not descend into arrows, so a bare declaration for
// one is an implicit `any` (TS7008 under noImplicitAny) instead of an
// inferred type — the declaring emission spells the `any` explicitly.
//
// `nodes` carries EVERY assignment of the name, in source order, because
// the author's annotation can ride any one of them — `@n = 1` inside an
// arrow and `@n: number | null = 2` directly after each declare the same
// field. This walk has no store access, so it cannot ask which node
// carries one; the consumers can, and scan.
//
// Takes EVERY instance method body, not the constructor's alone: a
// constructor that hands its field setup to a helper (`@_refresh()`)
// establishes those fields just as surely as one that inlines them, and
// TypeScript reads plain `.js` the same way, inferring a class's
// properties from `this.x =` in any method.
//
// The bodies share one `seen` map, so the merging above works ACROSS them:
// a field an arrow assigns in the constructor and a method assigns directly
// is not arrow-only. Pass the constructor first — source order orders the
// result. `bodies` is always an array of bodies: a body is itself an
// array, so no runtime test could tell one from a list of them.
export function ctorAtFields(bodies) {
  const out = [];
  const seen = new Map();
  const walk = (n, inArrow) => {
    if (isList(n)) {
      for (const el of n) walk(el, inArrow);
      return;
    }
    if (!isStruct(n)) return;
    const h = n[0];
    // The boundary is WHOSE `this` a function has, not whether one is
    // nested. `->`/`def` emit a plain function, whose `this` is
    // dynamic — an assignment there says nothing about this class. A
    // BOUND `=>` emits an arrow, whose `this` is lexically whatever
    // encloses it, so inside the constructor it is the instance and
    // its assignment declares. An arrow under a `->` is still excluded
    // by the `->` above it, which is the correct reading: by then the
    // `this` it captures is the function's.
    if (h === '->' || h === 'def' || h === 'class' || h === 'component' || h === 'schema') return;
    const name = h === '=' && n.length === 4 ? thisField(n[2]) : null;
    if (name !== null) {
      const prior = seen.get(name);
      if (prior === undefined) {
        const entry = { name, node: n, nodes: [n], viaArrow: inArrow };
        seen.set(name, entry);
        out.push(entry);
      } else {
        prior.nodes.push(n);
        // A direct assignment supplies the inference an arrow's cannot,
        // wherever it sits — the field is not arrow-only.
        if (!inArrow) prior.viaArrow = false;
      }
    }
    for (let i = 2; i < n.length; i++) walk(n[i], inArrow || h === '=>');
  };
  for (const body of bodies) walk(body, false);
  return out;
}
// A module IMPORT STATEMENT. A dynamic `import(expr)` is a call node, so
// the head alone discriminates. The declaration pipeline asks too.
export const isModuleImportNode = (x) => isNode(x) && x[0] === 'import';

// A postfix type operator: ["cast", {}, value, type] or
// ["satisfies", {}, value, type]. The walks that skip the operator's
// type slot ask this. A lowering's own (no row) counts.
export function isPostfixTypeIn(stores, x) {
  if (!isNode(x) || (x[0] !== 'cast' && x[0] !== 'satisfies') || x.length !== 4) return false;
  const id = stores.idOf(x);
  return id === null || stores.node(id)?.semanticKind === x[0];
}

// An effect, by its NodeStore row.
const isEffect = (stores, x) => x[0] === 'effect' && semanticKindIn(stores, x) === 'effect';

// Does this subtree await, making the function that owns it async? An
// awaited call (`f!`) and an awaited `for … as` loop await too. Nested
// function and class bodies own their awaits, and so does an effect,
// which emits as a function of its own. A schema's code is its own
// program. The face, the component type story and the declarations all
// decide a return type from this, so it is shared rather than read from
// one emission's analysis.
export function awaitsWithin(x, stores) {
  if (!Array.isArray(x)) return false;
  if (isList(x)) return x.some((item) => awaitsWithin(item, stores));
  if (!isStruct(x)) return false;
  const head = x[0];
  if (head === 'await' || (isCall(x) && x[1].await === true)) return true;
  if (head === 'loop' && x[1].await === true) return true;
  // A class body owns its awaits; its heritage evaluates in this scope.
  if (head === 'class') return awaitsWithin(x[3], stores);
  if (head === '->' || head === '=>' || head === 'def' || head === 'schema' || isEffect(stores, x)) return false;
  for (let i = 2; i < x.length; i++) if (awaitsWithin(x[i], stores)) return true;
  return false;
}

// Does this subtree yield, making the function that owns it a generator?
// The same boundaries as awaitsWithin.
export function yieldsWithin(x) {
  if (!Array.isArray(x)) return false;
  if (isList(x)) return x.some(yieldsWithin);
  if (!isStruct(x)) return false;
  const head = x[0];
  if (head === 'yield' || head === 'yield-from') return true;
  if (head === 'class') return yieldsWithin(x[3]);
  if (head === '->' || head === '=>' || head === 'def' || head === 'schema') return false;
  for (let i = 2; i < x.length; i++) if (yieldsWithin(x[i])) return true;
  return false;
}

// Branch statements with erased statements FILTERED — shape predicates
// (ifIsSimple, tail classification) and emission must agree with the
// stripped twin's shape. A branch is a block, or a postfix body's
// one-statement list.
export function branchStmts(b) {
  return (isBlock(b) ? b.slice(2) : [b[0]]).filter((s) => !isErasedStmt(s));
}

// A statement that cannot appear inside a ternary branch.
export function statementOnly(stmt) {
  const word = wordOf(stmt);
  if (word !== undefined) return word === 'break' || word === 'continue' || word === 'debugger';
  return isNode(stmt) && (stmt[0] === 'return' || stmt[0] === 'throw' || stmt[0] === 'def');
}

// The construct a sink (an assignment, a return, a function tail, a
// collection push) lays out as statements rather than as a value:
// 'collect' for a loop or an array comprehension; 'arms' for a try, a
// switch, or an if that is not ternary-shaped or has an arm a tail lays
// out; null otherwise. An operand lowers 'collect', a try, a switch and
// a multi-line if to a value IIFE, and a ternary-shaped if to a ternary.
// Memoized per node: the if rule asks it of every arm, and sinks ask it
// again at each level of a nested chain.
const placeKinds = new WeakMap();
export function inPlaceValue(x) {
  if (!isNode(x)) return null;
  let kind = placeKinds.get(x);
  if (kind === undefined) placeKinds.set(x, (kind = placeKind(x)));
  return kind;
}

// inPlaceValue's uncached verdict; see there.
function placeKind(x) {
  if (isLoopNode(x) || isComprehensionNode(x)) return 'collect';
  if (isIf(x)) return ifIsSimple(x) && !hasLayoutArm(x) ? null : 'arms';
  return x[0] === 'try' || (x[0] === 'switch' && x.length === 5) ? 'arms' : null;
}

// A ternary-shaped if has a layout arm when an arm is a construct a tail
// lays out, and no arm is a loop that would stand as a statement there.
function hasLayoutArm(node) {
  let lays = false;
  for (const branch of ifBranches(node)) {
    const arm = branchStmts(branch)[0];
    const kind = inPlaceValue(arm);
    if (kind === 'collect' && !collectsAtTail(arm)) return false;
    lays ||= kind !== null;
  }
  return lays;
}

// A construct a function tail lays out as statements rather than as a
// value IIFE.
export function laysOutTail(x) {
  const kind = inPlaceValue(x);
  return kind === 'arms' || (kind === 'collect' && collectsAtTail(x));
}

// A `while` or `loop` forever tail stands as a statement and collects
// nothing.
const collectsAtTail = (x) => x[0] !== 'while' && x[1].over !== 'forever';

// The branches of an if's else-if chain: each link's then branch, then
// the final else when there is one.
export function ifBranches(node) {
  const branches = [];
  for (let cur = node; ;) {
    branches.push(cur[3]);
    const rest = cur[4];
    if (isNone(rest)) return branches;
    if (!isIf(rest)) return [...branches, rest];
    cur = rest;
  }
}

// An if lowers to a ternary when every branch of its else-if chain holds
// exactly one live statement that a ternary arm can carry.
export function ifIsSimple(node) {
  return ifBranches(node).every((branch) => {
    const stmts = branchStmts(branch);
    return stmts.length === 1 && !statementOnly(stmts[0]);
  });
}

// Tag + static classes + id from a dot-chain (`div.card.active`,
// `.card`). A `#id` merged into a CLASS segment splits back out
// (leaving it inside the class string would be broken markup).
export function templateClasses(sexpr) {
  const classes = [];
  let id;
  let current = sexpr;
  for (; isNode(current) && current[0] === '.' && current.length === 4; current = current[2]) {
    const segment = wordOf(current[3]);
    if (segment === undefined) return { tag: null, classes, id };
    classes.unshift(segment);
  }
  const root = wordOf(current);
  if (root === undefined) return { tag: null, classes, id };
  let [tag, tagId] = root.split('#');
  if (tagId) id = tagId;
  for (let i = 0; i < classes.length; i++) {
    const hash = classes[i].indexOf('#');
    if (hash >= 0) {
      id = classes[i].slice(hash + 1);
      classes[i] = classes[i].slice(0, hash);
    }
  }
  return { tag: tag || 'div', classes: classes.filter((c) => c !== ''), id };
}

// Does a call head name an HTML element: a tag word (`div`, `input#one`)
// or a dot chain rooted at one (`div.card`)?
export function isTagHead(head) {
  const w = wordOf(head);
  return w !== undefined ? isHtmlTag(w) : isNode(head) && head[0] === '.' && isHtmlTag(templateClasses(head).tag ?? '');
}
