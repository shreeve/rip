// Loops and comprehensions: loop bindings and their checks, for-in,
// for-of, for-as, guarded bodies and comprehension lowering.

import { isList, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { ASSIGNS } from './helpers.js';
import { countsRange, isComprehensionNode, isFunc, isSourceLoop, isUpdate, isBlock, writesBinding } from './tree.js';
import { referencesNames } from './walks.js';
import { containsAwait, emitLeaf, emitOperand, expr, grouped, hostGlobal, mark, needsGrouping, positionedError, positionedErrorAt, singleReadIterable, statement, withPattern } from './core.js';
import { renderSyncGuard, withBindings } from './reactive.js';
import { inCtrl, inScope, liveStmts, liveTemp, loopTempName, patternNames, runtimeName } from './scope.js';
import { braceBlock } from './control.js';
import { collectLoop, rejectEscapes } from './values.js';
import { paramCore } from './functions.js';

// A source loop is ["loop", {over}, vars, iterable, step, guard,
// body]; a comprehension's clause is the same node without a body.
// Loop variables are new bindings for the loop's whole emission —
// they shadow same-named reactive declarations (a frame per loop).
function loopBindingNames(cx, node) {
  if (isNode(node) && node[0] === 'loop' && node[1].over === 'times') {
    checkLoopCount(cx, node);
    return ['it'];
  }
  const clause = isSourceLoop(node) ? node : isComprehensionNode(node) ? node[3] : null;
  if (clause === null) return [];
  const vars = clause[2];
  // A loop that binds NO variable has no coherent emission — the
  // var-less ranged spelling (`for [1...3]`) reaches here with an
  // empty vars list and would otherwise compile to a for-of against
  // nothing. The repeat idiom takes a binding.
  if (vars.length === 0) {
    throw positionedError(cx, node, "emitter: a for loop binds no variable — spell a bare repeat with a binding (`for i in [1...3]`)");
  }
  if (clause[1].over === 'of') checkForOfPatternKey(cx, vars, clause[1].own === true);
  const names = [];
  for (const v of vars) patternNames(cx, v, names);
  checkLoopSource(cx, clause, names);
  checkLoopGuard(cx, clause[5], names);
  return names;
}

// A loop's emission: its variables bound (shadowing same-named
// reactive declarations) and its body inside the loop's control
// context and live scope.
export function inLoop(cx, node, fn) {
  withBindings(cx, loopBindingNames(cx, node), () => inCtrl(cx, fn));
}

// A guard runs every iteration, so a write to a loop variable there
// resets the loop instead of filtering it: `for i in [0...6] by 2 when
// (i = 1)` never ends.
function checkLoopGuard(cx, guard, names) {
  if (names.length === 0) return;
  const write = loopVarWrite(guard, new Set(names), (p) => patternNames(cx, p));
  if (write !== null) {
    throw positionedError(cx, write.node,
      `emitter: a loop guard cannot write the loop variable '${write.name}' — the guard runs every iteration, so the ` +
      "write resets the loop instead of filtering it; compare with '==', or assign in the body");
  }
}

// A loop's source and step evaluate once, as the loop starts, inside
// the scope of the names its `for (let …)` header declares, and a
// source the body re-reads (no `_ref` binds it first) also sits under
// the body's own `let`. Such a source or step cannot reach an outer
// binding of those names: a read lands in the temporal dead zone, or
// reads the loop's start value instead (`by x` steps by 0), and a write
// moves the loop (`by (i = 2)` starts at 2). Each rejects at the source
// or the step. A write to any loop variable from the step rejects too.
function checkLoopSource(cx, loop, names) {
  if (names.length === 0) return;
  const [, { over, own }, vars, source] = loop;
  const namesOf = (v) => patternNames(cx, v);
  const ranged = countsRange(loop);
  const step = over === 'in' && !isNone(loop[4]) ? loop[4] : null;
  let header, body = [];
  if (over === 'of') {
    const rereads = own === true || vars.length === 2;
    if (rereads && !singleReadIterable(cx, source)) return checkLoopStep(cx, loop, step, new Set(), names);
    header = namesOf(vars[0]);
    if (vars.length === 2) body = namesOf(vars[1]);
  } else if (over === 'in' && !ranged && (step !== null || vars.length === 2)) {
    header = vars.length === 2 ? namesOf(vars[1]) : [];
    if (singleReadIterable(cx, source)) body = namesOf(vars[0]);
  } else header = names;
  const hidden = [...header, ...body];
  const hit = hidden.find((n) => referencesNames(source, new Set([n]), cx.stores)) ??
    loopVarWrite(source, new Set(hidden), (p) => patternNames(cx, p))?.name;
  if (hit !== undefined) {
    throw loopPartError(cx, loop, source, ['iterable', 'object'],
      `emitter: the loop variable '${hit}' is read in its own source — the loop binds '${hit}' before ` +
      `its source evaluates, so the source cannot reach an outer '${hit}'; rename the loop variable`);
  }
  checkLoopStep(cx, loop, step, new Set(ranged ? names : header), names);
}

// `loop n` binds `it` as its counter before the count evaluates, so a
// count that reads `it` reads the counter (`loop it` runs zero times)
// and never an outer `it`. It rejects at the count.
function checkLoopCount(cx, loop) {
  const count = loop[3];
  if (!referencesNames(count, new Set(['it']), cx.stores)) return;
  throw loopPartError(cx, loop, count, ['count'],
    "emitter: a `loop` count cannot read 'it' — the loop binds 'it' as its counter before the count evaluates, " +
    "so the count cannot reach an outer 'it'; compute the count into another name first (`n = it` then `loop n`)");
}

// A step evaluates once, as the loop starts: it cannot write a loop
// variable (`names`) nor read one of the `header` names. Both reject
// positioned.
function checkLoopStep(cx, loop, step, header, names) {
  if (step === null) return;
  const write = loopVarWrite(step, new Set(names), (p) => patternNames(cx, p));
  if (write !== null) {
    throw positionedError(cx, write.node,
      `emitter: a loop step cannot write the loop variable '${write.name}' — the step evaluates once, as the loop ` +
      `starts, where '${write.name}' is already the loop's own binding, so the write moves the loop instead of ` +
      'computing its step; compute the step first and loop `by` that name', loop);
  }
  const read = [...header].find((n) => referencesNames(step, new Set([n]), cx.stores));
  if (read !== undefined) {
    throw loopPartError(cx, loop, step, ['step'],
      `emitter: a loop step cannot read the loop variable '${read}' — the step evaluates once, as the ` +
      `loop starts, where '${read}' is already the loop's own binding, not an outer '${read}'; compute the step into ` +
      'another name first');
  }
}

// An error positioned at the loop's first recorded role of `roles`,
// or at `part` itself.
function loopPartError(cx, loop, part, roles, message) {
  const id = cx.stores.idOf(loop);
  for (const role of id !== null ? roles : []) {
    const row = cx.stores.role(id, role);
    if (row === null) continue;
    if (typeof row.sourceStart === 'number') return positionedErrorAt(row.sourceStart, row.sourceEnd, message);
    break;
  }
  return positionedError(cx, part, message, loop);
}

// The first write to one of `names` inside an expression, with the
// written name. A closure writes the enclosing binding unless a
// parameter of its own shadows the name. `targetNames(p)` names what
// a pattern binds.
function loopVarWrite(x, names, targetNames) {
  if (names.size === 0) return null;
  if (isList(x)) {
    for (const el of x) {
      const hit = loopVarWrite(el, names, targetNames);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (!isStruct(x) || x[0] === 'class') return null;
  if (isFunc(x) || x[0] === 'def') {
    const params = isFunc(x) ? x[2] : x[3];
    const shadowed = new Set();
    for (const p of params) {
      const core = paramCore(p);
      for (const n of targetNames(core)) shadowed.add(n);
      const w = wordOf(p);
      if (w !== undefined) shadowed.add(w);
    }
    const live = new Set([...names].filter((n) => !shadowed.has(n)));
    return loopVarWrite(isFunc(x) ? x[3] : x[4], live, targetNames);
  }
  if (ASSIGNS.has(x[0]) && x.length === 4) {
    const w = wordOf(x[2]);
    const targets = w !== undefined ? [w] : targetNames(x[2]);
    const name = targets.find((n) => names.has(n));
    if (name !== undefined) return { node: x, name };
  }
  if (isUpdate(x) && names.has(wordOf(x[2]))) return { node: x, name: wordOf(x[2]) };
  for (let i = 2; i < x.length; i++) {
    const hit = loopVarWrite(x[i], names, targetNames);
    if (hit !== null) return hit;
  }
  return null;
}

// A for…of pattern KEY has no name, so the forms that read the key
// by name cannot lower it: the `own` hasOwn filter and a value
// binding's `obj[key]` index both reject. It runs ahead of the
// loop-variable checks, so it outranks them.
function checkForOfPatternKey(cx, vars, own) {
  if (!isStruct(vars[0])) return;
  if (own) {
    throw positionedError(cx, vars[0], "emitter: a for…of pattern key cannot combine with 'own' — the hasOwn filter reads the key by name (name the key and destructure the value slot)");
  }
  if (vars.length === 2) {
    throw positionedError(cx, vars[0], 'emitter: a for…of pattern key cannot combine with a value variable — the value binding indexes the object by the key name (name the key and destructure the value slot)');
  }
}

// The statement for-loops (in, of, as): the header is clauseHeader's,
// which every loop clause shares; a loop whose header leaves body-top
// setups (the value binding of an indexed, stepped, own or two-variable
// loop) lays its body out flat beneath them.
export function forLoop(cx, node, ind) {
  const [, { over }, , , step, guard, body] = node;
  inLoop(cx, node, () => mark(cx, node, '$self', () => {
    const setups = clauseHeader(cx, node, node, '  '.repeat(ind));
    if (setups.length === 0) {
      cx.b.emit(' ');
      guardedBlock(cx, body, guard, ind);
      return;
    }
    cx.b.emit(' {\n');
    if (over === 'in' && isNone(step)) {
      // The indexed loop keeps its body at the loop's indentation.
      const pad = '  '.repeat(ind + 1);
      emitSetups(cx, setups, pad);
      if (!isNone(guard)) {
        cx.b.emit(pad + 'if (');
        expr(cx, guard);
        cx.b.emit(') ');
        braceBlock(cx, body, ind + 1);
        cx.b.emit('\n');
      } else {
        bodyLines(cx, body, ind);
      }
      cx.b.emit('  '.repeat(ind) + '}');
      return;
    }
    emitSetups(cx, setups, '');
    flatBody(cx, body, guard, over === 'in' ? '    ' : '');
    cx.b.emit('}');
  }));
}

// Each body-top setup on its own line at `pad`.
export function emitSetups(cx, setups, pad) {
  for (const setup of setups) {
    cx.b.emit(pad);
    setup();
    cx.b.emit('\n');
  }
}

// Loop body at normal indentation, wrapping in the guard `if` when one
// exists (single-parenthesized in block loops).
function guardedBlock(cx, body, guard, ind) {
  if (isNone(guard)) {
    braceBlock(cx, body, ind);
    return;
  }
  cx.b.emit('{\n' + '  '.repeat(ind + 1) + 'if (');
  expr(cx, guard);
  cx.b.emit(') ');
  braceBlock(cx, body, ind + 1);
  cx.b.emit('\n' + '  '.repeat(ind) + '}');
}

// Unindented body lines (the stepped/own/kv loop quirk). A guard
// wraps the body in `if (…) {` — compound guards double-parenthesize —
// with the guarded body at guardBodyPad (4 spaces in stepped
// loops, none in of-loops) and the close at 2.
function flatBody(cx, body, guard, guardBodyPad) {
  const all = isBlock(body) ? body.slice(2) : [body];
  const stmts = liveStmts(cx, all);
  cx.face.tsTypeDecls(cx, all, '');
  if (!isNone(guard)) {
    guardOpen(cx, guard);
    for (const stmt of stmts) {
      cx.b.emit(guardBodyPad);
      statement(cx, stmt, 0);
      cx.b.emit('\n');
    }
    cx.b.emit('  }\n');
    return;
  }
  for (const stmt of stmts) {
    statement(cx, stmt, 0);
    cx.b.emit('\n');
  }
}

// Indented body lines following an injected let-binding line.
function bodyLines(cx, body, ind) {
  const all = isBlock(body) ? body.slice(2) : [body];
  const stmts = liveStmts(cx, all);
  cx.face.tsTypeDecls(cx, all, '  '.repeat(ind + 1));
  for (const stmt of stmts) {
    cx.b.emit('  '.repeat(ind + 1));
    statement(cx, stmt, ind + 1);
    cx.b.emit('\n');
  }
}

// A guard opening: `if (<guard>) {` — the guard is a value position
// (compounds group).
export function guardOpen(cx, guard) {
  cx.b.emit('if (');
  emitOperand(cx, guard);
  cx.b.emit(') {\n');
}

// A comprehension clause's opening: the header, the brace, the setups and
// the guard's `if (…) {`. Returns the indent of the body lines.
export function clauseOpen(cx, node, clause, pad) {
  const setups = clauseHeader(cx, node, clause, pad);
  cx.b.emit(' {\n');
  let inner = `${pad}  `;
  emitSetups(cx, setups, inner);
  if (!isNone(clause[5])) {
    cx.b.emit(inner);
    guardOpen(cx, clause[5]);
    inner += '  ';
  }
  return inner;
}

// A loop variable's declaring occurrence: a name, or a pattern.
function markLoopVar(cx, node, v) {
  mark(cx, node, 'vars', () => (wordOf(v) !== undefined ? emitLeaf(cx, v) : withPattern(cx, () => expr(cx, v), true)));
}

// One loop clause (a source loop, or a comprehension's clause): emits
// the `for (…)` header (no brace) and returns the body-top setup
// emitters — the hasOwn continue (own for-of), the value binding
// (two-variable for-of, indexed or stepped for-in) — one line each,
// indentation owned by the caller. `node` supplies role marks: the
// loop itself, or a comprehension, which carries no loop roles, so its
// marks fall back to plain emission.
export function clauseHeader(cx, node, clause, pad = null) {
  const { over } = clause[1];
  if (over === 'of') return ofHeader(cx, node, clause, pad);
  if (over === 'as') return asHeader(cx, node, clause);
  return inHeader(cx, node, clause);
}

// `for k of obj` → `for (let k in obj)`. Setups: the own-filter
// `if (!Object.hasOwn(obj, k)) continue;` and, for two variables, the
// value binding `let v = obj[k];`. An impure `obj` that setups re-read
// binds once to a `_ref` temp ahead of the header.
function ofHeader(cx, node, clause, pad) {
  const [, { own }, vars, iter] = clause;
  const markVar = (v) => markLoopVar(cx, node, v);
  // An impure object the own-filter or value line would re-read
  // binds once ahead of the header (the caller's pad restores the
  // line); a header-only read never needs it.
  const rereads = own === true || vars.length === 2;
  const it = rereads && !singleReadIterable(cx, iter) ? loopTempName(cx, '_ref') : null;
  if (it !== null) {
    // A scope-level const claims its name for the whole compile
    // (a for-header temp is reserved only while its loop emits).
    cx.temps.used.add(it);
    cx.b.emit(`const ${it} = `);
    mark(cx, node, 'object', () => expr(cx, iter));
    cx.b.emit(`;\n${pad ?? ''}`);
  }
  const ref = () => { if (it) cx.b.emit(it); else expr(cx, iter); };
  cx.b.emit('for (let ');
  markVar(vars[0]);
  cx.b.emit(' in ');
  if (it) cx.b.emit(it);
  else mark(cx, node, 'object', () => expr(cx, iter));
  cx.b.emit(')');
  const setups = [];
  if (own === true) {
    setups.push(() => {
      cx.b.emit(`if (!${hostGlobal(cx, 'Object')}.hasOwn(`);
      ref();
      cx.b.emit(`, ${wordOf(vars[0])})) continue;`);
    });
  }
  if (vars.length === 2) {
    setups.push(() => {
      cx.b.emit('let ');
      markVar(vars[1]);
      cx.b.emit(' = ');
      ref();
      cx.b.emit(`[${wordOf(vars[0])}];`);
    });
  }
  return setups;
}

// `for x as iter` → `for (let x of iter)` (`for await` when awaited).
// Exactly one variable; no setups.
function asHeader(cx, node, clause) {
  const [, { await: isAwait }, vars, iter] = clause;
  // ONE loop variable, enforced HERE because every for-as form —
  // statement, value/statement comprehension, accumulator IIFE,
  // tail accumulator — flows through this clause emitter: the
  // iterator protocol yields single values, so a second variable
  // would bind nothing and the emitted program would silently
  // read an unrelated outer binding.
  if (vars.length !== 1) {
    throw positionedError(cx, node, 'emitter: for-as takes ONE loop variable — the iterator protocol yields single values (destructure with a pattern instead)');
  }
  // An awaited for-as carries its await in a flag, not a node.
  if (isAwait === true) renderSyncGuard(cx, node);
  return forOfHeader(cx, node, vars[0], iter, isAwait === true);
}

// `for (let v of iter)`, `for await` when awaited; no setups.
function forOfHeader(cx, node, v, iter, isAwait = false) {
  cx.b.emit(isAwait ? 'for await (let ' : 'for (let ');
  markLoopVar(cx, node, v);
  cx.b.emit(' of ');
  mark(cx, node, 'iterable', () => expr(cx, iter));
  cx.b.emit(')');
  return [];
}

// for-in: ranged, indexed (a second loop variable or a step), or a
// plain for-of over the iterable.
function inHeader(cx, node, clause) {
  const [, , vars, iter] = clause;
  const step = isNone(clause[4]) ? null : clause[4];
  if (isStruct(vars[0]) && (countsRange(clause) || step !== null)) {
    throw positionedError(cx, node, 'emitter: pattern loop variables with ranges or BY steps are not supported yet');
  }
  if (countsRange(clause)) {
    rangedHeader(cx, node, (v) => markLoopVar(cx, node, v), vars, iter, step);
    return [];
  }
  if (step !== null || vars.length === 2) return [indexedHeader(cx, node, clause, step)];
  return forOfHeader(cx, node, vars[0], iter);
}

// Ranged for, every form. Direction: a literal step's sign decides
// (positive ascends, negative descends, zero rejects — it never
// advances); a variable step binds ONCE and the header tests its
// sign; with no step, two literal bounds decide statically and any
// variable bound ascends (`by -1` descends). Impure bounds bind once
// beside the counter. A second loop variable is the iteration index.
function rangedHeader(cx, node, markVar, vars, iter, step) {
  const [dots, , from, to] = iter;
  const cmpUp = dots === '..' ? '<=' : '<';
  const cmpDown = dots === '..' ? '>=' : '>';
  const signedText = (x) => numText(x) ??
    (isNode(x) && (x[0] === '+' || x[0] === '-') && x.length === 3 && numText(x[2]) !== null
      ? `${x[0] === '-' ? '-' : ''}${numText(x[2])}`
      : null);
  const literal = (x) => {
    const text = signedText(x);
    return text === null ? null : Number(text.replace(/_/g, ''));
  };
  const stepLit = step === null ? null : literal(step);
  if (stepLit === 0) {
    throw positionedError(cx, node, 'emitter: a BY step of 0 never advances the loop');
  }
  const fromLit = literal(from);
  const toLit = literal(to);
  const descends = step === null
    ? fromLit !== null && toLit !== null && fromLit > toLit
    : stepLit !== null && stepLit < 0;
  const v = wordOf(vars[0]);
  const idx = vars.length === 2 ? wordOf(vars[1]) : null;
  const toRef = toLit !== null || (singleReadIterable(cx, to) && !(step !== null && writesBinding(step))) ? null : liveTemp(cx, '_ref');
  const stepRef = step === null || stepLit !== null ? null : liveTemp(cx, '_step');
  cx.b.emit('for (let ');
  markVar(vars[0]);
  cx.b.emit(' = ');
  expr(cx, from);
  if (toRef !== null) { cx.b.emit(`, ${toRef} = `); expr(cx, to); }
  if (stepRef !== null) { cx.b.emit(`, ${stepRef} = `); mark(cx, node, 'step', () => expr(cx, step)); }
  if (idx !== null) { cx.b.emit(', '); markVar(vars[1]); cx.b.emit(' = 0'); }
  const toText = () => { if (toRef !== null) cx.b.emit(toRef); else expr(cx, to); };
  const advance = () => {
    if (stepRef !== null) cx.b.emit(`${v} += ${stepRef}`);
    else if (step === null) cx.b.emit(descends ? `${v}--` : `${v}++`);
    else {
      cx.b.emit(`${v} ${descends ? '-=' : '+='} `);
      mark(cx, node, 'step', () => cx.b.emit(String(Math.abs(stepLit))));
    }
    if (idx !== null) cx.b.emit(`, ${idx}++`);
  };
  cx.b.emit('; ');
  if (stepRef !== null) {
    cx.b.emit(`${stepRef} > 0 ? ${v} ${cmpUp} `);
    toText();
    cx.b.emit(` : ${v} ${cmpDown} `);
    toText();
  } else {
    cx.b.emit(`${v} ${descends ? cmpDown : cmpUp} `);
    toText();
  }
  cx.b.emit('; ');
  advance();
  cx.b.emit(')');
}

// An indexed for-in counts an index over its iterable — the second
// loop variable when the loop spells one (`for t, i in xs by -1`),
// `_i` otherwise — and returns the setup binding the first variable to
// the element. A LITERAL step's direction is static: positive literals
// ascend, `-`-literals walk DOWN from the end (an ascending header with
// a negative step would never terminate), and a zero literal rejects —
// it never advances the loop. Every OTHER step expression has runtime
// sign: it evaluates ONCE into `_step` and the header tests that sign,
// so both directions terminate and a zero step iterates nothing.
function indexedHeader(cx, node, clause, step) {
  const [, , vars, iter] = clause;
  const idx = vars.length === 2 ? wordOf(vars[1]) : liveTemp(cx, '_i');
  // The index name's DECLARING occurrence is a source variable only when the
  // loop spells one; every later `${idx}` in the header is emitter
  // arithmetic on that binding, not another read of the source.
  const declIdx = () => { if (vars.length === 2) markLoopVar(cx, node, vars[1]); else cx.b.emit(idx); };
  const posLit = numText(step) ?? (isNode(step) && step[0] === '+' && step.length === 3 ? numText(step[2]) : null);
  const negLit = isNode(step) && step[0] === '-' && step.length === 3 ? numText(step[2]) : null;
  if ((posLit ?? negLit) !== null && Number((posLit ?? negLit).replace(/_/g, '')) === 0) {
    throw positionedError(cx, node, 'emitter: a BY step of 0 never advances the loop');
  }
  // An impure iterable binds ONCE in the init; every later read
  // (bounds, element) uses the binding. So does one a step that writes
  // could change before its first read (`by (xs = ys; 1)`).
  const it = singleReadIterable(cx, iter) && !(step !== null && writesBinding(step)) ? null : liveTemp(cx, '_ref');
  const read = indexedReader(cx, node, clause);
  const bind = () => { if (it) { cx.b.emit(`${it} = `); read(); cx.b.emit(', '); } };
  const ref = () => { if (it) cx.b.emit(it); else read(); };
  if (step === null || posLit !== null) {
    cx.b.emit('for (let ');
    bind();
    declIdx();
    cx.b.emit(` = 0; ${idx} < `);
    ref();
    cx.b.emit('.length; ');
    if (step === null) {
      cx.b.emit(`${idx}++`);
    } else if (wordOf(step) === '1') {
      mark(cx, node, 'step', () => cx.b.emit(`${idx}++`));
    } else {
      cx.b.emit(`${idx} += `);
      // A `+`-headed literal step is a unary and groups as an
      // operand (`_i += (+2)`).
      grouped(cx, node, 'step', step, needsGrouping(step, 'operand'));
    }
  } else if (negLit !== null) {
    cx.b.emit('for (let ');
    bind();
    declIdx();
    cx.b.emit(' = ');
    ref();
    cx.b.emit(`.length - 1; ${idx} >= 0; `);
    if (negLit === '1') {
      mark(cx, node, 'step', () => cx.b.emit(`${idx}--`));
    } else {
      cx.b.emit(`${idx} += `);
      mark(cx, node, 'step', () => {
        cx.b.emit('(-');
        expr(cx, step[2]);
        cx.b.emit(')');
      });
    }
  } else {
    // The source evaluates before the step, as written.
    const stp = liveTemp(cx, '_step');
    cx.b.emit('for (let ');
    bind();
    cx.b.emit(`${stp} = `);
    mark(cx, node, 'step', () => expr(cx, step));
    cx.b.emit(', ');
    declIdx();
    cx.b.emit(` = ${stp} > 0 ? 0 : `);
    ref();
    cx.b.emit(`.length - 1; ${stp} > 0 ? ${idx} < `);
    ref();
    cx.b.emit(`.length : ${stp} < 0 && ${idx} >= 0; ${idx} += ${stp}`);
  }
  cx.b.emit(')');
  return () => {
    cx.b.emit('let ');
    markLoopVar(cx, node, vars[0]);
    cx.b.emit(' = ');
    ref();
    cx.b.emit(`[${idx}];`);
  };
}

// The emitter for one read of an indexing header's iterable (`for k,
// v in xs`, `for x in xs by n`).
function indexedReader(cx, node, clause) {
  return cx.face.tsIndexedReader(cx, node, clause) ?? (() => expr(cx, clause[3]));
}

// A loop or a ["comprehension", {}, value, clause] as a value: an IIFE
// collecting into an array. `keySpec` (a key, or a {expr, pair,
// keyNode} record marking its pair) builds an object comprehension's
// object instead, one own data property per pair.
export function collectValue(cx, node, ind, keySpec = null) {
  inLoop(cx, node, () => {
    const p1 = '  '.repeat(ind + 1);
    rejectEscapes(cx, node);
    cx.b.emit(containsAwait(cx, node) ? 'await (async () => {\n' : '(() => {\n');
    const acc = liveTemp(cx, 'result');
    cx.b.emit(`${p1}const ${acc} = ${keySpec === null ? '[]' : '{}'};\n${p1}`);
    if (keySpec === null) collectLoop(cx, node, ind + 1, acc);
    else mark(cx, node, '$self', () => comprehensionLoop(cx, node, ind + 1, keySpec, acc));
    cx.b.emit(`\n${p1}return ${acc};\n${'  '.repeat(ind)}})()`);
  });
}

// A comprehension's loop at `ind`, collecting into `acc`: the clause
// header where the caller stands, through the loop's closing brace.
export function comprehensionLoop(cx, node, ind, keySpec, acc) {
  const [, , valueExpr, clause] = node;
  const guard = clause[5];
  // The value is an operand position either way (compounds group),
  // with the grouping outside its mark.
  const wrapValue = needsGrouping(valueExpr, 'operand') || isUpdate(valueExpr);
  const emitValue = () => {
    if (wrapValue) cx.b.emit('(');
    mark(cx, node, 'value', () => expr(cx, valueExpr));
    if (wrapValue) cx.b.emit(')');
  };
  const keyExpr = keySpec?.expr ?? keySpec;
  const pad = '  '.repeat(ind);
  const inner = clauseOpen(cx, node, clause, pad);
  if (keyExpr === null) {
    cx.b.emit(`${inner}${acc}.push(`);
    emitValue();
    cx.b.emit(');\n');
  } else {
    // Every dynamic key materializes as an OWN data property: a
    // '__proto__' key or inherited setter must never intercept the
    // write. The intrinsic seam performs ToPropertyKey exactly once
    // and yields the resulting string or symbol before the value
    // evaluates, without resolving capturable source bindings.
    const kt = liveTemp(cx, '_k');
    const vt = liveTemp(cx, '_v');
    cx.b.emit(`${inner}const ${kt} = ${runtimeName(cx, '__toPropertyKey')}(`);
    // A string key is an identifier read (it routes through expr,
    // so a reactive key unwraps — `result[count.value]`;
    // loop variables are frame-bound and stay bare); a node
    // key is the dynamicKey's inner expression.
    const emitKey = () => emitOperand(cx, keyExpr);
    if (keySpec?.pair !== undefined) {
      if (keySpec.keyNode !== null) {
        mark(cx, keySpec.pair, 'key', () =>
          mark(cx, keySpec.keyNode, '$self', () =>
            mark(cx, keySpec.keyNode, 'key', emitKey)));
      } else {
        mark(cx, keySpec.pair, 'key', emitKey);
      }
    } else emitKey();
    cx.b.emit(`), ${vt} = `);
    emitValue();
    cx.b.emit(';\n');
    cx.b.emit(`${inner}${runtimeName(cx, '__defineOwnDataProperty')}(${acc}, ${kt}, ${vt});\n`);
  }
  if (!isNone(guard)) cx.b.emit(`${pad}  }\n`);
  cx.b.emit(`${pad}}`);
}

// Chained clauses nest: `v for a in as for b in bs` parses as
// `(v for a in as) for b in bs`, so the LAST clause is the outer
// loop. A later clause that reads a name only an earlier clause binds
// therefore reads it unbound — the spelling of someone expecting the
// clauses to flatten in written order. Independent clauses build the
// nested array they say.
export function checkChainedClauses(cx, node) {
  const [, , chained, clause] = node;
  if (!isComprehensionNode(chained) || chained.parenthesized) return;
  const earlier = [];
  for (let c = chained; isComprehensionNode(c) && !c.parenthesized; c = c[2]) {
    earlier.push(...loopBindingNames(cx, c));
  }
  const reads = new Set();
  bareReads(cx, clause[3], reads);
  bareReads(cx, clause[4], reads);
  bareReads(cx, clause[5], reads);
  const own = new Set(loopBindingNames(cx, node));
  const unbound = earlier.find((name) => reads.has(name) && !own.has(name) && !inScope(cx, name));
  if (unbound !== undefined) {
    throw positionedError(cx, node,
      `emitter: this clause reads '${unbound}', which only the clause written before it binds — chained clauses nest with the ` +
      `LAST one outermost, so '${unbound}' is unbound here. For one flat list, write one \`for\` per comprehension, ` +
      'outer loop last, and `.flat()` the result');
  }
}

// The bare identifiers an expression reads in ITS OWN scope: a
// member's property name and an object key are not reads, a call's
// head is, and a nested function keeps its own.
function bareReads(cx, n, out = new Set()) {
  const w = wordOf(n);
  if (w !== undefined) { out.add(w); return out; }
  if (isList(n)) {
    for (const el of n) bareReads(cx, el, out);
    return out;
  }
  if (!isNode(n) || isFunc(n) || n[0] === 'def' || n[0] === 'class') return out;
  const head = n[0];
  if ((head === '.' || head === '?.') && n.length === 4) return bareReads(cx, n[2], out);
  if (head === ':' && n.length === 4) return bareReads(cx, n[3], out);
  for (let k = 2; k < n.length; k++) bareReads(cx, n[k], out);
  return out;
}

// The object-comprehension rule: an object whose ONLY pair's value is
// a FOR-OF comprehension IS the comprehension, building an object
// keyed by the pair key (`{k: v for k, v of src}` → result[k] = v).
// The object form exists for `of` clauses only; a for-in
// value stays a plain pair.
export function objectComprehension(node) {
  if (node.length !== 3) return null;
  const pair = node[2];
  if (!isNode(pair) || pair[0] !== ':' || pair[1].void === true || pair[1].shorthand === true) return null;
  const keyOk = wordOf(pair[2]) !== undefined || (isNode(pair[2]) && pair[2][0] === 'dynamicKey');
  if (!keyOk || !isComprehensionNode(pair[3]) || pair[3][3][1].over !== 'of') return null;
  return pair;
}


// The text of a numeric literal word, or null.
const numText = (x) => {
  const w = wordOf(x);
  return w !== undefined && /^[0-9.]/.test(w) ? w : null;
};
