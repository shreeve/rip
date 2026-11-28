// Components: the declaration and its member model.
//
// A component declaration lowers to an anonymous class extending the
// runtime's __Component: members categorize into the declaration
// model; value members initialize in SOURCE ORDER inside
// _init(<props>), offers register next, and effects start last (a
// reaction never fires against a half-built instance); methods and the
// lifecycle hooks emit as class methods; the render block lowers to
// _create()/_setup() (src/emit/render.js). The categorization is TOTAL
// — a body statement matching no category REJECTS positioned, duplicate
// members and render blocks reject, and `offer` takes a state
// declaration only.

import { isComponentName, memberPathText, componentPathRoot, restReadKeys } from '../render.js';
import { COMPONENT_HOOKS } from './names.js';
import { isNode, isNone, wordOf } from '../sexpr.js';
import { COMPONENT_RUNTIME_FIELDS, isHtmlTag } from './helpers.js';
import { isFunc, thisField, memberTarget, chainLeaves, isTypedWrapper, semanticKindIn, isObjectShape, isBlock } from './tree.js';
import { capturedExprText, containsAwait, containsYield, emitLeaf, emitQuotedWord, expr, isEffectDecl, isGateDecl, isReactiveDecl, isReadonlyDecl, mark, noteSilence, noteVocabulary, positionedError, positionedErrorAt, roleRow, rowIdOf, withExpression } from './core.js';
import { blockFunctionBody, computedBody, effectBodyYields, effectExpressionBody, effectValue, firstAwaitIn, importSpecOf, operandExpr } from './reactive.js';
import { hoistLine, hoistOf, inScope, loopTempName, runtimeName, scopedHoist } from './scope.js';
import { renderBody } from './render.js';
import { methodBlock } from './classes.js';
import { emitParams } from './functions.js';

// The namespace an `svg` subtree's elements are created in.
export const SVG_NS = 'http://www.w3.org/2000/svg';

// The kind checks: a plumbing list can begin with the names `render`,
// `offer` or `accept`, so the NodeStore semanticKind decides
// everywhere (the head-naming convention).
function componentKindOf(cx, x, kind, len) {
  if (!isNode(x) || x[0] !== kind || x.length !== len) return false;
  return semanticKindIn(cx.stores, x) === kind;
}

export function isComponentDecl(cx, x) { return componentKindOf(cx, x, 'component', 4); }
export function isRenderNode(cx, x) { return componentKindOf(cx, x, 'render', 3); }
export function isOfferNode(cx, x) { return componentKindOf(cx, x, 'offer', 3); }
export function isAcceptNode(cx, x) { return componentKindOf(cx, x, 'accept', 4); }

// A property path's words, root first, or null when anything but a
// word roots it.
export function gateChain(node) {
  const words = chainLeaves(node).map(wordOf);
  return words[0] === undefined ? null : words;
}

// The leaf of a one-word gate path (`@stash.orders`); a dotted path
// spells more than one leaf, and has none.
function gatePathLeaf(gate) {
  const leaves = chainLeaves(gate.pathNode);
  return leaves.length === 3 ? leaves[2] : null;
}

