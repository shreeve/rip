// Switch statements and match arms.

import { isIdentifierName } from '../ident.js';
import { isNode, isNone, mkCall, mkNode, mkLeaf, wordOf } from '../sexpr.js';
import { CTRL_BREAK } from './helpers.js';
import { isMatchArm, isBlock } from './tree.js';
import { containsCtrl, emitOperand, expr, mark, positionedError, repeatSafeValue, statement } from './core.js';
import { resolveBareRead } from './reactive.js';
import { inCtrl, liveScope, liveStmts, loopTempName } from './scope.js';
import { braceBlock } from './control.js';
import { accumulateBlock, accumulateBody, accumulateMissingArm, findCapturedCtrl } from './values.js';

// A case clause's labels, one `case <condition>:` per condition; the last
// opens the body's brace when the body declares.
export function caseLabels(cx, conditions, braced, pad) {
  conditions.forEach((c, k) => {
    cx.b.emit(`${pad}  case `);
    expr(cx, c);
    cx.b.emit(braced && k === conditions.length - 1 ? ': {\n' : ':\n');
  });
}

// A switch carrying a match arm (tree.js isMatchArm) lowers whole to
// an if/else chain over the subject (bound once when it is not a plain
// read), each arm testing `re.test(s)`, `s >= a && s <= b`, or
// `s === v`.
export function hasMatchArms(cases) {
  return cases.some((when) => when[2].some(isMatchArm));
}

// The match lowering's preconditions: a subject to test, and arms
// whose `break` still means what it meant. A `break` in an arm's
// body that no loop or switch INSIDE the arm binds left the JS
// switch; in the if-chain lowering it would leave the enclosing
// loop (or be invalid).
export function checkMatchSwitch(cx, node) {
  const [, , subject, cases, dflt] = node;
  if (isNone(subject)) {
    throw positionedError(cx, node, 'emitter: a regex or range `when` tests the switch subject, and this switch has none — give it one (`switch x`) or spell the test out (`when /re/.test(x)`)');
  }
  for (const body of [...cases.map((when) => when[3]), dflt]) {
    if (containsCtrl(cx, body) && findCapturedCtrl(body, CTRL_BREAK) !== null) {
      throw positionedError(cx, node, 'emitter: `break` in an arm of a switch with a regex or range `when` has nothing to leave — the switch is an if-chain and each arm ends on its own; drop the `break`');
    }
  }
}

// The tree of one arm's test against the discriminant (the render
// path rewrites its switch into an if-chain).
export function matchArmSexpr(disc, t) {
  if (!isMatchArm(t)) return mkNode('==', disc, t);
  if (isNode(t) && (t[0] === '..' || t[0] === '...')) {
    return mkNode('&&', mkNode('>=', disc, t[2]), mkNode(t[0] === '..' ? '<=' : '<', disc, t[3]));
  }
  return mkCall(mkNode('.', t, mkLeaf('name', 'test')), disc);
}

// One arm's test, emitted; `subj` emits the subject read. A value or
// bound is an operand of `===`, `>=` or `<=`, so a looser one groups.
function matchArmTest(cx, c, subj) {
  if (wordOf(c)?.startsWith('/')) {
    expr(cx, c);
    cx.b.emit('.test(');
    subj();
    cx.b.emit(')');
  } else if (isNode(c) && c[0] === 'here-regex') {
    cx.b.emit('(');
    expr(cx, c);
    cx.b.emit(').test(');
    subj();
    cx.b.emit(')');
  } else if (isNode(c) && (c[0] === '..' || c[0] === '...') && c.length === 4) {
    cx.b.emit('(');
    subj();
    cx.b.emit(' >= ');
    emitOperand(cx, c[2]);
    cx.b.emit(' && ');
    subj();
    cx.b.emit(c[0] === '..' ? ' <= ' : ' < ');
    emitOperand(cx, c[3]);
    cx.b.emit(')');
  } else {
    subj();
    cx.b.emit(' === ');
    emitOperand(cx, c);
  }
}

// The if/else chain a match switch lowers to. The subject binds
// once unless it is a repeat-safe name that reads as itself, which
// every test reads directly — a bare member or reactive name reads
// through `this` or `.value` and binds; `arm(body)` lays out one arm's
// body (a brace block in statement position, a returning block in
// value position).
export function matchChain(cx, node, ind, arm) {
  const [, , subject, cases, dflt] = node;
  const pad = '  '.repeat(ind);
  const word = wordOf(subject);
  const plainRead = isIdentifierName(word ?? '') && repeatSafeValue(cx, subject) && resolveBareRead(cx, word) === null;
  const ref = plainRead ? null : loopTempName(cx, '_switch');
  const subj = () => (ref !== null ? cx.b.emit(ref) : mark(cx, node, 'subject', () => expr(cx, subject)));
  if (ref !== null) {
    cx.temps.used.add(ref);
    cx.b.emit(`const ${ref} = `);
    mark(cx, node, 'subject', () => expr(cx, subject));
    cx.b.emit(`;\n${pad}`);
  }
  mark(cx, node, 'cases', () => {
    cases.forEach((when, i) => {
      mark(cx, when, '$self', () => {
        const [, , conditions, body] = when;
        if (i > 0) cx.b.emit(' else ');
        cx.b.emit('if (');
        conditions.forEach((c, k) => {
          if (k > 0) cx.b.emit(' || ');
          matchArmTest(cx, c, subj);
        });
        cx.b.emit(') ');
        arm(body);
      });
    });
  });
  if (!isNone(dflt)) {
    cx.b.emit(' else ');
    arm(dflt);
  }
}

