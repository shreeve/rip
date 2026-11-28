// Operators: binary, logical and comparison chains, unary and update
// forms, relations, ternaries, the synthesized arithmetic and match
// operators, await, yield and the dammit calls.

import { isAwaitedCall, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { JS_OP } from './helpers.js';
import { isBinary, isRubyNew, isChainLink, isRange, isFunc, isUpdate, isPostfixTernary, optionalGuard, isObjectShape } from './tree.js';
import { beginMark, checkExportedConstWrite, checkImportWrite, endMark, expr, grouped, head, isStrRepeat, mark, needsGrouping, operand, positionedError, repeatSafeValue, ternaryHoists, withTarget } from './core.js';
import { asReference, checkMemberWrite, isReactiveName, renderSyncGuard } from './reactive.js';
import { runtimeName } from './scope.js';
import { checkNameWrite, emitPlanCaptures, planTarget, refPlan } from './assign.js';
import { argList, returnGuard, rubyNewTarget, stmtGuard } from './chains.js';
import { negativeLiteralKey } from './literals.js';
import { paramCore } from './functions.js';

// An operator's JavaScript spelling.
const jsOp = (op) => JS_OP[op] ?? op;

// A binary left child the generic spine walks into: the flattened
// logical runs, comparison chains and string repetition emit their own.
const extendsSpine = (x) => isBinary(x) && x[0] !== '&&' && x[0] !== '||' && !isChainLink(x) && !isStrRepeat(x);

// The true-modulo helper, inlined per site (like the range helper —
// emitted output is self-contained, no shared helper block). Coerces both
// operands once and normalizes the sign to the divisor's.
const MODULO = '((n, d) => { n = +n; d = +d; return (n % d + d) % d; })';

// Membership dispatch as a call, for containers whose evaluation
// must happen exactly once (the inline ternary form re-reads the
// container; a plain-name container keeps it — bytes and behavior
// are identical there).
export const MEMBER_IN = "((k, c) => Array.isArray(c) || typeof c === 'string' ? c.includes(k) : k in c)";

// A '__proto__' OBJECT-LITERAL key — bare or quoted — is
// JavaScript's prototype-set form, not an own property; only the
// computed spelling `["__proto__"]:` creates one. Where the language
// means an ordinary data property (a pick destination), the key emits
// through this helper. The check reads the DECODED key, so an escape
// spelling is the same key.
export function ownKeyText(text, decoded) {
  return decoded === '__proto__' ? '["__proto__"]' : text;
}

// Binary emission is ITERATIVE over the left spine: a flat
// left-associative chain (`a1 + a2 + … + aN`, concat runs,
// comparison chains) is a depth-N tree, and emitting it
// recursively would spend native stack on exactly the shape
// ordinary programs make deep — the expr() nesting bound must
// never reject it. A binary LEFT child always groups in
// operand position, so each spine level contributes one paren
// pair and the begin/tail loops reproduce the recursive bytes
// and mark order exactly.
//
// Two operator families leave this generic path: `&&`/`||` runs
// emit FLAT (`a && b && c` — same-operator logical trees are one
// associative program), and comparison chains LOWER to
// conjunctions. The spine walk stops where those emitters
// take over, so their nodes route through expr() dispatch as
// ordinary grouped operands.
export function binary(cx, node) {
  if (returnGuard(node)) {
    throw positionedError(cx, node[3], "emitter: a return guard is a statement — in value position the 'return' would lose its function target (bind the value first, or use `or throw`)");
  }
  if (stmtGuard(node)) {
    throw positionedError(cx, node[3], `emitter: a ${wordOf(node[3])} guard is a statement`);
  }
  if (node[0] === '&&' || node[0] === '||') return logicalChain(cx, node);
  // A string-LITERAL left operand of `*` is repetition (`"-" * 40`
  // is a ruler, never arithmetic — JS `*` would yield NaN). The
  // rule is literal-only: a dynamic left operand keeps JS `*`.
  if (isStrRepeat(node)) {
    mark(cx, node, '$self', () => {
      const left = wordOf(node[2]);
      mark(cx, node, 'left', () => (left !== undefined ? cx.b.emit(left) : expr(cx, node[2])));
      cx.b.emit('.repeat(');
      mark(cx, node, 'right', () => expr(cx, node[3]));
      cx.b.emit(')');
    });
    return;
  }
  if (isChainLink(node)) return comparisonChain(cx, node);
  const spine = [node];
  while (extendsSpine(spine[spine.length - 1][2])) spine.push(spine[spine.length - 1][2]);
  const frames = [];
  for (let j = 0; j < spine.length; j++) {
    const n = spine[j];
    const f = { self: beginMark(cx, n, '$self'), left: false };
    frames.push(f);
    if (j < spine.length - 1) {
      cx.b.emit('(');
      f.left = beginMark(cx, n, 'left');
    }
  }
  const inner = spine[spine.length - 1];
  // JS forbids an unparenthesized unary expression as the LEFT
  // operand of `**`. The word-form unaries the operand context
  // emits bare (typeof, `not`, await, dammit) group here; symbol
  // unaries parse OUTSIDE the power and never reach this slot.
  const l = inner[2];
  const bareUnaryLeft = isNode(l) && (l[0] === '!' || l[0] === 'typeof' || l[0] === 'await' || isAwaitedCall(l));
  if (inner[0] === '**' && bareUnaryLeft) {
    cx.b.emit('(');
    operand(cx, inner, 'left', l);
    cx.b.emit(')');
  } else operand(cx, inner, 'left', l);
  for (let j = spine.length - 1; j >= 0; j--) {
    const n = spine[j];
    cx.b.emit(' ');
    mark(cx, n, 'operator', () => cx.b.emit(jsOp(n[0])));
    cx.b.emit(' ');
    operand(cx, n, 'right', n[3]);
    endMark(cx, frames[j].self);
    if (j > 0) {
      endMark(cx, frames[j - 1].left);
      cx.b.emit(')');
    }
  }
}

// A same-operator `&&`/`||` run emits FLAT — `a && b && c`, no
// grouping between links, the whole same-head tree collapsed,
// explicit parens included: `(a and b) and c` and `a and (b and
// c)` are the same associative program. Different-operator
// children group as ordinary operands (`(a && b) || c`); `??`
// never flattens — its pairs stay grouped. Iterative over the
// left spine like binary(); a same-head RIGHT child (explicit
// parens only, so never deep) flattens through expr() dispatch
// with the grouping suppressed.
function logicalChain(cx, node) {
  const op = node[0];
  const sameOp = (x) => isBinary(x) && x[0] === op;
  const spine = [node];
  while (sameOp(spine[spine.length - 1][2])) spine.push(spine[spine.length - 1][2]);
  const frames = [];
  for (let j = 0; j < spine.length; j++) {
    const n = spine[j];
    frames.push({
      self: beginMark(cx, n, '$self'),
      left: j < spine.length - 1 ? beginMark(cx, n, 'left') : false,
    });
  }
  const inner = spine[spine.length - 1];
  operand(cx, inner, 'left', inner[2]);
  for (let j = spine.length - 1; j >= 0; j--) {
    const n = spine[j];
    cx.b.emit(' ');
    mark(cx, n, 'operator', () => cx.b.emit(op));
    cx.b.emit(' ');
    if (sameOp(n[3])) grouped(cx, n, 'right', n[3], false);
    else operand(cx, n, 'right', n[3]);
    endMark(cx, frames[j].self);
    if (j > 0) endMark(cx, frames[j - 1].left);
  }
}

// The chained-comparison lowering: every link whose left
// child is an unparenthesized comparison becomes a conjunction
// sharing the middle operand — `a < b < c` emits
// `(a < b) && (b < c)`, longer chains nest left like any `&&`
// spine (`((a < b) && (b < c)) && (c < d)`). The shared middle
// operand evaluates ONCE: an atom (identifier, literal) re-emits
// verbatim — nothing user-visible can run between the two reads —
// while a node mid caches (ANY compound: re-evaluation is
// observable down to valueOf/toString coercion), assigning a
// hoisted temp at its original position; the next conjunct reads
// the temp (`(a < (_ref = f(b))) && (_ref < c)`).
// Marks: each link's $self covers its whole accumulated
// conjunction; the mid's re-emission (temp read included)
// re-marks the PREVIOUS link's `right` role — the
// one-to-many precedent; the synthesized `&&`s and parens sit
// between role marks as parent syntax.
function comparisonChain(cx, node) {
  // links[0] compares the chain's first two operands; each later
  // link shares its predecessor's right operand as its mid.
  const links = [node];
  while (isChainLink(links[links.length - 1])) links.push(links[links.length - 1][2]);
  links.reverse();
  const frames = [];
  for (let k = links.length - 1; k >= 1; k--) {
    const n = links[k];
    const self = beginMark(cx, n, '$self');
    cx.b.emit('(');
    frames[k] = { self, left: beginMark(cx, n, 'left') };
  }
  const first = links[0];
  const s0 = beginMark(cx, first, '$self');
  operand(cx, first, 'left', first[2]);
  cx.b.emit(' ');
  mark(cx, first, 'operator', () => cx.b.emit(jsOp(first[0])));
  cx.b.emit(' ');
  chainRight(cx, first, links[1]);
  endMark(cx, s0);
  for (let k = 1; k < links.length; k++) {
    const n = links[k];
    endMark(cx, frames[k].left);
    cx.b.emit(') && (');
    chainMid(cx, links[k - 1]);
    cx.b.emit(' ');
    mark(cx, n, 'operator', () => cx.b.emit(jsOp(n[0])));
    cx.b.emit(' ');
    chainRight(cx, n, links[k + 1]);
    cx.b.emit(')');
    endMark(cx, frames[k].self);
  }
}

// A link's right operand. When a FOLLOWING link shares it as mid
// and it is a node, it emits as the temp assignment (`(_ref =
// expr)` — the value flows through, so the comparison reads the
// same result); otherwise a plain operand.
function chainRight(cx, link, nextLink) {
  const rhs = link[3];
  if (nextLink !== undefined && isStruct(rhs)) {
    const temp = cx.temps.byNode.get(rhs);
    if (temp === undefined) {
      // The hoist walks skip this position (a param default, a
      // loop-variable default) — no let line exists to host the
      // temp, and emitting the operand twice is the silent double
      // evaluation the lowering forbids.
      throw positionedError(cx, rhs,
        'emitter: a chained comparison here cannot cache its middle operand for single evaluation ' +
        '(no enclosing scope hoist) — bind the middle operand to a variable first', link);
    }
    cx.b.emit('(');
    mark(cx, link, 'right', () => {
      cx.b.emit(`${temp} = `);
      expr(cx, rhs);
    });
    cx.b.emit(')');
    return;
  }
  operand(cx, link, 'right', rhs);
}

// A conjunct's left slot: the SECOND manifestation of the previous
// link's right operand — the cached temp when one exists, the
// re-emitted atom otherwise.
function chainMid(cx, prevLink) {
  const temp = cx.temps.byNode.get(prevLink[3]);
  if (temp !== undefined) {
    mark(cx, prevLink, 'right', () => cx.b.emit(temp));
    return;
  }
  operand(cx, prevLink, 'right', prevLink[3]);
}

// Postfix existence: `expr?` lowers to `expr != null` — one loose
// comparison covers both null and undefined.
export function existence(cx, node) {
  mark(cx, node, '$self', () => {
    operand(cx, node, 'value', node[2]);
    cx.b.emit(' != null');
  });
}

export function unary(cx, node) {
  const [op, , arg] = node;
  if (op === 'delete') rejectDeleteTarget(cx, node, arg);
  mark(cx, node, '$self', () => {
    mark(cx, node, 'operator', () => cx.b.emit(op));
    // Word operators need the separating space (`typeof x`,
    // `delete a.b`); symbols bind directly (`!x`, `-y`).
    if (/^[a-z]/.test(op)) cx.b.emit(' ');
    if (op === 'delete') asReference(cx, arg, () => operand(cx, node, 'operand', arg));
    else operand(cx, node, 'operand', arg);
  });
}

// `delete` takes a property reference that a delete can actually
// remove.
function rejectDeleteTarget(cx, node, operand) {
  const name = wordOf(operand);
  // A bare REACTIVE name is its own rejection class — no reading
  // exists for it at all.
  if (name !== undefined && isReactiveName(cx, name)) {
    throw positionedError(cx, node, `emitter: cannot delete the reactive variable '${name}' — \`delete ${name}.value\` would remove the container's accessor and silently kill the reactive`);
  }
  // Strict mode (all ES modules) makes `delete x` on a plain binding a
  // load-time SyntaxError, so it rejects where the target shape is
  // knowable. An optional reference (`delete o?.a`, `delete o?[k]`) is
  // a property reference: JavaScript answers true when the base is
  // nullish.
  if (!(isNode(operand) && ['.', '[]', '?.', 'optindex'].includes(operand[0]))) {
    throw positionedError(cx, node, "emitter: delete requires a property reference (delete obj.a / delete obj[k]) — deleting a plain binding is a strict-mode SyntaxError in modules");
  }
  // A negative-literal index reads through `.at(-n)` and a range
  // through `.slice()`: both are calls, so `delete` would answer true
  // and remove nothing.
  if ((operand[0] === '[]' || operand[0] === 'optindex') && (isRange(operand[3]) || negativeLiteralKey(operand[3]))) {
    const range = isRange(operand[3]);
    throw positionedError(cx, node, `emitter: delete cannot target a ${range ? 'range' : 'negative-literal index'} — it reads through a call (${range ? '.slice()' : '.at(-n)'}), so nothing would be deleted; use splice or a computed index`);
  }
}

// [op, {postfix?}, target] — prefix/postfix increment and decrement.
export function update(cx, node) {
  const [op, { postfix }, target] = node;
  checkNameWrite(cx, node, wordOf(target));
  checkExportedConstWrite(cx, node, target);
  checkImportWrite(cx, node, target);
  checkMemberWrite(cx, node, target);
  // An optional chain is not a JavaScript assignment reference —
  // `obj?.x++` has no valid emission; guard the update explicitly.
  if (optionalGuard(target) !== null) {
    throw positionedError(cx, node,
      "emitter: an optional chain cannot be an update target — no reference exists for `obj?.x++`; " +
      'guard it explicitly (`obj.x++ if obj?`)');
  }
  mark(cx, node, '$self', () => {
    if (postfix === true) {
      mark(cx, node, 'target', () => withTarget(cx, () => expr(cx, target)));
      mark(cx, node, 'operator', () => cx.b.emit(op));
    } else {
      mark(cx, node, 'operator', () => cx.b.emit(op));
      mark(cx, node, 'target', () => withTarget(cx, () => expr(cx, target)));
    }
  });
}

// ['in'|'of', {}, a, b] — the RELATION lowerings: `in` is membership
// (includes for arrays/strings, `in` otherwise); `of` is JS `in`.
export function relation(cx, node) {
  const [rawOp, , a, b] = node;
  // A negated relation (`not in`/`not of`/`not instanceof`) wraps
  // the WHOLE lowering: `!(…)` — never just the left operand.
  const negated = rawOp[0] === '!';
  const op = negated ? rawOp.slice(1) : rawOp;
  mark(cx, node, '$self', () => {
    if (negated) cx.b.emit('!(');
    // `key in {literal}`: the container is statically an object, so
    // the array/string membership lowering is dead — plain JS `in`.
    if (op === 'instanceof' || op === 'of' || (op === 'in' && isObjectShape(b))) {
      operand(cx, node, 'left', a);
      cx.b.emit(op === 'instanceof' ? ' instanceof ' : ' in ');
      operand(cx, node, 'right', b);
    } else if (isStruct(b)) {
      // A CONSTRUCTED container (a call, a member read, a literal
      // list) may carry side effects or getters — the inline
      // dispatch would evaluate it more than once, so the helper
      // call evaluates each operand exactly once.
      cx.face.tsMembershipHelper(cx);
      mark(cx, node, 'left', () => expr(cx, a));
      cx.b.emit(', ');
      mark(cx, node, 'right', () => expr(cx, b));
      cx.b.emit(')');
    } else {
      cx.b.emit('Array.isArray(');
      expr(cx, b);
      cx.b.emit(') || typeof ');
      expr(cx, b);
      cx.b.emit(" === 'string' ? ");
      expr(cx, b);
      cx.b.emit('.includes(');
      mark(cx, node, 'left', () => expr(cx, a));
      cx.b.emit(') : (');
      // The includes() slot is an argument; this one is an operand
      // of JavaScript's `in`, so a lower-precedence left side groups.
      const wrap = needsGrouping(a, 'operand');
      const left = () => {
        if (wrap) cx.b.emit('(');
        expr(cx, a);
        if (wrap) cx.b.emit(')');
      };
      cx.face.tsMemberKey(cx, () => expr(cx, b), left);
      cx.b.emit(' in ');
      mark(cx, node, 'right', () => expr(cx, b));
      cx.b.emit(')');
    }
    if (negated) cx.b.emit(')');
  });
}

// ['?:', {}, condition, then, else] — the condition emits bare (like an if
// condition); branches are operand positions that additionally group
// update expressions ((i--), (++i)).
//
// The chain: `x if a else y if b else z` parses LEFT-nested —
// ((x if a else y) if b else z), the then branch of each level being
// the level inside it — and reads the Python way, `a ? x : (b ? y :
// z)`. The chain re-associates at emission: each enclosing level's
// condition pairs with the inner level's else, and the outermost
// else closes it. Every mark stays on its own node. A parenthesized
// inner ternary is a value the author grouped and keeps its nesting,
// and an operator `?:` on either side ends the chain: `(c ? x : y)
// if d else e` and `c ? (x if d else e) : y` emit as they parse.
export function ternary(cx, node) {
  const chain = [node];
  let inner = node;
  while (isPostfixTernary(cx.stores, inner) && isPostfixTernary(cx.stores, inner[3]) && !inner[3].parenthesized) {
    inner = inner[3];
    chain.push(inner);
  }
  const hoists = ternaryHoists(inner, cx.stores);
  const branch = (owner, role, child) => {
    grouped(cx, owner, role, child, needsGrouping(child, 'operand') || isUpdate(child));
  };
  // A ternary CONDITION keeps its parens — bare, JS
  // right-associativity re-associates and changes the value.
  const condition = (owner) => grouped(cx, owner, 'condition', owner[2], isNode(owner[2]) && owner[2][0] === '?:');
  mark(cx, node, '$self', () => {
    if (hoists) {
      // The hoisted target is a WRITE — it routes through expr so a
      // reactive name unwraps (`count.value = (c ? … : …)`).
      expr(cx, inner[3][2]);
      cx.b.emit(' = (');
    }
    condition(inner);
    cx.b.emit(' ? ');
    branch(inner, 'then', hoists ? inner[3][3] : inner[3]);
    for (let i = chain.length - 2; i >= 0; i--) {
      cx.b.emit(' : (');
      condition(chain[i]);
      cx.b.emit(' ? ');
      branch(chain[i + 1], 'else', chain[i + 1][4]);
    }
    cx.b.emit(' : ');
    branch(chain[0], 'else', chain[0][4]);
    cx.b.emit(')'.repeat(chain.length - 1));
    if (hoists) cx.b.emit(')');
  });
}

// ["//", {}, left, right] — floor division: Math.floor(left / right).
export function floorDiv(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit('Math.floor(');
    operand(cx, node, 'left', node[2]);
    cx.b.emit(' ');
    mark(cx, node, 'operator', () => cx.b.emit('/'));
    cx.b.emit(' ');
    operand(cx, node, 'right', node[3]);
    cx.b.emit(')');
  });
}

