// Functions: parameters, function emission, bound `it`, function bodies
// and implicit returns.

import { isNode, isNone, isStruct, wordOf, mkNode, mkLeaf } from '../sexpr.js';
import { atParamName, ifIsSimple, inPlaceValue, isComprehensionNode, isFunc, isLoopNode, laysOutTail, statementOnly, isBlock, isObjectShape } from './tree.js';
import { containsAwait, containsBareIt, containsYield, emitLeaf, expr, isEffectDecl, isReactiveDecl, isReadonlyDecl, mark, needsGrouping, positionedError, rejectGuardReturn, statement, withDeclaredName, withExpression, withPattern } from './core.js';
import { effectBranchWrites, effectTailWrites, firstAwaitIn, inComponent, pushReactiveFrame } from './reactive.js';
import { bodyHoistLine, freshCtrl, liveStmts, loopTempName, scopedHoist } from './scope.js';
import { assignInPlace, ifTernary, intoWrite, rejectEscapes, rejectYield, returnifyIf, returnifyLoop, switchArms, tryBranches } from './values.js';
import { sliceTarget } from './assign.js';
import { returnGuard, stmtGuard } from './chains.js';

// One parameter: a plain name, a rest (`...name`), a default
// (`name = expr`), or an array/object pattern (emitted like the
// matching literal — the pattern element cases live on object/array).
export function emitParam(cx, p) {
  const name = wordOf(p);
  if (name !== undefined) return withDeclaredName(cx, () => emitLeaf(cx, p, name));
  // A typed parameter (["typed-var", {}, target, type]) erases to its target;
  // the annotation role's cover row spans the emitted target — the
  // type's only generated manifestation. The TS face emits
  // the annotation after the target as a TS-only region with its own
  // re-marked row.
  if (p[0] === 'typed-var') {
    mark(cx, p, '$self', () =>
      mark(cx, p, 'annotation', () => {
        mark(cx, p, 'target', () => emitParam(cx, p[2]));
        cx.face.tsTyped(cx, p);
      }));
    return;
  }
  if (p[0] === 'rest') {
    cx.b.emit('...');
    return emitParam(cx, p[2]);
  }
  if (p[0] === 'default') {
    emitParam(cx, p[2]);
    cx.b.emit(' = ');
    return withExpression(cx, () => expr(cx, p[3]));
  }
  // An array/object param is a PATTERN: its interior emits in
  // binding-position context (defaults bare, no operand grouping) —
  // a BINDING pattern, where the `rest x` sugar is live.
  withPattern(cx, () => expr(cx, p), true);
}

// The erased core of a possibly-typed parameter: ["typed-var", {},
// target, type] reads through to its target; everything else is
// itself.
export function paramCore(p) {
  return isNode(p) && p[0] === 'typed-var' ? p[2] : p;
}

// The bare `...` expansion marker: params BEFORE it emit normally,
// the marker becomes a minted rest parameter (`..._rest`), and params
// AFTER it lower to `const name = _rest[_rest.length - K];`
// extractions at the body's top. The rest name dodges every spelled
// identifier, and is fixed per parameter list so the signature and
// the body's extractions agree.
function expansionSplit(cx, params) {
  const at = params.findIndex((p) => isNode(p) && p[0] === 'expansion');
  if (at === -1) return { list: params, extractions: [] };
  const trailing = params.slice(at + 1);
  let rest = cx.temps.byNode.get(params);
  if (rest === undefined) {
    rest = loopTempName(cx, '_rest');
    cx.temps.byNode.set(params, rest);
  }
  return {
    list: [...params.slice(0, at), mkNode('rest', mkLeaf('name', rest))],
    // The NAME is the parameter the source spells, and this extraction is its
    // ONLY generated manifestation, so it stays separate from the line's text
    // and takes its own row. The param NODE rides along because the extraction
    // emits inside the BODY's frame, which does not span the parameter list —
    // the claim has to open on the parameter's own extent to see it.
    // `slot` is the INDEX EXPRESSION, not a finished line: a tail parameter
    // is a parameter, so it can be a pattern or carry a default, and those
    // read the slot in different shapes. It is pure (arithmetic over a local
    // array's length), which is what lets the default form read it twice.
    extractions: trailing.map((p, i) => ({
      node: p,
      name: paramCore(p),
      slot: `${rest}[${rest}.length - ${trailing.length - i}]`,
    })),
  };
}

