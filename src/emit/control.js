// Statement-position control flow: while/loop, if, throw, try, def,
// return, return guards and brace blocks.

import { isList, isNode, isNone, mkNode, wordOf } from '../sexpr.js';
import { inPlaceValue, isTypedWrapper, isBlock } from './tree.js';
import { checkExportedConstWrite, checkImportWrite, containsAwait, containsYield, expr, grouped, jsTier, mark, needsGrouping, positionedError, rejectGuardReturn, statement, statements, withPattern } from './core.js';
import { pushReactiveFrame, withBindings } from './reactive.js';
import { bodyHoistLine, inCtrl, isPattern, liveStmts, loopTempName, scopedHoist } from './scope.js';
import { inLoop } from './loops.js';
import { accumulateBlock, accumulateBody, ifChain, inPlaceAssign, loopHeader, returnInPlace } from './values.js';
import { emitParam, emitParams, funcBlock } from './functions.js';

// ["while", {}, condition, guard, body]: a WHEN guard nests the body in
// an `if (guard)` block.
export function whileStatement(cx, node, ind) {
  const [, , condition, guard, body] = node;
  inCtrl(cx, () => mark(cx, node, '$self', () => {
    cx.b.emit('while (');
    mark(cx, node, 'condition', () => expr(cx, condition));
    cx.b.emit(') ');
    if (!isNone(guard)) {
      const stmts = isBlock(body) ? body.slice(2) : body;
      cx.b.emit('{\n' + '  '.repeat(ind + 1) + 'if (');
      expr(cx, guard);
      cx.b.emit(') {\n');
      mark(cx, node, 'body', () => statements(cx, stmts, ind + 2, 'block'));
      cx.b.emit('  '.repeat(ind + 1) + '}\n' + '  '.repeat(ind) + '}');
      return;
    }
    // A postfix loop's body is a [statement] list (the postfix-if
    // convention), and it emits BRACED, single-statement (unlike
    // postfix-if's braceless line).
    if (isList(body)) {
      mark(cx, node, 'body', () => {
        cx.b.emit('{\n');
        cx.b.emit('  '.repeat(ind + 1));
        statement(cx, body[0], ind + 1);
        cx.b.emit('\n' + '  '.repeat(ind) + '}');
      });
    } else {
      mark(cx, node, 'body', () => braceBlock(cx, body, ind));
    }
  }));
}

// An `if` in statement position at indent `ind`. A postfix form
// (consequent is a [statement] list) emits `if (c) stmt;` on one line,
// braced when the statement may open with a hoisted declaration;
// every other form goes through ifChain (values.js).
export function ifStatement(cx, node, ind) {
  // A postfix conditional's consequent is a [statement] list, and it
  // emits braceless on one line: `if (a) b = 1;`.
  // A reactive declaration can never be the guarded statement — every
  // block-nested declaration rejects at frame collection.
  if (isList(node[3])) {
    const stmt = node[3][0];
    // A guarded LOOP emits braced: a loop may open with a hoisted
    // temp (`const _ref = …;` ahead of `for (… in _ref)`), and a
    // braceless `if` would guard only that first statement. `loop n`
    // binds its count inside its own header. A value construct laid
    // out in place may open with a declaration too.
    const braced = isNode(stmt) && ((stmt[0] === 'loop' && stmt[1].over !== 'times') || stmt[0] === 'while' ||
      stmt[0] === 'comprehension' || (stmt[0] === '=' && stmt.length === 4 && inPlaceAssign(cx, stmt)) ||
      (stmt[0] === 'return' && inPlaceValue(stmt[2]) !== null));
    mark(cx, node, '$self', () => {
      cx.b.emit('if (');
      mark(cx, node, 'condition', () => expr(cx, node[2]));
      cx.b.emit(') ');
      cx.postfixGuardDepth++;
      if (braced) {
        cx.b.emit('{\n' + '  '.repeat(ind + 1));
        statement(cx, stmt, ind + 1);
        cx.b.emit('\n' + '  '.repeat(ind) + '}');
      } else {
        statement(cx, stmt, ind);
      }
      cx.postfixGuardDepth--;
    });
    return;
  }
  mark(cx, node, '$self', () => ifChain(cx, node, ind));
}