// The seam both match lowerings share: close `toMatchable(`'s
// argument, then open `.match(`. No narrowing rides here, because
// `toMatchable` always answers a string; the coercion carries no
// multi-line guard — `^`/`$` across newlines are the regex's own /m
// business, exactly as in hand-written JS.
function matchReceiverClose(cx) {
  cx.b.emit(')');
  cx.b.emit('.match(');
}

// A regex-literal INDEX is a match read: `text[/re/]` is the whole
// match (or null), `text[/re/, n]` the nth capture — both spell
// `((_ = toMatchable(text).match(/re/)) && _[n])`, sharing the
// last-match binding with `=~`. The outer parens keep the whole
// guard one operand (`not x[/re/]` negates the READ, not the
// assignment).
export function regexIndex(cx, node, obj, regex, capture) {
  mark(cx, node, '$self', () => {
    cx.b.emit(`((_ = ${runtimeName(cx, 'toMatchable')}(`);
    mark(cx, node, 'object', () => expr(cx, obj));
    matchReceiverClose(cx);
    mark(cx, node, 'key', () => cx.b.emit(wordOf(regex)));
    cx.b.emit(')) && _[');
    if (capture === null) cx.b.emit('0');
    else mark(cx, node, 'capture', () => expr(cx, capture));
    cx.b.emit('])');
  });
}