// `injectedTypes` is the event-handler injection seam (the named
// `@event: @method` binding): an annotation per position, TS-only,
// applied only where that param is a bare name — an annotated,
// defaulted, rest or pattern param is the author's own shape and is
// never overridden.
export function emitParams(cx, params, injectedTypes = null, jsArity = true) {
  const list = expansionSplit(cx, params).list;
  const suffixes = cx.face.tsParamSuffixes(cx, list, injectedTypes, jsArity);
  // JavaScript takes a rest parameter last; a named rest before
  // another parameter has no formal-parameter form.
  const restAt = list.findIndex((p) => isNode(p) && (p[0] === 'rest' || p[0] === '...'));
  if (restAt !== -1 && restAt < list.length - 1) {
    throw positionedError(cx, list[restAt],
      'emitter: a rest parameter must be the last parameter — JavaScript has no middle rest; take `...rest` last and read the tail from it');
  }
  list.forEach((p, i) => {
    // JavaScript refuses `await` and `yield` anywhere in formal
    // parameters — a default, a pattern's default, a computed key —
    // even in an async or generator function. A nested function
    // inside a default owns its own (firstAwaitIn stops there).
    const control = firstAwaitIn(cx, p);
    if (control !== null) {
      throw positionedError(cx, control,
        "emitter: a parameter cannot await or yield — JavaScript refuses both in formal parameters, a default " +
        "or a pattern's default included; take the argument and do it in the body (`a ?= load!`)");
    }
    // A promoted parameter reaching emission was NOT stripped by a
    // constructor — the shape belongs to constructors alone (there
    // is no instance for any other function's `@name` to bind).
    if (atParamName(p) !== null ||
        (isNode(p) && p[0] === 'default' && atParamName(p[2]) !== null)) {
      throw positionedError(cx, isStruct(p) ? p : params, 'emitter: an @-parameter promotes only in a constructor (`constructor: (@name) ->`) — bind a plain parameter and assign it here');
    }
    if (i > 0) cx.b.emit(', ');
    emitParam(cx, p);
    if (suffixes?.[i]) cx.face.tsEmit(cx, suffixes[i]);
  });
}

// ['->'|'=>', {}, params, block]. `->` emits a function expression, `=>` an
// arrow (single simple param drops its parens; a single-expression body
// inlines, operand-grouped). Both bodies implicitly return their last
// expression.
export function func(cx, node) {
  // A nested function body is not narrowed (a handler can fire after
  // the flip), so no read inside it records.
  const prev = cx.narrowedReads;
  cx.narrowedReads = null;
  try { return emitFunc(cx, node); } finally { cx.narrowedReads = prev; }
}

