// Value-usage lowerings (context-sensitive codegen).
//
// Statement constructs in expression position
// lower: if → ternary (or an inline-style IIFE when any branch holds
// multiple statements), try/switch → IIFE with returns pushed onto
// each tail, while/loop/for → accumulator IIFE collecting each
// iteration's last value. A statement that returns or writes such a
// construct lays it out in place instead. Generated IIFE scaffolding
// sits OUTSIDE role marks; branch/condition marks stay honest (cover
// rows over lowered forms — mappingKind by construction).

import { isList, isNode, isNone, wordOf } from '../sexpr.js';
import { CTRL_ALL } from './helpers.js';
import { branchStmts, ifBranches, ifIsSimple, inPlaceValue, isBlock, isComprehensionNode, isFunc, isIf, isLoopNode, statementOnly } from './tree.js';
import { annotationText, containsAwait, containsCtrl, containsReturn, containsYield, emitOperand, expr, grouped, isEffectDecl, isReactiveDecl, isReadonlyDecl, lexicallyBound, mark, needsGrouping, positionedError, repeatSafeValue, replSlot, statement, withTarget } from './core.js';
import { bareRewrite, effectBranchWrites, effectTailWrites, isSeededName } from './reactive.js';
import { inCtrl, liveScope, liveStmts, liveTemp, loopTempName } from './scope.js';
import { braceBlock, tryForm, tryStatement } from './control.js';
import { checkMatchSwitch, clauseDeclares, hasMatchArms, matchChain, switchStatement, whenChain } from './match.js';
import { checkChainedClauses, clauseHeader, comprehensionLoop, emitSetups, guardOpen, inLoop } from './loops.js';
import { checkWrite, sliceTarget } from './assign.js';
import { isComponentDecl } from './components.js';
import { returnGuard, stmtGuard } from './chains.js';
import { implicitReturn, implicitReturnCore } from './functions.js';

// The emission-path twin of branchStmts: the same statements, each erased one
// recording its zero-width rows at the current output position.
// `collectDecls` — passed by SLOTLESS lowerings (ternary arms) —
// queues the branch's type declarations for the enclosing statement
// list's flush (pendingTypeDecls) so the face never drops them.
function branchLive(cx, b, collectDecls = false) {
  const raw = branchRaw(b);
  if (collectDecls) cx.face.tsQueueTypeDecls(cx, raw);
  return liveStmts(cx, raw);
}

// A branch's statements, erased ones included: a block's, or the one
// a postfix [statement] list holds.
function branchRaw(b) {
  return isBlock(b) ? b.slice(2) : [b[0]];
}

// An `if` in value position: a ternary when ifIsSimple, else a value
// IIFE (async when it awaits) whose body is returnifyIf. Escapes
// (yield, return, bare break/continue) reject in the IIFE form.
export function valueIf(cx, node) {
  if (!ifIsSimple(node)) {
    // IIFE scaffolding is emitter-added syntax — it sits OUTSIDE the
    // $self mark, so the construct's cover anchor lands on the
    // `if` itself.
    const ind = cx.ind;
    rejectEscapes(cx, node);
    const isAsync = containsAwait(cx, node);
    cx.b.emit(isAsync ? 'await (async () => { ' : '(() => { ');
    mark(cx, node, '$self', () => returnifyIf(cx, node, ind));
    cx.b.emit(' })()');
    return;
  }
  mark(cx, node, '$self', () => ifTernary(cx, node));
}

// `cond ? then : else` for a ternary-shaped if; a missing else is
// `undefined`, an else-if nests as a parenthesized ternary.
export function ifTernary(cx, node) {
  const [, , cond, then, otherwise] = node;
  // Lowered-ternary conditions emit in 'value' context, which
  // self-parenthesizes compounds: `(n > 5) ? … : …`.
  // await conditions group in ternaries (`(await ok()) ? …`);
  // dammit conditions stay bare — the sugar's await surrounds a
  // complete call, which reads unambiguously.
  grouped(cx, node, 'condition', cond, needsGrouping(cond, 'operand') || (isNode(cond) && (cond[0] === 'await' || cond[0] === 'yield')));
  cx.b.emit(' ? ');
  ternaryArm(cx, node, 'then', branchLive(cx, then, true)[0]);
  cx.b.emit(' : ');
  if (isNone(otherwise)) {
    cx.b.emit('undefined');
  } else if (isIf(otherwise)) {
    // An else-if chain nests as a parenthesized ternary.
    mark(cx, node, 'else', () => {
      cx.b.emit('(');
      ifTernary(cx, otherwise);
      cx.b.emit(')');
    });
  } else {
    ternaryArm(cx, node, 'else', branchLive(cx, otherwise, true)[0]);
  }
}