// ["=~", {}, left, right] — the match operator: `text =~ /re/` emits
// `(_ = toMatchable(text).match(/re/))` — the match array or null,
// with `_` (the last-match binding, hoisted at the scope) holding
// it for later reads (`_[1]`). Deliberately NON-chaining: `a =~ b
// =~ c` would match the first RESULT against the second pattern —
// reject loudly.
export function matchOp(cx, node) {
  if (isNode(node[2]) && node[2][0] === '=~' && !node[2].parenthesized) {
    throw positionedError(cx, node, 'emitter: `=~` does not chain — `a =~ b =~ c` would match the first match RESULT against the second pattern (parenthesize: `(a =~ b) =~ c`, or split the matches)');
  }
  mark(cx, node, '$self', () => {
    cx.b.emit(`(_ = ${runtimeName(cx, 'toMatchable')}(`);
    mark(cx, node, 'left', () => expr(cx, node[2]));
    matchReceiverClose(cx);
    mark(cx, node, 'right', () => expr(cx, node[3]));
    cx.b.emit('))');
  });
}

// ["%%", {}, left, right] — true modulo (result carries the divisor's sign).
export function modulo(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit(MODULO + '(');
    mark(cx, node, 'left', () => expr(cx, node[2]));
    cx.b.emit(', ');
    mark(cx, node, 'right', () => expr(cx, node[3]));
    cx.b.emit(')');
  });
}