// func's emission: `->` → `function`, `=>` → arrow, with the implicit-`it`
// parameter, the component fat-arrow forcing, and the void-body rules.
function emitFunc(cx, node) {
  const [srcKind, , rawParams, block] = node;
  // Implicit `it`: a zero-param arrow that references
  // bare `it` gains it as its parameter — both faces identically.
  const bareIt = rawParams.length === 0 && containsBareIt(cx, block);
  const params = bareIt ? [mkLeaf('name', 'it')] : rawParams;
  // Component bodies force thin arrows FAT: a nested
  // `->` inside a member/method/effect/render body would re-bind
  // `this` away from the instance every member rewrite targets.
  const kind = srcKind === '->' && inComponent(cx) ? '=>' : srcKind;
  const ind = cx.ind;
  // Registered by the owning definition (`save! = ->`, `fn!: ->`):
  // the body suppresses its implicit return.
  const isVoid = cx.voidFuncs.has(node);
  const body = isBlock(block) ? block.slice(2) : [block];
  const stmts = liveStmts(cx, body);
  const { entries: hoist, names } = scopedHoist(cx, body, params);
  for (const n of pushReactiveFrame(cx, stmts, names, node)) names.add(n);
  cx.scopes.push(names);
  const isAsync = containsAwait(cx, block);
  const isGen = containsYield(cx, block);
  // Fat arrows cannot be generators: JS has no generator-arrow
  // form, so a yielding fat arrow is unemittable — rejected at the
  // layer that knows the function kind.
  if (isGen && kind === '=>') {
    throw positionedError(cx, node, srcKind === '->'
      ? 'emitter: a generator arrow cannot sit inside a component body — thin arrows lower to fat arrows there to keep `this` on the instance, and JS has no generator arrows (name the generator a method and call it)'
      : 'emitter: fat arrows cannot contain yield (JS has no generator arrows; use ->)');
  }
  // A callback's parameters are typed by its callee, so JS arity does
  // not apply to them (see tsContextuallyTyped).
  const inArgs = cx.face.tsContextuallyTyped(cx, node);
  // The return-type role (side-band) covers the whole emitted
  // function; mark() is a no-op for untyped rows.
  mark(cx, node, 'returnType', () => mark(cx, node, '$self', () => {
    if (isAsync) cx.b.emit('async ');
    if (kind === '->') {
      mark(cx, node, 'kind', () => cx.b.emit(isGen ? 'function*' : 'function'));
      cx.b.emit('(');
      mark(cx, node, 'params', () => emitParams(cx, params, null, !inArgs));
      cx.b.emit(')');
      rejectGuardReturn(cx, node, isAsync, isGen);
      cx.face.tsReturnAnnotation(cx, node, isAsync, isVoid, isGen);
      cx.b.emit(' ');
      funcBlock(cx, node, block, stmts, ind, hoist, isVoid);
    } else {
      const plain = params.length === 1 && wordOf(paramCore(params[0])) !== undefined;
      mark(cx, node, 'params', () => {
        // Only a single PLAIN name drops its parens — patterns,
        // rests, and defaults keep them (JS requires it). A typed
        // single name erases to a plain one and drops them too.
        if (plain) {
          cx.face.tsLoneArrowParam(cx, node, params[0], inArgs, isVoid);
        } else {
          cx.b.emit('(');
          emitParams(cx, params, null, !inArgs);
          cx.b.emit(')');
        }
      });
      rejectGuardReturn(cx, node, isAsync, isGen);
      cx.face.tsReturnAnnotation(cx, node, isAsync, isVoid, isGen);
      cx.b.emit(' ');
      mark(cx, node, 'kind', () => cx.b.emit('=>'));
      cx.b.emit(' ');
      // A void fat arrow never inlines: its body is the braced
      // statement form ending in `return;`. Statement-only bodies
      // never inline either — a lone `throw`/`debugger` has no
      // expression form, and the inline path would emit it as a
      // bare atom (`=> throw(e)`, `=> debugger` — invalid JS both).
      // A gap's tail parameters bind as statements, which an inline
      // body has no room for. A lone construct a function tail lays
      // out in place takes the braced form too: the body is a tail
      // exactly as `->`'s is, so a `return` inside it returns from
      // the arrow.
      const gap = params.some((p) => isNode(p) && p[0] === 'expansion');
      const inline = !isVoid && !gap && stmts.length === 1 && hoist.length === 0 &&
        !statementOnly(stmts[0]) && !laysOutTail(stmts[0]) &&
        !(isNode(stmts[0]) && (['def', 'return', 'if', 'while'].includes(stmts[0][0]) || isBlock(stmts[0])));
      if (inline) {
        mark(cx, node, 'body', () => {
          // An inline body that IS an object literal must group:
          // `() => {}` is an empty block returning undefined, not
          // the object (the statement-start problem in arrow-body
          // position).
          const wrap = needsGrouping(stmts[0], 'operand') || isObjectShape(stmts[0]);
          if (wrap) cx.b.emit('(');
          expr(cx, stmts[0]);
          if (wrap) cx.b.emit(')');
        });
      } else {
        funcBlock(cx, node, block, stmts, ind, hoist, isVoid);
      }
    }
  }));
  cx.scopes.pop();
  cx.rframes.pop();
  // Body statements moved cx.ind; a sibling expression after this
  // function must not inherit the deeper level.
  cx.ind = ind;
}