// One ternary arm: `stmt` emitted as an operand under the `role` mark.
function ternaryArm(cx, node, role, stmt) {
  mark(cx, node, role, () => emitOperand(cx, stmt));
}

// A brace block whose LAST statement returns its value — the body
// shape shared by every returns-pushed lowering.
// `into` turns each return into a write of the target an assignment
// lays out in place (assignInPlace).
function returnBlock(cx, block, ind, effect = false, into = null) {
  const stmts = branchLive(cx, block);
  cx.b.emit('{\n');
  returnLines(cx, block, stmts, ind + 1, effect, into);
  cx.b.emit('  '.repeat(ind) + '}');
}

// A branch's lines at `ind`, the last returning its value. `stmts` is
// the branch's live statements, which the caller took where the
// erased ones' rows belong.
function returnLines(cx, block, stmts, ind, effect, into = null) {
  const pad = '  '.repeat(ind);
  cx.face.tsTypeDecls(cx, branchRaw(block), pad);
  stmts.forEach((stmt, i) => {
    cx.b.emit(pad);
    if (i === stmts.length - 1) implicitReturn(cx, stmt, ind, effect, into);
    else statement(cx, stmt, ind);
    cx.b.emit('\n');
  });
}

// An if/else-if chain at `ind` whose every branch returns its value
// (returnBlock). `effect`: effect-tail rules; `into`: write the value
// to that in-place target instead of returning it.
export function returnifyIf(cx, node, ind, effect = false, into = null) {
  const [, , cond, then, otherwise] = node;
  // The condition emits in 'value' context —
  // compound conditions arrive double-parenthesized: `if ((v > 0))`.
  cx.b.emit('if (');
  grouped(cx, node, 'condition', cond, needsGrouping(cond, 'operand'));
  cx.b.emit(') ');
  mark(cx, node, 'then', () => returnBlock(cx, then, ind, effect, into));
  if (!isNone(otherwise)) {
    cx.b.emit(' else ');
    if (isIf(otherwise)) returnifyIf(cx, otherwise, ind, effect, into);
    else mark(cx, node, 'else', () => returnBlock(cx, otherwise, ind, effect, into));
  }
}

// A construct used as a value is an expression: control never leaves
// it, whether its position lays it out in place or lowers it to a
// function, so a construct means the same everywhere.
export function rejectEscapes(cx, node) {
  if (cx.valueChecked.has(node)) return;
  // A ternary-shaped if is a value whose construct arms were each a
  // value of their own.
  if (isIf(node) && ifIsSimple(node)) {
    for (const branch of ifBranches(node)) {
      const arm = branchStmts(branch)[0];
      if (inPlaceValue(arm) !== null) rejectEscapes(cx, arm);
    }
  } else {
    if (isComprehensionNode(node)) checkChainedClauses(cx, node);
    rejectYield(cx, node);
    rejectCapturedCtrl(cx, node);
  }
  cx.valueChecked.add(node);
}

// Throws positioned when `node` contains a yield: a value lowering cannot suspend its generator.
export function rejectYield(cx, node) {
  if (containsYield(cx, node)) {
    throw positionedError(cx, node, 'emitter: yield cannot suspend a construct used as a value — restructure it as statements');
  }
}