// `loop` and `loop n` share the accumulators' header emitter: `loop`
// is `while (true)`, `loop n` the counted for with `it` bound.
export function loopStatement(cx, node, ind) {
  inLoop(cx, node, () => mark(cx, node, '$self', () => {
    const { body } = loopHeader(cx, node);
    cx.b.emit(' ');
    mark(cx, node, 'body', () => braceBlock(cx, body, ind));
  }));
}

// `throw value;` — the value is node[2]. Statement position only.
export function throwStatement(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit('throw ');
    mark(cx, node, 'value', () => expr(cx, node[2]));
  });
  cx.b.emit(';');
}

// `into`: the accumulator of a collecting loop whose tail this try
// is — the body and each handler collect their own tails, and a
// swallowed throw collects `undefined`, as the value form yields.
export function tryStatement(cx, node, ind, into = null) {
  if (into === null) {
    tryForm(cx, node, ind, (body) => braceBlock(cx, body, ind), () => cx.b.emit(' catch {}'),
      (body) => statements(cx, isBlock(body) ? body.slice(2) : [body], ind + 1, 'block'));
    return;
  }
  tryForm(cx, node, ind, (body) => accumulateBlock(cx, body, ind, into),
    () => {
      cx.b.emit(' catch {\n');
      cx.b.emit('  '.repeat(ind + 1));
      cx.b.emit(`${into}.push(undefined);\n`);
      cx.b.emit('  '.repeat(ind) + '}');
    },
    (body) => accumulateBody(cx, isBlock(body) ? body : mkNode('block', body), ind, into));
}

// The try every position shares: `block(body)` lays out the body and
// each handler, `swallow()` emits the handler a bare try gains, and
// `patternBody(body)` emits a pattern handler's statements after its
// destructure.
export function tryForm(cx, node, ind, block, swallow, patternBody) {
  const [, , tryBody, handler, finalizer] = node;
  mark(cx, node, '$self', () => {
    cx.b.emit('try ');
    // An inline body (`try f()`) is its own one-statement block; a
    // handler-less try gains a catch — JS requires a handler or
    // finalizer, and the bare form's contract is to swallow.
    const body = isBlock(tryBody) ? tryBody : mkNode('block', tryBody);
    mark(cx, node, 'body', () => block(body));
    if (isNone(handler) && isNone(finalizer)) swallow();
    if (!isNone(handler)) catchClause(cx, handler, ind, block, patternBody);
    if (!isNone(finalizer)) {
      cx.b.emit(' finally ');
      braceBlock(cx, finalizer, ind);
    }
  });
}

// The catch clause: no binding → `catch`; a pattern → a minted
// parameter plus a destructure as the handler's first statement; an
// identifier (optionally annotated) → `catch (name)`. `block(body)`
// lays out the body; `patternBody(body)` the pattern form's statements.
function catchClause(cx, handler, ind, block, patternBody) {
  const [, , binding, body] = handler;
  if (isNone(binding)) {
    cx.b.emit(' catch ');
    block(body);
  } else if (isPattern(binding)) {
    // The catch-pattern lowering: bind a parameter, destructure as
    // the handler's first statement (paren-wrapped for both pattern
    // kinds). The names hoist at the enclosing scope — for BOTH
    // kinds, which is why the write checks run here.
    checkExportedConstWrite(cx, handler, binding);
    checkImportWrite(cx, handler, binding);
    // The scaffold parameter is minted, never `error`: the handler
    // body may READ an outer `error`, which a fixed parameter would
    // shadow. Face-only `any` on it (tsScaffoldType's doctrine): the
    // destructure is the LOWERING's statement, and TypeScript's
    // `unknown` catch type would publish on it with no narrowing seam
    // the author can reach. Scoped to the minted binding alone — the
    // identifier spelling keeps `unknown`, which the author governs
    // the ordinary ways.
    const param = loopTempName(cx, '_err');
    cx.b.emit(` catch (${param}`);
    cx.face.tsScaffoldType(cx);
    cx.b.emit(') {\n');
    cx.b.emit('  '.repeat(ind + 1) + '(');
    mark(cx, handler, 'binding', () => withPattern(cx, () => expr(cx, binding)));
    cx.b.emit(` = ${param});\n`);
    patternBody(body);
    cx.b.emit('  '.repeat(ind) + '}');
  } else {
    // An annotated binding (`catch error: any`) is the JS parameter
    // with the annotation the face's alone. Either spelling binds a
    // new name for the handler, shadowing a same-named reactive
    // declaration.
    const typed = isTypedWrapper(binding);
    const name = wordOf(typed ? binding[2] : binding);
    cx.b.emit(' catch (');
    mark(cx, handler, 'binding', () => (typed ? emitParam(cx, binding) : cx.b.emit(name)));
    cx.b.emit(') ');
    withBindings(cx, [name], () => block(body));
  }
}

