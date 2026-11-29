// Assignment and destructuring: plain, compound, optional and slice
// assignment, and middle-rest patterns.

import { isNode, isNone, isStruct, wordOf, mkLeaf } from '../sexpr.js';
import { PROTO_GENERIC_PARAMS, SPINE_HEADS } from './helpers.js';
import { protoMemberTarget, isSpread, isObjectShape } from './tree.js';
import { aliasCopy, annotationText, checkExportedConstWrite, checkImportWrite, expr, head, hostGlobal, isIntegerLiteral, mark, positionedError, positionedErrorAt, registerVoidValue, repeatSafeValue, withDeopt, withExpression, withPattern, withTarget } from './core.js';
import { checkMemberWrite, isAmbientReadonly, isComputedName, isSeededName } from './reactive.js';
import { isPattern, loopTempName, patternNames } from './scope.js';
import { isComponentDecl } from './components.js';
import { callArg } from './chains.js';
import { synthRespell } from './operators.js';

// The reference plan of a target whose every part is repeat-safe.
const NO_REF_PLAN = Object.freeze({ recv: null, obj: null, key: null });
// A plan slot's captured temp in place of its part, or the part itself.
const planTemp = (name, x) => (name === null ? x : mkLeaf('name', name));

// The hoisted temps a re-reading write binds its target's parts to
// (scope.js's planTemps), or NO_REF_PLAN.
export function refPlan(cx, node) {
  return cx.refPlans.get(node) ?? NO_REF_PLAN;
}

// A computed (`~=`) derives from its dependencies — it has no legal
// write; the runtime's read-only container would throw at the
// assignment, which is the loud error in the wrong place. A readonly
// (`=!`) never changes after its declaration.
export function checkNameWrite(cx, node, name) {
  if (name === undefined) return;
  if (isComputedName(cx, name)) {
    throw positionedError(cx, node,
      `emitter: cannot assign to computed '${name}' — a '~=' binding derives from its dependencies; write to those instead`);
  }
  if (isAmbientReadonly(cx, name)) {
    throw positionedError(cx, node,
      `emitter: cannot assign to readonly '${name}' — a '=!' binding never changes after its declaration`);
  }
}

// The bindings a write may not reach. Pattern elements reject too — a
// destructured write declares nothing, so `[flag] = […]` writes the
// export just as `flag = …` does. Inside an enclosing pattern this `=`
// is a DEFAULT, and the pattern's own check already covered the name.
export function checkWrite(cx, node, target) {
  checkNameWrite(cx, node, wordOf(target));
  if (!cx.inPattern) checkExportedConstWrite(cx, node, target);
  checkImportWrite(cx, node, target);
  checkMemberWrite(cx, node, target);
}

// A destructured write lands on each name it assigns as surely as
// `c = …` does, so each runs the same check. A name the REPL's ambient
// seed binds keeps the runtime backstop instead: the evaluation
// environment restores a seeded readonly as const and a seeded
// computed as its read-only container, so JS throws at the element.
function checkPatternNameWrites(cx, node, target) {
  for (const name of patternNames(cx, target)) {
    if (!isSeededName(cx, name)) checkNameWrite(cx, node, name);
  }
}

