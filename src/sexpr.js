// The tree vocabulary every pass reads: leaves, nodes, the absent
// marker, call shapes, and the builders of a lowering's own nodes.
// test/support/validate-sexpr.js checks a parse tree against the kind
// registry the parser ships.

import { leafKinds } from './parser.js';

// ── reading the tree ────────────────────────────────────────────────
// A node: [head, attrs, ...children], its attribute record the plain
// object at index 1. Leaves, type values and the absent marker are
// nodes too.
export const isAttrs = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const isNode = (x) => Array.isArray(x) && typeof x[0] === 'string' && isAttrs(x[1]);
// A plumbing list: an array without an attribute record. Its first
// element is a child like the rest, whatever head it spells.
export const isList = (x) => Array.isArray(x) && !isAttrs(x[1]);
// The marker of an absent slot: ["none", {}].
export const isNone = (x) => Array.isArray(x) && x[0] === 'none' && x.length === 2 && isAttrs(x[1]);
// A leaf: [kind, {}, raw], a token's value as a node of its own (the
// grammar's `leaves` table names the kinds). leafValue reads its raw
// value (a `this` leaf spelled `@` reads "this") and passes any other
// value through.
export const LEAF_KINDS = new Set(leafKinds);
export const isLeaf = (x) => Array.isArray(x) && x.length === 3 && LEAF_KINDS.has(x[0]) && isAttrs(x[1]);
export const leafValue = (x) => (isLeaf(x) ? (x[0] === 'this' ? 'this' : x[2]) : x);
// The word a slot holds: a leaf's text (`this` for both spellings), a
// type value's text (["type", {}, raw, body]), or a keyword slot's
// string. Undefined for anything else. A type a tolerant parse could not
// read (its body ["none", {}]) is `any`, so it degrades alone and every
// face stays well-formed.
export const wordOf = (x) => {
  if (typeof x === 'string') return x;
  if (!Array.isArray(x) || !isAttrs(x[1])) return undefined;
  if (x.length === 3 && LEAF_KINDS.has(x[0])) return x[0] === 'this' ? 'this' : x[2];
  if (x.length === 4 && x[0] === 'type' && typeof x[2] === 'string') return isNone(x[3]) ? 'any' : x[2];
  return undefined;
};
// A structure: an array that is neither a word nor the absent marker.
export const isStruct = (x) => Array.isArray(x) && wordOf(x) === undefined && !isNone(x);
// A property read: [".", {}, object, property].
export const isPropertyRead = (x) => isNode(x) && x[0] === '.' && x.length === 4 && wordOf(x[3]) !== undefined;
// The leaves of a property path (`a.b.c`), root first: the root, then
// each property word.
export const chainLeaves = (node) => {
  const out = [];
  let cur = node;
  for (; isPropertyRead(cur); cur = cur[2]) out.push(cur[3]);
  out.push(cur);
  return out.reverse();
};

// ── building the tree ───────────────────────────────────────────────
// A lowering's own node or word carries no NodeStore row, so it emits
// unmarked. mkNode('none') is the absent marker. A node with flags is
// written as a literal: ['=', { void: true }, target, value].
export const mkNode = (head, ...kids) => [head, {}, ...kids];
export const mkLeaf = (kind, raw) => [kind, {}, raw];

// ── call shapes ─────────────────────────────────────────────────────
// A call: ["call", attrs, callee, ...args]. The attribute record says
// whether the call is optional (`opt`) or awaited (`await`).
export const isCall = (x) => Array.isArray(x) && x[0] === 'call' && isAttrs(x[1]);
export const mkCall = (callee, ...args) => mkNode('call', callee, ...args);
// `super(…)` and `import(…)` are calls whose callee is the keyword.
export const isSuperCall = (x) => isCall(x) && x[2] === 'super';
export const isDynamicImport = (x) => isCall(x) && x[2] === 'import';
// `f!`: the awaited call of a callee with no arguments of its own.
export const isDammit = (x) => isCall(x) && x[1].await === true && x[1].opt !== true && x.length === 3 && !isDynamicImport(x);
// `f?!` / `f?! args`: the awaited optional call.
export const isMaybeDammit = (x) => isCall(x) && x[1].await === true && x[1].opt === true;
// A call that is neither optional nor awaited.
export const isPlainCall = (x) => isCall(x) && x[1].opt !== true && x[1].await !== true;
// `f?.(args)` / `f? args`.
export const isOptCall = (x) => isCall(x) && x[1].opt === true && x[1].await !== true;
// A call that emits `await …`: an awaited call, or a call whose callee
// is a dammit (`f! x` folds into `await f(x)`).
export const isAwaitedCall = (x) => isCall(x) && (x[1].await === true || isDammit(x[2]));