// `def name(params) body` → a `function` declaration (async/generator
// by body content). Takes node = [def, attrs, nameNode, params, body];
// attrs.void suppresses the implicit return. Throws positioned for
// `def @name` (a static method belongs in a class body).
export function defStatement(cx, node, ind) {
  const [, attrs, nameNode, params, body] = node;
  // A void def suppresses the implicit return; its voidMarker role
  // (side-band) covers the whole emitted function — the bang's only
  // generated manifestation. The return-type role (side-band) covers
  // it the same way; mark() is a no-op for rows without the role.
  const isVoid = attrs.void === true;
  const name = wordOf(nameNode);
  if (name === undefined) {
    throw positionedError(cx, node, "emitter: `def @name` declares a static class method — spell it inside a class body");
  }
  const isAsync = containsAwait(cx, body);
  const isGen = containsYield(cx, body);
  // TS face: recorded overload signatures print immediately above
  // the implementation, outside its covers.
  cx.face.tsOverloadSigs(cx, node, ind);
  mark(cx, node, 'voidMarker', () => mark(cx, node, 'returnType', () => mark(cx, node, '$self', () => {
    if (isAsync) cx.b.emit('async ');
    cx.b.emit(isGen ? 'function* ' : 'function ');
    mark(cx, node, 'name', () => cx.b.emit(name));
    // Generic def: the TYPE_PARAMS side-band role
    // re-emits after the name, TS-only (`function wrap<T extends
    // string>(…)` — erased from JS).
    cx.face.tsTypeParams(cx, node);
    // The params role spans the parenthesized list (OptParams); the
    // ParamList array is itself a registered node, so the name list
    // inside the parens carries its own $self mapping.
    mark(cx, node, 'params', () => {
      cx.b.emit('(');
      mark(cx, params, '$self', () => emitParams(cx, params));
      cx.b.emit(')');
    });
    rejectGuardReturn(cx, node, isAsync, isGen);
    cx.face.tsReturnAnnotation(cx, node, isAsync, isVoid, isGen);
    cx.b.emit(' ');
    const all = isBlock(body) ? body.slice(2) : [body];
    const stmts = liveStmts(cx, all);
    const { entries, names } = scopedHoist(cx, all, params);
    for (const n of pushReactiveFrame(cx, stmts, names, node)) names.add(n);
    cx.scopes.push(names);
    // def bodies implicitly return their last expression, same as
    // arrow functions — unless the def is void.
    funcBlock(cx, node, body, stmts, ind, entries, isVoid);
    cx.scopes.pop();
    cx.rframes.pop();
  })));
}