// Assignment through an optional chain: statement position guards
// with `if (guard != null) …`; value position lowers to a ternary
// yielding undefined when the guard is nullish. The guard emission
// is a second generated manifestation of the optional link's
// `object` role, so leaf guards map exactly.
//
// `context` is 'statement' or a value position. Throws when the
// planner left an impure receiver without a plan.
//
// Single evaluation: every target part that is not repeat-safe
// binds to a hoisted temp from the node's reference plan — the
// receiver INSIDE the guard's own parens (`(_ref = recv()) != null`,
// so the null check and the write see the SAME object), the final
// link's object and computed key as leading sequence assignments
// inside the successful branch. Only the receiver evaluates before
// the guard; a nullish receiver produces zero key/value evaluations.
// Hoisted temps (never an IIFE parameter) keep `yield`, `await`,
// and every control transfer in the source function's own context.
export function optionalAssign(cx, node, optLink, context) {
  // The member write guards run here too: an optional target never
  // reaches the plain assignment path, and the rest-view rule keys
  // on the chain's ROOT, which the optional link does not change.
  checkMemberWrite(cx, node, node[2]);
  const op = node[0];
  const synth = op === '//=' || op === '%%=';
  const plan = refPlan(cx, node);
  if (plan.recv === null && !repeatSafeValue(cx, optLink[2])) {
    throw positionedError(cx, node, 'emitter: reference plan missing for an optional assignment with an impure receiver — a capture site the planner walk did not reach');
  }
  // Clones alias to their originals' ids, so every re-manifested
  // segment keeps its source mapping (the clone IS a second
  // generated manifestation of the same construct).
  const subst = (x) => {
    if (x === optLink) return aliasCopy(cx, [x[0], x[1], planTemp(plan.recv, x[2]), x[3]], x);
    return isStruct(x) ? aliasCopy(cx, x.map(subst), x) : x;
  };
  const target1 = subst(node[2]);
  // The temp scaffolding stays OUTSIDE the object mark, so the
  // receiver keeps its exact source mapping; the parens and temp are
  // covered by the node's $self row.
  const guard = () => {
    if (plan.recv !== null) {
      cx.b.emit(`(${plan.recv} = `);
      mark(cx, optLink, 'object', () => withExpression(cx, () => expr(cx, optLink[2])));
      cx.b.emit(')');
    } else {
      mark(cx, optLink, 'object', () => expr(cx, optLink[2]));
    }
  };
  const value = () => mark(cx, node, 'value', () => withExpression(cx, () => expr(cx, node[3])));
  // The successful branch: obj/key setup (when captured), then the
  // assignment. Comma-sequenced, so both positions stay a single
  // expression and setup runs only past the guard.
  const emitBranch = () => {
    if (!synth) {
      const target = () => mark(cx, node, 'target', () => withTarget(cx, () => withDeopt(cx, () => expr(cx, target1))));
      target();
      cx.b.emit(' ');
      mark(cx, node, 'operator', () => cx.b.emit(op));
      cx.b.emit(' ');
      value();
      return;
    }
    // Synthesized compound: the target manifests twice (read +
    // write), so its object/key spell through the captured temps.
    emitPlanCaptures(cx, plan, target1, true);
    const ref = SPINE_HEADS.has(target1[0]) ? planTarget(cx, plan, target1, node[2]) : target1;
    synthRespell(cx, node, () => mark(cx, node, 'target', () => withTarget(cx, () => withDeopt(cx, () => expr(cx, ref)))));
  };
  mark(cx, node, '$self', () => {
    if (context === 'statement') {
      cx.b.emit('if (');
      guard();
      cx.b.emit(' != null) ');
      emitBranch();
    } else {
      // Bare ternary — the node keeps its assign tier, so operand
      // positions group it through needsGrouping like any assignment.
      guard();
      cx.b.emit(' != null ? (');
      emitBranch();
      cx.b.emit(') : undefined');
    }
  });
}

// The one form a slice target takes is the statement `a[i..j] = v`.
export function sliceAssignError(cx, node) {
  if (node[0] === '=') {
    return positionedError(cx, node, 'emitter: a slice assignment (`a[i..j] = v`) is a statement — it splices the range in place and has no value form; move it to its own line');
  }
  return positionedError(cx, node, `emitter: a slice takes plain assignment only (\`a[i..j] = v\`) — '${node[0]}' has no in-place reading`);
}