// Returns { kind: 'return' | 'break' | 'continue', node } for the first
// such transfer in `stmt` (node is null for a bare break/continue
// word), or null. Nested functions, defs and classes are not entered.
// Control flow that would cross a value-lowering's IIFE: `return`
// anywhere (it would return from the generated function, not the
// enclosing one), and `break`/`continue` not bound by a loop (or,
// for break, a switch) INSIDE the construct — bare, they emit
// engine-invalid JavaScript.
// `want` narrows the search (the match-arm check asks for break
// alone). A statement `break`/`continue` is a bare word directly in
// a block, or the one-element node a postfix conditional wraps; the
// same word anywhere else is a member or key name (`obj.break()`,
// `{break: 1}`) and never counts.
export function findCapturedCtrl(stmt, want = CTRL_ALL) {
  let found = null;
  const walk = (n, loops, switches) => {
    if (found !== null || !Array.isArray(n) || wordOf(n) !== undefined) return;
    const head = isList(n) ? null : n[0];
    if (isFunc(n) || head === 'def' || head === 'class') return;
    if (head === 'return') { if (want.has('return')) found = { kind: 'return', node: n }; return; }
    const l = isLoopNode(n) || isComprehensionNode(n) ? loops + 1 : loops;
    const s = head === 'switch' ? switches + 1 : switches;
    const inBlock = head === 'block' || head === 'program' || head === 'try';
    const logical = head === '||' || head === '&&' || head === '??';
    // A list (a switch's cases, a postfix body) holds children only;
    // a node's children start after its head and attributes.
    for (let i = head === null ? 0 : 2; i < n.length; i++) {
      const el = n[i];
      const word = wordOf(el);
      const ctrl = word !== undefined ? (inBlock || (logical && i === 3) ? word : null)
        : isList(el) && el.length === 1 ? wordOf(el[0]) : null;
      if (ctrl === 'break' && want.has('break') && l + s === 0) { found = { kind: 'break', node: null }; return; }
      if (ctrl === 'continue' && want.has('continue') && l === 0) { found = { kind: 'continue', node: null }; return; }
      walk(el, l, s);
    }
  };
  walk(stmt, 0, 0);
  return found;
}

// Throws positioned when findCapturedCtrl finds a transfer that would
// leave the construct; skipped when containsCtrl says there is none.
function rejectCapturedCtrl(cx, node) {
  const hit = containsCtrl(cx, node) ? findCapturedCtrl(node) : null;
  if (hit !== null) {
    throw positionedError(cx, hit.node ?? node,
      `emitter: '${hit.kind}' cannot leave a construct used as a value — restructure it as statements`, node);
  }
}

// A `try` in value position: a value IIFE (async when it awaits) whose
// body is tryBranches. Rejects escapes first.
export function valueTry(cx, node) {
  const ind = cx.ind;
  rejectEscapes(cx, node);
  cx.b.emit(containsAwait(cx, node) ? 'await (async () => { ' : '(() => { ');
  tryBranches(cx, node, ind);
  cx.b.emit(' })()');
}

// The try with every branch returning its value: the body of the
// value form's IIFE, and the whole of a tail-position try, which
// returns from the enclosing function in place. A handler-less try
// gains `catch {}`, so the value is the body's result or undefined on
// throw.
export function tryBranches(cx, node, ind, effect = false, into = null) {
  tryForm(cx, node, ind, (body) => returnBlock(cx, body, ind, effect, into), () => cx.b.emit(' catch {}'),
    (body) => returnLines(cx, body, branchLive(cx, body), ind + 1, effect, into));
}

// A `switch` in value position: a value IIFE (async when it awaits)
// whose body is switchArms. Rejects escapes first.
export function valueSwitch(cx, node, effect = false) {
  rejectEscapes(cx, node);
  cx.b.emit(containsAwait(cx, node) ? 'await (async () => { ' : '(() => { ');
  mark(cx, node, '$self', () => switchArms(cx, node, cx.ind, effect));
  cx.b.emit(' })()');
}

// A switch whose every arm returns its value: the body of a value
// switch's IIFE, or a function's tail statement.
export function switchArms(cx, node, ind, effect, into = null) {
  const [, , subject, cases, dflt] = node;
  const pad = '  '.repeat(ind);
  const arm = (body) => returnBlock(cx, body, ind, effect, into);
  if (hasMatchArms(cases)) {
    checkMatchSwitch(cx, node);
    matchChain(cx, node, ind, arm);
  } else if (!isNone(subject)) {
    liveScope(cx, () => {
      cx.b.emit('switch (');
      mark(cx, node, 'subject', () => expr(cx, subject));
      cx.b.emit(') {\n');
      for (const when of cases) {
        const [, , conditions, body] = when;
        const braced = clauseDeclares(cx, body);
        conditions.forEach((c, i) => {
          cx.b.emit(`${pad}  case `);
          expr(cx, c);
          cx.b.emit(braced && i === conditions.length - 1 ? ': {\n' : ':\n');
        });
        returnCaseBody(cx, body, ind, effect, braced, into);
      }
      if (!isNone(dflt)) {
        const braced = clauseDeclares(cx, dflt);
        cx.b.emit(`${pad}  default:${braced ? ' {' : ''}\n`);
        returnCaseBody(cx, dflt, ind, effect, braced, into);
      }
      cx.b.emit(`${pad}}`);
    }, 'switch');
  } else {
    whenChain(cx, cases, dflt, arm);
  }
}

