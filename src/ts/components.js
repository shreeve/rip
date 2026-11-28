// The component type story, shared by the TS face (src/emit/face.js)
// and declaration emission (src/ts/dts.js). Both render from the same
// recorded member model and side-table spans, never from generated
// code, so the two artifacts cannot drift.
//
// Conventions:
//   - a reactive member (state, prop) types its CONTAINER
//     (`{ value: T }`; a computed's is `{ readonly value: T }`);
//     readonly/plain members and accept handles type the raw value.
//   - an unannotated member types from its initializer where the form
//     table can spell one (`false` → boolean, a module name → its
//     `typeof`), on the instance and props surfaces alike; anything
//     else types `{ value: any }` / `any`.
//   - the PROPS surface: a prop accepts a snapshot OR a container
//     (`T | { value: T }`, the #135 sharing contract), with a
//     `__bind_x__` slot for the `<=>` channel; `@x: T` (annotated, no
//     marker, no default) is REQUIRED, passable as the plain slot or the
//     bind slot (a per-prop union arm); everything else is optional, and
//     `@x?: T` renders `x?: T | …`.
//   - `extends <tag>`: the props surface gains the tag's attribute names
//     (src/dom.js, the #125 table) and the data-/aria- template index
//     signatures (undeclared rest props ride the templates), so a
//     misspelled DECLARED prop draws the excess-property did-you-mean
//     instead of falling through a catch-all; excess-property checking
//     stays ON for non-extends components (the #131 fix's editor twin).
//
// Renderers produce SEGMENT lists ({ text } | { text, node, role }):
// the face marks each named piece under its store row (the MappingBuilder
// mark protocol decides exact vs cover), dts joins the same segments as
// plain text.

import { isIdentifierName } from '../ident.js';
import { tidyType, roleTypeText, splitTopLevel, renderParams, optionalReader } from './types.js';
import { attributeNamesFor, BOOLEAN_ATTRS, SVG_ONLY_TAGS } from '../dom.js';
import { componentPathText, restReadKeys } from '../render.js';
import { isNode, isNone, isPlainCall, isStruct, wordOf } from '../sexpr.js';
import { isBlock, isFunc, thisField, memberTarget, containsAwait, containsYield } from '../emit/tree.js';
import { CAMEL, CLASS_TYPE, STYLE_TYPE, CSS_PROPERTIES_TEXT, hostText } from './dom-types.js';
import { COMPONENT_HOOKS } from '../emit/names.js';