// An `=` node `['=', attrs, target, value]`: rejects the writes no
// binding allows (checkWrite), then emits `[let ]target = value` with
// the role marks voidMarker > annotation > $self around the whole
// assignment. Pattern targets, a declared-in-place `let`, and an
// object-pattern paren wrap follow the cx state noted inline.
export function assign(cx, node) {
  const [, attrs, target, value] = node;
  const name = wordOf(target);
  // A string-literal target is the string-NAMED class field's shape
  // (`"data-src" = v`) — the class-member walk owns that form;
  // everywhere else a string is not an assignment target.
  if (name !== undefined && name[0] === '"') {
    throw positionedError(cx, node, 'emitter: a string is not an assignment target — a string-NAMED member (`"data-src" = v`) lives in a class body');
  }
  if (!cx.inPattern && isPattern(target)) checkPatternNameWrites(cx, node, target);
  // A middle-rest pattern has no JS destructuring form and no
  // expression lowering — only the statement path binds the source
  // once and reads by index. Reaching here means the pattern is in
  // VALUE position, where emitting it verbatim ships bytes no engine
  // parses; reject in the author's vocabulary instead (the for-range
  // ban's model), and name the statement spelling that does work.
  if (middleRestPattern(target)) {
    throw positionedError(cx, node,
      'emitter: a middle-rest pattern (`[a, ...mid, b]`) assigns only as a STATEMENT — '
      + 'it binds its source once and reads by index, which has no expression form; '
      + 'move the assignment to its own line');
  }
  checkWrite(cx, node, target);
  // A void definition (`save! = ->`, the `void` flag) validates its
  // function value and emits as a plain '='; the value's body owns
  // the void shape. The voidMarker role (side-band) covers the
  // whole emitted assignment — the bang's only generated
  // manifestation; mark() is a no-op for plain rows (no such role).
  if (attrs.void === true) registerVoidValue(cx, value, node);
  protoAugmentation(cx, node);
  // Pattern targets emit as direct ES destructuring — names declare
  // in place or hoist like plain targets. An OBJECT pattern that
  // assigns wraps the whole assignment in parens (a bare `{` would
  // open a block); one that DECLARES needs none, `let` already
  // opens a declaration. Inside an enclosing pattern this `=` is a
  // DEFAULT, where parens/grouping are invalid destructuring JS. The
  // default's value is an expression position again.
  const patternTarget = isPattern(target);
  const declares = cx.declaresInPlace.has(node);
  const wrapParens = isObjectShape(target) && !cx.inPattern && !declares;
  // A typed declaration's annotation role (side-band) covers
  // the whole emitted assignment — its only generated manifestation;
  // mark() is a no-op for the untyped rows (no such role).
  // Tier-1 declare-in-place: this statement's `=` also declares its
  // target — a plain name, or every name of a pattern. The `let ` is
  // declaration syntax the statement adds — like semicolons and
  // indentation it sits OUTSIDE all role marks, so every role row
  // (including $self) keeps its exact source↔generated slice.
  if (declares) cx.b.emit('let ');
  mark(cx, node, 'voidMarker', () => mark(cx, node, 'annotation', () => mark(cx, node, '$self', () => {
    if (wrapParens) cx.b.emit('(');
    mark(cx, node, 'target', () => {
      if (patternTarget) withPattern(cx, () => expr(cx, target));
      else withTarget(cx, () => expr(cx, target));
    });
    if (declares) cx.face.tsInlineAnnotation(cx, node);
    cx.b.emit(' ');
    mark(cx, node, 'operator', () => cx.b.emit(node[0]));
    cx.b.emit(' ');
    withBindingName(cx, node, name, value, () =>
      cx.face.tsSeverPin(cx, node, () => mark(cx, node, 'value', () => withExpression(cx, () => expr(cx, value)))));
    if (wrapParens) cx.b.emit(')');
  })));
}

// A reference plan's leading captures, `obj = <object>, key = <key>, `
// (the object under withDeopt when `deopt`).
export function emitPlanCaptures(cx, plan, t, deopt) {
  if (plan.obj !== null) {
    cx.b.emit(`${plan.obj} = `);
    mark(cx, t, 'object', () => (deopt ? withDeopt(cx, () => expr(cx, t[2])) : withExpression(cx, () => expr(cx, t[2]))));
    cx.b.emit(', ');
  }
  if (plan.key !== null) {
    cx.b.emit(`${plan.key} = `);
    mark(cx, t, 'key', () => withExpression(cx, () => expr(cx, t[3])));
    cx.b.emit(', ');
  }
}

// A member target respelled through its plan's captured temps, an alias
// of `owner` so both manifestations map to it.
export function planTarget(cx, plan, t, owner) {
  return cx.stores.alias([t[0], t[1], planTemp(plan.obj, t[2]), planTemp(plan.key, t[3])], owner);
}

// A schema value takes its binding's name (identity for SchemaError,
// the registry, and debug output) while `fn` emits it; a component
// value likewise (the data-part attribute), and a generic component's
// TYPE_PARAMS role rides from `owner` to the lowered class
// (componentExpr) through the same channel.
export function withBindingName(cx, owner, name, value, fn) {
  const prev = [cx.schemaBinding, cx.componentBinding, cx.componentTypeParams];
  cx.componentTypeParams = null;
  if (name !== undefined) {
    if (isNode(value) && value[0] === 'schema') cx.schemaBinding = name;
    if (isComponentDecl(cx, value)) {
      cx.componentBinding = name;
      const text = annotationText(cx, owner, 'typeParams');
      cx.componentTypeParams = text === null ? null : { text, owner };
    }
  }
  fn();
  [cx.schemaBinding, cx.componentBinding, cx.componentTypeParams] = prev;
}

// `const <target>[: T] = `, its target and operator under their roles
// (`kind`, when given, the declaration's minted kind).
export function emitConstHead(cx, node, target, kind = null) {
  cx.b.emit('const ');
  mark(cx, node, 'target', () => cx.b.emit(target));
  if (kind !== null) cx.face.tsNoteKind(cx, node, 'target', kind);
  cx.face.tsAnnotation(cx, node);
  cx.b.emit(' ');
  mark(cx, node, 'operator', () => cx.b.emit('='));
  cx.b.emit(' ');
}