// A case clause whose tail returns its value; a tail that can finish
// breaks the clause itself.
function returnCaseBody(cx, body, ind, effect, braced = false, into = null) {
  inCtrl(cx, () => {
    const stmts = branchLive(cx, body);
    returnLines(cx, body, stmts, ind + 2, effect, into);
    if (!tailLeaves(cx, stmts.at(-1), effect, into)) cx.b.emit('  '.repeat(ind + 2) + 'break;\n');
    if (braced) cx.b.emit('  '.repeat(ind + 1) + '}\n');
  }, false);
}

// Whether an arm's tail, as implicitReturn lowers it, always leaves the
// arm: returns, throws, or jumps. A tail it lowers to a statement — a
// loop, a guard, a declaration, a write with no value form, an effect
// write — can finish, and its arm then breaks itself rather than fall
// into the next case. Unsure answers false: a `break` after a return is
// unreachable, a missing one runs the next arm. Under `into` a value
// tail is a write, which finishes.
function tailLeaves(cx, stmt, effect, into = null) {
  if (stmt === undefined) return false;
  const word = wordOf(stmt);
  if (word !== undefined) return into === null ? word !== 'debugger' : word === 'break' || word === 'continue';
  const h = stmt[0];
  if (h === 'return' || h === 'throw') return true;
  if (into !== null) return false;
  if (effect && (effectTailWrites(cx, stmt) || effectBranchWrites(cx, stmt))) return false;
  if (isIf(stmt)) {
    if (ifIsSimple(stmt)) return true;
    if (isNone(stmt[4])) return false;
    const last = (b) => branchStmts(b).at(-1);
    const rest = isIf(stmt[4]) ? stmt[4] : last(stmt[4]);
    return tailLeaves(cx, last(stmt[3]), effect) && tailLeaves(cx, rest, effect);
  }
  if (h === 'try' || h === 'switch') return false;
  if (h === 'while' || (h === 'loop' && stmt[1].over === 'forever')) return false;
  if (returnGuard(stmt) || stmtGuard(stmt)) return false;
  if (h === '=' && stmt[1].void !== true && (returnGuard(stmt[3]) || stmtGuard(stmt[3]) ||
      sliceTarget(stmt[2]) !== null)) return false;
  if (isReactiveDecl(cx, stmt) || isReadonlyDecl(cx, stmt)) return false;
  if (isEffectDecl(cx, stmt) && !isNone(stmt[2])) return false;
  return true;
}

// The loop header for a value/tail-position accumulator: emits the
// header (no brace) and returns { body, guard, setups }: the body, the
// guard (a none node when absent) and the body-top setup emitters the
// caller lays out. `while`, `loop`, `loop n` and clause loops each
// emit their own header form.
export function loopHeader(cx, node, pad = null) {
  if (node[0] === 'while') {
    cx.b.emit('while (');
    mark(cx, node, 'condition', () => expr(cx, node[2]));
    cx.b.emit(')');
    return { body: node[4], guard: node[3], setups: [] };
  }
  const { over } = node[1];
  if (over === 'forever') {
    cx.b.emit('while (true)');
    return { body: node[6], guard: node[5], setups: [] };
  }
  if (over === 'times') {
    // `loop n` — n iterations, `it` bound as the counter. The count
    // evaluates ONCE: a pure count reads inline in the header test;
    // an impure one binds beside the counter.
    const count = node[3];
    const pure = repeatSafeValue(cx, count);
    const ref = pure ? null : liveTemp(cx, '_n');
    cx.b.emit('for (let it = 0');
    if (ref !== null) {
      cx.b.emit(`, ${ref} = `);
      mark(cx, node, 'count', () => expr(cx, count));
    }
    cx.b.emit('; it < ');
    if (ref !== null) cx.b.emit(ref);
    else mark(cx, node, 'count', () => expr(cx, count));
    cx.b.emit('; it++)');
    return { body: node[6], guard: node[5], setups: [] };
  }
  const setups = clauseHeader(cx, node, node, pad);
  return { body: node[6], guard: node[5], setups };
}