// The synthesized compounds (`//=`, `%%=`) spell their target twice
// (read + write). A plain-name target is the same binding twice —
// identical bytes, identical behavior. Native compound-assignment
// order — base, key, target read, RHS, write, each exactly once —
// comes from direct respelling: `t = open t mid v close` reads the
// property once (in the RHS) and writes it once (the LHS ref). A
// MEMBER or INDEX target whose object or computed key is not
// repeat-safe spells both manifestations through the node's plan
// temps, bound in a leading comma sequence. Hoisted temps (never an
// IIFE parameter) keep `yield`, `await`, and every control transfer
// in the source function's own context.
export function synthCompound(cx, node) {
  const [, , t] = node;
  checkNameWrite(cx, node, wordOf(t));
  checkExportedConstWrite(cx, node, t);
  checkImportWrite(cx, node, t);
  checkMemberWrite(cx, node, t);
  const member = isNode(t) && (t[0] === '.' || t[0] === '[]') && t.length === 4;
  const plan = member ? refPlan(cx, node) : null;
  if (member && plan.obj === null && !repeatSafeValue(cx, t[2])) {
    throw positionedError(cx, node, 'emitter: reference plan missing for a compound target with an impure object — a capture site the planner walk did not reach');
  }
  if (member && plan.key === null && t[0] === '[]' && !repeatSafeValue(cx, t[3])) {
    throw positionedError(cx, node, 'emitter: reference plan missing for a compound target with an impure key — a capture site the planner walk did not reach');
  }
  mark(cx, node, '$self', () => {
    const seq = member && (plan.obj !== null || plan.key !== null);
    if (seq) {
      cx.b.emit('(');
      emitPlanCaptures(cx, plan, t, false);
    }
    const ref = member ? planTarget(cx, plan, t, t) : t;
    synthRespell(cx, node, () => mark(cx, node, 'target', () => withTarget(cx, () => expr(cx, ref))));
    if (seq) cx.b.emit(')');
  });
}