// Pure analysis of the source-only gate descriptor. Nothing here
// consults generated text: path and key policy are facts of the tree.
// Returns { path, pathNode, key, keyCode, keyParts } (the `@stash.` path
// without its prefix; keyCode is a literal or a `params.`/`query.` path),
// or { error: 'arity'|'path'|'key', node } naming the node to blame.
export function gateSource(node) {
  const pathNode = node[3];
  const keys = node.slice(4);
  if (keys.length > 1) return { error: 'arity', node };
  const key = keys[0] ?? null;
  const segments = gateChain(pathNode);
  if (segments === null || segments.length < 3 ||
      segments[0] !== 'this' || segments[1] !== 'stash') {
    return { error: 'path', node: pathNode };
  }
  const path = segments.slice(2).join('.');
  if (key === null) return { path, pathNode, key: null, keyCode: null, keyParts: null };

  const word = wordOf(key);
  if (word !== undefined &&
      (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(word.replace(/_/g, '')) ||
       /^["'][^]*["']$/.test(word) || word === 'true' || word === 'false')) {
    return { path, pathNode, key, keyCode: word, keyParts: null };
  }
  const keySegments = gateChain(key);
  if (keySegments === null) return { error: 'key', node: key };
  if (keySegments[0] === 'this') keySegments.shift();
  if (keySegments[0] !== 'params' && keySegments[0] !== 'query') {
    return { error: 'key', node: key };
  }
  return { path, pathNode, key, keyCode: keySegments.join('.'), keyParts: keySegments };
}

// Deterministic FNV-1a (32-bit) over a JSON payload — HMR shape/impl
// fingerprints. Emission-only; never rediscovered from generated text.
function hmrFingerprint(value) {
  const s = JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// The scope `_init` emits in, over its hoisted names — shared by every
// method that re-states a member initializer or an effect.
function inInitScope(cx, names, fn) {
  cx.scopes.push(names);
  cx.rframes.push({ reactive: new Set(), bound: names });
  try { fn(); } finally {
    cx.rframes.pop();
    cx.scopes.pop();
  }
}

// A member initializer, in operand position under the declaration's
// value role.
export function emitMemberValue(cx, stmt, value) {
  mark(cx, stmt, 'value', () => withExpression(cx, () => operandExpr(cx, value)));
}

// A member's emitted NAME re-marks the declaration's target role —
// an exact row inside the line's cover when the source spells the
// bare name (a breakpoint on the declaration lands on its init line);
// `@name` targets record covers.
export function emitMemberName(cx, stmt, name, role = 'target') {
  const lhsStart = cx.b.offset;
  cx.b.emit('this.');
  mark(cx, stmt, role, () => cx.b.emit(name));
  cx.face.tsMemberInitSite(cx, stmt, role, lhsStart);
}

// static __hmrId / __hmrSig for a module-scope named component.
// Call only when `cx.options.hmr && cx.options.modulePath` — the production path
// never reaches here.
function emitComponentHmrMeta(cx, pad, model, extendsHost, initNames) {
  const sortNames = (names) => [...names].sort();
  const props = sortNames(model.declaredProps);
  const state = sortNames(model.stateVars.map((m) => m.name));
  const computed = sortNames(model.derivedVars.map((m) => m.name));
  const methodNames = sortNames(model.methods.map((m) => m.name));
  const hookNames = sortNames(model.hooks.map((h) => h.name));
  const gates = model.gateVars.length;
  const shape = hmrFingerprint({ props, state, computed, gates, extends: extendsHost });
  const impl = hmrFingerprint({ methods: methodNames, hooks: hookNames, render: model.renderNode !== null });
  const id = `${cx.options.modulePath}#${cx.componentBinding}`;
  // `inits` fingerprints each `:=` initializer's COMPILED text, the
  // text its `__hmrInit` thunk re-states, so whitespace and quote
  // style never reset a slot. Source order, which is reset order.
  const inits = {};
  inInitScope(cx, initNames, () => {
    for (const m of model.stateVars) {
      if (m.value === undefined) continue;
      inits[m.name] = hmrFingerprint(capturedExprText(cx, () => operandExpr(cx, m.value)));
    }
  });
  const sig = { shape, impl, state, computed, props, gates, extends: extendsHost, inits };
  cx.b.emit(`${pad}static __hmrId = ${JSON.stringify(id)};\n`);
  cx.b.emit(`${pad}static __hmrSig = ${JSON.stringify(sig)};\n`);
}

// static __hmrInit — one thunk per `:=` slot with an initializer,
// called with the instance as `this`, so a patch can re-run a changed
// initializer without re-running `_init`. A public slot's thunk
// spells the default alone: whether the construction site supplies
// the value is the runtime's to know. Each thunk is its own function
// scope, so the inner assignment targets `_init` hoists at its top
// hoist here per slot (analysis's slot facts). Same gate as
// emitComponentHmrMeta.
function emitComponentHmrInit(cx, pad, stateVars, initNames, initFacts) {
  const slots = [];
  for (const m of stateVars) {
    if (m.value === undefined) continue;
    const slot = initFacts?.slots?.get(rowIdOf(cx, m.value)) ?? null;
    slots.push({ m, entries: scopedHoist(cx, [m.value], [], slot).entries });
  }
  if (slots.length === 0) return;
  cx.b.emit(`${pad}static __hmrInit = {\n`);
  inInitScope(cx, initNames, () => {
    for (const { m, entries } of slots) {
      cx.b.emit(`${pad}  ${m.name}() { `);
      if (entries.length) {
        hoistLine(cx, entries);
        cx.b.emit(' ');
      }
      cx.b.emit('return ');
      emitMemberValue(cx, m.node, m.value);
      cx.b.emit('; },\n');
    }
  });
  cx.b.emit(`${pad}};\n`);
}

// The root binding of a component path (`Card`, `Ns.Card`) this
// module binds or imports, or null when `path` names no such
// component.
function boundComponentRoot(cx, path) {
  if (path === null) return null;
  const root = componentPathRoot(path);
  return isComponentName(path.slice(path.lastIndexOf('.') + 1)) && (inScope(cx, root) || cx.facts.moduleBound.has(root)) ? root : null;
}

// `component extends <host>` — the rest-forwarding surface. The host
// is an HTML tag, or a component this module binds or imports; the
// render must construct it, and the caller's undeclared props land on
// it. A component host is delegation, never inheritance: nothing of
// its body is visible here, and its class is not this class's parent.
function componentHost(cx, node, parent) {
  if (isNone(parent)) return { extendsTag: null, extendsComponent: null };
  const p = wordOf(parent) ?? memberPathText(parent);
  if (p !== null && isHtmlTag(p) && !p.includes('#')) return { extendsTag: p, extendsComponent: null };
  const root = boundComponentRoot(cx, p);
  if (root === null) {
    throw positionedError(cx, node,
      `emitter: 'component extends' takes an HTML tag or a component bound in this module — rest props forward ` +
      `onto the first one the render creates; '${p ?? '…'}' is neither`);
  }
  if (p === cx.componentBinding) {
    throw positionedError(cx, node,
      `emitter: component '${p}' cannot extend itself — the render would construct it without end`);
  }
  // The declaration file spells the host through the path, and it
  // declares imports and components, never a plain value.
  if (root !== p && importSpecOf(cx, root) === null) {
    throw positionedError(cx, node,
      `emitter: 'component extends ${p}' roots at '${root}', a binding of this module — a host named through a ` +
      'path must root at an import (`import * as Ns …`), since a declaration file spells the host through it');
  }
  return { extendsTag: null, extendsComponent: p };
}

// ── Categorization: the member model, total by construction ──
function categorizeComponent(cx, node, body, stmts, extendsHost) {
  const model = {
    readonlyVars: [], plainVars: [], stateVars: [], derivedVars: [], gateVars: [],
    methods: [], hooks: [], effects: [], offeredVars: [], acceptedVars: [],
    acceptProviders: new Map(),
    renderNode: null,
    members: new Map(),          // name → kind (the frame's map)
    memberReactive: new Set(),
    seen: new Map(),             // name → first-declaring stmt (dup detection, hooks included)
    declaredProps: [],
  };
  const { members, memberReactive, seen } = model;
  const declare = (name, kind, stmt, reactive) => {
    if (seen.has(name)) {
      throw positionedError(cx, stmt,
        `emitter: duplicate component member '${name}' — it is already declared in this component body; ` +
        `duplicates clobber silently across kinds`, node);
    }
    if (COMPONENT_RUNTIME_FIELDS.has(name)) {
      throw positionedError(cx, stmt,
        `emitter: component member '${name}' collides with component runtime state — ` +
        'the runtime owns this exact instance field; rename the member', node);
    }
    // The lowering emits these method names into the same class body,
    // and JS keeps the last of two same-named methods.
    if (name === '_init' || name === '_create' || name === '_setup' || /^create_block_\d+$/.test(name)) {
      throw positionedError(cx, stmt,
        `emitter: component member '${name}' collides with the generated lifecycle machinery — '_init', ` +
        "'_create', '_setup', and 'create_block_N' are the class methods the component lowering emits (a " +
        'same-named member would silently replace the generated one at runtime); rename the member', node);
    }
    // __Component's own methods: the child protocol and the unmount
    // cascade call them on every instance, and the typed artifacts
    // would declare the name twice. The runtime rejects declared PROPS
    // of these names at construction; this closes the member half.
    if (name === 'mount' || name === 'unmount' || name === '_bound') {
      throw positionedError(cx, stmt,
        `emitter: component member '${name}' collides with the component runtime API — 'mount', 'unmount', and '_bound' ` +
        "are __Component's own methods, and the machinery calls them on every instance (a " +
        'same-named member would silently shadow them); rename the member', node);
    }
    seen.set(name, stmt);
    if (kind !== 'hook') {
      members.set(name, kind);
      if (reactive) memberReactive.add(name);
    }
  };
  const rejectBody = (stmt) => {
    const msg =
      'emitter: a component body line must be a member declaration — state (`x := v`, `@x := v`), a prop (`@x`, `@x?`), ' +
      'computed (`x ~= e`), readonly (`x =! v`), a plain field (`x = v`), a method (`save = (e) ->`), a lifecycle hook ' +
      '(beforeMount/mounted/beforeUnmount/unmounted/onError), an effect (`~> …`), `offer`/`accept`, or `render` — ' +
      'this statement matches no category';
    // PRIMITIVE body lines (a bare string or number literal) carry
    // no NodeStore row, so the standard fallback would point at the
    // component head. Derive the offending line's span from the
    // NEIGHBORING statements' recorded spans instead (the
    // positionedErrorAt convention: derived, never invented).
    const src = cx.b.source;
    if (rowIdOf(cx, stmt) === null && src !== null) {
      const spanOf = (x) => {
        const id = rowIdOf(cx, x);
        return id !== null ? cx.stores.selfSpan(id) : null;
      };
      const k = stmts.indexOf(stmt);
      const blockSpan = spanOf(body);
      let start = null;
      for (let j = k - 1; j >= 0 && start === null; j--) start = spanOf(stmts[j])?.[1] ?? null;
      if (start === null) start = blockSpan?.[0] ?? null;
      if (start !== null) {
        while (start < src.length && /\s/.test(src[start])) start++;
        let end = null;
        for (let j = k + 1; j < stmts.length && end === null; j++) end = spanOf(stmts[j])?.[0] ?? null;
        if (end === null) end = blockSpan?.[1] ?? start;
        while (end > start && /\s/.test(src[end - 1])) end--;
        throw positionedErrorAt(start, end, msg);
      }
    }
    throw positionedError(cx, stmt, msg, node);
  };
  const rejectOffer = (stmt) => {
    throw positionedError(cx, stmt,
      'emitter: offer takes a state declaration — `offer theme := v` — so every offered value is a ' +
      'container an accept reads and writes', node);
  };
  const rejectInitAwait = (stmt, value, what) => {
    if (firstAwaitIn(cx, value) !== null) {
      throw positionedError(cx, stmt, `emitter: a component ${what} initializer cannot await or yield — _init runs synchronously during construction`, node);
    }
  };
  const gateError = (stmt, role, at, message) => {
    const row = roleRow(cx, stmt, role);
    if (row?.sourceStart != null) {
      throw positionedErrorAt(row.sourceStart, row.sourceEnd, message);
    }
    throw positionedError(cx, at, message, stmt, node);
  };
  // A bare prop `@name`, an optional `@name?` or a typed `@name: T`.
  const declareProp = (stmt, name, required) => {
    declare(name, 'prop', stmt, true);
    model.stateVars.push({ name, value: undefined, isPublic: true, required, node: stmt });
  };
  const declareCallable = (name, func, isVoid, stmt, owner) => {
    const hook = COMPONENT_HOOKS.has(name);
    declare(name, hook ? 'hook' : 'method', stmt, false);
    (hook ? model.hooks : model.methods).push({ name, func, isVoid, node: owner });
  };

  const categorize = (stmt) => {
    if (isRenderNode(cx, stmt)) {
      if (model.renderNode !== null) {
        throw positionedError(cx, stmt,
          'emitter: duplicate render block — a component takes exactly one', node);
      }
      model.renderNode = stmt;
      return;
    }
    if (isAcceptNode(cx, stmt)) {
      cx.face.tsNoteHeadKeyword(cx, 'context-channel', 'accept', stmt);
      const name = wordOf(stmt[2]);
      if (isNone(stmt[3])) {
        throw positionedError(cx, stmt,
          `emitter: accept names its provider — \`accept ${name} from <Component>\` reads the nearest ` +
          'ancestor instance of that component', node);
      }
      const provider = wordOf(stmt[3]) ?? memberPathText(stmt[3]);
      const root = boundComponentRoot(cx, provider);
      if (root === null) {
        throw positionedError(cx, stmt,
          `emitter: accept reads from a component bound in this module — '${provider ?? '…'}' is not one`, node);
      }
      // As a host's: the declaration file spells the member through the path.
      if (root !== provider && importSpecOf(cx, root) === null) {
        throw positionedError(cx, stmt,
          `emitter: accept reads from '${provider}', which roots at '${root}', a binding of this module — a provider ` +
          'named through a path must root at an import (`import * as Ns …`), since a declaration file spells the ' +
          'member through it', node);
      }
      declare(name, 'accept', stmt, true);
      model.acceptedVars.push(name);
      model.acceptProviders.set(name, stmt[3]);
      return;
    }
    if (isGateDecl(cx, stmt)) {
      const target = memberTarget(stmt[2]);
      if (target === null) {
        gateError(stmt, 'target', stmt[2],
          "emitter: a render gate ('<~') target must be one private component name — patterns and member chains cannot name a gate");
      }
      if (target.isPublic) {
        gateError(stmt, 'target', stmt[2],
          `emitter: render gate '${target.name}' must be private — '@${target.name} <~ …' would expose route-prefetched state as a caller prop; remove '@' and pass an explicit prop where public input is intended`);
      }
      const source = gateSource(stmt);
      if (source.error === 'arity') {
        gateError(stmt, 'key', source.node,
          "emitter: a keyed render gate takes exactly one key argument — use @stash.name(params.id)");
      }
      if (source.error === 'path') {
        gateError(stmt, 'rhs', source.node,
          "emitter: '<~' requires a literal @stash.<path> on the right-hand side, optionally called with one key");
      }
      if (source.error === 'key') {
        gateError(stmt, 'key', source.node,
          "emitter: a keyed render gate key may only be a literal, params, query, or a path into one (for example params.id or @query.tab)");
      }
      declare(target.name, 'gate', stmt, true);
      model.gateVars.push({ name: target.name, ...source, node: stmt });
      return;
    }
    if (isReactiveDecl(cx, stmt)) {
      const t = memberTarget(stmt[2]);
      if (t === null) {
        throw positionedError(cx, stmt,
          `emitter: a component ${stmt[0] === 'state' ? 'state' : 'computed'} member takes a plain name or '@name' — ` +
          'patterns and member chains have no member reading', node);
      }
      if (stmt[0] === 'state') {
        rejectInitAwait(stmt, stmt[3], 'state');
        declare(t.name, 'state', stmt, true);
        model.stateVars.push({ name: t.name, value: stmt[3], isPublic: t.isPublic, required: false, node: stmt });
      } else {
        if (containsAwait(cx, stmt[3])) {
          throw positionedError(cx, stmt, "emitter: a computed ('~=') body cannot await — computeds evaluate synchronously (make it a state written by an effect)", node);
        }
        if (containsYield(cx, stmt[3])) {
          throw positionedError(cx, stmt, "emitter: a computed ('~=') body cannot yield — computeds evaluate synchronously", node);
        }
        declare(t.name, 'computed', stmt, true);
        model.derivedVars.push({ name: t.name, value: stmt[3], node: stmt });
      }
      return;
    }
    if (isReadonlyDecl(cx, stmt)) {
      const t = memberTarget(stmt[2]);
      if (t === null) {
        throw positionedError(cx, stmt,
          "emitter: a component readonly member takes a plain name or '@name' — patterns and member chains have no member reading", node);
      }
      rejectInitAwait(stmt, stmt[3], 'readonly');
      declare(t.name, 'readonly', stmt, false);
      model.readonlyVars.push({ name: t.name, value: stmt[3], isPublic: t.isPublic, node: stmt });
      return;
    }
    if (isEffectDecl(cx, stmt)) {
      if (!isNone(stmt[2])) {
        throw positionedError(cx, stmt,
          `emitter: a bound effect ('${wordOf(stmt[2]) ?? '…'} ~> …') has no component-body reading — ` +
          'the handle would bind nothing; use a bare `~> …` effect, or bind the handle inside a method', node);
      }
      // The runtime calls the effect function, so a generator body
      // would never run. Component effects emit outside effectValue,
      // which makes the same check for every other effect position.
      if (effectBodyYields(cx, stmt[3])) {
        throw positionedError(cx, stmt, "emitter: an effect ('~>') body cannot yield — the runtime calls the effect function (make the generator a named function the effect calls)", stmt);
      }
      model.effects.push(stmt);
      return;
    }
    const optional = isNode(stmt) && stmt[0] === '?' && stmt.length === 3;
    if (optional || isTypedWrapper(stmt)) {
      const t = memberTarget(stmt[2]);
      if (t === null || !t.isPublic) rejectBody(stmt);
      declareProp(stmt, t.name, !optional);
      return;
    }
    const field = thisField(stmt);
    if (field !== null) {
      declareProp(stmt, field, true);
      return;
    }
    // Plain assigns: fields, methods, lifecycle hooks.
    if (isNode(stmt) && stmt[0] === '=' && stmt.length === 4) {
      const t = memberTarget(stmt[2]);
      if (t === null) rejectBody(stmt);
      const isVoid = stmt[1].void === true;
      if (COMPONENT_HOOKS.has(t.name)) {
        if (!isFunc(stmt[3])) {
          throw positionedError(cx, stmt,
            `emitter: the lifecycle hook '${t.name}' takes a function value — \`${t.name} = -> …\``, node);
        }
      }
      if (isFunc(stmt[3])) {
        declareCallable(t.name, stmt[3], isVoid, stmt, stmt);
        return;
      }
      if (isVoid) {
        throw positionedError(cx, stmt, "emitter: the void marker (a trailing '!' on the defined name) requires a function value — `save! = ->`", node);
      }
      rejectInitAwait(stmt, stmt[3], 'member');
      declare(t.name, 'plain', stmt, false);
      model.plainVars.push({ name: t.name, value: stmt[3], isPublic: t.isPublic, node: stmt });
      return;
    }
    // Colon-method groups (`save: (e) -> …` lines wrap into one
    // implicit object statement).
    if (isObjectShape(stmt)) {
      for (let i = 2; i < stmt.length; i++) {
        const pair = stmt[i];
        const name = wordOf(pair[2]);
        if (pair[0] !== ':' || pair[1].shorthand === true || name === undefined || !isFunc(pair[3])) rejectBody(stmt);
        declareCallable(name, pair[3], pair[1].void === true, stmt, pair);
      }
      return;
    }
    rejectBody(stmt);
  };

  for (const stmt of stmts) {
    if (isOfferNode(cx, stmt)) {
      const payload = stmt[2];
      if (!(isReactiveDecl(cx, payload) && payload[0] === 'state')) rejectOffer(stmt);
      cx.face.tsNoteHeadKeyword(cx, 'context-channel', 'offer', stmt);
      categorize(payload);
      model.offeredVars.push(memberTarget(payload[2]).name);
      continue;
    }
    categorize(stmt);
  }
  // Declared props — the names a parent may pass; the runtime's
  // constructor validates incoming keys against this set (the
  // compile half of that validation).
  for (const { name, isPublic } of [...model.stateVars, ...model.readonlyVars, ...model.plainVars]) {
    if (isPublic) model.declaredProps.push(name);
  }

  // Under `extends`, `rest` is the runtime-owned reactive view of
  // the undeclared caller props — a user member of that name would
  // shadow the machinery.
  if (extendsHost !== null) {
    if (seen.has('rest')) {
      throw positionedError(cx, seen.get('rest'),
        "emitter: a component that extends a host cannot declare a member named 'rest' — `@rest` is the reactive " +
        'view of the undeclared caller props (the rest-forwarding seam)', node);
    }
    members.set('rest', 'rest');
    memberReactive.add('rest');
    // `asChild` is the caller's word for rendering the projected
    // element as the host; a declared prop of that name would take it
    // off the rest map before the host line could read it.
    if (model.declaredProps.includes('asChild')) {
      throw positionedError(cx, seen.get('asChild'),
        "emitter: a component that extends a host cannot declare a prop named 'asChild' — `asChild` at a " +
        'call site renders the projected element as the host, and the key is reserved beside key, ref, and children', node);
    }
  }
  return model;
}

// ["component", {}, parent|none, ["block", {}, …]] — the declaration.
// Expression position (the value of `Card = component …`); statement
// position groups like a class expression.
export function componentExpr(cx, node) {
  const [, , parent, body] = node;
  const { extendsTag, extendsComponent } = componentHost(cx, node, parent);
  const extendsHost = extendsTag ?? extendsComponent;
  const host = cx.face.tsComponentHeadSpans(cx, node, extendsTag, extendsComponent);
  const stmts = isBlock(body) ? body.slice(2) : [];
  const model = categorizeComponent(cx, node, body, stmts, extendsHost);
  const { members, memberReactive, renderNode } = model;

  // A MODULE-SCOPE component binding claims its name once: rebinding
  // would compile silently (the second class wins; instances of the
  // first keep the old identity) and the typed artifacts would merge
  // two same-named companion interfaces silently. Keyed by node so the
  // builder probe's re-emission of one statement never self-collides;
  // nested scopes (function bodies, member-held components) are out —
  // their bindings never reach the module surface.
  const moduleNamed = cx.scopes.length === 1 && typeof cx.componentBinding === 'string';
  if (moduleNamed) {
    const prior = cx.moduleComponentNames.get(cx.componentBinding);
    if (prior !== undefined && prior !== node) {
      throw positionedError(cx, node,
        `emitter: component '${cx.componentBinding}' is bound more than once at module scope — rebinding ` +
        'clobbers the first class silently (existing instances keep the old identity) and the typed artifacts ' +
        'would merge two same-named companion interfaces; give each component its own name');
    }
    cx.moduleComponentNames.set(cx.componentBinding, node);
  }
  // The type story: walked ONCE here, after every rejection class
  // above has had its chance.
  const tsInfo = cx.face.tsComponentTypeInfo(cx, node, moduleNamed, host);
  const memberKinds = cx.face.tsMemberKinds(cx, tsInfo, extendsHost !== null);
  // The keys the body reads back through `@rest`: a read of `class`
  // or `style` takes that key out of the host line's automatic merge.
  const restReads = extendsHost !== null ? restReadKeys(stmts) : new Set();
  const frame = { members, memberReactive, memberKinds, name: cx.componentBinding, extendsTag, extendsComponent, restReads, plainWrites: new Map(), renderPlainReads: new Set() };
  const ind = cx.ind;
  const pad = '  '.repeat(ind + 1);
  const ipad = pad + '  ';
  cx.cframes.push(frame);
  cx.rframes.push({ reactive: new Set(), bound: new Set(), members, memberReactive, memberKinds });
  const prevMethod = cx.methodName;
  cx.methodName = null;

  // _init hoists inner assignment targets of member initializers at
  // its own top (each is a real function scope). Multi-statement
  // computed (`~=`) bodies are excluded — they open their own
  // funcBlock hoist via computedBody; parenthetical blocks on
  // readonly/plain/state still emit inline here and must keep
  // collecting (otherwise `this.x = (a = 1, a)` throws undeclared).
  const initValues = [
    ...[...model.readonlyVars, ...model.plainVars, ...model.stateVars].map((m) => m.value),
    ...model.derivedVars
      .map((m) => m.value)
      .filter((v) => !(isBlock(v) && v.length > 3)),
  ].filter((v) => v !== undefined);
  const initFacts = hoistOf(cx, initValues);
  const { entries: initHoist, names: initNames } = scopedHoist(cx, initValues, [], initFacts);

  mark(cx, node, '$self', () => {
    cx.b.emit('class');
    // Generic component: the declaration's TYPE_PARAMS side-band role
    // (threaded by assign(), the componentBinding pattern) emits on the
    // lowered class — a TS-only region on the class expression
    // (`class<TOption extends TOptionShape> extends __Component`).
    cx.face.tsComponentTypeParams(cx);
    cx.b.emit(` extends ${runtimeName(cx, '__Component')} {\n`);
    cx.face.tsComponentDeclares(cx, tsInfo, pad);
    if (model.gateVars.length > 0) emitComponentGates(cx, model.gateVars, tsInfo, pad);
    if (model.declaredProps.length > 0) {
      cx.b.emit(`${pad}static __props = [${model.declaredProps.map((n) => `'${n}'`).join(', ')}];\n`);
    }
    if (extendsHost !== null) {
      // The runtime's rest seam reads this: undeclared constructor
      // props collect into the reactive `rest` view and forward
      // onto the host (the rest machinery lives on __Component).
      // A tag's string maps to the head's tag word; a component's maps
      // nowhere — the head's bytes belong to the face reference.
      cx.b.emit(`${pad}static __extends = `);
      if (extendsTag !== null) emitQuotedWord(cx, wordOf(parent) === extendsTag ? parent : null, extendsTag);
      else cx.b.emit(`'${extendsComponent}'`);
      cx.b.emit(';\n');
    }
    if (moduleNamed) {
      cx.componentNames.push(cx.componentBinding);
      cx.face.tsNoteComponentProps(cx, tsInfo);
    }
    // HMR identity/signature — module-scope named components only.
    // Gated on `hmr`: off keeps production bytes unchanged.
    const hmrMeta = cx.options.hmr && cx.options.modulePath && moduleNamed;
    if (hmrMeta) emitComponentHmrMeta(cx, pad, model, extendsHost, initNames);
    cx.face.tsComponentCtor(cx, tsInfo, pad);
    emitComponentInit(cx, model, stmts, ind, tsInfo, { names: initNames, entries: initHoist });

    // Under hmr, effects live in `_hmrBindEffects` so `_hmrRerender`
    // can recreate them after disposing the owner frame without
    // re-running `_init` (which would duplicate state containers).
    if (cx.options.hmr && model.effects.length > 0) {
      cx.b.emit(`${pad}_hmrBindEffects() {\n`);
      inInitScope(cx, initNames, () => emitComponentEffects(cx, model.effects, ipad, ind));
      cx.b.emit(`${pad}}\n`);
    }

    if (hmrMeta) emitComponentHmrInit(cx, pad, model.stateVars, initNames, initFacts);

    // Refresh computed bodies on patch without re-running `_init`
    // (which would mint duplicate state containers).
    if (cx.options.hmr && model.derivedVars.length > 0) {
      cx.b.emit(`${pad}_hmrRefreshComputeds() {\n`);
      inInitScope(cx, initNames, () => {
        for (const m of model.derivedVars) {
          // Kill the prior computed before replacing it — frame
          // dispose owns effects, not computed containers, so a bare
          // reassignment would leave the old body subscribed to state.
          cx.b.emit(`${ipad}this.${m.name}?.kill?.();\n`);
          cx.b.emit(ipad);
          emitMemberName(cx, m.node, m.name);
          cx.b.emit(` = ${runtimeName(cx, '__computed')}(() => `);
          mark(cx, m.node, 'value', () => withExpression(cx, () => computedBody(cx, m.node, m.value, ind + 2)));
          cx.b.emit(');\n');
        }
      });
      cx.b.emit(`${pad}}\n`);
    }

    // Methods, then lifecycle hooks.
    const paramTypes = cx.face.tsCallableParamTypes(cx, renderNode, members);
    for (const m of model.methods) emitComponentCallable(cx, m, paramTypes, pad, ind);
    for (const h of model.hooks) emitComponentCallable(cx, h, paramTypes, pad, ind);

    if (renderNode !== null) renderBody(cx, renderNode, ind, frame);
    // Rest props forward onto the FIRST class-scope element whose
    // tag IS the extended tag (factories never bind the target); a
    // render that never creates one would leave every rest prop with
    // nowhere to land, silently.
    if (extendsTag !== null && frame.inheritedBound !== true) {
      throw positionedError(cx, node,
        `emitter: this component extends '${extendsTag}' but its render never creates a '<${extendsTag}>' element ` +
        'at class scope — rest props forward onto the FIRST class-scope element of the extended tag (at any ' +
        'nesting depth; conditional branches and loop rows never bind it), and without one every caller prop ' +
        'lands nowhere');
    }
    if (extendsComponent !== null && frame.inheritedBound !== true) {
      throw positionedError(cx, node,
        `emitter: this component extends '${extendsComponent}' but its render never constructs a '${extendsComponent}' ` +
        'at class scope — rest props forward onto the FIRST class-scope construction of the extended component (at ' +
        'any nesting depth; conditional branches and loop rows never bind it), and without one every caller prop ' +
        'lands nowhere');
    }

    cx.b.emit('  '.repeat(ind) + '}');
  });

  cx.methodName = prevMethod;
  // The silent-freeze pair: a plain ('=') member that render READS
  // and anything WRITES would change state the UI never reflects —
  // render effects track no plain field. Reject at the write.
  for (const [mname, writeNode] of frame.plainWrites) {
    if (frame.renderPlainReads.has(mname)) {
      throw positionedError(cx, writeNode,
        `emitter: writing to '${mname}' silently freezes the render — it is a plain ('=') member and render ` +
        `reads it, but render never re-runs for a non-reactive field; declare it with ':=' (state) if it changes`);
    }
  }
  cx.rframes.pop();
  cx.cframes.pop();
  cx.ind = ind;
}

// `static __gates`: this source-ordered array is the gate ABI — the
// same gateVars order emits each _init __gateBind index, and the app
// renderer fills its addressed binding array by this static index.
function emitComponentGates(cx, gateVars, tsInfo, pad) {
  cx.b.emit(`${pad}static __gates = [`);
  gateVars.forEach((gate, index) => {
    if (index > 0) cx.b.emit(', ');
    // `@stash` is the marker that makes this a gate. With a face
    // TWIN (emitGateTwin — a discovered stash), the segments have a
    // real typed expression to answer from, so they stay in the
    // mapping population — the twin's claims own them. Without one
    // the lowering erases the read entirely, keeping only the route
    // name: RULINGS.md pins those segments to silence — there is
    // nothing for them to answer — and the key's segments, which
    // reach only the minted key fn's own scaffold, decline the same
    // way.
    if (!cx.face.tsGateTwinned(cx, gate, tsInfo)) {
      noteVocabulary(cx, 'gate-prefix', 'stash', gate.pathNode);
      for (const seg of gate.keyParts ?? []) noteSilence(cx, seg, gate.key);
    }
    mark(cx, gate.node, '$self', () => {
      mark(cx, gate.node, 'operator', () => {});
      mark(cx, gate.node, 'rhs', () => {
        if (gate.key === null) {
          emitQuotedWord(cx, gatePathLeaf(gate), gate.path);
          return;
        }
        // The key fn is minted scaffold, but its params model exactly
        // the runtime values the class ambience declares (`params`/
        // `query` are `Record<string, string>` route state), so they
        // carry that type rather than scaffold `any` — a position that
        // maps into this cover (the twin and this fn both cover the
        // key span; precedence is a mapping fact, not a contract) then
        // answers the real type, never `any`.
        cx.b.emit('{ path: ');
        emitQuotedWord(cx, gatePathLeaf(gate), gate.path);
        cx.b.emit(', key: (params');
        cx.face.tsScaffoldType(cx, 'route');
        cx.b.emit(', query');
        cx.face.tsScaffoldType(cx, 'route');
        cx.b.emit(') => ');
        mark(cx, gate.node, 'key', () => {
          mark(cx, gate.key, '$self', () => {
            // `@query.tab` drops its `@`, so the chain is not verbatim
            // and its cover cannot place the segments — each identifier
            // maps to its own leaf.
            if (gate.keyParts === null) { cx.b.emit(gate.keyCode); return; }
            const leaves = chainLeaves(gate.key).slice(-gate.keyParts.length);
            gate.keyParts.forEach((seg, i) => {
              if (i > 0) cx.b.emit('.');
              emitLeaf(cx, leaves[i], seg);
            });
          });
        });
        cx.b.emit(' }');
      });
    });
  });
  cx.b.emit('];\n');
}

// `_init(<props>)`. Gates bind first; value members initialize in
// SOURCE ORDER — the lowering never reorders observable initializer
// effects (a plain member reads a state declared above it, a trace
// logs in the written order); offers then register, and effects
// start last: an effect is a reaction, not a value — it must not fire
// against a half-built instance.
function emitComponentInit(cx, model, stmts, ind, tsInfo, init) {
  const pad = '  '.repeat(ind + 1);
  const ipad = pad + '  ';
  // `_init` overrides the base's public member, so it carries no
  // modifier; the editor's runtime-private list keeps it from consumers.
  // The props parameter is minted: a member initializer may read a
  // source binding of the base spelling.
  const given = loopTempName(cx, '__given');
  cx.b.emit(pad);
  cx.b.emit(`_init(${given}`);
  cx.face.tsInitPropsType(cx, tsInfo);
  cx.b.emit(') {\n');
  inInitScope(cx, init.names, () => {
    if (init.entries.length) {
      cx.b.emit(ipad);
      hoistLine(cx, init.entries, ipad);
      cx.b.emit('\n');
    }
    const initLine = (stmt, fn) => {
      // A directive above a component member declaration rides its
      // _init line — the error for a wrong-typed member value lands
      // exactly there.
      cx.face.tsRenderDirectives(cx, stmt, ipad);
      cx.b.emit(ipad);
      mark(cx, stmt, '$self', fn);
      cx.b.emit(';\n');
    };
    const emitPlainish = (m, readonly) => {
      initLine(m.node, () => {
        cx.face.tsInitTarget(cx, m, readonly, tsInfo);
        cx.b.emit(' = ');
        if (m.isPublic) cx.b.emit(`${given}.${m.name} ?? `);
        // A member-held component declaration takes the MEMBER's
        // name (its data-part and placeholder identity), never the
        // enclosing component's.
        const prevCN = cx.componentBinding;
        if (isComponentDecl(cx, m.value)) cx.componentBinding = m.name;
        emitMemberValue(cx, m.node, m.value);
        cx.componentBinding = prevCN;
      });
      cx.face.tsCaptureBehavior(cx, tsInfo, m, 'plain');
    };
    const emitAccept = (name) => {
      const stmt = model.seen.get(name);
      initLine(stmt, () => {
        emitMemberName(cx, stmt, name, 'name');
        // The provider is a real reference, marked on the bytes the author
        // wrote after `from`, so the name there hovers, defines, renames,
        // and colors as the component it names.
        cx.b.emit(` = ${runtimeName(cx, 'getContext')}(`);
        mark(cx, stmt, 'provider', () => {
          const provider = model.acceptProviders.get(name);
          const word = wordOf(provider);
          if (word !== undefined) cx.face.tsNoteNameSpan(cx, word);
          else expr(cx, provider);
        });
        cx.b.emit(`, '${name}')`);
      });
    };
    const emitState = (m) => {
      initLine(m.node, () => {
        emitMemberName(cx, m.node, m.name, m.value === undefined ? 'property' : 'target');
        cx.b.emit(` = ${runtimeName(cx, '__state')}(`);
        if (m.isPublic && (m.required || m.value === undefined)) {
          cx.b.emit(`${given}.__bind_${m.name}__ ?? ${given}.${m.name}`);
          // A REQUIRED prop's props type is an intersection with a
          // two-arm union (`{name: …} | {__bind_name__: …}`), so one
          // of the pair is always present — a correlation no
          // narrowing recovers, since neither arm mentions the
          // other's key. The TS-only assertion states it; the
          // optional spellings carry `| undefined` honestly and get
          // none.
          if (m.required) cx.face.tsNonNull(cx);
        } else {
          if (m.isPublic) cx.b.emit(`${given}.__bind_${m.name}__ ?? ${given}.${m.name} ?? `);
          emitMemberValue(cx, m.node, m.value);
        }
        cx.b.emit(')');
      });
      cx.face.tsCaptureBehavior(cx, tsInfo, m, 'state');
    };
    const emitComputed = (m) => {
      initLine(m.node, () => {
        emitMemberName(cx, m.node, m.name);
        cx.b.emit(` = ${runtimeName(cx, '__computed')}(() => `);
        mark(cx, m.node, 'value', () => withExpression(cx, () => computedBody(cx, m.node, m.value, ind + 2)));
        cx.b.emit(')');
      });
      // The face's behavior object captures the body from HERE, where
      // the component's frames are live.
      cx.face.tsCaptureBehavior(cx, tsInfo, m, 'computed');
    };
    // Under a discovered stash the face names the gate's cell type, the
    // stash projection, so the member's type — an annotation included —
    // checks against what the stash yields.
    const emitGate = (gate, index) => {
      initLine(gate.node, () => {
        emitMemberName(cx, gate.node, gate.name);
        cx.b.emit(` = ${runtimeName(cx, '__gateBind')}`);
        cx.face.tsGateTypeArg(cx, gate);
        cx.b.emit('(');
        mark(cx, gate.node, 'operator', () => {});
        mark(cx, gate.node, 'rhs', () => {
          cx.b.emit(`this, ${index}`);
        });
        cx.b.emit(')');
      });
    };
    const orderAt = new Map();
    stmts.forEach((s, i) => {
      orderAt.set(s, i);
      // An offered declaration's member node is the offer's PAYLOAD —
      // it takes the offer statement's own position.
      if (isOfferNode(cx, s)) orderAt.set(s[2], i);
    });
    const valueMembers = [
      ...model.readonlyVars.map((m) => ({ at: orderAt.get(m.node) ?? 0, run: () => emitPlainish(m, true) })),
      ...model.plainVars.map((m) => ({ at: orderAt.get(m.node) ?? 0, run: () => emitPlainish(m, false) })),
      ...model.acceptedVars.map((name) => ({ at: orderAt.get(model.seen.get(name)) ?? 0, run: () => emitAccept(name) })),
      ...model.stateVars.map((m) => ({ at: orderAt.get(m.node) ?? 0, run: () => emitState(m) })),
      ...model.derivedVars.map((m) => ({ at: orderAt.get(m.node) ?? 0, run: () => emitComputed(m) })),
    ].sort((a, b) => a.at - b.at);
    // Gates are route-prefetched prerequisites: every gate binds
    // first, in its own source order, before any ordinary member
    // initializer can consume the loaded values.
    for (const [index, gate] of model.gateVars.entries()) emitGate(gate, index);
    for (const vm of valueMembers) vm.run();
    for (const name of model.offeredVars) {
      initLine(model.seen.get(name), () => cx.b.emit(`${runtimeName(cx, 'setContext')}('${name}', this.${name})`));
    }
    if (cx.options.hmr && model.effects.length > 0) {
      cx.b.emit(`${ipad}this._hmrBindEffects();\n`);
    } else {
      emitComponentEffects(cx, model.effects, ipad, ind);
    }
  });
  cx.b.emit(`${pad}}\n`);
}

// Component-body effects register on the instance's owner frame (the
// runtime pushes it around _init — the runtime seam). An expression
// body RETURNS its value (`{ return expr; }`), the cleanup channel,
// as every effect does; a single-statement block reads as its
// statement.
function emitComponentEffects(cx, effects, bodyPad, ind) {
  for (const eff of effects) {
    const bodyNode = eff[3];
    // An arrow-valued body is the effect function itself, as at
    // module level.
    if (isFunc(bodyNode)) {
      cx.b.emit(bodyPad);
      mark(cx, eff, '$self', () => effectValue(cx, eff, bodyNode, ind + 2, true));
      cx.b.emit(';\n');
      continue;
    }
    const isAsync = containsAwait(cx, bodyNode);
    cx.b.emit(bodyPad);
    mark(cx, eff, '$self', () => {
      mark(cx, eff, 'operator', () => cx.b.emit(runtimeName(cx, '__effect')));
      cx.b.emit(isAsync ? '(async () => ' : '(() => ');
      if (isBlock(bodyNode) && bodyNode.length > 3) {
        mark(cx, eff, 'value', () => withExpression(cx, () => blockFunctionBody(cx, eff, bodyNode, ind + 2, true)));
      } else {
        const single = isBlock(bodyNode) ? bodyNode[2] : bodyNode;
        effectExpressionBody(cx, eff, single, ind + 2, false);
      }
      cx.b.emit(')');
    });
    cx.b.emit(';\n');
  }
}

// A method or lifecycle hook as a class method. A render-handler
// method's unannotated first param types as its events, a hook's as
// what it is called with (tsCallableParamTypes) — either injection
// yields to an author-typed param.
function emitComponentCallable(cx, { name, func, isVoid, node: owner }, paramTypes, pad, ind) {
  const [, , params, block] = func;
  const isAsync = containsAwait(cx, block);
  const isGen = containsYield(cx, block);
  const evParamType = paramTypes === null ? null : paramTypes(name);
  cx.b.emit(pad);
  mark(cx, owner, '$self', () => {
    if (isAsync) cx.b.emit('async ');
    if (isGen) cx.b.emit('*');
    mark(cx, owner, 'target', () => mark(cx, owner, 'key', () => cx.b.emit(name)));
    cx.b.emit('(');
    emitParams(cx, params, evParamType);
    cx.b.emit(')');
    cx.face.tsReturnAnnotation(cx, func, isAsync, isVoid, isGen, owner);
    cx.b.emit(' ');
    mark(cx, owner, 'value', () => {
      methodBlock(cx, func, block, ind + 1, {
        isConstructor: false, binds: [], methodName: name, voidBody: isVoid,
      });
    });
  });
  cx.b.emit('\n');
}