// A typed prototype member (`X::m: T = v`, target
// `X.prototype.m`): the annotation's face manifestation is an
// interface AUGMENTATION line ahead of the assignment — `declare
// global` when the head names an outside type (String, Array), a
// same-module interface when the head is declared here (TS merges
// it with the class declaration). The member then EXISTS on the
// target type: the write checks against the declared type, and
// every call site and hover resolves it. TS-only bytes, so the
// stripped face stays byte-equal to the JS emission; the line is
// marked with the annotation role, so any TS diagnostic on the
// augmentation itself (a malformed type, a generic global outside
// the arity table) maps back to the author's annotation instead of
// dropping with the synthetic span.
//
// An annotation that CANNOT manifest rejects loudly (never a
// silently untyped member): augmentations are legal only at a
// module's top level, and a module-bound head that is not a class
// DECLARATION (an import, an expression-form `A = class`) gives
// the interface nothing to merge with.
function protoAugmentation(cx, node) {
  const proto = protoMemberTarget(node);
  const text = proto !== null ? annotationText(cx, node) : null;
  if (text === null) return;
  const id = cx.stores.idOf(node);
  const protoError = (message) => {
    const row = id !== null ? cx.stores.role(id, 'annotation') : null;
    return row !== null && row.sourceStart != null
      ? positionedErrorAt(row.sourceStart, row.sourceEnd, message)
      : positionedError(cx, node, message);
  };
  if (node !== cx.moduleTopStmt) {
    throw protoError(
      'emitter: an annotated prototype member must be a module top-level statement — ' +
      'the annotation manifests as an interface augmentation, which TypeScript admits ' +
      'only at a module\'s top level; move the write there or drop the annotation');
  }
  if (cx.moduleClassNames?.has(proto.head)) {
    cx.face.tsAugment(cx, node, id, proto, `interface ${proto.head} { `, `: ${text} }\n`);
  } else if (!cx.scopes[0].has(proto.head)) {
    const params = PROTO_GENERIC_PARAMS[proto.head] ?? '';
    cx.face.tsAugment(cx, node, id, proto, `declare global { interface ${proto.head}${params} { `, `: ${text} } }\n`);
  } else {
    throw protoError(
      `emitter: the annotation on \`${proto.head}::${proto.member}\` cannot augment — ` +
      `\`${proto.head}\` is a module binding, not a class declaration, so the interface has ` +
      `nothing to merge with; declare \`class ${proto.head}\`, drop the annotation, or ` +
      'describe the member in a workspace .d.ts');
  }
}

// An array pattern whose rest sits BEFORE the last element:
// `[a, ...mid, b]` — JS forbids the shape, so it takes a statement
// lowering instead of the destructuring passthrough.
export function middleRestPattern(x) {
  if (!isNode(x) || x[0] !== 'array') return false;
  const els = x.slice(2);
  const at = els.findIndex(isSpread);
  return at !== -1 && at < els.length - 1;
}

// The middle-rest lowering: the source binds ONCE (pure sources
// spell directly), heads read by index, the rest slices between,
// and the tail reads from the end (`ind` is the caller's indentation
// depth, for the statement separators):
//   [a, ...mid, b, c] = src
//   → a = _ref[0]; mid = _ref.slice(1, -2); b = _ref[_ref.length - 2]; …
export function middleRestAssign(cx, node, ind) {
  // This lowering is dispatched AHEAD of the guarded assign path, so
  // the write checks have to run here too — `[...rest, flag] = src`
  // reaches no other guard.
  checkExportedConstWrite(cx, node, node[2]);
  checkImportWrite(cx, node, node[2]);
  checkMemberWrite(cx, node, node[2]);
  checkPatternNameWrites(cx, node, node[2]);
  const els = node[2].slice(2);
  const at = els.findIndex(isSpread);
  // Each element's target: its name node, or null for an elision,
  // which binds nothing but still holds its index.
  const targets = els.map((e, i) => {
    const t = i === at ? e[2] : e;
    if (isNone(t)) return null;
    if (wordOf(t) === undefined) {
      throw positionedError(cx, node, 'emitter: a middle-rest pattern takes plain names (`[a, ...mid, b]`) — nested patterns have no single-read lowering');
    }
    return t;
  });
  const heads = targets.slice(0, at);
  const rest = targets[at];
  const tail = targets.slice(at + 1);
  mark(cx, node, '$self', () => {
    const src = node[3];
    const ref = repeatSafeValue(cx, src) ? null : loopTempName(cx, '_ref');
    let first = true;
    // Statements after the first start a new line; the first follows
    // the caller's indentation.
    const open = (t) => {
      if (!first) cx.b.emit(`;\n${'  '.repeat(ind)}`);
      first = false;
      withTarget(cx, () => expr(cx, t));
      cx.b.emit(' = ');
    };
    if (ref !== null) {
      // A scope-level const claims its name for the whole compile
      // (a for-header temp is reserved only while its loop emits).
      cx.temps.used.add(ref);
      cx.b.emit(`const ${ref} = `);
      mark(cx, node, 'value', () => expr(cx, src));
      first = false;
    }
    const srcText = () => { if (ref !== null) cx.b.emit(ref); else expr(cx, src); };
    heads.forEach((t, i) => {
      if (t === null) return;
      open(t);
      srcText();
      cx.b.emit(`[${i}]`);
    });
    if (rest !== null) {
      open(rest);
      srcText();
      cx.b.emit(tail.length > 0 ? `.slice(${heads.length}, -${tail.length})` : `.slice(${heads.length})`);
    }
    tail.forEach((t, i) => {
      if (t === null) return;
      open(t);
      srcText();
      cx.b.emit(`[`);
      srcText();
      cx.b.emit(`.length - ${tail.length - i}]`);
    });
  });
}