// `target = Math.floor(target / value)` / `target = modulo(target,
// value)`: the respelling every synthesized compound takes, its
// `target` emitter writing once and reading once.
export function synthRespell(cx, node, target) {
  const floor = node[0] === '//=';
  target();
  cx.b.emit(' ');
  mark(cx, node, 'operator', () => cx.b.emit('='));
  cx.b.emit(' ');
  mark(cx, node, 'operator', () => {
    cx.b.emit(floor ? 'Math.floor(' : MODULO + '(');
    target();
    cx.b.emit(floor ? ' / ' : ', ');
    operand(cx, node, 'value', node[3]);
    cx.b.emit(')');
  });
}

// ["await", {}, value] — the value is an operand position (compound
// values group: `await (a && b)`; calls stay bare).
export function awaitExpr(cx, node) {
  renderSyncGuard(cx, node);
  mark(cx, node, '$self', () => {
    // The keyword's own row, off the operator role the grammar labels
    // on the AWAIT/DAMMIT token: verbatim-exact where the author
    // spelled `await`, a cover onto the `!` for the sugar spellings.
    // TS80007 reports on the generated keyword, and this row is what
    // its position resolves through — without it the innermost row is
    // the construct-wide cover, and a hint about one character lights
    // the whole expression. A synthetic await node has no role and
    // skips the mark (the emitter's mark() conditions on RoleStore).
    mark(cx, node, 'operator', () => cx.b.emit('await'));
    cx.b.emit(' ');
    operand(cx, node, 'value', node[2]);
  });
}

