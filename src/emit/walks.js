// Whole-tree walks the lowerings share: which names a subtree references
// and which words it spells.

import { isIdentifierName } from '../ident.js';
import { isPlainCall, isList, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { ASSIGNS, RENDER_BINDING_HEADS, isHtmlTag } from './helpers.js';
import { childStart, isChildren, isTagHead, semanticKindIn, isBlock, isFunc, isIf, isSourceLoop, isPostfixTypeIn } from './tree.js';

// Does the tree REFERENCE any of `names` as a free identifier?
// Identifier references are words in VALUE position; the walk skips
// the positions where a word is a NAME, not a reference: member
// property names, plain object/pair keys (dynamicKey nodes recurse —
// those ARE references), function/def names and their parameter
// binding names, class names, assignment targets, type strings
// (typed-var/cast annotations erase), and import statements (import
// bindings are program-scope bindings — the suppression set, not
// references). PATTERN contexts —
// function/def parameters, loop heads, pattern-assignment targets,
// catch bindings — are BINDING positions: shorthand elements there
// ({SchemaError}, [SchemaError]) are binding names, never
// references, while default-value expressions, computed keys, and
// member/index targets inside a pattern stay references (object
// SHORTHAND in expression position — x = {SchemaError} — remains a
// reference; only patterns bind). String/number literals keep
// their source spelling (quotes included), so they never equal a
// name. A function's parameters shadow the names they bind
// throughout its body, and a word in a render block's tag position
// names an element, never a value: a tag word that a render local,
// loop variable or member shadows is that component's own name, and
// any other is the element. Every other function-scope binding
// suppresses nothing: a reference under one still counts.
// Returns a boolean; `names` is a Set of words, `stores` the NodeStore
// that answers semanticKindIn / isPostfixTypeIn.
export const referencesNames = (sexpr, names, stores) => {
  if (names.size === 0) return false;
  // The names a parameter list binds: a bare name, the target of a
  // default, a rest, an annotation, or a destructuring pattern's leaves.
  const paramBindings = (params) => {
    const out = new Set();
    const bind = (p) => {
      const w = wordOf(p);
      if (w !== undefined) { out.add(w); return; }
      if (!isNode(p)) return;
      const h = p[0];
      if (h === 'object' || h === 'array') p.slice(2).forEach(bind);
      else if (h === ':' && p.length === 4) bind(p[3]);
      else if ((h === '=' || h === 'default' || h === 'typed-var') && p.length === 4) bind(p[2]);
      else if ((h === 'rest' || h === '...') && p.length === 3) bind(p[2]);
    };
    if (isList(params)) params.forEach(bind);
    return out;
  };
  const walkBody = (params, body) => {
    const shadowed = paramBindings(params);
    const live = [...names].filter((n) => !shadowed.has(n));
    if (live.length === names.size) return walk(body);
    return referencesNames(body, new Set(live), stores);
  };
  const isTagWord = (w) => typeof w === 'string' && isHtmlTag(w);
  // A render statement: a tag word or a tag call names an element, and
  // a tag call's children block is render, as a branch's or a loop's
  // body is. Anything else is an expression.
  const walkRender = (x) => {
    const w = wordOf(x);
    if (w !== undefined) return !isTagWord(w) && names.has(w);
    if (isBlock(x)) return x.slice(2).some(walkRender);
    if (isPlainCall(x) && isTagHead(x[2])) {
      return x.slice(3).some((a) => (isChildren(a) ? walkRender(a[2]) : walk(a)));
    }
    if (isNode(x) && x[0] === '.' && isTagHead(x)) return false;
    if (isIf(x)) return walk(x[2]) || walkRender(x[3]) || walkRender(x[4]);
    if (isSourceLoop(x)) return x[2].some(walkPattern) || walk(x[3]) || walk(x[4]) || walk(x[5]) || walkRender(x[6]);
    return walk(x);
  };
  const walkParams = (params) => isList(params) && params.some(walkPattern);
  // Binding-position walk: words are binding names (skipped); only the
  // expression slots inside a pattern can reference.
  const walkPattern = (p) => {
    if (!isNode(p) || wordOf(p) !== undefined) return false;
    const [h, a] = p;
    if (h === 'object' || h === 'array') return p.slice(2).some(walkPattern);
    if (h === ':' && a.shorthand === true) return false;
    if (h === ':' && a.void !== true && p.length === 4) return (isStruct(p[2]) && walk(p[2])) || walkPattern(p[3]);
    if (((h === '=' && a.void !== true) || h === 'default') && p.length === 4) return walkPattern(p[2]) || walk(p[3]);
    if ((h === 'rest' || h === '...') && p.length === 3) return walkPattern(p[2]);
    if (h === 'typed-var' && p.length === 4) return walkPattern(p[2]);
    return walk(p);
  };
  const walk = (x) => {
    const w = wordOf(x);
    if (w !== undefined) return names.has(w);
    if (isList(x)) return x.some(walk);
    if (!isNode(x)) return false;
    const h = x[0];
    // A schema's head is the construct's spelling and its body a
    // descriptor (its callable bodies are trees of their own), so a
    // declaration never reads as a reference to the persistence
    // namespace `schema`.
    if (h === 'schema') return false;
    if (h === '.' || h === '?.') return walk(x[2]);
    if (h === ':' && x.length === 4) return (isStruct(x[2]) && walk(x[2])) || walk(x[3]);
    // An immediately invoked arrow passes each parameter the enclosing
    // binding of its own name, so those names are reads out here.
    if (h === 'do-iife' && x.length === 3 && isFunc(x[2])) return [...paramBindings(x[2][2])].some((n) => names.has(n)) || walk(x[2]);
    if (isFunc(x)) return walkParams(x[2]) || walkBody(x[2], x[3]);
    if (h === 'def' && x.length === 5) return walkParams(x[3]) || walkBody(x[3], x[4]);
    if (h === 'render' && x.length === 3 && semanticKindIn(stores, x) === 'render') return walkRender(x[2]);
    if (ASSIGNS.has(h) && x.length === 4) return (isStruct(x[2]) && walkPattern(x[2])) || walk(x[3]);
    // A source loop's variables are patterns, in the statement form and
    // in a comprehension's clause alike; its other slots are expressions.
    if (isSourceLoop(x)) return x[2].some(walkPattern) || x.slice(3).some(walk);
    if (h === 'try') {
      const handler = x[3];
      return walk(x[2]) || (!isNone(handler) && (walkPattern(handler[2]) || walk(handler[3]))) || walk(x[4]);
    }
    if (h === 'class') return walk(x[3]) || walk(x[4]);
    // A pick item's key and target are property names; only its
    // default is an expression.
    if (h === 'pickitem' && x.length === 5) return walk(x[4]);
    if (h === 'typed-var' && x.length === 4) return isStruct(x[2]) && walk(x[2]);
    if (isPostfixTypeIn(stores, x)) return walk(x[2]);
    if (h === 'import' || h === 'type-decl') return false;
    // A call's head and attribute record are not references.
    for (let i = 2; i < x.length; i++) if (walk(x[i])) return true;
    return false;
  };
  return walk(sexpr);
};

// Every identifier word a subtree spells, into `set`. The walk is
// lexical, not scoped: a word counts wherever it appears, shadowed or
// not, so each mode errs toward a hit and its callers must be ones a
// false hit cannot miscompile. The modes name what they skip:
//
// - 'skip-keys' (the default) skips the pure NAME positions that never
//   reference: plain pair KEYS and member PROPERTY slots, always behind
//   a dot. It serves the reserved-name mechanism: emitted SCAFFOLD names
//   (`ctx`, `__fr`, `__o`, the p() re-bind params, the swap's consts, a
//   listener's event param) must never capture a name the user's code
//   references. A false hit moves a minted name to its next candidate or
//   declines a thunk; skipping keys keeps the scaffold bytes stable when
//   an attribute or property spells `show`/`anchor`.
// - 'skip-keys-and-targets' also skips a render binding's own target,
//   which declares rather than reads. It decides dead-local liveness,
//   where a false hit counts the local as read and HIDES its rejection,
//   so this mode skips every position that can never read a local.
// - 'every-word' skips nothing. It picks a loop's automatic index name,
//   where a tag word must count too (after a head it reads a loop
//   variable); a false hit moves the index to its next candidate.
export function collectLeafNames(x, set, mode = 'skip-keys', skip = null) {
  if (skip?.has(x)) return;
  const word = wordOf(x);
  if (word !== undefined) {
    if (isIdentifierName(word)) set.add(word);
    return;
  }
  const start = childStart(x);
  if (start < 0) return;
  if (mode !== 'every-word' && isNode(x) && x.length === 4) {
    const h = x[0];
    if (h === ':' && wordOf(x[2]) !== undefined) return collectLeafNames(x[3], set, mode, skip);
    if ((h === '.' || h === '?.') && wordOf(x[3]) !== undefined) return collectLeafNames(x[2], set, mode, skip);
    if (mode === 'skip-keys-and-targets' && RENDER_BINDING_HEADS.has(h) && x[1].void !== true && wordOf(x[2]) !== undefined) {
      return collectLeafNames(x[3], set, mode, skip);
    }
  }
  for (let i = start; i < x.length; i++) collectLeafNames(x[i], set, mode, skip);
}