// The `...` gap's tail parameters bind at the top of the body: each
// reads its slot of the minted rest parameter. Every function form
// that takes a parameter list emits these, or its tail names are
// unbound.
export function emitGapExtractions(cx, params, ind) {
  const { extractions } = expansionSplit(cx, params);
  // A tail parameter is a PARAMETER: every shape a parameter list admits
  // before the gap can appear after it, and each has to reach the
  // extraction as a BINDING rather than as a name: a pattern or a default
  // emits as one.
  for (const ex of extractions) {
    // A DEFAULT wraps the binding it defaults, so unwrap to the thing
    // being bound before asking what shape it is.
    const defaulted = isNode(ex.name) && ex.name[0] === 'default';
    const bound = defaulted ? paramCore(ex.name[2]) : ex.name;
    // The annotation lives on the typed wrapper, which the default (if
    // any) encloses — `last: number = 5` is a default over a typed-var.
    const typed = defaulted ? ex.name[2] : ex.node;
    if (isNode(bound) && bound[0] === 'rest') {
      throw positionedError(cx, ex.node,
        "emitter: a rest parameter cannot follow the '...' gap — the gap already binds every argument between the head and the tail, so a second rest has nothing left to collect; name the tail parameter instead");
    }
    cx.b.emit('  '.repeat(ind + 1) + 'const ');
    const name = wordOf(bound);
    if (name !== undefined) mark(cx, ex.node, '$self', () => emitLeaf(cx, bound, name));
    else withPattern(cx, () => expr(cx, bound), true);
    // The tail parameter's annotation rides its extraction, because the
    // gap swallowed the parameter position that would otherwise carry it
    // — this line is the only place the author's stated type can land,
    // and left off it is discarded outright: the binding then types from
    // whatever a call site contextually supplies, or from nothing at all
    // where no contextual signature exists. TS-only, so the JS emission
    // and the strip invariant are untouched. The gap's own `..._rest`
    // stays bare: the author states no type for it. The optional marker
    // does NOT ride along — `const x?: T` is not a declaration TS admits,
    // and the slot's own absence is what the default below expresses.
    cx.face.tsAnnotation(cx, typed);
    cx.b.emit(' = ');
    if (defaulted) {
      // JS parameter-default semantics, verbatim: the default fires when
      // the slot holds `undefined` and not when it holds `null`, so the
      // test is against `undefined` rather than a nullish coalesce. The
      // slot is read twice and that is free — it is arithmetic over a
      // local array the emitter itself minted, with nothing to observe.
      cx.b.emit(`${ex.slot} === undefined ? `);
      withExpression(cx, () => expr(cx, ex.name[3]));
      cx.b.emit(` : ${ex.slot}`);
    } else {
      cx.b.emit(ex.slot);
    }
    cx.b.emit(';\n');
  }
}

// A function body `{ … }` in a fresh control context (no enclosing loop
// or switch is reachable). Args pass through to funcBlockCore:
// (node, block, stmts, ind, hoist, voidBody = false, effectTail = false).
// The last statement takes the implicit return unless `voidBody`.
export function funcBlock(cx, ...args) {
  return freshCtrl(cx, () => funcBlockCore(cx, ...args));
}