// ["do-iife", {}, fn] — immediate invocation: `(<fn>)(<args>)`. The
// function captures per-parameter arguments — an identifier
// param passes the enclosing binding of the same name (the
// loop-closure idiom), a default param passes its default value.
// Trailing default-only arguments drop: the default itself fires.
// Pattern, rest, and expansion params have no capture argument —
// rejected loudly.
export function doIife(cx, node) {
  const fn = node[2];
  if (!isFunc(fn)) {
    throw positionedError(cx, isStruct(fn) ? fn : node, 'emitter: `do` invokes a function literal (`do ->`, `do (x) ->`, `do (-> …)`); call any other value directly: `f()`', node);
  }
  mark(cx, node, '$self', () => {
    cx.b.emit('(');
    mark(cx, node, 'func', () => expr(cx, fn));
    cx.b.emit(')(');
    const params = fn[2];
    const args = params.map((p) => {
      // Typed params erase to their cores here too: `do (x: T) ->`
      // captures the enclosing `x`; a typed default passes its
      // default value. The capture argument is a READ of the
      // enclosing binding — a reactive name captures its current
      // VALUE (the expr path unwraps), and the param then shadows
      // it inside the body.
      const core = paramCore(p);
      if (wordOf(core) !== undefined) return () => expr(cx, core);
      if (isNode(core) && core[0] === 'default' && wordOf(paramCore(core[2])) !== undefined) return () => expr(cx, core[3]);
      throw positionedError(cx, p, 'emitter: do-IIFE parameters must be plain names or defaulted names — patterns and rests have no capture argument', node);
    });
    let live = params.length;
    while (live > 0 && isNode(params[live - 1]) && params[live - 1][0] === 'default') live--;
    args.slice(0, live).forEach((arg, i) => {
      if (i > 0) cx.b.emit(', ');
      arg();
    });
    cx.b.emit(')');
  });
}