// The statements of a collecting loop body at `ind`+1: each runs as a
// statement and the last pushes its value into `into` (accumulateTail),
// unless it is a statement-only form or carries control flow.
export function accumulateBody(cx, body, ind, into) {
  const stmts = branchLive(cx, body);
  const pad = '  '.repeat(ind + 1);
  cx.face.tsTypeDecls(cx, branchRaw(body), pad);
  stmts.forEach((stmt, i) => {
    cx.b.emit(pad);
    if (i < stmts.length - 1 || !accumulateTail(cx, stmt, ind + 1, into)) {
      statement(cx, stmt, ind + 1);
      if (isLoopNode(stmt)) cx.b.emit(';');
    }
    cx.b.emit('\n');
  });
}

// A collecting body's tail at `ind`, pushing its value into `into`;
// false when the tail stays a plain statement. A tail construct lays
// out in place: a loop or comprehension collects into its own temp,
// which pushes, and each arm of an if, try or switch pushes its own
// tail. Control flow a push cannot carry keeps the tail a statement:
// a loop's `return`, any other value's break/continue/return; an arm
// that jumps stays the jump.
function accumulateTail(cx, stmt, ind, into) {
  const kind = inPlaceValue(stmt);
  if (kind === 'collect') {
    if (isLoopNode(stmt) ? containsReturn(cx, stmt) : containsCtrl(cx, stmt)) return false;
    rejectEscapes(cx, stmt);
    collectInto(cx, stmt, ind, (acc) => cx.b.emit(`${into}.push(${acc});`));
    return true;
  }
  const ctrl = containsCtrl(cx, stmt);
  if (kind === null && !(ctrl && isIf(stmt))) {
    if (statementOnly(stmt) || ctrl) return false;
    cx.b.emit(`${into}.push(`);
    emitOperand(cx, stmt);
    cx.b.emit(');');
    return true;
  }
  if (!ctrl) rejectEscapes(cx, stmt);
  if (isIf(stmt)) {
    mark(cx, stmt, '$self', () => accumulateIf(cx, stmt, ind, into));
  } else if (stmt[0] === 'switch') {
    switchStatement(cx, stmt, ind, into);
  } else if (isNone(stmt[4])) {
    // A try with no finally (its slot 4): each branch pushes directly.
    tryStatement(cx, stmt, ind, into);
  } else {
    // A finally runs after a branch's push and may throw or jump past
    // it: the branches collect into a temp the loop takes only once
    // the whole try completes.
    const pad = '  '.repeat(ind);
    const tmp = loopTempName(cx, '_try');
    cx.temps.used.add(tmp);
    cx.b.emit(`const ${tmp} = [];\n${pad}`);
    tryStatement(cx, stmt, ind, tmp);
    cx.b.emit(`\n${pad}${into}.push(...${tmp});`);
  }
  return true;
}

// A tail `if` of an accumulating loop body, every arm accumulating.
function accumulateIf(cx, node, ind, into) {
  const [, , cond, then, otherwise] = node;
  cx.b.emit('if (');
  grouped(cx, node, 'condition', cond, needsGrouping(cond, 'operand'));
  cx.b.emit(') ');
  mark(cx, node, 'then', () => accumulateBlock(cx, then, ind, into));
  if (!isNone(otherwise)) {
    cx.b.emit(' else ');
    if (isIf(otherwise)) accumulateIf(cx, otherwise, ind, into);
    else mark(cx, node, 'else', () => accumulateBlock(cx, otherwise, ind, into));
  } else {
    accumulateMissingArm(cx, ind, into);
  }
}

// A collecting branch with no else arm collects `undefined`, as the
// same branch in value position yields.
export function accumulateMissingArm(cx, ind, into) {
  cx.b.emit(' else {\n' + '  '.repeat(ind + 1) + `${into}.push(undefined);\n` + '  '.repeat(ind) + '}');
}

// `{ … }` around accumulateBody.
export function accumulateBlock(cx, block, ind, into) {
  cx.b.emit('{\n');
  accumulateBody(cx, block, ind, into);
  cx.b.emit('  '.repeat(ind) + '}');
}