// A render item's head: a tag word (selector included), a component
// path, or the tag under a `.( … )` dynamic class.
const headOf = (n) => {
  const word = wordOf(n);
  if (word !== undefined) return word;
  const path = componentPathText(n);
  if (path !== null) return path;
  if (isNode(n) && n[0] === '.' && n.length === 4 && wordOf(n[2]) !== undefined) return wordOf(n[2]);
  return null;
};
const tagOf = (head) => head === null ? null : head.split(/[#.]/)[0];
// The host line: the first class-scope element of the tag (or construction
// of the component) in the render — the emitter's own binding rule; a
// branch or loop body never binds.
function hostLine(stmts, host, isComponent) {
  if (host === null) return null;
  const render = stmts.find((st) => isNode(st) && st[0] === 'render');
  if (!render || !isBlock(render[2])) return null;
  // A construct (if/for/switch) is not descended.
  const walk = (items) => {
    for (const item of items) {
      // A bare tag word is a line with nothing on it.
      const call = isPlainCall(item);
      const word = wordOf(item) !== undefined;
      const head = headOf(call ? item[2] : word || item[0] === '.' ? item : null);
      if (head !== null && (isComponent ? head === host : tagOf(head) === host)) return word ? null : item;
      if (call && head !== null && !/^[A-Z]/.test(tagOf(head) ?? '') && componentPathText(item[2]) === null) {
        for (const arg of item.slice(3)) {
          if (!isNode(arg) || arg[0] !== 'children' || !isBlock(arg[2])) continue;
          const found = walk(arg[2].slice(2));
          if (found !== undefined) return found;
        }
      }
    }
    return undefined;
  };
  return walk(render[2].slice(2)) ?? null;
}

// The pairs a host line spells: on the line or in its body.
const linePairs = (line) => {
  const pairs = [];
  const take = (obj) => {
    for (const pair of obj.slice(2)) {
      if (pair.length !== 4 || wordOf(pair[2]) === undefined) continue;
      pairs.push([wordOf(pair[2]).replace(/^"|"$/g, ''), pair[3]]);
    }
  };
  for (const arg of isPlainCall(line) ? line.slice(3) : []) {
    if (isNode(arg) && arg[0] === 'object') take(arg);
    else if (isNode(arg) && arg[0] === 'children' && isBlock(arg[2])) for (const child of arg[2].slice(2)) if (isNode(child) && child[0] === 'object') take(child);
  }
  return pairs;
};

// The keys the host's own render line sets, less any the body reads
// back through `@rest.<key>`: the runtime never writes those from rest
// (the line's), so the props surface leaves them out and a caller's
// value for one is refused rather than dropped. Under a tag host the
// merging keys (`class`, `className`, `style`) stay on the surface
// whatever the line sets; propsTypeSegments reads them past this set.
function lineOwnedKeys(line, isComponent, reads) {
  const owned = new Set();
  if (line === null) return owned;
  if (!isComponent) {
    const callee = isPlainCall(line) ? line[2] : line;
    const head = headOf(callee) ?? '';
    if (head.includes('#')) owned.add('id');
    if (head.includes('.') || (isNode(callee) && callee[0] === '.')) { owned.add('class'); owned.add('className'); }
  }
  for (const [key] of linePairs(line)) {
    if (key === 'ref' || key === 'key' || key.startsWith('__')) continue;
    owned.add(key);
  }
  if (owned.has('class') || owned.has('className')) { owned.add('class'); owned.add('className'); }
  for (const key of reads) owned.delete(key);
  return owned;
}

// The host line's `style:` value when the emitter can read it: the keys
// of an object literal spelled with plain keys and no spread, or a
// string literal. Any other value is computed, and its keys are the
// runtime's to check at each write.
function lineStyleLiteral(line) {
  if (line === null) return null;
  const pair = linePairs(line).find(([key]) => key === 'style');
  if (!pair) return null;
  const value = pair[1];
  if (isNode(value) && value[0] === 'str') return { kind: 'string', keys: [] };
  if (/^["']/.test(wordOf(value) ?? '')) return { kind: 'string', keys: [] };
  if (!isNode(value) || value[0] !== 'object') return null;
  const keys = [];
  for (const p of value.slice(2)) {
    if (p.length !== 4 || wordOf(p[2]) === undefined) return null;
    keys.push(wordOf(p[2]).replace(/^"|"$/g, ''));
  }
  return { kind: 'object', keys };
}

// A function type spelled bare (`(n: number) => void`) binds looser than
// a union, so where the face composes one around a member's type (`T |
// undefined`, the container arm) the type is grouped there, and nowhere
// else: the annotation keeps the author's spelling for every other
// reading, the hover included.
const unionNeedsGroup = (text) => {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{' || c === '<') depth++;
    else if (c === ')' || c === ']' || c === '}' || c === '>') depth--;
    else if (depth === 0 && c === '=' && text[i + 1] === '>') return true;
  }
  return false;
};

// Reads a VALID component node (JS emission has already rejected anything
// else) into the member list the renderers consume; unrecognized
// statements skip, since JS emission is the rejection authority.
// `behavior` names the face's per-component behavior object, null on the
// dts road. `spellable`, when given, decides which module names a
// `typeof` spelling may root at; a refused root types the member `any`.
export function componentTypeInfo(stores, source, node, behavior = null, { spellable = null } = {}) {
  const [, , parent, body] = node;
  // A component's name is capitalized and no tag's is.
  const parentWord = wordOf(parent);
  const extendsComponent = parentWord !== undefined && /^[A-Z]/.test(parentWord) ? parentWord : componentPathText(parent);
  const extendsTag = parentWord !== undefined && extendsComponent === null ? parentWord : null;
  const stmts = isBlock(body) ? body.slice(2) : [];
  const members = [];

  const semantic = (n) => {
    if (!isStruct(n)) return null;
    const id = stores.idOf(n);
    return id !== null ? stores.node(id)?.semanticKind : null;
  };
  const roleText = (n, role) => (source == null || !isStruct(n) ? null : roleTypeText(stores, source, stores.idOf(n), role));
  const hasRole = (n, role) => {
    const id = isStruct(n) ? stores.idOf(n) : null;
    return id !== null && stores.role(id, role) !== null;
  };
  const nameMark = (stmt, t) =>
    wordOf(t) !== undefined ? { nameNode: stmt, nameRole: 'target' } : { nameNode: t, nameRole: 'property' };

  const classify = (stmt) => {
    const kind = semantic(stmt);
    if (kind === 'render' || kind === 'effect') return;
    if (kind === 'offer') {
      const from = members.length;
      classify(stmt[2]);
      for (let i = from; i < members.length; i++) members[i].offered = true;
      return;
    }
    if (kind === 'accept' && wordOf(stmt[2]) !== undefined) {
      members.push({
        node: stmt, name: wordOf(stmt[2]), kind: 'accept', isPublic: false,
        optional: false, hasDefault: false, annotation: null,
        nameNode: stmt, nameRole: 'name', provider: wordOf(stmt[3]) ?? componentPathText(stmt[3]),
      });
      return;
    }
    if (((kind === 'state' || kind === 'computed' || kind === 'readonly') && stmt.length === 4) ||
        (kind === 'gate' && stmt.length >= 4)) {
      const t = memberTarget(stmt[2]);
      if (t === null) return;
      members.push({
        node: stmt, name: t.name, kind, isPublic: t.isPublic,
        optional: hasRole(stmt, 'optionalMarker'), hasDefault: true,
        annotation: roleText(stmt, 'annotation'),
        isComponentValued: kind === 'readonly' && semantic(stmt[3]) === 'component',
        ...nameMark(stmt, stmt[2]),
      });
      return;
    }
    if (!isStruct(stmt)) return;
    // `@x?`: the `?` glyph is the operator literal, span-less.
    if (stmt[0] === '?' && stmt.length === 3) {
      const t = memberTarget(stmt[2]);
      if (t === null || !t.isPublic) return;
      members.push({
        node: stmt, name: t.name, kind: 'prop', isPublic: true,
        optional: true, hasDefault: false, annotation: null,
        nameNode: stmt[2], nameRole: 'property',
      });
      return;
    }
    // `@x: T` / `@x?: T`
    if (stmt[0] === 'typed-var' && stmt.length === 4) {
      const t = memberTarget(stmt[2]);
      if (t === null || !t.isPublic) return;
      members.push({
        node: stmt, name: t.name, kind: 'prop', isPublic: true,
        optional: hasRole(stmt, 'optionalMarker'), hasDefault: false,
        annotation: roleText(stmt, 'annotation') ?? tidyType(isNone(stmt[3]) ? '' : stmt[3][2]),
        ...nameMark(stmt, stmt[2]),
      });
      return;
    }
    // `@x`: the bare required prop.
    const field = thisField(stmt);
    if (field !== null) {
      members.push({
        node: stmt, name: field, kind: 'prop', isPublic: true,
        optional: false, hasDefault: false, annotation: null,
        nameNode: stmt, nameRole: 'property',
      });
      return;
    }
    if (stmt[0] === '=' && stmt.length === 4) {
      const t = memberTarget(stmt[2]);
      if (t === null) return;
      const isVoid = stmt[1].void === true;
      if (isFunc(stmt[3])) {
        members.push({
          node: stmt, name: t.name,
          kind: COMPONENT_HOOKS.has(t.name) ? 'hook' : 'method',
          isPublic: false, optional: false, hasDefault: true, annotation: null,
          func: stmt[3], isVoid,
          ...nameMark(stmt, stmt[2]),
        });
        return;
      }
      if (isVoid) return;
      members.push({
        node: stmt, name: t.name, kind: 'plain', isPublic: t.isPublic,
        optional: false, hasDefault: true,
        annotation: roleText(stmt, 'annotation'),
        isComponentValued: semantic(stmt[3]) === 'component',
        ...nameMark(stmt, stmt[2]),
      });
      return;
    }
    if (stmt[0] === 'object') {
      for (const pair of stmt.slice(2)) {
        if (pair[0] !== ':' || pair[1].shorthand === true) continue;
        const name = wordOf(pair[2]);
        if (name === undefined || !isFunc(pair[3])) continue;
        members.push({
          node: pair, name,
          kind: COMPONENT_HOOKS.has(name) ? 'hook' : 'method',
          isPublic: false, optional: false, hasDefault: true, annotation: null,
          func: pair[3], isVoid: pair[1].void === true,
          nameNode: pair, nameRole: 'key',
        });
      }
    }
  };

  for (const stmt of stmts) classify(stmt);
  // A member initializer rooted at a sibling cannot spell a module-scope typeof.
  const siblings = new Set(members.map((m) => m.name));
  for (const m of members) { m.siblings = siblings; m.behavior = behavior; m.spellable = spellable; }
  const restReads = restReadKeys(stmts);
  const line = hostLine(stmts, extendsTag ?? extendsComponent, extendsComponent !== null);
  const lineOwned = lineOwnedKeys(line, extendsComponent !== null, restReads);
  // Only in automatic mode (no `@rest.style` read) can the surface subtract
  // a literal line style from the caller's object.
  const lineStyle = (extendsTag ?? extendsComponent) !== null && !restReads.has('style') ? lineStyleLiteral(line) : null;
  return {
    extendsTag,
    extendsComponent,
    lineOwned,
    lineStyle,
    behavior,
    members,
    roleText,
    // Both signature emitters render through instanceTypeLines(), so a
    // dropped `?` is dropped identically in the face and the .d.ts: no
    // face/dts diff and no tsc gate can see it, yet a legal call draws a
    // spurious TS2554. Read the role; never assume.
    isOptionalParam: optionalReader(stores),
    awaits: (body) => containsAwait(body, stores),
  };
}

// ── segment assembly ─────────────────────────────────────────────────
// mark() no-ops where a role has no store row (the span-less optional glyphs).
export const segmentsText = (segs) => segs.map((s) => s.text).join('');

// The runtime slot is a `__state` container.
const containerish = (m) => m.kind === 'state' || m.kind === 'prop';

// A WRITABLE container's notify seam: a nested write (`form.first <=> …`)
// changes no container identity, so the bind notifies the root through
// `touch`. A position picks the spelling matching how it got its container:
//
//   MINTED — a container `__state` made (a module reactive, `rest`, a
//     component's own `:=` member) always has `touch`. Spelling it
//     optional was measured: under `rip.strict` the guardless call draws
//     TS2722.
//
//   TAKEN — a slot that ACCEPTS a container from elsewhere (a prop, a
//     bind channel). The sharing contract admits a caller-supplied
//     `{ value, read }` with no `touch`, so the lowering emits
//     `.touch?.()` and the type is optional.
//
// Read-only containers (`~=`) have no `touch`. TAKEN is the default:
// claiming a `touch` that is not there rejects containers the runtime
// accepts, which is the louder failure.
export const MINTED = '; touch(): void';
export const TAKEN = '; touch?(): void';

// The bare parameter NAMES of a type-parameter list, for a generic
// component's self-arguments (constraints stay on the declaring header).
// Split at bracket depth zero: a constraint or default carries its own commas.
export const typeParamNames = (typeParams) => {
  if (!typeParams) return [];
  const names = splitTopLevel(typeParams.slice(1, -1), ',');
  const MODIFIERS = new Set(['const', 'in', 'out']);
  return names.map((n) => {
    const words = n.trim().split(/\s+/).filter(Boolean);
    while (words.length > 1 && MODIFIERS.has(words[0])) words.shift();
    return words[0] ?? '';
  }).filter(Boolean);
};

// The same arity filled with `any`, where no parameter is in scope to name.
export const anyArgsOf = (typeParams) => {
  const n = typeParamNames(typeParams).length;
  return n === 0 ? '' : `<${Array(n).fill('any').join(', ')}>`;
};

export const selfArgsOf = (typeParams) => {
  const names = typeParamNames(typeParams);
  return names.length === 0 ? '' : `<${names.join(', ')}>`;
};

// The structural brand `read(): T` is the runtime's own container predicate
// (`typeof x.read === 'function'`, src/runtime/reactive.js), so the type
// rejects a plain `{ value: 5 }` that the runtime would double-wrap. A
// unique-symbol brand would need the ambient and inline-runtime symbols to
// be the same type, which no spelling gives.
export const containerType = (t, ro = '', notify = TAKEN) =>
  `{ ${ro}value: ${t}; read(): ${t}${ro === '' ? notify : ''} }`;

// What a caller may pass for an undeclared key: the value, or a container of
// it. The key is optional, so the container may hold undefined too.
export const valueOrContainer = (t) => `(${t}) extends infer __V ? __V | ${containerType('__V | undefined')} : never`;

// The rest view's container: readonly value WITH touch(). The runtime
// holds this._rest by reference and _setRestProp mutates-then-touches it,
// so a write to `value` would orphan it.
export const restContainerType = (t) => `{ readonly value: ${t}; read(): ${t}${MINTED} }`;

// Syntactic literal inference for unannotated member initializers:
// `loading := false` declares `{ value: boolean }`, what `let loading =
// false` would infer. There is no checker in the emitter, so only
// syntactically evident types spell; the rest keep `any`.
export const syntacticLiteralType = (v) => {
  const word = wordOf(v);
  if (word !== undefined) {
    if (word === 'true' || word === 'false') return 'boolean';
    if (/^-?\d[\d_]*(\.\d+)?$/.test(word)) return 'number';
    if (/^["'][^]*["']$/.test(word)) return 'string';
    return null;
  }
  if (!isNode(v)) return null;
  const h = v[0];
  if (h === 'str') return 'string';
  if (h === 'array') {
    if (v.length === 2) return 'any[]';
    const el = new Set(v.slice(2).map((el) => syntacticLiteralType(el)));
    return el.size === 1 && !el.has(null) ? `${[...el][0]}[]` : null;
  }
  // Operator results whose type is fixed whatever the operands are
  // (`clicks * 2` is number); `+` only when both sides agree.
  if (v.length === 4 && ['*', '/', '%', '**', '//', '%%', '-', '<<', '>>', '>>>', '&', '^', '|'].includes(h)) return 'number';
  if (v.length === 3 && (h === '-' || h === '+')) return syntacticLiteralType(v[2]) === 'number' ? 'number' : null;
  if (v.length === 4 && ['<', '>', '<=', '>=', '==', '!='].includes(h)) return 'boolean';
  if (v.length === 3 && (h === '!' || h === 'not')) return 'boolean';
  if (v.length === 4 && (h === '&&' || h === '||' || h === '??')) {
    const a = syntacticLiteralType(v[2]);
    return a !== null && a === syntacticLiteralType(v[3]) ? a : null;
  }
  if (v.length === 4 && h === '+') {
    const a = syntacticLiteralType(v[2]);
    const b = syntacticLiteralType(v[3]);
    return a === 'number' && b === 'number' ? 'number' : a === 'string' && b === 'string' ? 'string' : null;
  }
  return null;
};

// typeof spelling for initializers whose type is a NAME's: `store ~= cart`
// declares `typeof cart`; `ref ~= X.new({})` declares
// `InstanceType<typeof X>`. Only identifier chains and constructions of a
// plain identifier spell, and only at a root `spellable` accepts.
const entityPath = (v) => {
  const word = wordOf(v);
  if (word !== undefined) {
    return isIdentifierName(word) &&
      !['true', 'false', 'null', 'undefined', 'this', 'it'].includes(word) ? word : null;
  }
  if (isNode(v) && v[0] === '.' && v.length === 4 && wordOf(v[3]) !== undefined) {
    const base = entityPath(v[2]);
    return base === null ? null : `${base}.${wordOf(v[3])}`;
  }
  return null;
};
const typeofSpelling = (v, spellable = null) => {
  const path = entityPath(v);
  if (path !== null) {
    return spellable === null || spellable(path.split('.')[0]) ? `typeof ${path}` : null;
  }
  const ctor = isPlainCall(v) && isNode(v[2]) && v[2][0] === '.' && v[2].length === 4 && wordOf(v[2][3]) === 'new' ? wordOf(v[2][2]) : undefined;
  if (ctor !== undefined && isIdentifierName(ctor)) {
    return spellable === null || spellable(ctor) ? `InstanceType<typeof ${ctor}>` : null;
  }
  return null;
};

// The TS-only record of what a component offers. EVERY component carries
// it, empty included: the class road's `_`-prefixed index signature would
// answer a missing record as `any`, and an accept naming a component that
// offers nothing would type clean. A `__`-prefixed user name rejects at
// parse, so the key can never be an author's.
export const OFFERS = '__offers';
export const offersRecordText = (info) => {
  const rows = info.members.filter((m) => m.offered === true)
    .map((m) => `${m.name}: ${memberTypeSegments(m, '', info).map((s) => s.text).join('')}`);
  return rows.length === 0 ? '{}' : `{ ${rows.join('; ')} }`;
};

// Whether the face declares the member as the lowering's CONTAINER rather
// than its value: only these have a container for a declaration hover to
// see past. A member whose annotation spells the container shape by hand
// meant it.
export const declaresContainer = (m) =>
  containerish(m) || m.kind === 'computed' || m.kind === 'gate' || m.kind === 'accept';

// Whether the member's face type reads through the lowering's behavior
// object: the one member type spelled from a MINTED name, which the editor
// cannot present in the author's vocabulary.
export const isBehaviorProjected = (m) =>
  m.kind === 'computed' && m.annotation == null && Boolean(m.behavior);

// The FORM TABLE: the spellable type of a member (annotation, syntactic
// literal, or module-scope `typeof`); null for a call, sibling-rooted read
// or `this` chain.
export const formTableType = (m) => {
  // The typeof resolves at MODULE scope, where a sibling-rooted
  // initializer (`bad1 ~= store.itms`) has no `this.store`.
  const rootOf = (v) => wordOf(v) ?? (isNode(v) && v[0] === '.' && v.length === 4 ? rootOf(v[2]) : null);
  const init = m.node.length === 4 ? m.node[3] : undefined;
  const siblingRooted = m.siblings !== undefined && init !== undefined && m.siblings.has(rootOf(init));
  return m.annotation ??
    (m.hasDefault && !siblingRooted && init !== undefined
      ? (syntacticLiteralType(init) ?? typeofSpelling(init, m.spellable ?? null))
      : null);
};

// A PRIVATE plain or `=!` member the form table cannot spell reads through
// the behavior object too (`updateUser = createMutation(...)`; `any` would
// bury the initializer's real type). The emitter captures the initializer
// as a thunk under the same predicate. Public members stay out (the props
// seam types them); a member-held component declaration is excluded by the
// stores' semantic verdict (its class must not be re-lowered into a thunk).
export const plainBehaviorValued = (m) =>
  (m.kind === 'plain' || m.kind === 'readonly') && !m.isPublic && Boolean(m.behavior) &&
  formTableType(m) === null && m.isComponentValued !== true;

// Private unannotated state the form table cannot spell takes the same
// road: the thunk's return is the cell's value type.
export const stateBehaviorValued = (m) =>
  m.kind === 'state' && !m.isPublic && Boolean(m.behavior) && formTableType(m) === null;

// The VOID SLOT: `?:` reaches inside the container only where absence can
// inhabit the slot: no default, or a default of `undefined`. An optional
// member with a real default is optional to the CALLER only; inside it is
// always `T`. The instance slot and the `<=>` bind seam consult this one
// predicate, or a parent binding an equally-widened signal is rejected.
const widensToUndefined = (m) => {
  if (!m.optional) return false;
  if (!m.hasDefault) return true;
  return m.node.length === 4 && wordOf(m.node[3]) === 'undefined';
};

// The member's INSTANCE type as segments (`declare name: …` bodies,
// interface member lines). The annotated piece marks as `: T`, the recorded
// span's own shape, so the builder classifies it EXACT.
const memberTypeSegments = (m, lead, info = null) => {
  // An unannotated computed reads its type from the BODY through the
  // behavior object (the form table reads only the initializer's shape, so
  // `words.length` would type any); an annotation still wins. `m.behavior`
  // is absent on the dts road, which has no module-local value to name.
  if (isBehaviorProjected(m)) {
    const rt = `ReturnType<typeof ${m.behavior}.${m.name}>`;
    return [{ text: `${lead}{ readonly value: ${rt}; read(): ${rt} }` }];
  }
  if (stateBehaviorValued(m)) {
    return [{ text: `${lead}${containerType(`ReturnType<typeof ${m.behavior}.${m.name}>`, '', MINTED)}` }];
  }
  const t = formTableType(m);
  const typed = t !== null
    ? [{ text: `: ${t}`, node: m.node, role: 'annotation' }]
    : [{ text: ': any' }];
  const vt = t ?? 'any';
  // An accepted member must be one the provider OFFERS (offersRecordText);
  // a member it merely has is a miss at mount. The provider is read as a
  // VALUE, since an alias (`Drawer = Dialog`) has no type of its own name.
  // It carries the span written after `from`: unmapped, a rename of the
  // component would refuse.
  if (m.kind === 'accept') {
    if (m.provider === null) return [{ text: `${lead}any` }];
    return [
      { text: `${lead}NonNullable<InstanceType<typeof ` },
      { text: m.provider, node: m.node, role: 'provider' },
      { text: `>['${OFFERS}']>['${m.name}']` },
    ];
  }
  // The type renders twice (`value` and `read()`); both carry the span, or
  // the unmarked one falls to the enclosing cover, the whole component in
  // the companion interface.
  const readBack = (pre, post, group = false) => (t !== null
    ? [{ text: `${pre}${group ? '(' : ''}` }, { text: vt, node: m.node, role: 'annotation' }, { text: `${group ? ')' : ''}${post}` }]
    : [{ text: `${pre}${vt}${post}` }]);
  if (containerish(m)) {
    const und = t !== null && widensToUndefined(m) ? ' | undefined' : '';
    const group = und !== '' && unionNeedsGroup(t);
    // PUBLIC is the line, not the kind: a defaulted prop (`@step: number =
    // 1`) has kind 'state' yet takes whatever container arrives on its bind
    // channel.
    const notify = m.isPublic ? TAKEN : MINTED;
    return [
      { text: `${lead}{ value` }, ...(group ? readBack(': ', '', true) : typed),
      ...readBack(`${und}; read(): `, `${und}${notify} }`, group),
    ];
  }
  if (m.kind === 'computed' || m.kind === 'gate') {
    // An interface member has no inferred position, so the stash projection
    // is written as a type node; the class declare road resolves the display.
    if (m.kind === 'gate' && t === null) {
      const proj = stashProjection(m, info);
      if (proj !== null) {
        return [{ text: `${lead}{ readonly value: ` }, { text: proj, node: m.nameNode, role: m.nameRole }, { text: `; read(): ${proj} }` }];
      }
    }
    return [{ text: `${lead}{ readonly value` }, ...typed, ...readBack('; read(): ', ' }')];
  }
  // Like a behavior computed; the class road's inferred field resolves the display.
  if (plainBehaviorValued(m)) {
    return [{ text: `${lead}ReturnType<typeof ${m.behavior}.${m.name}>` }];
  }
  if (t === null) return [{ text: `${lead}any` }];
  return typed; // readonly / plain: the annotation IS `: T`
};

// One face `declare` line for a non-callable member (methods and hooks
// are real class methods).
export const memberDeclareSegments = (m, info = null) => {
  // An unannotated computed takes an INFERRED position rather than a
  // `declare` carrying a type node: quickinfo echoes a written type node
  // verbatim (measured against tsgo: `ReturnType<typeof f>` and an inlined
  // conditional both print as spelled), while a declaration with no type
  // node prints the RESOLVED type. The initializer reuses the behavior
  // object, so it cannot drift from `_init`'s assignment, which remains the
  // only one the shipped JS carries.
  if (isBehaviorProjected(m)) return [
    { text: m.name, node: m.nameNode, role: m.nameRole },
    // `this as any` breaks a circularity: the behavior function declares
    // `this: <Component>`, and the member being inferred is part of that
    // type (measured: TS2345). The return type comes from the function's
    // signature, so the cast costs nothing.
    { text: ` = __computed(() => ${m.behavior}.${m.name}.call(this as any));` },
  ];
  // A thunked plain member takes the same inferred position, with the same
  // `this as any` circularity break.
  if (plainBehaviorValued(m)) return [
    ...(m.kind === 'readonly' ? [{ text: 'readonly ' }] : []),
    { text: m.name, node: m.nameNode, role: m.nameRole },
    { text: ` = ${m.behavior}.${m.name}.call(this as any);` },
  ];
  if (stateBehaviorValued(m)) return [
    { text: m.name, node: m.nameNode, role: m.nameRole },
    { text: ` = __state(${m.behavior}.${m.name}.call(this as any));` },
  ];
  // A stash-projected gate never reaches here: the emitter emits its face
  // twin (emitGateTwin) first, for the computed branch's reason.
  return [
    // `=!` is readonly so instance writes draw TS2540.
    { text: m.kind === 'readonly' ? 'declare readonly ' : 'declare ' },
    { text: m.name, node: m.nameNode, role: m.nameRole },
    ...memberTypeSegments(m, ': ', info),
    { text: ';' },
  ];
};

// The `=!` seam's this-cast type: a MUTABLE member with the declared type, so
// `_init`'s one legitimate readonly write quiets TS2540 while the value
// still checks.
export const readonlyCastType = (m) => `{ ${m.name}${segmentsText(memberTypeSegments(m, ': '))} }`;

export const isDeclarableMember = (m) => m.kind !== 'method' && m.kind !== 'hook';

// ── the props surface ────────────────────────────────────────────────
export const publicProps = (info) =>
  info.members.filter((m) => m.isPublic && (containerish(m) || m.kind === 'readonly' || m.kind === 'plain'));

const isRequiredProp = (m) => m.kind === 'prop' && m.annotation !== null && !m.optional;

// Attribute names may carry hyphens.
const keyText = (name) => (isIdentifierName(name) ? name : `'${name}'`);

// `props` is optional unless a REQUIRED prop exists. Under a component host
// it is required: the host may carry a required prop this surface cannot
// see by name, and a child use always passes an object.
export const propsParamOptional = (info) => info.extendsComponent === null && !publicProps(info).some(isRequiredProp);

// The projection channel's type. The .d.ts road spells the union inline (a
// declaration file owes its reader a self-contained type); the face names
// it through the `__RipChildren` alias the editor scrubs to `Children`.
// DOM names the face writes into the author's module go through globalThis:
// a bare `Node` would resolve to the author's own.
export const CHILDREN_UNION = 'globalThis.Node | string | number | boolean | null';
const childrenType = (road) => (road === 'face' ? '__RipChildren' : CHILDREN_UNION);

// The passthrough object an `extends` component admits beyond what it
// declares: the props ctor spells it inline (less the keys declared props
// own) and the `rest` view holds it. Each attribute types through the tag's
// DOM interface via an extends-Record guard, falling back to boolean for a
// boolean attribute and string otherwise when lib.dom has no property of
// that name. One guard shape for every row lets the editor fold the
// passthrough out of a signature by shape alone. An attribute has ONE
// spelling; its camelCased DOM property (the shared CAMEL bridge) is only
// where the value type is read from. There is no string index, so a
// misspelled DECLARED prop still draws the did-you-mean.
export const REST_TEMPLATES = '[key: `data-${string}`]: any; [key: `aria-${string}`]: any';
export function restPassthroughEntries(tag, road = 'dts') {
  const tagMap = `HTMLElementTagNameMap[${JSON.stringify(tag)}]`;
  // A property reflecting an ELEMENT (`form`, `list`, the popover and command
  // targets) holds an id string as the attribute, and lib.dom's
  // HTMLFormElement carries an `any` index that would otherwise read as it.
  const guarded = (prop, fallback) => `${tagMap} extends Record<'${prop}', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : ${fallback}`;
  const isHtmlTag = attributeNamesFor(tag).length > 0 && !/^(svg|path|circle|rect|line|g|text|defs|use)$/.test(tag);
  const out = [];
  const seen = new Set();
  const put = (key, t) => { if (!seen.has(key)) { seen.add(key); out.push([key, t]); } };
  for (const attr of attributeNamesFor(tag)) {
    // `class` has no property of its name and the runtime applies it through
    // __clsx, so both spellings admit the clsx vocabulary on the face; the
    // alias is recursive and the declaration road ships no minted names, so a
    // .d.ts keeps `any`. `style` is a string or object (dom-types.js).
    if (attr === 'class') {
      const t = road === 'face' ? CLASS_TYPE : 'any';
      put('class', t); put('className', t);
      continue;
    }
    const prop = CAMEL[attr] ?? attr;
    const t = !isHtmlTag ? 'any' : attr === 'style' ? (road === 'face' ? STYLE_TYPE : `${CSS_PROPERTIES_TEXT} | string`)
      : guarded(prop, BOOLEAN_ATTRS.has(attr) ? 'boolean' : 'string');
    put(attr, t);
  }
  return out;
}
// The face names this through the per-tag `__RipRest_<tag>` alias (shown as
// `Rest<tag>`); the shipped declarations spell it inline.
export const restPassthroughText = (tag, road = 'dts') =>
  `{ ${restPassthroughEntries(tag, road).map(([k, t]) => `${keyText(k)}?: ${t}`).join('; ')}; ${REST_TEMPLATES} }`;
export const restAliasName = (tag) => `__RipRest_${tag.replace(/[^A-Za-z0-9_]/g, '_')}`;
// The element a component inherits through `extends`, as a record:
// `{ el: <the tag's interface> }`, the host component's own record for
// a component that extends a component, and `{}` for one with no host.
// A parent's `@event:` on the component indexes `el` to claim the
// handler's `target`, so a listener on a hostless component is a miss
// in `{}`.
export const HOST = '__host';
export const hostTypeText = (info) => {
  if (info.extendsTag !== null) return `{ el: ${hostText(info.extendsTag, SVG_ONLY_TAGS.has(info.extendsTag))} }`;
  if (info.extendsComponent !== null) return `InstanceType<typeof ${info.extendsComponent}>['${HOST}']`;
  return '{}';
};

// The passthrough object under `extends <Component>`: the host's props
// surface less the keys this component declares, the projection slot, and
// every bind slot (a bind key never rides rest). The host's surface is a
// union when it has a required prop, and Omit over a union keeps only the
// common keys, so the omission distributes through a conditional. Spelled
// inline on both roads. `class`, `className` and `style` merge with what the
// line passes, so the line setting one keeps it on the surface; a literal
// line style takes its keys off the caller's object and admits no string.
export const restOfComponentText = (info) => {
  const own = new Set(['children', ...(info.lineOwned ?? [])]);
  for (const m of publicProps(info)) own.add(m.name);
  own.delete('class'); own.delete('className');
  const lineStyle = info.lineStyle ?? null;
  if (lineStyle === null || lineStyle.kind === 'object') own.delete('style');
  let style = '';
  if (lineStyle !== null && lineStyle.kind === 'object' && lineStyle.keys.length > 0) {
    own.add('style');
    style = ` & { style?: ${valueOrContainer(`Omit<${CSS_PROPERTIES_TEXT}, ${lineStyle.keys.map((k) => `'${k}'`).join(' | ')}>`)} }`;
  }
  const keys = [...[...own].map((k) => `'${k}'`), '`__bind_${string}__`'].join(' | ');
  return `(NonNullable<ConstructorParameters<typeof ${info.extendsComponent}>[0]> extends infer __P ? (__P extends unknown ? Omit<__P, ${keys}> : never) : never)${style}`;
};
// The rest VIEW reads each held container's value; the raw `_rest` map keeps
// the containers the caller passed.
export const restViewOfComponentText = (info) =>
  `{ [K in keyof (${restOfComponentText(info)})]: (${restOfComponentText(info)})[K] extends infer __V ? (__V extends { read(): infer __R } ? __R : __V) : never }`;
// Every DOM-lib global the minted declaration text can spell. A declaration
// naming one carries its own `dom` lib reference (src/ts/dts.js); a new DOM
// global in the minted text must join this list, or only a consumer's
// TS2304 will show it.
export const DOM_LIB_GLOBALS = ['Node', 'HTMLElementTagNameMap', 'SVGElementTagNameMap', 'CSSStyleProperties', 'CSSStyleDeclarationBase'];

// The props object type: every prop as an optional entry with its `<=>`
// bind slot, `children`, the extends attribute surface, then one union arm
// per REQUIRED prop making it non-optional. The base keeps both keys
// optional so `_init`'s `x` / `__bind_x__` reads type on every arm.
export function propsTypeSegments(info, { road = 'dts' } = {}) {
  const props = publicProps(info);
  const segs = [{ text: '{ ' }];
  const used = new Set();
  let first = true;
  const sep = () => {
    if (!first) segs.push({ text: '; ' });
    first = false;
  };
  for (const m of props) {
    used.add(m.name);
    const t = formTableType(m);
    sep();
    segs.push(
      { text: m.name, node: m.nameNode, role: m.nameRole },
      { text: '?', node: m.node, role: 'optionalMarker' },
    );
    const group = t !== null && unionNeedsGroup(t);
    const grouped = group ? `(${t})` : t;
    const wide = t !== null && widensToUndefined(m) ? `${grouped} | undefined` : t;
    // A container arm follows the type, so a function type groups here.
    const typed = m.annotation !== null
      ? { text: `: ${t}`, node: m.node, role: 'annotation' }
      : { text: `: ${t}` };
    const typedGrouped = m.annotation !== null
      ? [{ text: ': (' }, { text: t, node: m.node, role: 'annotation' }, { text: ')' }]
      : [{ text: `: ${grouped}` }];
    if (t === null) segs.push({ text: ': any' });
    else if (containerish(m)) segs.push(...(group ? typedGrouped : [typed]), { text: ` | ${containerType(wide)}` });
    else segs.push(typed);
    if (containerish(m)) {
      segs.push({ text: `; __bind_${m.name}__?: ${containerType(wide ?? 'any')}` });
    }
  }
  // A declared `children` member already carries the key above, and a
  // duplicate is TS2300 (instanceTypeLines suppresses it the same way).
  if (!info.members.some((m) => m.name === 'children')) {
    sep();
    segs.push({ text: `children?: ${childrenType(road)}` });
  }
  used.add('children');
  if (info.extendsTag !== null) {
    for (const [key, t] of restPassthroughEntries(info.extendsTag, road)) {
      if (used.has(key)) continue;
      // `class`, `className` and `style` merge with the line's. A literal line
      // style takes its keys off the caller's object (a shared key is
      // refused) and admits no string, which merges by no key; a literal
      // string on the line admits no caller style at all.
      const merges = key === 'class' || key === 'className' || key === 'style';
      if (!merges && info.lineOwned?.has(key)) continue;
      let type = t;
      if (key === 'style' && info.lineStyle != null) {
        if (info.lineStyle.kind === 'string') continue;
        const props = road === 'face' ? '__RipCSSProperties' : CSS_PROPERTIES_TEXT;
        type = info.lineStyle.keys.length === 0 ? props : `Omit<${props}, ${info.lineStyle.keys.map((k) => `'${k}'`).join(' | ')}>`;
      }
      segs.push({ text: `; ${keyText(key)}?: ${valueOrContainer(type)}` });
    }
    // Fixed at construction, so no container arm.
    segs.push({ text: '; asChild?: boolean' });
    segs.push({ text: `; ${REST_TEMPLATES}` });
  }
  segs.push({ text: ' }' });
  if (info.extendsComponent !== null) segs.push({ text: ` & ${restOfComponentText(info)}` });
  for (const m of props.filter(isRequiredProp)) {
    const t = m.annotation;
    const group = unionNeedsGroup(t);
    segs.push(
      { text: ' & ({ ' },
      { text: m.name, node: m.nameNode, role: m.nameRole },
      { text: `: ${group ? '(' : ''}` },
      { text: t, node: m.node, role: 'annotation' },
      { text: `${group ? ')' : ''} | ${containerType(t)} } | { __bind_${m.name}__: ${containerType(t)} })` },
    );
  }
  return segs;
}

export const propsTypeText = (info, opts = {}) => segmentsText(propsTypeSegments(info, opts));

// ── the constructor surface ──────────────────────────────────────────
// The constructor type as SEGMENTS, for the face's hoist line on a
// forward-used component: a prop key at a use site navigates to its
// declaration through this text, so the names in it map.
export const componentCtorSegments = (info, name, typeParams = '', self = name, opts = {}) => {
  if (info.members.some((m) => m.kind === 'gate')) return [{ text: `{ readonly prototype: ${name}${anyArgsOf(typeParams)}; }` }];
  const optional = propsParamOptional(info);
  return [
    { text: `{ new ${typeParams}(props${optional ? '?' : ''}: ` },
    ...propsTypeSegments(info, opts),
    { text: `): ${self};${optional ? ` mount${typeParams}(target?: globalThis.Node | string): ${self};` : ''} }` },
  ];
};

// The members of the type a component BINDING carries, each a complete
// `;`-terminated line, shared by the shipped `.d.ts` and the face's hoist
// annotation. `self` is the instance type as this surface must name it.
export const componentCtorMembers = (info, name, typeParams = '', self = name, opts = {}) => {
  // A gated component has no constructor parameter list to name, so
  // `${name}<T>` would put an unbound T in a value's object type; the
  // prototype is a runtime identity and takes `any`.
  if (info.members.some((m) => m.kind === 'gate')) {
    return [`readonly prototype: ${name}${anyArgsOf(typeParams)};`];
  }
  const optional = propsParamOptional(info);
  const members = [`new ${typeParams}(props${optional ? '?' : ''}: ${propsTypeText(info, opts)}): ${self};`];
  // The static mount constructs with NO props (`new this()`), so a component
  // with a REQUIRED prop must not offer it. Requiredness is a type-story
  // fact (annotations erase), so the gate lives here, never as a runtime throw.
  if (optional) members.push(`mount${typeParams}(target?: globalThis.Node | string): ${self};`);
  return members;
};

// ── the instance surface ─────────────────────────────────────────────
// The runtime AMBIENCE: the members every instance carries without
// declaring them. The injection lives in src/runtime/components.js, which
// names this constant as its co-owner; a name added there without a line
// here resurfaces as a TS7022 cycle on the first computed that reads it.
export const AMBIENT_FIELDS = ['stash', 'router', 'params', 'query'];

// The API every instance carries from the runtime BASE
// (src/runtime/components.js). Both roads DECLARE it: the companion
// interface has no base to inherit from, and the class road states what the
// face's base declares. A null `returns` is the INSTANCE type, spelled by
// name on the interface and as `this` on the class.
const RUNTIME_API = [
  { name: 'mount', params: 'target?: globalThis.Node | string', returns: null },
  { name: 'unmount', params: 'options?: { removeDOM?: boolean }', returns: 'void' },
];

export const runtimeApiMembers = (self) =>
  RUNTIME_API.map((m) => `${m.name}(${m.params}): ${m.returns ?? self};`);

// `declare` governs PROPERTIES, and a method signature in a class body
// would be an overload with no implementation, so the class road takes the
// function-property form.
export const runtimeApiDeclares = (self) =>
  RUNTIME_API.map((m) => `declare ${m.name}: (${m.params}) => ${m.returns ?? self};`);

// The CLASS road's half of the ambience, so the real `@stash`/`@router`
// reads (where `this` is the class) type and hover as what the runtime
// injects instead of error-`any`, which also swallowed wrong stash paths.
// NON-optional, unlike the interface's `?:`, on purpose: the class type is
// internal and the lowering reads these only where the runtime injected
// them. An author member of the same name wins the line. Without a
// discovered stash the members are `any` on both roads, since the runtime
// base's `unknown` passes no read of an undiscovered stash.
export const ambientClassDeclares = (info) => {
  const taken = new Set(info.members.map((m) => m.name));
  if (!info.appStashSpec) return AMBIENT_FIELDS.filter((name) => !taken.has(name)).map((name) => `declare ${name}: any;`);
  const lines = [];
  for (const name of AMBIENT_FIELDS) {
    if (taken.has(name)) continue;
    // Not a `declare`: a written object type would echo its import() splices
    // in the hover. `__ripAmbientStash` (declared once at module scope by
    // the emit() tail) makes the type inferred, so it prints resolved.
    if (name === 'stash') lines.push(`stash = __ripAmbientStash(0 as any as ${stashAmbienceType(info.appStashSpec)});`);
    else lines.push(`declare ${name}: ${ambientFieldType(info, name)};`);
  }
  return lines;
};

// `stash` has its own spelling on each road.
const ambientFieldType = (info, name) =>
  name === 'router' ? routerAmbienceType(info)
    : name === 'params' ? (info.routeParams ?? 'Record<string, string>')
      : 'Record<string, string>';

// The parameter type of a route-checked slot, over the `const` type
// parameter `tv` binding the argument's own literal type; shared by the
// router's `push`/`replace` and the `__ripRoute` helper. A `/`-leading
// argument checks its PATH PART (before the first `?` or `#`) against the
// union, inlined so the error reads as the actual route list. A valid path
// answers `union | tv` because tsgo's string-literal completions read the
// parameter type at the literal being typed; `tv` alone would offer only
// that literal back. Anything not `/`-leading (a dynamic string, an
// external URL, a bare fragment) answers `tv` and passes.
export const routeArgType = (union, tv) => {
  const u = `(${union})`;
  const path = `${tv} extends \`\${infer Q}?\${string}\` ? (Q extends \`\${infer R}#\${string}\` ? R : Q) : ${tv} extends \`\${infer Q}#\${string}\` ? Q : ${tv}`;
  return `${tv} extends \`/\${string}\` ? ((${path}) extends ${u} ? ${u} | ${tv} : ${u}) : ${tv}`;
};

// The router's ambient type, shared by the class declare and the companion
// interface. Plain `import('rip/app').Router` without a route union; with
// one, the union-checked construction: Omit the two navigation members and re-add
// them in METHOD syntax. Not a generic `Router<R>`: arrow-typed properties
// check contravariantly under strictFunctionTypes, so `Router<Union>` and
// `Router<string>` would be mutually unassignable. Not an intersection
// either, which unions an overloaded parameter and loses the narrowing.
// Method syntax stays bivariant, so the typed router passes wherever a
// plain Router is expected. The conditional keys off the ARGUMENT'S SYNTAX
// (routeArgType): dynamic strings, external URLs and query/hash strings
// built as values fall through to P and pass.
export const routerAmbienceType = (info) => {
  if (!info.routesUnion) return `import('rip/app').Router`;
  const nav = (name) =>
    `${name}<const P extends string>(url: ${routeArgType(info.routesUnion, 'P')}, opts?: { noScroll?: boolean }): boolean;`;
  return `Omit<import('rip/app').Router, 'push' | 'replace'> & { ${nav('push')} ${nav('replace')} }`;
};

export const stashDataType = (spec) =>
  `import('rip/app').StashData<import(${JSON.stringify(spec)}).__RipStash>`;

// The stash-method surface, instantiated so `source()` answers TYPED
// handles for a top-level key; any other string, dotted paths included,
// answers the untyped handle. A NAMED reference on purpose: an inlined
// overload pair would echo its `import(...)` splices on every `@stash`
// hover, the leak `__ripAmbientStash` exists to prevent and the editor's
// no-leak sweep gates. The cost is that a typo'd top-level key passes
// untyped: telling it from a dotted path needs a template-literal type,
// which Rip's structured types cannot spell.
export const stashMethodsType = (spec) =>
  `import('rip/app').StashMethods<${stashDataType(spec)}>`;

// The ambience's `stash` member, shared by both roads: the projected entries
// plus the StashMethods surface. gateProjection stays on the bare StashData,
// since a gate path names an entry, never a method.
export const stashAmbienceType = (spec) =>
  `${stashDataType(spec)} & ${stashMethodsType(spec)}`;

// A render gate's member type. `<~` admits only a literal
// `@stash.<path>` (the emitter rejects the rest), and the body does not
// render until the value exists, so the member is non-null; a keyed gate is
// the family's return, un-nulled the same way.
export const gateProjection = (m, spec) => {
  const chain = (n) => {
    const word = wordOf(n);
    if (word !== undefined) return [word];
    return isNode(n) && n[0] === '.' && n.length === 4 ? (chain(n[2]) ?? []).concat([wordOf(n[3])]) : null;
  };
  const segs = m.node.length >= 4 ? chain(m.node[3]) : null;
  if (!segs || segs.length < 3 || segs[0] !== 'this' || segs[1] !== 'stash') return null;
  let t = stashDataType(spec);
  for (const p of segs.slice(2)) t = `${t}[${JSON.stringify(p)}]`;
  if (m.node.length > 4) t = `ReturnType<Extract<${t}, (...args: any) => any>>`;
  return `NonNullable<${t}>`;
};

// The stash projection of a bare gate, or null, shared by both roads. The
// annotation check here and the interface road's form-table `t === null`
// agree on every projectable gate: its `this`-rooted initializer is a form
// the table never types (entityPath excludes `this`).
export const stashProjection = (m, info) =>
  m.kind === 'gate' && m.annotation == null && info?.appStashSpec
    ? gateProjection(m, info.appStashSpec) : null;

// The failure ENVELOPE an error boundary's `onError` receives. The route
// fields ride only when the route layer filled them. Co-owned with
// `__componentFailure` in src/runtime/components.js: a field added on one
// side alone desyncs the types from the runtime.
export const COMPONENT_FAILURE_TYPE =
  '{ name: string; message: string; error: unknown; status?: number; path?: string; file?: string }';

// A hook's unannotated parameter types; rip/app's renderer calls `load`
// when only the query changed.
export const hookParamTypes = (name) =>
  name === 'onError' ? COMPONENT_FAILURE_TYPE
    : name === 'load' ? ['Record<string, string>', 'Record<string, string>']
    : null;

// The lines shared by the face's companion interface and the .d.ts: every
// member (typed or explicit-any, so a consumer's legal call never draws
// TS2339), then the __Component API the runtime provides (mount returns
// the instance; static mount mirrors it on the constructor type). Each line
// is { segs, node?, role? }.
// Behavior-projected computeds carry their member's name node because their
// ReturnType<> projection is where a type-level cycle surfaces (TS2502 on
// the container's `value`); unanchored, the diagnostic would cover-map
// across the whole component. Other lines stay unanchored: the companion's
// `$self` mark serves them, and a second row per member would compete with
// the class declare road for hover.
export function instanceTypeLines(info, selfType, { road = 'dts' } = {}) {
  const lines = [];
  let hasChildren = false;
  const memberNames = new Set();
  for (const m of info.members) {
    memberNames.add(m.name);
    if (m.name === 'children') hasChildren = true;
    if (m.kind === 'method' || m.kind === 'hook') {
      const declared = info.roleText(m.func, 'returnType');
      // A generator takes neither the void spelling nor the async wrap (the
      // class declare's rule, tsReturnAnnotation). A wrong type here lands on
      // every consumer call site, not on the component.
      const isGen = containsYield(m.func[3]);
      const base = declared ?? (m.isVoid && !isGen ? 'void' : 'any');
      const ret = info.awaits(m.func[3]) && !isGen && !/^Promise\s*</.test(base) ? `Promise<${base}>` : base;
      lines.push({ segs: [{ text: `${m.name}${renderParams(m.func[2], info.isOptionalParam, hookParamTypes(m.name))}: ${ret};` }] });
      continue;
    }
    // Segments, not one blob: this is the second rendering of the member's
    // type, and an unmapped byte would land on the component's `$self` cover
    // and paint every line of it.
    lines.push({
      // The member is the line's cover, so a byte with no finer span (the
      // container's `value`, where TS reports a computed cycle) lands on it.
      node: m.nameNode, role: m.nameRole,
      segs: [
        { text: m.kind === 'readonly' ? 'readonly ' : '' },
        { text: m.name },
        ...memberTypeSegments(m, ': ', info),
        { text: ';' },
      ],
    });
  }
  // Scaffolding the author never wrote carries no mark.
  //
  // The ambience rides the interface too: a computed's table function takes
  // `this` as THIS interface, so an omitted member turns the member's own
  // ReturnType<> projection into a cycle (TS7022). Declared on EVERY
  // component (route-ness is not statically knowable) and OPTIONAL, so a
  // hand-built value owes none of them and the route-only members read as
  // possibly absent. An author member of the same name wins the line.
  for (const name of AMBIENT_FIELDS) {
    if (memberNames.has(name)) continue;
    // With a discovered stash the ambience carries the runtime's real types.
    // The splices are type-only import()s: the face stays import-free, and
    // the discovery that found the stash guarantees `rip/app` rides the closure.
    if (info.appStashSpec) {
      lines.push({ segs: [{ text: `${name}?: ${name === 'stash' ? stashAmbienceType(info.appStashSpec) : ambientFieldType(info, name)};` }] });
      continue;
    }
    lines.push({ segs: [{ text: `${name}?: any;` }] });
  }
  if (!hasChildren) lines.push({ segs: [{ text: `children?: ${childrenType(road)};` }] });
  // Optional, like the ambience.
  lines.push({ segs: [{ text: `${OFFERS}?: ${offersRecordText(info)};` }] });
  if (info.extendsTag !== null) lines.push({ segs: [{ text: `rest: ${restContainerType(road === 'face' ? restAliasName(info.extendsTag) : restPassthroughText(info.extendsTag))};` }] });
  else if (info.extendsComponent !== null) lines.push({ segs: [{ text: `rest: ${restContainerType(restViewOfComponentText(info))};` }] });
  lines.push({ segs: [{ text: `${HOST}?: ${hostTypeText(info)};` }] });
  for (const text of runtimeApiMembers(selfType)) lines.push({ segs: [{ text }] });
  return lines;
}