// ["call", {await}, callee] standing alone: `f!`, the awaited call
// with no arguments.
export function dammit(cx, node) {
  renderSyncGuard(cx, node);
  const callee = node[2];
  mark(cx, node, '$self', () => {
    // The keyword rides the operator role (the labeled DAMMIT token) —
    // the same row awaitExpr records, for the same reason: TS80007's
    // position resolves to the `!`, not the construct.
    mark(cx, node, 'operator', () => cx.b.emit('await'));
    cx.b.emit(' ');
    if (isRubyNew(callee)) {
      mark(cx, callee, 'property', () => cx.b.emit('new'));
      cx.b.emit(' ');
      mark(cx, node, 'callee', () => rubyNewTarget(cx, callee));
    } else asReference(cx, callee, () => head(cx, node, 'callee', callee));
    cx.b.emit('()');
  });
}

// ["call", {opt, await}, callee, ...args] — optional call plus await. Bare
// `f?!` carries no arguments and calls with none, as dammit's `f!` does.
export function maybeDammit(cx, node) {
  renderSyncGuard(cx, node);
  // A constructor is never an optional callee. `?!` on `.new`
  // (`X.new?!`, `a.b.new?! 1`) would make the constructor one, which
  // JavaScript refuses. A method of the instance is an ordinary callee
  // (`X.new(1).go?!`).
  const callee = node[2];
  if (isRubyNew(callee)) {
    throw positionedError(cx, node,
      "emitter: maybe dammit has no reading on a constructor — `?!` on a construction would make the " +
      "constructor an optional callee; construct and await with `X.new!`");
  }
  mark(cx, node, '$self', () => {
    // The keyword's row maps to the labeled MAYBE_DAMMIT token — the `?!`
    // is this spelling's awaiting operator, the way `!` is dammit's.
    mark(cx, node, 'operator', () => cx.b.emit('await'));
    cx.b.emit(' ');
    head(cx, node, 'callee', callee);
    mark(cx, node, 'operator', () => cx.b.emit('?.'));
    argList(cx, node, true);
  });
}

// ["yield", {}, value|none] | ["yield-from", {}, value]
export function yieldExpr(cx, node) {
  renderSyncGuard(cx, node);
  if (cx.scopes.length <= 1) {
    throw positionedError(cx, node, "emitter: 'yield' outside a function");
  }
  mark(cx, node, '$self', () => {
    cx.b.emit(node[0] === 'yield-from' ? 'yield*' : 'yield');
    if (!isNone(node[2])) {
      cx.b.emit(' ');
      operand(cx, node, 'value', node[2]);
    }
  });
}