// A slice as an assignment target: `["[]", obj, ["..", from, to]]`
// (either end may be null — an open end).
export function sliceTarget(t) {
  return isNode(t) && t[0] === '[]' && t.length === 4 && isNode(t[3]) &&
    (t[3][0] === '..' || t[3][0] === '...') && t[3].length === 4 ? t : null;
}

// `a[i..j] = v` → `a.splice(i, count, ...[].concat(v))`: the range's
// elements are replaced in place by the value's — an array's items,
// a scalar as one item (CoffeeScript's concat reading). An open end
// splices to the end (`Infinity`); a missing start begins at 0. The
// count is `j - i + 1` for an inclusive range and `j - i` for an
// exclusive one, folded when both ends are integer literals. An
// array-literal value without holes spreads inline. A negative
// literal bound rejects: a count from the end needs the length,
// which the read form (`slice`) has and `splice` does not.
export function sliceAssignStatement(cx, node) {
  const [, , target, value] = node;
  const [, , obj, range] = target;
  const [op, , from, to] = range;
  const int = (x) => (isIntegerLiteral(wordOf(x)) ? parseInt(wordOf(x).replace(/_/g, ''), 10) : null);
  const plain = (x) => wordOf(x) !== undefined;
  for (const bound of [from, to]) {
    if (isNode(bound) && bound[0] === '-' && bound.length === 3 && isIntegerLiteral(wordOf(bound[2]))) {
      throw positionedError(cx, node, 'emitter: a slice assignment cannot count from the end — `splice` takes a count, not a negative index; open the range instead (`a[i..] = v`) or compute the bound from `a.length`');
    }
  }
  // A plain name goes through expr(): a reactive binding unwraps.
  const endExpr = (x) => {
    if (plain(x)) expr(cx, x);
    else { cx.b.emit('('); expr(cx, x); cx.b.emit(')'); }
  };
  mark(cx, node, '$self', () => {
    mark(cx, node, 'target', () => mark(cx, target, '$self', () => {
      head(cx, target, 'object', obj);
      cx.b.emit('.splice(');
      mark(cx, target, 'key', () => {
        if (isNone(from)) cx.b.emit('0'); else endExpr(from);
        cx.b.emit(', ');
        if (isNone(to)) {
          cx.b.emit(hostGlobal(cx, 'Infinity'));
        } else if (int(to) !== null && (isNone(from) || int(from) !== null)) {
          cx.b.emit(String(int(to) - (isNone(from) ? 0 : int(from)) + (op === '..' ? 1 : 0)));
        } else {
          endExpr(to);
          if (!isNone(from)) { cx.b.emit(' - '); endExpr(from); }
          if (op === '..') cx.b.emit(' + 1');
        }
      });
    }));
    mark(cx, node, 'operator', () => {});
    const inline = isNode(value) && value[0] === 'array' && value.slice(2).every((el) => !isSpread(el) && !isNone(el));
    mark(cx, node, 'value', () => {
      if (inline) {
        value.slice(2).forEach((el) => { cx.b.emit(', '); callArg(cx, el); });
      } else {
        cx.b.emit(', ...[].concat(');
        expr(cx, value);
        cx.b.emit(')');
      }
    });
    cx.b.emit(')');
  });
}