// An effect's or a computed's body has no parameter list.
function funcBlockCore(cx, node, block, stmts, ind, hoist, voidBody = false, effectTail = false) {
  const params = isFunc(node) ? node[2] : node[0] === 'def' ? node[3] : [];
  withVoidBody(cx, voidBody, null, () => mark(cx, node, 'body', () => {
    mark(cx, block, '$self', () => {
      cx.b.emit('{\n');
      bodyHoistLine(cx, hoist, ind);
      emitGapExtractions(cx, params, ind);
      cx.face.tsTypeDecls(cx, isBlock(block) ? block.slice(2) : [block], '  '.repeat(ind + 1));
      mark(cx, block, 'statements', () => {
        stmts.forEach((stmt, i) => {
          cx.b.emit('  '.repeat(ind + 1));
          if (!voidBody && i === stmts.length - 1) implicitReturn(cx, stmt, ind + 1, effectTail);
          else statement(cx, stmt, ind + 1, true);
          cx.b.emit('\n');
        });
      });
      voidTailReturn(cx, stmts, ind);
      cx.b.emit('  '.repeat(ind) + '}');
    });
  }));
}

// Runs a body's emission with its void state: `voidBody` suppresses
// the implicit return, and `voidReason` names why for the messages
// that reject a value return.
export function withVoidBody(cx, voidBody, voidReason, fn) {
  const prevSEO = cx.sideEffectOnly;
  const prevReason = cx.voidReason;
  cx.sideEffectOnly = voidBody;
  cx.voidReason = voidReason;
  fn();
  cx.sideEffectOnly = prevSEO;
  cx.voidReason = prevReason;
}

// A void body's tail: every statement emitted as a statement, then a
// bare `return;` — the function returns undefined by declaration.
// Skipped when the last statement already leaves (return/throw) or
// the body is empty (the head check reads node heads only, so a
// bare `break`/`continue` word still takes the trailing return).
export function voidTailReturn(cx, stmts, ind) {
  if (!cx.sideEffectOnly || stmts.length === 0) return;
  const last = stmts[stmts.length - 1];
  if (isNode(last) && ['return', 'throw'].includes(last[0])) return;
  cx.b.emit('  '.repeat(ind + 1) + 'return;\n');
}

// The last statement of a function body returns its value (the
// implicit return). Statement constructs in tail
// position: if → `return (ternary)` when every branch is a single
// expression, otherwise an in-place if-chain with returns pushed
// into each branch; try/switch → `return` of the value IIFE;
// while/loop → the plain statement (tail loops return
// nothing); for → an inline `_result` accumulator.
// `effect`: the tail of an effect body, which returns only a value
// that may be its cleanup (effectTailWrites) — threaded through the
// branch arms, never into a nested function or a value operand.
// `into`: the target a declaring assignment laid out in place writes
// instead of returning (assignInPlace).
export function implicitReturn(cx, stmt, ind, effect = false, into = null) {
  cx.face.tsWithDirectives(cx, stmt, '  '.repeat(ind), () => implicitReturnCore(cx, stmt, ind, effect, into));
}