// The tests of one `when` of a subjectless switch, as an `if`
// condition: one test stands bare; several are ORed, each in its own
// parentheses so a test of lower precedence keeps its meaning.
function whenTests(cx, conditions) {
  if (conditions.length === 1) {
    expr(cx, conditions[0]);
    return;
  }
  conditions.forEach((c, k) => {
    cx.b.emit(k > 0 ? ') || (' : '(');
    expr(cx, c);
  });
  cx.b.emit(')');
}

// A switch statement, by shape:
//   a match arm (regex / range `when`) → matchChain (if/else over the subject)
//   no subject                         → whenChain  (if/else over each test)
//   otherwise                          → a JS `switch`, `break` closing each
//                                        clause (caseBody), declaring clauses braced
// `into` names an accumulator: the switch is the tail of a collecting
// loop's body, and each arm pushes its own tail value; a switch with no
// default then pushes `undefined` for the missing arm.
export function switchStatement(cx, node, ind, into = null) {
  const [, , subject, cases, dflt] = node;
  const block = (body) => (into === null ? braceBlock(cx, body, ind) : accumulateBlock(cx, body, ind, into));
  if (hasMatchArms(cases)) {
    checkMatchSwitch(cx, node);
    mark(cx, node, '$self', () => {
      matchChain(cx, node, ind, block);
      if (into !== null && isNone(dflt)) accumulateMissingArm(cx, ind, into);
    });
    return;
  }
  mark(cx, node, '$self', () => {
    if (isNone(subject)) {
      whenChain(cx, cases, dflt, block);
      if (into !== null && isNone(dflt)) accumulateMissingArm(cx, ind, into);
      return;
    }
    switchFrame(cx, node, ind, (body, braced) => caseBody(cx, body, ind, into, braced), mark,
      into === null ? null : `${into}.push(undefined);`);
  });
}

// A subject switch: `switch (subject) {`, each clause's labels, and
// `clause(body, braced)` for its statements. With no default clause,
// `fallback` (when given) is the default's one statement. `rowMark`
// marks the `cases` and each clause: the statement form passes `mark`;
// a value switch maps its arms through their bodies alone.
export function switchFrame(cx, node, ind, clause, rowMark = (cx, n, role, fn) => fn(), fallback = null) {
  const [, , subject, cases, dflt] = node;
  const pad = '  '.repeat(ind);
  liveScope(cx, () => {
    cx.b.emit('switch (');
    mark(cx, node, 'subject', () => expr(cx, subject));
    cx.b.emit(') {\n');
    rowMark(cx, node, 'cases', () => {
      for (const when of cases) {
        rowMark(cx, when, '$self', () => {
          const [, , conditions, body] = when;
          const braced = clauseDeclares(cx, body);
          caseLabels(cx, conditions, braced, pad);
          clause(body, braced);
        });
      }
    });
    if (!isNone(dflt)) {
      const braced = clauseDeclares(cx, dflt);
      cx.b.emit(`${pad}  default:${braced ? ' {' : ''}\n`);
      clause(dflt, braced);
    } else if (fallback !== null) {
      cx.b.emit(`${pad}  default:\n${pad}    ${fallback}\n`);
    }
    cx.b.emit(`${pad}}`);
  }, 'switch');
}

// A subjectless switch is an if/else chain: each `when` is an `if`
// over its tests, and `arm(body)` lays out each arm's body.
export function whenChain(cx, cases, dflt, arm) {
  cases.forEach((when, i) => {
    const [, , conditions, body] = when;
    if (i > 0) cx.b.emit(' else ');
    cx.b.emit('if (');
    whenTests(cx, conditions);
    cx.b.emit(') ');
    arm(body);
  });
  if (!isNone(dflt)) {
    cx.b.emit(' else ');
    arm(dflt);
  }
}

// A clause that declares a name in place braces its statements: every
// clause shares the switch's one block, so the brace keeps the `let`
// the clause's own.
export function clauseDeclares(cx, body) {
  return isBlock(body) && body.some((s, i) => i >= 2 && cx.declaresInPlace.has(s));
}

// One case clause's statements and its closing `break`. A clause opens
// no loop and no live scope of its own (inCtrl's `loop` off).
function caseBody(cx, block, ind, into = null, braced = false) {
  const pad = '  '.repeat(ind + 2);
  inCtrl(cx, () => {
    if (into !== null) accumulateBody(cx, block, ind + 1, into);
    else {
      const all = isBlock(block) ? block.slice(2) : [block];
      const stmts = liveStmts(cx, all);
      cx.face.tsTypeDecls(cx, all, pad);
      for (const stmt of stmts) {
        cx.b.emit(pad);
        statement(cx, stmt, ind + 2);
        cx.b.emit('\n');
      }
    }
    cx.b.emit(pad + 'break;\n');
    if (braced) cx.b.emit('  '.repeat(ind + 1) + '}\n');
  }, false);
}