// A statement-position comprehension whose value is unused: a plain
// loop, guard as a wrapping if. The statement semicolon belongs to
// the caller — a function body's direct statements carry none.
export function plainLoopComprehension(cx, node, ind) {
  const [, , loopBody, clause] = node;
  const guard = clause[5];
  const pad = '  '.repeat(ind);
  inLoop(cx, node, () => mark(cx, node, '$self', () => {
    const setups = clauseHeader(cx, node, clause, pad);
    cx.b.emit(' {\n');
    let inner = `${pad}  `;
    emitSetups(cx, setups, inner);
    if (!isNone(guard)) {
      cx.b.emit(inner);
      guardOpen(cx, guard);
      inner += '  ';
    }
    cx.b.emit(inner);
    statement(cx, loopBody, ind + (isNone(guard) ? 1 : 2));
    cx.b.emit('\n');
    if (!isNone(guard)) cx.b.emit(`${pad}  }\n`);
    cx.b.emit(`${pad}}`);
  }));
}

// Tail-position for-loops accumulate INLINE with `_result`
// (no IIFE inside a function body).
// The accumulator's `const` lands in the block that holds the loop,
// and the loop's `return` ends that block — except in a case clause,
// whose block is the whole switch: there the name stays reserved
// until the switch closes, so a later clause's tail loop mints its own.
export function returnifyLoop(cx, node, ind, into = null) {
  collectInto(cx, node, ind, (acc) => (into === null ? cx.b.emit(`return ${acc};`) : intoWrite(cx, into, `${acc};`)));
}

// A loop collecting into a fresh temp, then `finish(acc)` returning or
// writing it. The temp of a statement's loop (`owner`) or of a case
// clause's stays reserved until the enclosing block closes, so a later
// collection in the block mints its own.
export function collectInto(cx, node, ind, finish, owner = null) {
  const pad = '  '.repeat(ind);
  const held = owner !== null || cx.liveKinds.at(-1) === 'switch' ? liveTemp(cx, '_result') : null;
  inLoop(cx, node, () => {
    const acc = held ?? liveTemp(cx, '_result');
    cx.b.emit(`const ${acc} = [];\n${pad}`);
    if (owner === null) collectLoop(cx, node, ind, acc);
    else mark(cx, owner, 'value', () => collectLoop(cx, node, ind, acc));
    cx.b.emit(`\n${pad}`);
    finish(acc);
  });
}

// The loop (a comprehension or a source/while/loop node) at `ind`,
// pushing each iteration's value into the array `acc`.
export function collectLoop(cx, node, ind, acc) {
  if (isComprehensionNode(node)) {
    mark(cx, node, '$self', () => comprehensionLoop(cx, node, ind, null, acc));
    return;
  }
  const pad = '  '.repeat(ind);
  mark(cx, node, '$self', () => {
    const { body, guard, setups } = loopHeader(cx, node, pad);
    cx.b.emit(' {\n');
    const p1 = '  '.repeat(ind + 1);
    emitSetups(cx, setups, p1);
    if (!isNone(guard)) {
      cx.b.emit(p1);
      guardOpen(cx, guard);
      accumulateBody(cx, body, ind + 1, acc);
      cx.b.emit(`${p1}}\n`);
    } else {
      accumulateBody(cx, body, ind, acc);
    }
    cx.b.emit(`${pad}}`);
  });
}

// ---- Value constructs laid out in place ---------------------------
//
// A construct whose value one statement returns or writes lays out as
// statements, sparing the value IIFE an operand needs.

// `return <construct>` laid out in place: node is the return, node[2]
// its inPlaceValue construct ('arms' returns from each arm, 'collect'
// collects then returns).
export function returnInPlace(cx, node, ind) {
  const value = node[2];
  rejectEscapes(cx, value);
  mark(cx, node, '$self', () => {
    if (inPlaceValue(value) === 'arms') implicitReturnCore(cx, value, ind, false, null);
    else collectInto(cx, value, ind, (acc) => cx.b.emit(`return ${acc};`), node);
  });
}