// implicitReturn's dispatch: return/throw and the bare statement words
// emit as statements; an if, try, switch, loop or declaring assignment
// in tail position takes its tail lowering; anything else is
// `return <expr>;`.
export function implicitReturnCore(cx, stmt, ind, effect, into) {
  if (isNode(stmt) && (stmt[0] === 'return' || stmt[0] === 'throw')) return statement(cx, stmt, ind);
  const word = wordOf(stmt);
  if (word === 'break' || word === 'continue' || word === 'debugger') return statement(cx, stmt, ind);
  if (effect && effectTailWrites(cx, stmt)) return statement(cx, stmt, ind);
  cx.ind = ind;
  if (isStruct(stmt)) {
    const h = stmt[0];
    const plainWrite = h === '=' && stmt.length === 4 && stmt[1].void !== true;
    if (h === 'if' && stmt.length === 5) {
      if (effect && effectBranchWrites(cx, stmt)) {
        mark(cx, stmt, '$self', () => returnifyIf(cx, stmt, ind, true));
      } else if (inPlaceValue(stmt) === null) {
        if (into === null) cx.b.emit('return (');
        else intoWrite(cx, into);
        mark(cx, stmt, '$self', () => ifTernary(cx, stmt));
        cx.b.emit(into === null ? ');' : ';');
      } else {
        if (ifIsSimple(stmt)) rejectEscapes(cx, stmt);
        mark(cx, stmt, '$self', () => returnifyIf(cx, stmt, ind, false, into));
      }
      return;
    }
    // A tail `try` and a tail `switch` are the statements themselves: a
    // `return` in a branch or an arm returns from the enclosing function,
    // so neither arms the tail exemption, which belongs to a value
    // lowering whose IIFE a `return` must tunnel through.
    if (h === 'try') {
      tryBranches(cx, stmt, ind, effect, into);
      return;
    }
    if (h === 'switch' && stmt.length === 5) {
      mark(cx, stmt, '$self', () => switchArms(cx, stmt, ind, effect, into));
      return;
    }
    if ((h === 'while' && stmt.length === 5) || (h === 'loop' && stmt.length === 7 && stmt[1].over === 'forever')) {
      return statement(cx, stmt, ind);
    }
    // A tail-position return/continue/break guard stays a statement:
    // its jump fires on the guard path, and the fall-through returns
    // undefined — there is no value form to wrap. Throw guards are
    // NOT included: a tail `x or throw e` still has a value form
    // (and must keep rejecting yield inside that IIFE).
    if (returnGuard(stmt) || stmtGuard(stmt) ||
        (plainWrite && (returnGuard(stmt[3]) || stmtGuard(stmt[3])))) {
      return statement(cx, stmt, ind);
    }
    // A slice assignment likewise: it splices in place, and the
    // function returns undefined.
    if (plainWrite && sliceTarget(stmt[2]) !== null) return statement(cx, stmt, ind);
    if (plainWrite && into === null && assignInPlace(cx, stmt, ind)) {
      cx.b.emit(`\n${'  '.repeat(ind)}return ${stmt[2][2]};`);
      return;
    }
    // A tail-position reactive declaration stays a statement — its
    // lowering is a `const` declaration, which has no value form: the
    // declaration stands and the function returns undefined. A BOUND
    // effect is the same class, and so is a readonly declaration;
    // a BARE tail effect falls through and RETURNS the disposer — the
    // caller owns disposal.
    if (isReactiveDecl(cx, stmt) || isReadonlyDecl(cx, stmt)) return statement(cx, stmt, ind);
    if (isEffectDecl(cx, stmt) && !isNone(stmt[2])) return statement(cx, stmt, ind);
    // A tail loop or comprehension returns the collection it builds in
    // place; `while` and `loop` forever collect nothing and stand as
    // statements.
    if (isComprehensionNode(stmt)) rejectEscapes(cx, stmt);
    // A tail counted loop is the function's value, and a construct used
    // as a value never suspends.
    if (isNode(stmt) && stmt[0] === 'loop' && stmt[1].over === 'times') rejectYield(cx, stmt);
    if (isLoopNode(stmt) || isComprehensionNode(stmt)) return returnifyLoop(cx, stmt, ind, into);
    if (h === 'def') {
      throw positionedError(cx, stmt, "emitter: implicit return of a 'def' body is not supported yet");
    }
  }
  if (into !== null) {
    intoWrite(cx, into);
    withExpression(cx, () => expr(cx, stmt));
  } else {
    cx.b.emit('return ');
    const wrap = needsGrouping(stmt, 'return');
    if (wrap) cx.b.emit('(');
    expr(cx, stmt);
    if (wrap) cx.b.emit(')');
  }
  cx.b.emit(';');
  cx.face.tsReturnTail(cx, stmt);
}