// `return [value];`. Throws positioned for a return outside any
// function and for a value returned from a void function. A value
// that lays out in place (inPlaceValue) delegates to returnInPlace.
export function returnStatement(cx, node) {
  const value = node[2];
  // Outside any function a `return` has no target — the emitted
  // module would fail at load, which is the loud error in the
  // wrong place.
  if (cx.scopes.length <= 1) {
    throw positionedError(cx, node, "emitter: 'return' outside a function");
  }
  // A void function's body cannot return a value — the `!` on its
  // definition declares it returns undefined. Bare
  // `return` stays legal.
  if (!isNone(value) && cx.sideEffectOnly) {
    throw positionedError(cx, node, `emitter: cannot return a value from a void function (${cx.voidReason ?? "the trailing '!' on its definition suppresses returns"})`);
  }
  if (inPlaceValue(value) !== null) return returnInPlace(cx, node, cx.ind);
  mark(cx, node, '$self', () => {
    cx.b.emit('return');
    if (!isNone(value)) {
      cx.b.emit(' ');
      grouped(cx, node, 'value', value, needsGrouping(value, 'return'));
    }
  });
  cx.b.emit(';');
}

// `{ … }` around a block (or a single statement) at indent `ind`.
// `hoist` entries print as a declaration line at the top of the body.
export function braceBlock(cx, blockNode, ind, hoist = []) {
  const stmts = isBlock(blockNode) ? blockNode.slice(2) : [blockNode];
  mark(cx, blockNode, '$self', () => {
    cx.b.emit('{\n');
    bodyHoistLine(cx, hoist, ind);
    mark(cx, blockNode, 'statements', () => statements(cx, stmts, ind + 1, 'block'));
    cx.b.emit('  '.repeat(ind) + '}');
  });
}

// A return guard in statement position. The rewrite keeps every
// contract: the condition operand evaluates once, the assignment
// (when present) lands before the test reads it, and the `return`
// stays a statement of the ENCLOSING function's body.
//   x or return e      →  if (!x) return e;
//   y = x or return e  →  if (!(y = x)) return e;
//   x ?? return e      →  if (x == null) return e;
//   x and return e     →  if (x) return e;
//   y = x or continue  →  if (!(y = x)) continue;
export function returnGuardStatement(cx, guard, assign) {
  const [op, , left, ret] = guard;
  // The jump: a `break`/`continue` word, or a return or throw node.
  const word = wordOf(ret);
  const kind = word ?? ret[0];
  if (kind === 'return' && cx.scopes.length <= 1) {
    throw positionedError(cx, ret, "emitter: 'return' outside a function");
  }
  if ((kind === 'break' && cx.ctrlDepth === 0) || (kind === 'continue' && cx.loopDepth === 0)) {
    throw positionedError(cx, guard, `emitter: '${kind}' outside a loop${kind === 'break' ? ' or switch' : ''}`);
  }
  const operand = () => {
    if (assign === null) {
      mark(cx, guard, 'left', () => expr(cx, left));
      return;
    }
    mark(cx, assign, '$self', () => {
      mark(cx, assign, 'target', () => cx.b.emit(wordOf(assign[2])));
      cx.b.emit(' ');
      mark(cx, assign, 'operator', () => cx.b.emit('='));
      cx.b.emit(' ');
      mark(cx, assign, 'value', () => expr(cx, left));
    });
  };
  // An assignment parenthesizes inside the condition; any other
  // non-primary operand does too, except under `and`, whose test
  // reads the operand as is.
  const wrap = assign !== null || (op !== '&&' && jsTier(left) !== 'primary');
  const emitCond = () => {
    if (op === '||') cx.b.emit('!');
    if (wrap) cx.b.emit('(');
    operand();
    if (wrap) cx.b.emit(')');
    if (op === '??') cx.b.emit(' == null');
  };
  mark(cx, guard, '$self', () => {
    cx.b.emit('if (');
    emitCond();
    cx.b.emit(') ');
    mark(cx, ret, '$self', () => {
      cx.b.emit(kind);
      if (word === undefined && !isNone(ret[2])) {
        cx.b.emit(' ');
        mark(cx, ret, 'value', () => {
          if (kind === 'return' && needsGrouping(ret[2], 'return')) {
            cx.b.emit('('); expr(cx, ret[2]); cx.b.emit(')');
          } else expr(cx, ret[2]);
        });
      }
    });
    cx.b.emit(';');
  });
}