// Whether the statement `x = <construct>` lays out in place: x is a
// plain local binding, and a pin probe needs the write's value as one
// expression. Arms write x itself, so they need
// the write that declares x, which analysis lets declare bare
// (splitDeclares): a reassignment's arms would change x before a
// finally or a switch break the value form runs first.
export function inPlaceAssign(cx, node) {
  const [, attrs, target, value] = node;
  const kind = inPlaceValue(value);
  if (kind === null || attrs.void === true || !isNode(target) || target[0] !== 'name') return false;
  const name = target[2];
  if (cx.pinWrites.has(node) || annotationText(cx, node) !== null ||
      bareRewrite(cx, name) !== null || isSeededName(cx, name) || !lexicallyBound(cx, name)) return false;
  return kind === 'collect' || (cx.splitDeclares.has(node) && branchAssignable(cx, value));
}

// Emits `x = <construct>` in place (declaring `let x` first for arms,
// or collecting then writing for loops). Returns false, emitting
// nothing, when inPlaceAssign refuses: the statement then takes the
// value form.
export function assignInPlace(cx, node, ind) {
  if (!inPlaceAssign(cx, node)) return false;
  const [, , target, value] = node;
  const declares = cx.declaresInPlace.has(node);
  checkWrite(cx, node, target);
  rejectEscapes(cx, value);
  const pad = '  '.repeat(ind);
  const into = { node };
  if (inPlaceValue(value) === 'collect') {
    // x takes the finished collection: a partial one is never visible
    // after a throw or across an await, and the checker types x from
    // the collection's evolved type (an empty array declaration types
    // `any[]` at that declaration).
    mark(cx, node, '$self', () => collectInto(cx, value, ind, (acc) => intoWrite(cx, into, `${acc};`, declares), node));
  } else {
    cx.b.emit('let ');
    intoTarget(cx, into);
    cx.b.emit(`;\n${pad}`);
    mark(cx, node, '$self', () => mark(cx, node, 'value', () => implicitReturnCore(cx, value, ind, false, into)));
  }
  if (cx.options.repl && node === cx.lastProgramStmt) cx.b.emit(`\n${pad}const ${replSlot(cx)} = ${target[2]};`);
  return true;
}

// The assignment target of an in-place write, under its `target` role.
function intoTarget(cx, into) {
  mark(cx, into.node, 'target', () => withTarget(cx, () => expr(cx, into.node[2])));
}

// `[let ]target = value` for an in-place target `into` ({ node }, the
// assignment). `declares` prefixes `let` and the inline annotation; the
// caller supplies the closing `;` inside `value`.
export function intoWrite(cx, into, value = '', declares = false) {
  if (declares) cx.b.emit('let ');
  intoTarget(cx, into);
  if (declares) cx.face.tsInlineAnnotation(cx, into.node);
  cx.b.emit(` = ${value}`);
}

// An anonymous function or class written straight to a name takes
// that name, so a construct with one as a tail keeps the value form.
function branchAssignable(cx, x) {
  const tail = (b) => {
    const s = isNode(b) && !isBlock(b) ? b : branchStmts(b).at(-1);
    return s === undefined || construct(s);
  };
  const construct = (s) => {
    if (isIf(s)) return ifIsSimple(s) || (tail(s[3]) && (isNone(s[4]) || (isIf(s[4]) ? construct(s[4]) : tail(s[4]))));
    if (!isNode(s)) return true;
    if (s[0] === 'try') return tail(s[2]) && (isNone(s[3]) || tail(s[3][3]));
    if (s[0] === 'switch' && s.length === 5) return s[3].every((when) => tail(when[3])) && (isNone(s[4]) || tail(s[4]));
    return !(isFunc(s) || (s[0] === 'class' && isNone(s[2])) || isComponentDecl(cx, s));
  };
  return construct(x);
}

// A statement `if` / `else if` / `else` chain at `ind`; each branch is
// a braceBlock.
export function ifChain(cx, node, ind) {
  const [, , cond, then, tail] = node;
  cx.b.emit('if (');
  mark(cx, node, 'condition', () => expr(cx, cond));
  cx.b.emit(') ');
  mark(cx, node, 'then', () => braceBlock(cx, then, ind));
  if (!isNone(tail)) {
    cx.b.emit(' ');
    mark(cx, node, 'else', () => {
      cx.b.emit('else ');
      if (isIf(tail)) mark(cx, tail, '$self', () => ifChain(cx, tail, ind));
      else braceBlock(cx, tail, ind);
    });
  }
}

