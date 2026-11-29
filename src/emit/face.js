// The TS face (the editor face): TsFace, the face emit() constructs for
// face 'ts', with the component face and TS directive placement.
//
// Nothing below adds to the JS emission: the TS face emits the SAME
// code through the SAME mark protocol, plus TypeScript type syntax
// whose every byte records as a builder tsOnly region.
// Annotation text always renders from the RECORDED store spans (annotation
// side-band roles) or the raw text of the lexer's TYPE_DECL/typed-var values —
// never re-derived, never invented.
//
// The shared lowerings reach this file through the face seam alone: the
// hooks (src/emit/hooks.js), whose members TsFace overrides. A TsFace is
// per compile and keeps the face's own state, the face records, which
// only this file writes (the Context's records belong to the shared
// lowerings). A member that reads the compile takes its context first,
// like every shared lowering; `inOpaqueSpan`, which reads face state
// alone, does not. A face-only helper that reads no face state at all is
// a module function below the class. The class lays out in hooks.js's
// sections, every hook override first, then the face-only members each
// section's overrides call. The browser build, which emits
// JS alone, replaces this module with one whose TsFace is null.

import { behaviorObjectText, descriptorSegments } from '../schema.js';
import { IDENT_PART, IDENT_SOURCE, IDENT_RE, identifierMatches, isIdentifierName } from '../ident.js';
import { TypeTextError, renderType, renderDecl, renderParams, signatureReader, isPromiseType, typeVarNames, jsArityOptional, unreadTypeDecl } from '../ts/types.js';
import { DOM_EVENTS, SVG_ONLY_TAGS, TEMPLATE_TAGS, knownBareAttribute, suggestAttribute, BOOLEAN_ATTRS } from '../dom.js';
import { attrValsName, domSurfaceDecls, elSurfaceName, hostText, surfaceableTag } from '../ts/dom-types.js';
import { buildSchemaTypeStory, isModuleShaped, SchemaTypeError } from '../ts/schema.js';
import { RUNTIME_TYPES, faceRuntimeType, faceClassDecls } from '../ts/runtime-types.js';
import { restAliasName, restOfComponentText, restViewOfComponentText, memberDeclareSegments, isDeclarableMember, ambientClassDeclares, OFFERS, offersRecordText, HOST, hostTypeText, propsTypeSegments, propsParamOptional, instanceTypeLines, restContainerType, runtimeApiDeclares, selfArgsOf, anyArgsOf, restPassthroughText, routeArgType, declaresContainer, componentCtorSegments, componentCtorMembers, componentTypeInfo, containerType, gateProjection, hookParamTypes, MINTED, plainBehaviorValued, propsTypeText, publicProps, readonlyCastType, stateBehaviorValued, syntacticLiteralType } from '../ts/components.js';
import { isCall, isList, isNode, isNone, isPlainCall, isStruct, wordOf } from '../sexpr.js';
import { PATTERN_LITERALS, typeIdentifierTokens } from './helpers.js';
import { atParamField, chainLeaves, childStart, clsxTagExpr, ctorAtFields, importedNames, isComprehensionNode, isFunc, isModuleImportNode, isPostfixTypeIn, isSourceLoop, isSymbol, isValuePair, isTypedWrapper, templateClasses, thisField, isBlock, isObjectShape } from './tree.js';
import { collectLeafNames, referencesNames } from './walks.js';
import { bareSpecifier } from './runtimes.js';
import { SCHEMA_BODY_KINDS, schemaBodyReference } from './schema.js';
import { bindTarget, unquote, renderTagOf, rehomeDirectives, renderExpr, withRecordContext } from './render.js';
import { annotationText, capturedExprText, chainHeadSlot, containsAwait, containsYield, emitKeyLeaf, emitLeaf, emitQuotedWord, emitWordAt, expr, isEffectDecl, isReactiveDecl, isReadonlyDecl, jsTier, mark, positionedError, roleRow, rowIdOf, takeTsDirectives } from './core.js';
import { JsFace } from './hooks.js';
import { binderOf, computedBody, frameOwning, importSpecOf, isComputedName, isReactiveName, isRenderLoopName, noteLoopVarRead } from './reactive.js';
import { hoistName, inScope } from './scope.js';
import { mintName } from './names.js';
import { emitImportAttributes, emitImportClause, emitModuleSource, emitSpecifiers, importSpecs, specifierLocal } from './modules.js';
import { emitMemberValue, gateChain, gateSource, isComponentDecl } from './components.js';
import { isPrivateMember } from './classes.js';
import { emitParam } from './functions.js';

// A plain quoted string literal: the only argument a checked ask accepts.
const isQuotedLiteral = (x) => {
  const quote = wordOf(x)?.[0];
  return quote === '"' || quote === "'";
};

const NO_HOST = { hostSpan: null, hostNodeId: null };

// The face's records a capture diverts (tsScratchRecords).
const SCRATCH_RECORDS = ['mutables', 'classDecls', 'attrNames', 'importedRefs', 'runtimeRefs', 'memberDecls', 'narrowedDecls', 'pendingTypeDecls', 'indexedLoops'];

// The types tsScaffoldType gives a minted declaration, by kind.
const SCAFFOLD_TYPES = { any: 'any', list: 'any[]', index: 'number', route: 'Record<string, string>' };

// The member kinds whose own name is their minted word (memberLabel).
const LABELED_MEMBER_KINDS = new Set(['state', 'computed', 'readonly', 'gate', 'accept']);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The start of the last whole-word occurrence of `name` in `src` that
// begins before `from`, or -1.
function wordStartBefore(src, name, from) {
  while (from > 0) {
    const i = src.lastIndexOf(name, from - 1);
    if (i < 0) break;
    if (!IDENT_PART.test(src[i - 1] ?? ' ') && !IDENT_PART.test(src[i + name.length] ?? ' ')) return i;
    from = i;
  }
  return -1;
}

// Where an entry's schema reference sits in the alias text `text`: a
// union constituent or a mixin target follows its operator (`= A | B`,
// `& M`), which keeps it apart from a same-named member; a relation
// target is the accessor's return type (`partner(…): Promise<Partner |
// null>`, `orders(…): Promise<Order[]>`), matched through the accessor
// so two relations to one schema each find their own. Null when the
// entry names no schema or the text carries no reference for it (an
// unknown target renders `unknown`).
function schemaReferenceIn(e, text) {
  const ref = e.tag === 'union-member' && typeof e.start === 'number' ? { name: e.name, start: e.start, accessor: null } : schemaBodyReference(e);
  if (ref === null) return null;
  const pattern = ref.accessor === null
    ? `(?:= |\\| |& )(${escapeRegExp(ref.name)})(?= \\||;| &)`
    : `(?:\\{ |; )${escapeRegExp(ref.accessor)}\\([^)]*\\): Promise<(${escapeRegExp(ref.name)})(?=\\[\\]>| \\| null>)`;
  const m = new RegExp(pattern, 'd').exec(text);
  if (m === null) return null;
  return { name: ref.name, start: ref.start, at: m.indices[1][0] };
}

// The alias text, emitted in slices so the names it declares MAP: the
// alias head (`type Person =`) marks the schema's own declaration name,
// and each member (`{ name: T`, `; name?: T`), on every line that
// carries it, marks its entry's span — so a definition or a rename from
// a use lands on the schema body rather than dropping on generated-only
// bytes. The member's first slice position is the one recordSchemaFields
// reads for the hover record, computed the same way, so the two never
// disagree about where a name sits.
function emitSchemaTextMarked(cx, block, text, nodeId) {
  const marks = [];
  for (const e of block.story?.decl?.descriptor?.entries ?? []) {
    // A schema NAMED in the body — a union's constituent, an `@mixin`
    // target, a relation's target — is a copy of that schema's name,
    // and marks the word the author wrote for it.
    const ref = schemaReferenceIn(e, text);
    if (ref !== null) marks.push({ at: ref.at, len: ref.name.length, start: ref.start, end: ref.start + ref.name.length });
    if ((SCHEMA_BODY_KINDS[e.tag] ?? null) === null || typeof e.start !== 'number') continue;
    // A field whose type names another schema (`hops: [Hop]`) repeats
    // that name in the member's type; the copy marks the author's type
    // word.
    const typeWord = e.tag === 'field' && Array.isArray(e.typeSpan) && cx.b.source !== null
      ? IDENT_RE.exec(cx.b.source.slice(e.typeSpan[0], e.typeSpan[1]))
      : null;
    // The member recurs on every companion line (`ThingData`,
    // `ThingCreate`): each copy marks the entry, so none is left for the
    // module-wide copy pass below to answer with some other span of the
    // same spelling.
    for (const m of text.matchAll(new RegExp(`([{;] )((?:readonly )?)(${escapeRegExp(e.name)})(\\??: )`, 'g'))) {
      marks.push({ at: m.index + m[1].length + m[2].length, len: e.name.length, start: e.start, end: e.start + e.name.length });
      if (typeWord === null) continue;
      const after = m.index + m[0].length;
      const stop = text.indexOf(';', after) < 0 ? text.length : text.indexOf(';', after) + 1;
      const tm = new RegExp(`(?<!${IDENT_PART.source})${escapeRegExp(typeWord[0])}(?!${IDENT_PART.source})`).exec(text.slice(after, stop));
      if (tm !== null) marks.push({ at: after + tm.index, len: typeWord[0].length, start: e.typeSpan[0] + typeWord.index, end: e.typeSpan[0] + typeWord.index + typeWord[0].length });
    }
  }
  const selfSpan = nodeId !== null ? cx.stores.selfSpan(nodeId) : null;
  if (selfSpan !== null && cx.b.source !== null) {
    const src = cx.b.source;
    // Every DECLARED name these lines spell marks the bytes the author
    // wrote for it — the block's own heads AND the other declarations the
    // lines reach: a field's element type (`items: OrderItem[]`), a
    // relation's target (`Promise<User | null>`), a derived alias's
    // expansion. Each is a copy, so a rename of the declaration must
    // reach it; unmarked, one such copy refuses the whole rename.
    const named = cx.face.moduleTypeDeclarationSpans(cx);
    // A function-local schema's own name declares at its binding, not at
    // a line-start match — and a module declaration of the same spelling
    // is the one it shadows, never its own.
    if (block.story?.scope) {
      const own = bindingNameSpan(cx, block.story.decl.node, 'target', block.story.decl.name);
      if (own !== null) named.set(block.story.decl.name, own.span);
    }
    // The alias head names the schema's binding: its declaration bytes
    // are the nearest whole-word occurrence of the name ahead of the
    // schema expression (`Hop = schema …`). A story may declare several
    // aliases (`type ParcelData = …; type Parcel = ParcelData & …`):
    // each head whose name the source declares marks every whole-word
    // copy of it — the head, a `Promise<Name>` return, a self-reference
    // — to the one declaration span; a minted head (`ParcelData`) has no
    // source occurrence and marks nothing, and a minted
    // `__Name__behavior` is one word to the underscore, not a copy.
    const heads = [...new Set([...text.matchAll(new RegExp(String.raw`(?:^|\n)[ \t]*(?:export )?type (${IDENT_SOURCE})`, 'g'))].map((m) => m[1]))];
    for (const headName of heads) {
      if (named.has(headName)) continue;
      // `+ 1` admits an occurrence starting exactly AT the span (see
      // bindingNameSpan); a MINTED head (`UserData`) has no source
      // occurrence and contributes nothing.
      const nameAt = wordStartBefore(src, headName, selfSpan[0] + 1);
      if (nameAt >= 0) named.set(headName, [nameAt, nameAt + headName.length]);
    }
    // A copy fills in only where nothing already marks: an entry above
    // mapped a USE SITE to the bytes the author wrote there (a field's
    // type word, a union constituent, a mixin target), and that position
    // answers about the use, not about the declaration it names.
    const claimed = (at, len) => marks.some((mk) => at < mk.at + mk.len && mk.at < at + len);
    for (const [name, span] of named) {
      for (const m of text.matchAll(new RegExp(`(?<!${IDENT_PART.source})${escapeRegExp(name)}(?!${IDENT_PART.source})`, 'g'))) {
        if (claimed(m.index, name.length)) continue;
        marks.push({ at: m.index, len: name.length, start: span[0], end: span[1] });
      }
    }
  }
  marks.sort((a, b) => a.at - b.at);
  let cursor = 0;
  for (const mk of marks) {
    if (mk.at < cursor) continue;
    cx.b.emit(text.slice(cursor, mk.at));
    if (nodeId !== null) cx.b.markSpan(nodeId, 'identifier', mk.start, mk.end, () => cx.b.emit(text.slice(mk.at, mk.at + mk.len)));
    else cx.b.emit(text.slice(mk.at, mk.at + mk.len));
    cursor = mk.at + mk.len;
  }
  cx.b.emit(text.slice(cursor));
}

// The hover records of the names an alias block declares. `text` is the
// block's alias text as emitted, starting at generated offset `at` — the
// caller hands over the string it just built rather than the face
// re-joining its chunks (a mark is open here, so the builder's `code`
// getter joins the whole output on every read).
function recordSchemaFields(cx, block, text, at) {
  const entries = block.story?.decl?.descriptor?.entries ?? null;
  if (entries === null) return;
  // A schema NAMED in the body — a union's constituent, an `@mixin`
  // target, a relation's target — reaches the alias as a type
  // reference, so the word answers what any use of the companion type
  // answers: the structural type, expanded.
  for (const e of entries) {
    const ref = schemaReferenceIn(e, text);
    if (ref === null) continue;
    cx.face.intrinsics.push({
      start: ref.start, end: ref.start + ref.name.length,
      kind: 'schema', label: null, name: ref.name, gen: at + ref.at,
    });
  }
  for (const e of entries) {
    const label = SCHEMA_BODY_KINDS[e.tag] ?? null;
    if (label === null || typeof e.start !== 'number') continue;
    const name = escapeRegExp(e.name);
    // A member is `{ name: T` or `; name?: T`, with `readonly` ahead of
    // it on a computed one. Matching the opener keeps a field's own
    // member apart from a same-named one in a neighboring alias.
    const m = new RegExp(`([{;] )((?:readonly )?)(${name})(\\??: )`).exec(text);
    if (m === null) continue;
    const nameGen = at + m.index + m[1].length + m[2].length;
    cx.face.intrinsics.push({
      start: e.start, end: e.start + e.name.length,
      kind: 'schema', label, name: e.name, gen: nameGen,
      optional: m[4].startsWith('?'),
    });
    if (e.tag === 'field' && e.typeSpan !== null && e.typeSpan !== undefined) {
      cx.face.intrinsics.push({
        start: e.typeSpan[0], end: e.typeSpan[1],
        kind: 'schema', label: null, name: e.name,
        gen: nameGen + m[3].length + m[4].length,
      });
    }
  }
}

// A descriptor's recorded word occurrences by spelling, each list in
// source order.
function schemaWordIndex(descriptor) {
  const index = new Map();
  for (const p of descriptor.wordSpans ?? []) {
    const list = index.get(p.value);
    if (list === undefined) index.set(p.value, [p]);
    else list.push(p);
  }
  for (const list of index.values()) list.sort((a, b) => a.sourceStart - b.sourceStart);
  return index;
}

// The TS face: every `ts…` hook of JsFace (src/emit/hooks.js) overridden to
// emit the editor's type-bearing text inside TS-only regions, and to record
// the channels only the editor reads. Stripping the TS-only regions yields
// the JS face's bytes exactly (the strip gate).
export class TsFace extends JsFace {
  constructor({ pins = null, strict = false, appStashSpec = null, routesUnion = null, routeParams = null } = {}) {
    super();
    // The lexer's channels an identifier search over the SOURCE consults
    // (tsCollectSourceChannels): string, regex, and comment spans no hit
    // may land in, and the statement ends a search starts after.
    this.opaqueSpans = [];
    this.terminatorStarts = [];
    // Pins: Map of `${name}@${valueHash}` → type text, supplied by the
    // editor's probe pass.
    this.pins = pins;
    // First-write nodes whose hoist line took a pin. The pin is the
    // write's own inferred type, so the write never needs it as a
    // contextual type — and under rip.strict it must not have it: a
    // contextual `any` is not an implicit one, so the pin would silence
    // TS7006 at exactly the parameters an unpinned definition reports.
    this.pinnedWrites = new Set();
    // rip.strict: typed forwards and pins emit WITHOUT the `!`
    // definite-assignment assertion, so use-before-assign is checked
    // (TS2454) instead of silenced. TS-only glyphs either way —
    // strip-parity is unaffected by the flag.
    this.strict = strict;
    // The relative specifier from this module to the app's stash module,
    // when the CALLER discovered one (check.js and the editor own the
    // project-anchor walk; the compiler stays pure). Types the `app`
    // ambience and the render gates; null leaves both `any`.
    this.appStashSpec = appStashSpec;
    // The project's route-union TS text and this module's own params
    // shape, when the CALLER discovered them (the same anchor walk as
    // the stash; the compiler stays pure). The union arms href /
    // push / replace literal checking and the ambient `RoutePath`;
    // null leaves every route surface unchecked. `routeParams` is
    // non-null only when THIS module is a route file with named
    // params — it tightens the component's `params` ambience.
    this.routesUnion = typeof routesUnion === 'string' && routesUnion.length > 0 ? routesUnion : null;
    this.routeParams = typeof routeParams === 'string' && routeParams.length > 0 ? routeParams : null;
    // The intrinsic-element surfaces this module's render lowering cast
    // to (`__RipEl_<tag>` — src/ts/dom-types.js), keyed by surface name;
    // the tail declares exactly these, and each `needs` entry arms the
    // declaration of one helper or alias the emission referenced
    // (emitHelperDecls).
    this.domSurfaces = new Map();
    this._restTags = new Set();
    this.needs = new Set();
    // The face-only helpers' names, minted against every source binding
    // (tsMintHelpers): a program may bind `__ripText` or `__ripNarrow`.
    this.helpers = null;
    // Bodiless overload signatures (def-sig) keyed by the implementing
    // def node: the def's emission prints each signature immediately
    // above itself — TypeScript requires overload signatures adjacent
    // to their implementation (TS2391).
    this.pendingSigs = new WeakMap();
    // Type declarations from SLOTLESS lowered positions: a
    // ternary-lowered value-if branch has no statement slot, so its
    // type/interface declarations queue here and flush as TS-only
    // cluster lines after the enclosing statement — TS hoists type
    // declarations, so the displaced line still governs its uses.
    this.pendingTypeDecls = [];
    // Component type stories: component node → the walked member/props
    // info. Populated by componentExpr (after the member model's checks),
    // consumed by the companion-interface emission
    // after the binding statement.
    this.componentInfo = new Map();
    this.schemaFns = new Map();
    // Schema nodes whose behavior object is owed and not yet placed:
    // set by schemaExpr, cleared by schemaBehavior, checked empty when
    // the program has emitted.
    this.schemaBehaviorPending = new Map();
    // Each statement list's schema scope (schemaStory).
    this.schemaScopes = null;
    // The module's typed validator registrations, as [name, function]
    // (tsCollectValidatorRegistrations).
    this.validatorRegistrations = [];
    // Fields the face sets later, declared here so every instance keeps
    // one shape: the schema type story's records (schemaStory), the
    // stash's keys (the tail), the checked-ask arguments awaiting their
    // wrap (tsRegisterCheckedArgs), and the memoized declaration and
    // argument spans (moduleTypeDeclarationSpans, tsContextuallyTyped).
    this.schemaStories = undefined;
    this.schemaModuleStories = undefined;
    this.schemaScopeRecords = undefined;
    this._sourceKeyArgs = undefined;
    this._routerArgs = undefined;
    this._typeDeclSpans = undefined;
    this._argSpans = undefined;
    this._annotatedValueSpans = undefined;
  }

  // ── program and modules ────────────────────────────────────────────

  // Runs `fn` with every record in SCRATCH_RECORDS swapped for an empty
  // array and restored after, so a captured emission leaves no records.
  tsScratchRecords(cx, fn) {
    const saved = SCRATCH_RECORDS.map((k) => this[k]);
    for (const k of SCRATCH_RECORDS) this[k] = [];
    try {
      fn();
    } finally {
      SCRATCH_RECORDS.forEach((k, i) => { this[k] = saved[i]; });
    }
  }

  // The file-level `@ts-nocheck` emits as the face's FIRST line — ahead
  // of any runtime injection — since TypeScript honors it only before
  // all code.
  tsHead(cx, programId) {
    const t = cx.tsNocheck;
    if (t === null) return;
    cx.b.tsOnly(() => {
      const line = () => cx.b.emit('//' + t.text.slice(1));
      if (programId !== null) cx.b.markSpan(programId, 'tsDirective', t.start, t.end, line);
      else line();
      cx.b.emit('\n');
    });
  }

  // A whole-word search over the source finds a USE only outside the
  // bytes the lexer read as a literal or skipped as trivia: a string
  // chunk (an interpolation's code between chunks stays a use), a
  // regex, a comment. Both channels are the parse's own record; the
  // emitter never re-lexes the source to tell a word from a literal.
  tsCollectSourceChannels(cx, tokens, trivia) {
    const OPAQUE = new Set(['STRING', 'STRING_START', 'STRING_END', 'REGEX', 'HEREGEX_START', 'HEREGEX_END']);
    this.opaqueSpans = [];
    this.terminatorStarts = [];
    for (const t of tokens) {
      if (typeof t.start !== 'number' || typeof t.end !== 'number') continue;
      if (OPAQUE.has(t.kind)) this.opaqueSpans.push([t.start, t.end]);
      else if (t.kind === 'TERMINATOR') this.terminatorStarts.push(t.start);
    }
    for (const t of trivia) if (t.kind === 'comment') this.opaqueSpans.push([t.start, t.end]);
  }

  // The validators this module registers where the checker can type
  // them: a top-level call of `registerValidator` imported as a value
  // from 'rip/validate', naming the validator by a literal and passing a
  // bound function. The face declares each into `Validated`, typed by
  // what the function answers. Any other registration runs and stays
  // unknown to the checker, so a read of its name fails the check.
  tsCollectValidatorRegistrations(cx, sexpr) {
    const locals = new Set();
    for (let i = 2; i < sexpr.length; i++) {
      const x = sexpr[i];
      if (!isModuleImportNode(x) || wordOf(x[5])?.slice(1, -1) !== 'rip/validate') continue;
      if (roleRow(cx, x, 'typeOnly') !== null) continue;
      for (const spec of importSpecs(x)) {
        if (!isList(spec)) continue;
        for (const s of spec) {
          if ((s[0] === 'as' ? wordOf(s[2]) : wordOf(s)) === 'registerValidator') locals.add(specifierLocal(s));
        }
      }
    }
    if (locals.size === 0) return;
    for (let i = 2; i < sexpr.length; i++) {
      const x = sexpr[i];
      if (!isPlainCall(x) || !locals.has(wordOf(x[2])) || x.length < 5) continue;
      const [, , , nameArg, fn] = x;
      const nameWord = wordOf(nameArg);
      const name = isSymbol(nameArg) ? nameArg[2]
        : nameWord !== undefined && /^"\w+"$/.test(nameWord) ? nameWord.slice(1, -1) : null;
      const fnWord = wordOf(fn);
      if (name !== null && fnWord !== undefined && isIdentifierName(fnWord)) this.validatorRegistrations.push([name, fnWord]);
    }
  }

  // Precise runtime types (the table's signatures) for an inline unit:
  // the checker reads the declared shapes instead of inferring through
  // the IIFE. The aliases the signatures reference are declared here,
  // ahead of the destructure, under the unit's own synthetic row
  // (declarations hoist, so the position serves the row, not the
  // checker). The types are stated as an ASSERTION on the injected
  // value, not as a destructure annotation — an annotation is checked
  // against the body, and the body is vendored JS whose inferred shapes
  // are not the contract, so one unprovable signature would reject the
  // whole declaration and hand every bound name an error type. The
  // assertion must also state EVERY name the pattern binds; a name the
  // table does not type rides as `any`, which is what inferring through
  // the IIFE gave it. Members key by the runtime's OWN name, never the
  // alias a colliding user binding mints — the assertion describes the
  // object the pattern reads from, not the names it binds.
  //
  // A fused unit states the union of its runtimes' face types — and only
  // when one of them HAS a table: the assertion types every bound name,
  // so an empty union would flatten names that infer honestly through
  // the IIFE to `any` (a component-carrying file's fused
  // `__state`/`__computed` stay generic, so every member initializer
  // checks against the member's declared type). Its alias declarations
  // join the same way.
  tsRuntimeUnitTypes(cx, unit, slots) {
    const typed = unit.runtimes.map((rt) => RUNTIME_TYPES[rt.key]).filter((t) => t !== undefined);
    if (!typed.some((t) => t.types)) return null;
    const unitTypes = Object.assign({}, ...typed.map((t) => t.types));
    const decls = [...typed.filter((t) => t.decls).map((t) => t.decls), faceClassDecls(unitTypes)].filter(Boolean).join('\n');
    if (decls !== '') cx.b.tsOnly(() => cx.b.emit(`${decls}\n`));
    if (decls.includes('__RipCSSProperties')) this.needs.add('cssProperties');
    const types = `{ ${slots.map(({ name }) => `${name}: ${faceRuntimeType(name, unitTypes[name] ?? 'any', unitTypes)}`).join('; ')} }`;
    // A signature in the assertion may reference a face-declared alias;
    // the tail emission arms it (declarations hoist, so the tail governs
    // this earlier position).
    if (types.includes('__RipClassValue')) this.needs.add('classValue');
    if (types.includes('__RipCSSProperties')) this.needs.add('cssProperties');
    return types;
  }

  tsTail(cx, program) {
    rejectUnplacedSchemas(cx);
    const stashLocal = stashLocalOf(program);
    if (stashLocal !== null) emitStashType(cx, program, stashLocal);
    emitHelperDecls(cx);
    const globals = globalInstalls(program);
    if (globals.length) emitGlobalDecls(cx.b, globals);
    // The module marker: the loader runs every .rip file as a Bun
    // ES module, so a face whose own syntax carries no import/export
    // must not present as a global SCRIPT — script-ness misrepresents
    // runtime semantics, and two such faces in one tsgo program
    // redeclare every shared top-level name (TS2451) and duplicate the
    // schema intrinsic aliases (TS2300): false diagnostics no runtime
    // collision backs. A TS-only `export {}` makes each face a module;
    // stripping it reproduces the JS emission exactly.
    if (!isModuleShaped(program, (s) => isModuleImportNode(s))) {
      cx.b.tsOnly(() => cx.b.emit('\nexport {};\n'));
    }
    return globals.map((g) => g.name);
  }

  // A type-only import statement, kept whole as `import type …` in one
  // region whose stripping reproduces the JS face's erasure.
  tsTypeOnlyImport(cx, node, specs, source, attrs) {
    cx.b.tsOnly(() => {
      mark(cx, node, '$self', () => {
        cx.b.emit('import ');
        mark(cx, node, 'typeOnly', () => cx.b.emit('type'));
        cx.b.emit(' ');
        // The shared clause arms serve here because typeOnlyImports
        // keeps a type-only statement's bindings out of the elision set —
        // emitSpecifiers prints every name plainly, no separator
        // bookkeeping fires.
        emitImportClause(cx, specs, node);
        emitModuleSource(cx, node, source);
        emitImportAttributes(cx, attrs);
      });
      cx.b.emit(';\n');
    });
  }

  // A type-only re-export, kept whole as `export type { … } from …`.
  tsTypeOnlyExport(cx, node) {
    cx.b.tsOnly(() => {
      mark(cx, node, '$self', () => {
        cx.b.emit('export ');
        mark(cx, node, 'typeOnly', () => cx.b.emit('type'));
        const source = wordOf(node[3]);
        cx.b.emit(' { ');
        emitSpecifiers(cx, node[2], bareSpecifier(source));
        cx.b.emit(' } from ');
        emitModuleSource(cx, node, source);
      });
      cx.b.emit(';');
    });
  }

  tsErasedImportClause(cx, specs, node) {
    cx.b.tsOnly(() => emitImportClause(cx, specs, node));
  }

  // A type-only name stays in the face, inside a region so stripping
  // reproduces the JS byte for byte.
  tsTypeOnlySpecifier(cx, one, lead, trail) {
    cx.b.tsOnly(() => {
      if (lead) cx.b.emit(', ');
      one();
      if (trail) cx.b.emit(', ');
    });
  }

  // The declaration joins the imported-reference channel, marked as one:
  // the editor colors an import line uniformly, and a read by kind.
  tsNoteImportDecl(cx, start, imported, specifier) {
    if (specifier !== null) this.importedRefs.push([start, cx.b.offset, imported, specifier, 'declaration']);
  }

  // A binding statement's companions, after the statement: a component
  // binding's companion interface, a schema binding's behavior object.
  tsStatementTail(cx, node) {
    if (!(isNode(node) && node[0] === '=' && node.length === 4 && node[1].void !== true)) return;
    const name = wordOf(node[2]);
    if (name !== undefined && this.componentInfo.has(node[3])) {
      this.componentCompanion(cx, node[3], name, false, cx.stores.roleValue(node, 'typeParams'));
    }
    this.schemaBehavior(cx, node[3]);
  }

  // A tail schema declaration (`return S = __schema(…)`) takes its
  // behavior object after the return, as the statement form takes it
  // after the statement: a type query (`typeof`) reads a declaration
  // below it whether or not control reaches it.
  tsReturnTail(cx, stmt) {
    if (isNode(stmt) && stmt[0] === '=' && stmt.length === 4 && stmt[1].void !== true) this.schemaBehavior(cx, stmt[3]);
  }

  // An exported binding's companions: the component companion
  // interface, and the schema behavior object, which rides the EXPORT
  // binding as it rides the plain one — the alias lines name it either
  // way.
  tsExportTail(cx, value, name, spec) {
    if (this.componentInfo.has(value)) this.componentCompanion(cx, value, name, true, cx.stores.roleValue(spec, 'typeParams'));
    this.schemaBehavior(cx, value);
  }

  // ── directives and type declarations ───────────────────────────────

  // Directive placement around one statement-position emission
  // (statements, implicit returns, class member rows): the directives
  // governing the statement always emit above its HEAD line, however
  // many lines the statement emits. An arrow or function assigned to a
  // typed binding reports its error on that head line, which the
  // directive governs precisely; declining a multi-line statement would
  // delete the author's escape hatch on that dominant case. A directive
  // whose error lands on an INNER line doesn't suppress it and
  // surfaces as TS2578 — visible and actionable, never a silent drop.
  tsWithDirectives(cx, node, pad, fn, padFirst = false) {
    const attached = takeTsDirectives(cx, node);
    if (attached !== undefined) for (const d of attached) directiveLine(cx, d, pad, padFirst);
    fn();
  }

  tsDirectiveLines(cx, directives, pad, padFirst = false) {
    for (const d of directives ?? []) directiveLine(cx, d, pad, padFirst);
  }

  // Directives inside RENDER bodies: a `# @ts-expect-error` above a
  // template line attaches to the render statement node like any
  // other; its generated manifestations are the node's replay lines,
  // so the directive emits above the FIRST line replayed for that
  // node (create or setup effect — whichever comes first consumes it). The always-place doctrine applies: an
  // error landing on a later line of the same lowering stays visible
  // as TS2578 rather than silently dropping the author's marker.
  tsRenderDirectives(cx, node, pad) {
    if (node == null) return;
    const attached = takeTsDirectives(cx, node);
    if (attached === undefined) return;
    for (const d of attached) directiveLine(cx, d, pad, true);
  }

  // TS-face emission of the type/interface declarations a statement
  // LIST carries (whole statements the JS emission erases). They print
  // clustered at the top of the list's emission at its padding: TS
  // type declarations are scope-hoisted, so placement inside the list
  // is free, and clustering keeps the JS emission's own layout
  // untouched. Bare typed forwards contribute to the hoist line
  // instead; def-sig overloads print adjacent to their implementation
  // (pendingSigs — TS2391 demands adjacency). Every lowered body WITH
  // statement slots (try/switch/if IIFEs, accumulator loop bodies,
  // catch-pattern handlers) makes this same call; the one SLOTLESS
  // position — a ternary-lowered value-if branch — queues its
  // declarations instead (pendingTypeDecls) for the enclosing
  // statement list's flush. Zero-width rows still record for every
  // erased statement (liveStmts), so reverse queries resolve.
  tsTypeDecls(cx, list, pad) {
    this.tsPlaceSchemaScope(cx, list, pad);
    for (const s of list) {
      if (isNode(s) && s[0] === 'type-decl') this.typeDeclLine(cx, s, pad);
    }
  }

  // A slotless branch's type declarations, queued for the enclosing
  // statement list's flush.
  tsQueueTypeDecls(cx, stmts) {
    for (const s of stmts) {
      if (isNode(s) && s[0] === 'type-decl') this.pendingTypeDecls.push(s);
    }
  }

  // Drain the slotless-position queue (pendingTypeDecls) as TS-only
  // cluster lines at the enclosing statement list's padding. TS hoists
  // type declarations, so a line displaced from its ternary-lowered
  // branch still governs every use. `atListEnd` marks the one call
  // site whose preceding statement carries no trailing newline (a
  // program's final statement) — the flush supplies it, TS-only.
  tsFlushTypeDecls(cx, pad, atListEnd = false) {
    if (this.pendingTypeDecls.length === 0) return;
    const pending = this.pendingTypeDecls;
    this.pendingTypeDecls = [];
    if (atListEnd) cx.b.tsOnly(() => cx.b.emit('\n'));
    for (const s of pending) this.typeDeclLine(cx, s, pad);
  }

  // The def's recorded overload signatures (TS face): each prints as a
  // bodiless TS overload row immediately above the implementation —
  // name/params/returnType marked from the def-sig's own roles. An
  // exported implementation prints them ahead of its own `export`,
  // each row exported too: TypeScript refuses overloads that are not
  // all exported or all local (TS2383).
  tsOverloadSigs(cx, node, ind, exported = false) {
    const sigs = this.pendingSigs.get(node);
    if (!sigs) return;
    this.pendingSigs.delete(node);
    for (const sig of sigs) {
      // The overload row reads the SAME optionalMarker role the face's
      // main param path and dts.js read, so the editor and the shipped
      // types agree on an optional parameter.
      const params = renderedType(cx, sig, () => renderParams(sig[3], signatureReader(cx.stores, cx.source)));
      // A directive above the signature follows it to its overload
      // row — the line its diagnostics land on.
      for (const d of takeTsDirectives(cx, sig) ?? []) directiveLine(cx, d, '  '.repeat(ind));
      cx.b.tsOnly(() => {
        mark(cx, sig, '$self', () => {
          if (exported) cx.b.emit('export ');
          cx.b.emit('function ');
          mark(cx, sig, 'name', () => cx.b.emit(wordOf(sig[2])));
          const tp = annotationText(cx, sig, 'typeParams');
          if (tp !== null) mark(cx, sig, 'typeParams', () => this.emitTypeText(cx, sig, 'typeParams', tp));
          mark(cx, sig, 'params', () => cx.b.emit(params));
          mark(cx, sig, 'returnType', () => this.emitTypeText(cx, sig, 'returnType', `: ${renderType(cx.stores, cx.source, sig[4])}`));
          cx.b.emit(';');
        });
        cx.b.emit('\n' + '  '.repeat(ind));
      });
    }
  }

  // A bodiless def-sig, queued for its implementation's emission.
  tsQueueOverloadSig(cx, impl, sig) {
    const sigs = this.pendingSigs.get(impl) ?? [];
    if (!sigs.includes(sig)) {
      sigs.push(sig);
      this.pendingSigs.set(impl, sigs);
    }
  }

  // ── hoisting and declarations ──────────────────────────────────────

  // A scope's hoist entries gain their annotations and the directives
  // of their bare typed forwards.
  tsHoistEntries(cx, entries, facts, node) {
    entries.annotations = new Map();
    for (const [name, owner] of facts.annotations) entries.annotations.set(name, node(owner));
    entries.directives = hoistDirectives(cx, facts.forwards);
  }

  // A hoisted target's annotated owner marks its name (hoistName), its
  // class binding records its generated span, and its type follows.
  tsHoistName(cx, entries, name, node, role) {
    if (role !== 'target') return hoistName(cx, name, node, role, null);
    const owner = entries.annotations?.get(name) ?? null;
    const nameStart = cx.b.offset;
    hoistName(cx, name, node, role, owner);
    if (entries.classBindings?.has(name)) this.classDecls.push([nameStart, cx.b.offset]);
    this.hoistType(cx, entries, name, node, role, owner);
  }

  // A component binding that STAYS on the hoist line is exactly a
  // forward-referenced one — a binding whose first write can declare
  // in place left above, taking the class expression with it and
  // typing from it. Split from its declaration the initializer is not
  // there to infer from, and the evolving `let` serves only
  // same-function references (TS7034 at the declaration, TS7005 at
  // every read inside a render body). The name's own published
  // constructor type answers instead — the same surface the shipped
  // `.d.ts` carries, so the two roads cannot disagree.
  tsHoistComponentTypes(cx, kept, scan, node) {
    kept.componentTypes = new Map();
    for (const [name, , role] of kept) {
      if (role !== 'target') continue;
      const first = scan.get(name)?.firstWrite ?? null;
      if (first === null) continue;
      const write = node(first);
      const v = write[3];
      if (!isStruct(v) || !isComponentDecl(cx, v)) continue;
      // A GENERIC component DECLINES and keeps the floor. Its class
      // expression instantiates its own parameter through the optional
      // props slot — the constructor yields `Box<T | undefined>` where
      // the published surface returns `Box<T>` — so the annotation
      // would be one the class cannot satisfy, trading the floor's
      // ordinary implicit-any for a TS2322 on the declaration that
      // names only generated types. The `.d.ts` road spells the same
      // surface safely because a declaration is never checked against
      // an implementation; only here must the class satisfy it.
      if (annotationText(cx, write, 'typeParams') !== null) continue;
      const info = componentTypeInfo(cx.stores, cx.source, v, cx.facts.components.get(v).members, `__${name}__computed`);
      info.appStashSpec = this.appStashSpec;
      info.routesUnion = this.routesUnion;
      info.routeParams = this.routeParams;
      kept.componentTypes.set(name, `{ ${componentCtorMembers(info, name, '', name, { road: 'face' }).join(' ')} }`);
      (kept.componentInfos ??= new Map()).set(name, info);
    }
  }

  // Attach a scope's schema stories' declared types to that scope's
  // hoist entries: the module's stories at the program hoist line
  // (only non-exported bindings hoist; exported ones emit `export
  // const` and infer from the cast), a function scope's at its own
  // (scopedHoist). A scope's entries see its own stories alone, so a
  // same-named binding elsewhere never annotates.
  tsAttachSchemaConsts(cx, entries, stmts = null) {
    const stories = stmts === null ? this.schemaModuleStories : this.tsSchemaScopeOf(cx, stmts)?.stories;
    if (!stories) return;
    const consts = new Map();
    for (const s of stories) {
      if (!s.decl.exported && s.constType !== null) consts.set(s.decl.name, s.constType);
    }
    if (consts.size) entries.schemaConsts = consts;
  }

  // A declare-in-place statement carries its type INLINE (`let x: T =
  // v`): the author's annotation when present, else the derived schema
  // story type. Both are TS-only regions, so the stripped face stays
  // byte-equal to the JS emission.
  tsInlineAnnotation(cx, node) {
    const owner = cx.inlineOwners.get(node);
    const text = annotationText(cx, node) ?? (owner !== undefined ? annotationText(cx, owner) : null);
    if (text !== null) {
      this.emitAnnotation(cx, owner ?? node, 'annotation', text);
      return;
    }
    const story = this.schemaStories?.get(node);
    if (story && !story.decl.exported && story.constType !== null) {
      const bind = bindingNameSpan(cx, node, 'target', story.decl.name);
      cx.b.tsOnly(() => { cx.b.emit(': '); this.emitNamedCopies(cx, story.constType, story.decl.name, bind?.id ?? null, bind?.span ?? null); });
    }
  }

  // A pinned first write under rip.strict checks without the pin as
  // its contextual type (pinnedWrites); the assignment still checks
  // against the pin. The grouping parens keep an arrow value from
  // swallowing the clause into its body.
  tsSeverPin(cx, node, fn) {
    const severed = this.strict && this.pinnedWrites.has(node);
    if (severed) this.tsEmit(cx, '(');
    fn();
    if (severed) this.tsEmit(cx, ') satisfies unknown');
  }

  // An annotated prototype member's interface augmentation. The member
  // name inside it marks the `::` declaration's own bytes, so a
  // definition from a use lands on `String::titleCase` rather than
  // dropping.
  tsAugment(cx, node, id, proto, head, tail) {
    const decl = id !== null ? this.tsLeafSpansIn(cx, node, proto.member)[0] : undefined;
    cx.b.tsOnly(() => mark(cx, node, 'annotation', () => {
      cx.b.emit(head);
      if (decl !== undefined) cx.b.markSpan(id, 'identifier', decl[0], decl[1], () => cx.b.emit(proto.member));
      else cx.b.emit(proto.member);
      this.emitTypeText(cx, node, 'annotation', tail);
    }));
  }

  // A member initializer's name span and its lowered left-hand side,
  // recorded (memberInits).
  tsMemberInitSite(cx, stmt, role, lhsStart) {
    const row = roleRow(cx, stmt, role);
    if (row && typeof row.sourceStart === 'number') this.memberInits.push({ key: [row.sourceStart, row.sourceEnd], site: [lhsStart, cx.b.offset] });
  }

  // A declaration's minted kind, at the SOURCE span of the role that names
  // it — the coordinates a hover arrives in.
  tsNoteKind(cx, node, role, label) {
    const row = roleRow(cx, node, role);
    if (row?.sourceStart != null && row.sourceEnd > row.sourceStart) {
      const name = cx.b.source?.slice(row.sourceStart, row.sourceEnd) ?? null;
      this.kinds.push({ start: row.sourceStart, end: row.sourceEnd, label, name });
    }
  }

  // A `:=` name is WRITABLE in rip (`clicks = 5` → `clicks.value = 5`)
  // though the cell it binds is `const`.
  tsNoteMutable(cx, start) {
    this.mutables.push([start, cx.b.offset]);
  }

  // ── type syntax ────────────────────────────────────────────────────

  tsEmit(cx, text) {
    cx.b.tsOnly(() => cx.b.emit(text));
  }

  tsAnnotation(cx, node) {
    const text = annotationText(cx, node);
    if (text !== null) this.emitAnnotation(cx, node, 'annotation', text);
  }

  // A bare optional (`title?`) carries an empty annotation: the `?`
  // alone emits, and TS infers the rest.
  tsTyped(cx, node) {
    this.tsOptionalMarker(cx, node);
    const text = typedText(cx, node);
    if (text !== '') this.emitAnnotation(cx, node, 'annotation', text);
  }

  // A field's or parameter's `?` is the side-band optionalMarker role
  // (the grammar drops OPT_MARKER): type-level only, the JS twin is the
  // bare name.
  tsOptionalMarker(cx, node) {
    if (roleRow(cx, node, 'optionalMarker') !== null) {
      cx.b.tsOnly(() => mark(cx, node, 'optionalMarker', () => cx.b.emit('?')));
    }
  }

  // A function's TS-face return annotation, emitted after its param
  // list. The recorded returnType role when present — an ASYNC
  // function wraps it as Promise<T> (the TS spelling of the same
  // annotation: a Rip return type names what the caller awaits, and
  // TS requires the async wrapper spelled out, TS1064) unless the
  // user already spelled the Promise. A void definition without one
  // annotates `: void` under the voidMarker role — the `!`'s second
  // generated manifestation (arrows registered void through their
  // owning definition carry no voidMarker role of their own; their
  // `: void` emits unmarked inside the enclosing $self cover).
  //
  // A GENERATOR takes NEITHER treatment, because neither names what
  // its caller receives: TS rejects `: void` on one outright (TS2505),
  // and the async wrap would promise a value that an async generator
  // hands back through its iterator instead. Both spellings are
  // GENERATED, so a wrong one is unanswerable — the author annotated
  // nothing in the void case, and gets their own annotation mangled in
  // the async one. Emitting no annotation leaves TS to infer the exact
  // iterator (`Generator<T, void, unknown>`); an author who wants it
  // spelled writes it (`: Generator<T>`, `: AsyncGenerator<T>`) and
  // that text passes through untouched, like any other annotation.
  tsReturnAnnotation(cx, node, isAsync, isVoid, isGen, voidOwner = node) {
    const text = annotationText(cx, node, 'returnType');
    if (text !== null) {
      const spelled = isAsync && !isGen && !isPromiseType(cx.stores.roleValue(node, 'returnType')) ? `Promise<${text}>` : text;
      cx.b.tsOnly(() => mark(cx, node, 'returnType', () => this.emitTypeText(cx, node, 'returnType', `: ${spelled}`)));
      return;
    }
    if (isVoid && !isGen) {
      const spelled = isAsync ? 'Promise<void>' : 'void';
      cx.b.tsOnly(() => mark(cx, voidOwner, 'voidMarker', () => cx.b.emit(`: ${spelled}`)));
    }
  }

  // A generic def's TYPE_PARAMS side-band role, re-emitted after its
  // name (`function wrap<T extends string>(…)`).
  tsTypeParams(cx, node) {
    const tp = annotationText(cx, node, 'typeParams');
    if (tp !== null) cx.b.tsOnly(() => mark(cx, node, 'typeParams', () => this.emitTypeText(cx, node, 'typeParams', tp)));
  }

  // JS ARITY. A bare parameter the author never annotated is optional,
  // because in rip — as in JavaScript — calling with fewer arguments is
  // legal and yields `undefined`, and `arguments.length` branching on it
  // is idiomatic. Declaring it REQUIRED made the face enforce an arity rip
  // never promised: `resolveUrl = (url, env) ->` drew TS2554 at every
  // one-argument call it was written to accept.
  //
  // Nothing is lost under `rip.strict`, which is why this needs no mode:
  // an unannotated parameter is already TS7006 there, so the omission is
  // reported once, at the parameter, rather than again at every call.
  // The moment the author annotates, the parameter is required and the
  // arity check is back. An injected annotation types its param by
  // position, so JS arity leaves that param alone — it is annotated.
  tsParamSuffixes(cx, list, injectedTypes, jsArity) {
    const optional = jsArity ? jsArityOptional(list) : new Set();
    const injected = injectedTypes === null ? [] : [].concat(injectedTypes);
    return list.map((p, i) => {
      if (injected[i] != null) return wordOf(p) !== undefined ? `: ${injected[i]}` : null;
      return optional.has(i) ? '?' : null;
    });
  }

  // TS requires parens around an ANNOTATED single param and before a
  // return annotation (`x: T => …` does not parse); the face adds them as
  // TS-only bytes, so stripping restores the bare-name JS spelling. A lone
  // BARE param takes the JS-arity `?` like any other (tsParamSuffixes),
  // which needs the parens too — `x? => …` does not parse.
  tsLoneArrowParam(cx, node, param, inArgs, isVoid) {
    const jsArity = !inArgs && wordOf(param) !== undefined;
    const parens = isTypedWrapper(param) || annotationText(cx, node, 'returnType') !== null || isVoid || jsArity;
    if (parens) this.tsEmit(cx, '(');
    emitParam(cx, param);
    if (jsArity) this.tsEmit(cx, '?');
    if (parens) this.tsEmit(cx, ')');
  }

  // True when something OTHER than the parameter list already types a
  // function's parameters, so JS arity must not touch them: marking a
  // contextually-typed `number` optional widens it to `number | undefined`
  // and publishes TS18048 on correct code. Three sources:
  //
  //   ARGUMENT POSITION — `nums.reduce((acc, n) => acc + n, 0)` writes no
  //     annotation, but `reduce` types `acc` and `n`. Tested by containment
  //     in an `args` role span, so a callback nested in another callback is
  //     one too. A `def` inside a callback body is swept along; that only
  //     WITHHOLDS the marker, which is the safe direction.
  //
  //   AN ANNOTATED BINDING — `doubler: (n: number) => string = (n) => …`
  //     types `n` from the target's annotation, not from the parameter.
  //
  //   HANDLER-PARAM INJECTION — the compiler's own, handled where it is
  //   applied (`injectedTypes` in emitParams).
  tsContextuallyTyped(cx, node) {
    const id = cx.stores.idOf(node);
    const self = id === null ? null : cx.stores.node(id);
    if (!self || typeof self.sourceStart !== 'number') return false;
    this._argSpans ??= cx.stores.roles
      .filter((r) => r.role === 'args' && typeof r.sourceStart === 'number')
      .map((r) => [r.sourceStart, r.sourceEnd]);
    if (this._argSpans.some(([s, e]) => self.sourceStart >= s && self.sourceEnd <= e)) return true;
    this._annotatedValueSpans ??= (() => {
      const spans = new Set();
      const annotated = [];
      for (const n of cx.stores.nodes) {
        if (n.semanticKind !== 'assign' && n.semanticKind !== 'pair') continue;
        if (!cx.stores.role(n.nodeId, 'annotation')) continue;
        const v = cx.stores.role(n.nodeId, 'value');
        if (typeof v?.sourceStart === 'number') {
          spans.add(`${v.sourceStart}:${v.sourceEnd}`);
          annotated.push([v.sourceStart, v.sourceEnd]);
        }
      }
      // A pair's value INSIDE an annotated value types through it too:
      // `cart: Cart = { addItem: (product) -> … }` — the annotation on
      // the binding reaches the member the way TS contextual typing
      // does, through the literal. Containment must STOP at function
      // boundaries, exactly where TS's contextual typing stops: a
      // literal built inside a nested function body has no contextual
      // type, and sweeping its pairs would withhold the JS-arity `?`
      // from parameters TS then requires at every call (TS2554 on
      // legal fewer-arg calls). A function-valued pair itself is fine —
      // the pair node starts at its key, before its value's boundary.
      const funcSpans = [];
      for (const n of cx.stores.nodes) {
        if ((n.semanticKind === 'func' || n.semanticKind === 'def' || n.semanticKind === 'class') &&
            typeof n.sourceStart === 'number' &&
            annotated.some(([s, e]) => n.sourceStart >= s && n.sourceEnd <= e)) {
          funcSpans.push([n.sourceStart, n.sourceEnd]);
        }
      }
      for (const n of cx.stores.nodes) {
        if (n.semanticKind !== 'pair' || typeof n.sourceStart !== 'number') continue;
        if (!annotated.some(([s, e]) => n.sourceStart >= s && n.sourceEnd <= e)) continue;
        if (funcSpans.some(([s, e]) => n.sourceStart >= s && n.sourceEnd <= e)) continue;
        const v = cx.stores.role(n.nodeId, 'value');
        if (typeof v?.sourceStart === 'number') spans.add(`${v.sourceStart}:${v.sourceEnd}`);
      }
      return spans;
    })();
    return this._annotatedValueSpans.has(`${self.sourceStart}:${self.sourceEnd}`);
  }

  // ["cast", {}, value, type] / ["satisfies", {}, value, type] — the postfix
  // `expr as Type` cast and the `expr satisfies Type` check. JS mode
  // ERASES either: the value alone emits, transparently (grouping reads
  // through to the value's tier), and the annotation role's cover row
  // spans the emitted value — the type's only generated manifestation;
  // $self is a cover over the same extent (the emitted slice never
  // equals the source, which still spells `as T`).
  //
  // The TS face spells the operator: `(value as T)` /
  // `(value satisfies T)`, every added byte TS-only, so the editor sees
  // the assertion or the check, and stripping restores the bare value.
  // The parens are structural, not cosmetic — TS puts both operators at relational
  // precedence, so a bare spelling rebinds in exactly the positions
  // where JS-mode grouping (which reads THROUGH the node) adds nothing:
  // member/call heads (`x.foo` must face as `(x as T).foo`) and type
  // texts ending in a bare name before `<` (`a as T < b` would parse
  // `T<b>` as type arguments). A non-primary value takes its own
  // TS-only parens — both operators bind tighter than logical/ternary/
  // assignment forms whose JS-mode bytes emit bare here (`(a && b) as
  // T`, never `a && b as T`, which TS reads as `a && (b as T)`).
  tsPostfixType(cx, node) {
    const spelled = postfixTypeSpelling(cx, node);
    mark(cx, node, '$self', () => {
      cx.b.tsOnly(() => cx.b.emit('('));
      const wrapValue = jsTier(node[2]) !== 'primary';
      if (wrapValue) cx.b.tsOnly(() => cx.b.emit('('));
      mark(cx, node, 'value', () => expr(cx, node[2]));
      if (wrapValue) cx.b.tsOnly(() => cx.b.emit(')'));
      cx.b.tsOnly(() => {
        cx.b.emit(' ');
        mark(cx, node, 'annotation', () => this.emitTypeText(cx, node, 'annotation', spelled));
      });
      cx.b.tsOnly(() => cx.b.emit(')'));
    });
  }

  // A cast or `satisfies` prints its own group on the TS face, which is
  // the seal a constructed spine needs.
  tsSealsItself(cx, ctor) {
    return isPostfixTypeIn(cx.stores, ctor);
  }

  // `fn`'s emission as `(<fn> as <type>)`, TS-only; a null `type` emits `fn`
  // bare.
  tsCast(cx, fn, type = 'any') {
    if (type === null) return fn();
    this.tsEmit(cx, '(');
    fn();
    this.tsEmit(cx, ` as ${type})`);
  }

  // A TS-only `!` after the preceding emission.
  tsNonNull(cx) {
    this.tsEmit(cx, '!');
  }

  // Minted render-scaffold declarations type `any` in the face
  // (TS-only): the scaffold is the lowering's own state, and its
  // inference is FLAG-dependent (a `let x = null` evolves only under
  // noImplicitAny; strictNullChecks varies with the user's tsconfig).
  // An explicit `any` keeps swap/reconcile internals quiet under every
  // posture, so effect lines that carry mapped rows to user constructs
  // never inherit scaffold noise. A minted parameter whose runtime value
  // is fixed takes that type instead: a reconciler's index, a gate key
  // fn's route state.
  tsScaffoldType(cx, kind = 'any') {
    cx.b.tsOnly(() => cx.b.emit(`: ${SCAFFOLD_TYPES[kind]}`));
  }

  // A type a diagnostic there restates from elsewhere: echoed.
  tsEchoType(cx, text) {
    if (text != null) cx.b.tsOnly(() => cx.b.echo(() => cx.b.emit(`: ${text}`)));
  }

  // ── classes ────────────────────────────────────────────────────────

  // The modifier's one generated manifestation: `private` on the TS
  // face, exact on its own bytes. The JS twin carries nothing — the
  // modifier erases exactly as an annotation does.
  // A lowering-owned method (no node) is private outright.
  tsPrivate(cx, node = null) {
    if (node === null) return this.tsEmit(cx, 'private ');
    if (!isPrivateMember(cx, node)) return;
    cx.b.tsOnly(() => {
      mark(cx, node, 'visibility', () => cx.b.emit('private'));
      cx.b.emit(' ');
    });
  }

  // A promoted parameter (`constructor: (@owner: string) ->`) assigns
  // the instance property but declares nothing, and TypeScript reads a
  // class's properties from its DECLARATIONS alone — never from what
  // the constructor assigns — so the TS face declares what the
  // promotion implies. TS-only: the JS twin's property comes from the
  // constructor's assignment, where a declaration would not describe
  // the field but REDEFINE it, on class-field semantics. The body's
  // own declaration wins when both spellings are present — one
  // declaration, or TypeScript reads the pair as duplicate identifiers.
  tsDeclarePromotedFields(cx, body, ctorParams, declared, pad) {
    for (const p of ctorParams) {
      const field = atParamField(p);
      if (field === null || declared.has(field.name)) continue;
      declared.add(field.name);
      const typed = field.typed;
      const text = typed === null ? null
        : typedText(cx, typed, null);
      // The field's name marks the promoted parameter's own bytes (its
      // first occurrence in the class body is the `@name` parameter), so
      // a definition from a read lands on the constructor's parameter.
      const bodyId = cx.stores.idOf(body);
      const at = bodyId !== null ? this.tsLeafSpansIn(cx, body, field.name)[0] ?? null : null;
      cx.b.tsOnly(() => {
        cx.b.emit(pad);
        if (at) cx.b.markSpan(bodyId, 'identifier', at[0], at[1], () => cx.b.emit(field.name));
        else cx.b.emit(field.name);
        cx.b.emit(`${text ? `: ${text}` : ''};\n`);
      });
    }
  }

  // An instance method's `@field = value` is the same story as a
  // promoted parameter, by a different route: it assigns the instance
  // property and declares nothing, and TypeScript reads a class's
  // properties from its declarations alone — so every assignment AND
  // every read publishes TS2339 on code that runs correctly. The face
  // declares what the assignment implies, with the author's own
  // annotation when there is one. TS-only, for the promoted
  // parameter's reason: in JS the property comes from the assignment,
  // where a declaration would REDEFINE it rather than describe it.
  //
  // Control flow is walked THROUGH (a field assigned inside an `if`
  // still declares) but a nested plain function is not: its `this` is
  // not this instance's, so an assignment there says nothing about this
  // class. The `declared` set keeps a body-level declaration winning,
  // here as for promotions — one declaration, or TypeScript reads the
  // pair as duplicate identifiers.
  //
  // A field only a BOUND ARROW assigns spells `: any` when the author
  // did not annotate it: TypeScript's constructor inference does not
  // descend into arrows, so its bare declaration would be an implicit
  // any — TS7008 under noImplicitAny, minted on generated-only bytes
  // no source position answers for (the tsScaffoldType doctrine).
  //
  // EVERY instance method feeds this, not the constructor alone — see
  // ctorAtFields. The constructor leads so source order holds.
  tsDeclareAssignedFields(cx, bodies, declared, pad) {
    for (const at of ctorAtFields(bodies)) {
      if (declared.has(at.name)) continue;
      declared.add(at.name);
      // The annotation can ride ANY of the field's assignments — the
      // first one that resolves wins, so ordering against an arrow's
      // earlier unannotated write cannot drop it.
      const annotated = at.nodes.map((n) => annotationText(cx, n)).find((t) => t != null) ?? null;
      const text = annotated ?? (at.viaArrow ? 'any' : null);
      cx.b.tsOnly(() => cx.b.emit(`${pad}${at.name}${text ? `: ${text}` : ''};\n`));
    }
  }

  // ── names, kinds and spans ─────────────────────────────────────────

  // A leaf's span where its word maps: the TS face, outside an echo.
  tsMappedLeafSpan(cx, x, text, within = null) {
    return cx.b.suppressClaims ? null : this.leafSpan(cx, x, text, within);
  }

  // The source spans of the leaves under `x` that spell `word`, in source
  // order, each narrowed as emitLeaf narrows it. A schema's code is its
  // own program and is not entered. Word spans serve the editor, so only
  // the TS face reads them.
  tsLeafSpansIn(cx, x, word, lo = 0, hi = Infinity) {
    const out = [];
    const walk = (n) => {
      if (wordOf(n) === word && isNode(n)) {
        const span = this.leafSpan(cx, n, word, null);
        if (span !== null && span[0] >= lo && span[1] <= hi) out.push(span);
        return;
      }
      const start = childStart(n);
      if (start < 0) return;
      for (let i = start; i < n.length; i++) walk(n[i]);
    };
    walk(x);
    return out.sort((a, b) => a[0] - b[0]);
  }

  // The one leaf under `container` that spells `word`; null when there is
  // none or more than one.
  tsWordSpanIn(cx, word, container) {
    if (!isStruct(container)) return null;
    const hits = this.tsLeafSpansIn(cx, container, word);
    return hits.length === 1 ? hits[0] : null;
  }

  // Emit a name, recording the token-correction channels it belongs to.
  // Both are the same question asked of one emission — which SPANS does
  // the editor have to repaint, because the face's own classification
  // describes the lowering rather than the binding — so they share the
  // funnel every identifier already passes through, and the scope walks
  // decide, never the spelling.
  tsNoteNameSpan(cx, value) {
    if (cx.declaringName || typeof value !== 'string' || !isIdentifierName(value)) {
      cx.b.emit(value);
      return;
    }
    const start = cx.b.offset;
    cx.b.emit(value);
    if (isReactiveName(cx, value) && !isComputedName(cx, value)) { this.mutables.push([start, cx.b.offset]); return; }
    if (isClassName(cx, value)) { this.classDecls.push([start, cx.b.offset]); return; }
    if (isRenderLoopName(cx, value)) {
      cx.loopVars.push([start, cx.b.offset]);
      noteLoopVarRead(cx, value);
      return;
    }
    const imported = importSpecOf(cx, value);
    if (imported !== null) {
      this.importedRefs.push([start, cx.b.offset, imported.importedName, imported.specifier]);
      return;
    }
    const injected = cx.injected.get(value);
    if (injected !== undefined && !inScope(cx, value) && !cx.schemaBodyBound?.has(value)) {
      this.runtimeRefs.push([start, cx.b.offset, value, injected, runtimeNameTyped(injected, value)]);
    }
  }

  // Records the kind label (and optionality) of a declared name read at
  // `span`, when kindOfName knows one.
  tsNoteNameKind(cx, value, span) {
    if (!isIdentifierName(value)) return;
    const k = kindOfName(cx, value);
    const kind = typeof k === 'string' ? { label: k, optional: false } : k;
    if (kind !== null) this.kinds.push({ start: span[0], end: span[1], label: kind.label, name: value, optional: kind.optional });
  }

  // Record a node's own HEAD keyword as consumed vocabulary. A keyword the
  // grammar folds into the rule head (`offer`, `accept`) is never a leaf, so
  // the leaf search above cannot see it — but the node's span opens on it, so its bytes are
  // arithmetic on a recorded span rather than a search. Verified before
  // recording: if the span ever stops opening on the word, this records
  // nothing rather than the wrong thing, the same place-or-decline rule
  // `tsWordSpanIn` follows.
  tsNoteHeadKeyword(cx, kind, word, node) {
    const id = rowIdOf(cx, node);
    const span = id !== null ? cx.stores.selfSpan(id) : null;
    if (span === null || cx.b.source === null) return;
    const end = span[0] + word.length;
    if (end > span[1] || cx.b.source.slice(span[0], end) !== word) return;
    cx.vocabulary.push({ kind, start: span[0], end });
  }

  // Emits a name read and returns its source span (null when it has none);
  // a name the enclosing branch narrowed also lands in narrowedDecls.
  tsReadName(cx, name, leaf) {
    const span = leaf !== null ? emitLeaf(cx, leaf, name) : emitWordAt(cx, name, null);
    if (span !== null && cx.narrowedReads?.has(name)) this.narrowedDecls.push({ start: span[0], end: span[1] });
    return span;
  }

  // Records a read's span in memberDecls.
  tsNoteValueRead(cx, span) {
    if (span !== null) this.memberDecls.push({ start: span[0], end: span[1] });
  }

  // Records a property's source row in memberDecls.
  tsNotePropertyValueRead(cx, n) {
    const row = propertyRow(cx, n);
    if (row !== null) this.memberDecls.push({ start: row.sourceStart, end: row.sourceEnd });
  }

  // A member name's channel records: a `@stash` member under the app's
  // stash spec, and the kind a `@member` read's declaration minted. The
  // name is emitted raw, so it passes no word channel and the kinds
  // channel would never otherwise see it; this site covers every member
  // kind, where the `.value` unwrap sees only the reactive ones.
  tsNoteMemberName(cx, n, name, nameStart, ofThis) {
    if (this.appStashSpec !== null && thisField(n[2]) === 'stash' && !shadowsProvision(cx, 'stash')) {
      this.stashMembers.push([nameStart, cx.b.offset]);
    }
    if (!ofThis) return;
    const k = cx.cframes[cx.cframes.length - 1]?.memberKinds?.get(name) ?? null;
    const row = propertyRow(cx, n);
    if (k !== null && row !== null) {
      this.kinds.push({ start: row.sourceStart, end: row.sourceEnd, label: k.label, name, optional: k.optional });
    }
  }

  // The names the runtime PROVIDES to a component — `@stash`, `@router` —
  // are read like members but declared by no one in the file; the read's
  // own bytes take a head naming the provision (RULINGS.md, Components),
  // the way `(prop)` and `(rest)` name theirs. A provided name is always
  // the root of a chain (`@stash.cart`, `@router.onNavigate(fn)`), so
  // the chain that reads it notes the kind once, at the name's own span.
  // The descent follows the chain driver's head slots, so a call whose
  // callee reads the name reaches the root the way the driver does.
  tsNoteProvidedRead(cx, node) {
    if (!(cx.cframes.length > 0)) return;
    let root = node;
    while (isNode(root)) {
      const slot = chainHeadSlot(root);
      if (slot === null || !isStruct(root[slot])) break;
      root = root[slot];
    }
    if (!isNode(root) || root[0] !== '.' || wordOf(root[2]) !== 'this') return;
    const name = wordOf(root[3]);
    if ((name !== 'stash' && name !== 'router') || shadowsProvision(cx, name)) return;
    const hit = this.tsLeafSpansIn(cx, root, name)[0];
    if (hit !== undefined && !this.kinds.some((k) => k.start === hit[0] && k.label === name)) {
      this.kinds.push({ start: hit[0], end: hit[1], label: name, name, optional: false });
    }
  }

  // ── calls and operators ────────────────────────────────────────────

  // Registers a call's checked-ask argument for callArg's wrap.
  tsRegisterCheckedArgs(cx, n) {
    const sourceKey = this.sourceKeyArgOf(cx, n);
    if (sourceKey !== null) {
      (this._sourceKeyArgs ??= new Set()).add(sourceKey);
      this.needs.add('sourceKey');
    }
    const routerArg = this.routerArgOf(cx, n);
    if (routerArg !== null) {
      (this._routerArgs ??= new Map()).set(routerArg.arg, routerArg.wrap);
      if (routerArg.wrap) this.needs.add('route');
    }
  }

  // A literal key argument of `@stash.source(...)` wraps in the TS-only
  // `__ripSourceKey`, which checks it against the stash's key union —
  // the strict overload pair the ambience must not inline (an anonymous
  // type literal echoes its import() splices in every `@stash` hover)
  // and the package cannot spell (Rip's structured types carry no
  // template-literal types). A module-scope declare renders in no hover,
  // so this is where the template lives. Dynamic keys are never
  // registered and pass by construction.
  //
  // A router argument's generated span records with NO key: the
  // mismatch stays on the literal. On the ambient `@router` the argument
  // emits UNCHANGED — the ambience's const conditional does the
  // checking; on an accessor call the package's `Router` types
  // `push`/`replace` on plain `string`, so the literal wraps in the
  // TS-only `__ripRoute` like an href.
  tsCheckedArg(cx, arg) {
    if (this._sourceKeyArgs?.has(arg)) {
      this._sourceKeyArgs.delete(arg);
      this.tsEmit(cx, '__ripSourceKey(');
      const valStart = cx.b.offset;
      expr(cx, arg);
      this.sourceKeys.push([valStart, cx.b.offset]);
      this.tsEmit(cx, ')');
      return true;
    }
    const wrap = this._routerArgs?.get(arg);
    if (wrap === undefined) return false;
    this._routerArgs.delete(arg);
    if (wrap) this.tsEmit(cx, '__ripRoute(');
    const valStart = cx.b.offset;
    expr(cx, arg);
    this.routeWraps.push({ key: null, value: [valStart, cx.b.offset] });
    if (wrap) this.tsEmit(cx, ')');
    return true;
  }

  // A `:name` passed straight to a call carries its name on the face, as
  // a quoted literal keeps its literal type there: a parameter that reads
  // names (`ValidatorName` in rip/validate) infers from it. A symbol bound
  // first is plain `symbol`, so a later `x = :other` still assigns.
  tsArgument(cx, arg) {
    if (!(isNode(arg) && arg[0] === 'symbol' && arg.length === 3)) return expr(cx, arg);
    this.tsEmit(cx, '(');
    expr(cx, arg);
    this.tsEmit(cx, ` as symbol & { readonly ripSymbol?: ${JSON.stringify(arg[2])} })`);
  }

  // `(<fn> as <self>["<name>"])`, TS-only; `self` is `this` or a receiver name
  // (typed `typeof <self>`).
  tsCastBoundMethod(cx, self, name, fn) {
    this.tsEmit(cx, '(');
    fn();
    this.tsEmit(cx, ` as ${self === 'this' ? 'this' : `(typeof ${self})`}[${JSON.stringify(name)}])`);
  }

  // `for k, v in xs` and `for x in xs by n` INDEX their iterable: the
  // header reads its `.length` and the body reads its `[i]`, and
  // JavaScript admits both on anything. A record admits them too — its
  // index signature types `.length` as a number — so `for k, v in record`
  // checks clean and runs zero times. The TS face wraps every read of the
  // iterable these headers make in `__ripIndexed(…)`, whose parameter
  // refuses a type that is neither iterable nor array-like (the declare
  // at the emit tail) and whose result is the argument's own type, so a
  // loop that passes types exactly as before. The refusal is one TS2345
  // per read; the first read's record carries the report and the others
  // drop (mapTsDiagnostic), so a loop reports once, on its head, in the
  // loop's own words. TS-only: the JS bytes are untouched. A scratch
  // capture (capturedExprText) re-emits bytes the real pass already
  // wrapped and reported, with no source to word a record from, so it
  // reads plain. Returns the emitter for one read of the iterable, or null where no
  // source span words a record.
  tsIndexedReader(cx, node, vars, iter) {
    const id = cx.b.source !== null ? cx.stores.idOf(node) : null;
    const self = id !== null ? cx.stores.selfSpan(id) : null;
    if (self === null) return null;
    const roleSpan = (role) => {
      const r = cx.stores.role(id, role);
      return r?.sourceStart != null ? [r.sourceStart, r.sourceEnd] : null;
    };
    const squash = (s) => s.replace(/\s+/g, ' ').trim();
    const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
    const plainVars = vars.length === 2 && vars.every((v) => wordOf(v) !== undefined);
    let head, iterText, names;
    if (roleSpan('iterable') !== null) {
      const tail = roleSpan('step') ?? roleSpan('iterable');
      head = [self[0], tail[1]];
      const iterSpan = roleSpan('iterable');
      iterText = clip(squash(cx.b.source.slice(iterSpan[0], iterSpan[1])), 40);
      const varsSpan = roleSpan('vars');
      names = plainVars && varsSpan !== null ? squash(cx.b.source.slice(varsSpan[0], varsSpan[1])) : 'key, value';
    } else {
      // A comprehension's clause carries no roles of its own: its node is
      // the comprehension, whose span opens on the value. The clause is
      // the text from its `for`, the last one in the span, and its parts
      // are read off that text.
      const text = cx.b.source.slice(self[0], self[1]);
      const at = Math.max(0, text.search(/\bfor\b(?![\s\S]*\bfor\b)/));
      head = [self[0] + at, self[1]];
      const m = /^for\s+([\s\S]+?)\s+in\s+([\s\S]+?)(?:\s+(?:when|by)\b[\s\S]*)?$/.exec(text.slice(at));
      iterText = m !== null ? clip(squash(m[2]), 40) : '…';
      names = plainVars && m !== null ? squash(m[1]) : 'key, value';
    }
    const construct = clip(squash(cx.b.source.slice(head[0], head[1])), 60);
    const of = `for ${names} of ${iterText}`;
    let report = true;
    return () => {
      this.needs.add('indexed');
      const wrapStart = cx.b.offset;
      this.tsEmit(cx, '__ripIndexed(');
      const start = cx.b.offset;
      expr(cx, iter);
      const value = [start, cx.b.offset];
      this.tsEmit(cx, ')');
      // `wrap` is the whole call: a complaint the checker makes about the
      // call's VALUE (a nullish iterable, an unknown one) stands there, and
      // re-anchors on the iterable the author wrote (mapTsDiagnostic).
      this.indexedLoops.push({ value, wrap: [wrapStart, cx.b.offset], head, construct, of, report });
      report = false;
    };
  }

  // ── reactive declarations ──────────────────────────────────────────

  // A typed reactive declaration types its CONTAINER — the annotation
  // names the `.value` slot (the dts convention; a computed's container
  // is read-only from the outside), and the container carries the
  // `read(): T` structural brand (the runtime's detection predicate —
  // src/ts/components.js has the doctrine): a plain `{ value: … }`
  // literal must never satisfy a container position the runtime would
  // double-wrap. An unannotated reactive with a syntactically-evident
  // value type annotates its container from the initializer alone —
  // `clicks := 0` is a number cell, `~= clicks * 2` a readonly number
  // cell — so the cell CHECKS and the hover has a value type to present.
  // Other initializers infer through the runtime's generic signature.
  // No `satisfies` here: the type came FROM the value.
  tsReactiveAnnotation(cx, node, head, value) {
    const ro = head === 'computed' ? 'readonly ' : '';
    const text = annotationText(cx, node);
    if (text !== null) {
      this.emitAnnotation(cx, node, 'annotation', containerType(text, ro, MINTED));
      return;
    }
    const t = syntacticLiteralType(value);
    if (t !== null) cx.b.tsOnly(() => cx.b.emit(`: ${containerType(t, ro, MINTED)}`));
  }

  // Annotation ENFORCEMENT: the container annotation (tsReactiveAnnotation) types
  // the CELL, not the value, so the initializer would flow into
  // __state()/__computed() unchecked unless something constrains
  // it. A TS-only EXPLICIT TYPE ARGUMENT does: `__state<T>(v)`
  // pins the primitive's own generic, which checks the value at
  // the argument AND makes the call's return type exactly the
  // annotated container — so the declaration itself has nothing
  // left to complain about, and one wrong line publishes ONE
  // diagnostic instead of two. `<T>` strips to the identical JS.
  // Marked under the annotation role, so the fired error maps to
  // the author's `: T`.
  //
  // Each alternative publishes worse. `satisfies T` on the value
  // leaves T inferred FROM the value, so the container annotation
  // fails too and a second diagnostic lands on the name in
  // cell-wrapper prose; both mechanisms together fail the value
  // twice; an overload spelling the parameter without its cell
  // branch draws TS2769 against the last overload, losing the
  // tuple spelling's element anchor.
  //
  // ACCEPTED LIMIT: because __state admits an existing cell in
  // its argument (the prop delivery seam — see RUNTIME_TABLE),
  // a SCALAR state rejection names that union. It still leads
  // with the value types and lands on the value; the array/tuple
  // spellings and every `~=` collapse to the bare type.
  //
  // The SPAN is TypeScript's own, not a rip invention: 12-reactive's
  // twin spells these as a call with a pinned parameter and an arrow
  // with a pinned return, and tsgo puts its diagnostic exactly where
  // the lowering puts ours — so the audit derives both lines rather
  // than pinning them.
  tsEnforceType(cx, node) {
    const text = annotationText(cx, node);
    if (text === null) return;
    cx.b.tsOnly(() => mark(cx, node, 'annotation', () => this.emitTypeText(cx, node, 'annotation', `<${text}>`)));
  }

  // ── schema ─────────────────────────────────────────────────────────

  tsSchemaStory(cx, program, programId) {
    schemaStory(cx, program, programId);
  }

  // The schema scope record a statement list belongs to: the function
  // scope whose body holds one of the list's statements, or null for
  // the module and for a scope that declares no schema.
  tsSchemaScopeOf(cx, list) {
    if (!this.schemaScopes) return null;
    for (const s of list) {
      const record = this.schemaScopes.get(s);
      if (record !== undefined) return record;
    }
    return null;
  }

  // A function scope's schema alias lines, placed at its top beside
  // the user type declarations the same list carries (the
  // tsTypeDecls cluster): once per scope, at the first statement
  // list of its body the emission reaches — the body's own top, ahead
  // of every nested list. Each block is a TS-only cover manifestation
  // of its schema node, like the module's at the program's top.
  tsPlaceSchemaScope(cx, list, pad) {
    const record = this.tsSchemaScopeOf(cx, list);
    if (record === null || record.placed) return;
    record.placed = true;
    for (const s of record.stories) {
      emitSchemaAliasBlock(cx, { node: s.decl.node, exported: false, story: s, lines: s.faceAliasLines ?? s.aliasLines }, '', pad, '\n');
    }
  }

  tsSchemaStoryOf(cx, node) {
    return this.schemaStories?.get(node) ?? null;
  }

  tsSchemaDeclaration(cx, node, descriptor, fns, schemaName, story) {
    // A NAMED declaration always has a story: the story walk reaches
    // every function scope, and a name arrives only through the
    // assignment forms it records. The one position it leaves out is a
    // parameter default, where no scope's aliases are visible; any other
    // story-less name is a walk the emitter's scope rules outgrew.
    // Either rejects here, never a bare untyped call by position.
    if (schemaName !== null && story === null) {
      throw positionedError(cx, node,
        `emitter: the schema declaration '${schemaName}' sits in a parameter default, where no scope's type aliases are visible — move it into the body, or to module scope`);
    }
    // Rip assigns outward: a name bound by an enclosing scope is that
    // scope's binding, and a declaration of it inside this function
    // REBINDS it rather than declaring a local. The enclosing scope's
    // story cannot describe two shapes under one name (the same reason
    // a scope rejects a second declaration), and this scope's aliases
    // would describe a binding that is not its own.
    if (story?.scope && !cx.scopes[cx.scopes.length - 1]?.has(schemaName)) {
      throw positionedError(cx, node,
        `emitter: the schema declaration '${schemaName}' inside this function rebinds the enclosing '${schemaName}' ` +
        `(a name assigned in an enclosing scope is that scope's binding) — a schema binds once; ` +
        `declare it under a name of its own, or at the scope that binds '${schemaName}'`);
    }
    // The compiled bodies, kept for the behavior object the binding
    // statement emits after this expression (same bodies, one place
    // they are compiled). The object is owed from here until that
    // statement places it (schemaBehaviorPending).
    if (story === null) return;
    this.schemaFns.set(node, fns);
    if (behaviorObjectText(descriptor, story.decl.name, fns, story.thisTypes) !== null) this.schemaBehaviorPending.set(node, story);
  }

  // The descriptor's word-valued strings that repeat a DECLARED name —
  // a field's `name:`, an ensure's `field:`, a `typeName:` naming
  // another schema, a union's constituent, a mixin target — are copies
  // of the author's declaration bytes and pin there. Claimed instead,
  // they would take the declaration's occurrence only while nothing
  // else owned it; once the companion alias places the declaration, a
  // claim slides to the next occurrence of the name, which is a body
  // read (`@items` in a callable), and every later read shifts by one.
  // Pins are keyed by the descriptor key the string sits under and
  // queued in entry order — the order the literal serializes — so two
  // copies of one name pin apart: the field's `name:` to its
  // declaration, the ensure's `field:` to the symbol.
  // Pins are TS-face rows (a caller-spanned `literal` row, like every
  // markSpan row); the runtime face keeps the claim, where nothing
  // else owns the declaration.
  tsSchemaDeclarationPins(cx, node, descriptor, schemaName, story) {
    const pins = new Map();
    const pinSpan = (key, span, name) => {
      if (span === null || span === undefined) return;
      const k = `${key}:${name}`;
      if (!pins.has(k)) pins.set(k, []);
      pins.get(k).push([span[0], span[1]]);
    };
    const pin = (key, name, start) => {
      if (typeof start !== 'number' || typeof name !== 'string') return;
      pinSpan(key, [start, start + name.length], name);
    };
    // The descriptor's OWN `name:` — the schema's registered name — is a
    // copy of the declaration, and queued first so the head's `name:`
    // takes it ahead of any entry that shares the spelling.
    if (schemaName !== null) {
      // A function-local declaration is no line-start match; its name's
      // bytes are the binding ahead of the schema expression.
      const declared = story?.scope
        ? bindingNameSpan(cx, node, 'target', schemaName)?.span ?? null
        : this.moduleTypeDeclarationSpans(cx).get(schemaName) ?? null;
      pinSpan('name', declared, schemaName);
    }
    for (const e of descriptor.entries) {
      if (e.tag === 'union-member') pin('name', e.name, e.start);
      else if (schemaBodyReference(e) !== null) pin('target', e.argTokens[0].value, e.argTokens[0].start);
      else if (e.tag === 'ensure') pin('field', e.field, e.fieldStart);
      else if (SCHEMA_BODY_KINDS[e.tag] !== undefined) {
        pin('name', e.name, e.start);
        if (e.tag === 'field' && Array.isArray(e.typeSpan) && cx.b.source !== null) {
          const typeWord = IDENT_RE.exec(cx.b.source.slice(e.typeSpan[0], e.typeSpan[1]));
          if (typeWord !== null && typeWord[0] === e.typeName) pin('typeName', typeWord[0], e.typeSpan[0] + typeWord.index);
        }
      }
    }
    return pins;
  }

  tsSchemaWords(cx, descriptor) {
    return schemaWordIndex(descriptor);
  }

  tsSchemaSegments(cx, descriptor, schemaName, fns, story) {
    return descriptorSegments(descriptor, schemaName, fns, fns.get('adapter') ?? null, story?.thisTypes ?? null, true,
      story?.defaultTypes ?? null, story?.ensureTypes ?? null);
  }

  tsSchemaSegment(cx, seg, nodeId, story) {
    // A face segment carrying a source span marks there — a wrong-typed
    // default's diagnostic anchors on the literal the author wrote, not
    // on the entry list that encloses it.
    if (seg.span !== null && seg.span !== undefined && nodeId !== null) {
      cx.b.tsOnly(() => cx.b.markSpan(nodeId, 'literal', seg.span[0], seg.span[1], () => cx.b.emit(seg.ts)));
    } else if (story !== null) {
      // A TS-only insert repeating the schema's NAME (`this: Parcel` on a
      // callable) marks the declaration, like every other copy.
      const bind = bindingNameSpan(cx, story.decl.node, 'target', story.decl.name);
      cx.b.tsOnly(() => this.emitNamedCopies(cx, seg.ts, story.decl.name, bind?.id ?? null, bind?.span ?? null));
    } else this.tsEmit(cx, seg.ts);
  }

  tsSchemaValueCast(cx, story) {
    if (story === null || story.constType === null) return;
    const bind = bindingNameSpan(cx, story.decl.node, 'target', story.decl.name);
    cx.b.tsOnly(() => { cx.b.emit(' as unknown as '); this.emitNamedCopies(cx, story.constType, story.decl.name, bind?.id ?? null, bind?.span ?? null); });
  }

  // ── components ─────────────────────────────────────────────────────

  // The binding's type parameters on the lowered class expression.
  tsComponentTypeParams(cx) {
    if (!cx.componentTypeParams) return;
    const { text, owner } = cx.componentTypeParams;
    cx.b.tsOnly(() => mark(cx, owner, 'typeParams', () =>
      this.emitTypeText(cx, owner, 'typeParams', text)));
  }

  // The head's grammar words own no recorded positions, so their bytes
  // would fall to the class expression's cover row — a hover there
  // describes (and highlights) the WHOLE lowered class. The words the
  // grammar spends join the silence channel and decline; the extends
  // TAG is a real element reference and serves the intrinsics tag row
  // (RULINGS.md, the element-tag row). A component host's name is a
  // real reference on the face (the class declares `typeof <Host>`
  // under it), so its span comes back for the mark that makes
  // definition and hover answer there. Byte arithmetic on the node's
  // own span, verified before recording — a head that stops opening on
  // `component` records nothing.
  tsComponentHeadSpans(cx, node, extendsTag, extendsComponent) {
    const id = cx.stores.idOf(node) ?? null;
    const span = id !== null ? cx.stores.selfSpan(id) : null;
    const src = cx.b.source;
    if (span === null || src === null || !src.startsWith('component', span[0])) return NO_HOST;
    cx.silences.push([span[0], span[0] + 'component'.length]);
    const extendsHost = extendsTag ?? extendsComponent;
    if (extendsHost === null) return NO_HOST;
    const head = /^component(\s+)extends(\s+)/.exec(src.slice(span[0], span[1]));
    if (head === null || !src.startsWith(extendsHost, span[0] + head[0].length)) return NO_HOST;
    const exStart = span[0] + 'component'.length + head[1].length;
    cx.silences.push([exStart, exStart + 'extends'.length]);
    const tagStart = span[0] + head[0].length;
    if (extendsTag !== null) {
      this.intrinsics.push({ start: tagStart, end: tagStart + extendsTag.length, kind: 'tag', tag: extendsTag, svg: false });
      return NO_HOST;
    }
    return { hostSpan: [tagStart, tagStart + extendsComponent.length], hostNodeId: id };
  }

  // A component's type story (src/ts/components.js), walked once and
  // kept for the companion interface. The behavior object's name is set
  // only where a companion INTERFACE is emitted to name in its `this`
  // parameter, which is exactly a module-scope named binding; everything
  // else — a member-held declaration, a binding inside a function —
  // keeps the form table.
  tsComponentTypeInfo(cx, node, moduleNamed, host) {
    const behavior = moduleNamed ? `__${cx.componentBinding}__computed` : null;
    const info = componentTypeInfo(cx.stores, cx.source, node, cx.facts.components.get(node).members, behavior);
    if (info !== null) {
      info.hostSpan = host.hostSpan;
      info.hostNodeId = host.hostNodeId;
      info.appStashSpec = this.appStashSpec;
      info.routesUnion = this.routesUnion;
      info.routeParams = this.routeParams;
      this.componentInfo.set(node, info);
    }
    return info;
  }

  // The member KINDS a component declares, so a read inside its body
  // answers the way the declaration does — scoped to the innermost
  // component, so a consumer holding an instance is never touched. The
  // provided `rest` view is no declared member, but its reads mint a kind
  // of their own: `(rest)`, the view of the undeclared caller props.
  tsMemberKinds(cx, info, extendsHost) {
    const kinds = new Map();
    for (const m of info?.members ?? []) {
      const label = memberLabel(m);
      if (label !== null) kinds.set(m.name, { label, optional: m.optional === true });
    }
    if (extendsHost) kinds.set('rest', { label: 'rest', optional: false });
    return kinds;
  }

  // The component hooks below do nothing when `info` is null (a component
  // with no typed-member record).
  tsComponentDeclares(cx, info, pad) {
    if (info !== null) this.componentMemberDeclares(cx, info, pad);
  }

  tsNoteComponentProps(cx, info) {
    if (info !== null) this.componentProps[cx.componentBinding] = { required: requiredProps(info) };
  }

  tsComponentCtor(cx, info, pad) {
    if (info !== null) this.componentCtorDecl(cx, info, pad);
  }

  tsInitPropsType(cx, info) {
    if (info !== null) this.initPropsType(cx, info);
  }

  // A readonly (`=!`) member declares `readonly` on the class, and TS
  // allows readonly writes only in the CONSTRUCTOR — _init is the
  // lowering's seam, so its one legitimate write quiets through a TS-only
  // cast (strip restores `this.x`). The cast states the MEMBER's own type,
  // mutable: `as any` would swallow the initializer's value check with
  // TS2540. The types it spells are copies like every other generated one.
  tsInitTarget(cx, m, readonly, tsInfo) {
    if (!readonly) return super.tsInitTarget(cx, m);
    const tm = tsInfo?.members.find((x) => x.node === m.node && x.kind === 'readonly');
    this.tsEmit(cx, '(');
    cx.b.emit('this');
    cx.b.tsOnly(() => {
      cx.b.emit(' as ');
      this.emitDeclaredTypeCopies(cx, readonlyCastText(tm));
      cx.b.emit(')');
    });
    cx.b.emit('.');
    mark(cx, m.node, 'target', () => cx.b.emit(m.name));
  }

  // The face's behavior object takes a second copy of a member's value,
  // in declaration order, through capturedExprText: emitted from where the
  // component's frames are live, so the copy lowers member reads exactly
  // as the real one does. The capture's rollback is load-bearing, not
  // hygiene — a body is arbitrary code, so the copy can mint loop temps
  // and walk the declare-in-place scan, and everything it consumes or
  // records must be returned before the real emission continues. A plain
  // or state member takes a thunk only where the form table cannot spell
  // it, under the predicate the class field that calls the thunk shares,
  // so the field always finds it; an ANNOTATED computed is skipped, its
  // declaration being the author's, not the body's.
  tsCaptureBehavior(cx, info, m, kind) {
    if (info === null || info.behavior == null) return;
    const computed = kind === 'computed';
    const tm = info.members.find((x) => x.node === m.node && (!computed || x.kind === 'computed'));
    if (tm === undefined || (computed ? tm.annotation != null : !behaviorValued(tm, kind))) return;
    const code = computed
      ? capturedExprText(cx, () => computedBody(cx, m.node, m.value, 0))
      : capturedExprText(cx, () => emitMemberValue(cx, m.node, m.value));
    (info.computedBodies ??= []).push({ name: m.name, code, block: computed && isBlock(m.value) && m.value.length > 3 });
  }

  // With a face TWIN (emitGateTwin — a discovered stash), a gate's
  // segments have a real typed expression to answer from.
  tsGateTwinned(cx, gate, tsInfo) {
    return tsInfo !== null && tsInfo.members.some((m) => m.node === gate.node && gateTwinSource(m, tsInfo) !== null);
  }

  // A gate's cell type under a discovered stash: the stash projection,
  // spelled as `__gateBind`'s type argument.
  tsGateTypeArg(cx, gate) {
    const projection = this.appStashSpec !== null ? gateProjection(gate, this.appStashSpec) : null;
    if (projection !== null) this.tsEmit(cx, `<${projection}>`);
  }

  // The type each component method's or hook's first parameter takes,
  // looked up by member name: a render handler's events
  // (handlerEventsOf), a lifecycle hook's call arguments
  // (hookParamTypes).
  tsCallableParamTypes(cx, renderNode, members) {
    const handlerEvents = handlerEventsOf(renderNode, members);
    return (name) => {
      const evRec = handlerEvents.get(name);
      if (evRec === undefined) return hookParamTypes(name);
      const evHost = !evRec.unknownHost && evRec.hosts.size > 0 ? [...evRec.hosts].join(' | ') : null;
      return this.tsEventTypeText(cx, [...evRec.events], evHost);
    };
  }

  // ── render: narrowing ──────────────────────────────────────────────

  // The bare members among the active chains — the names whose reads
  // and container passes record in narrowedDecls.
  tsNarrowedReadNames(cx) {
    const names = new Set();
    for (const { node, roots } of activeNarrowed(cx)) {
      const word = wordOf(node);
      if (word !== undefined && roots[0].owner === null) names.add(word);
      else if (thisField(node) !== null) names.add(thisField(node));
    }
    return names;
  }

  // The forms beyond the two spellings: `line`, a statement guard on its
  // own line at `pad`; `thunk`, a function body opened as `{ <guard>
  // return `; `inline`, a statement guard after a space.
  tsNarrowGuard(cx, form = 'statement', pad = '') {
    if (form === 'line') {
      if (!this.hasNarrow(cx)) return false;
      cx.b.tsOnly(() => { cx.b.emit(pad); this.narrowGuard(cx, 'statement', false); cx.b.emit('\n'); });
      return true;
    }
    if (form === 'thunk') {
      if (!this.hasNarrow(cx)) return false;
      this.tsEmit(cx, '{ ');
      this.narrowGuard(cx, 'statement', true);
      this.tsEmit(cx, 'return ');
      return true;
    }
    if (form === 'inline') {
      this.tsEmit(cx, ' ');
      return this.narrowGuard(cx, 'statement', false);
    }
    return this.narrowGuard(cx, form, true);
  }

  tsNarrowGuardClose(cx, opened, form = 'expression') {
    if (opened) this.tsEmit(cx, form === 'thunk' ? '; }' : ')'.repeat(activeNarrowed(cx).length));
  }

  // A container passed under a branch that tested its member (`if found`
  // … `Child item: found`) wraps, on the face only, in `__ripNarrowed(…)`,
  // a cell with the null dropped from its value: the branch's swap
  // disposes the child, and the child's bindings with it, before any of
  // them re-run against the value that dismissed the block — the same
  // owner-ordered invariant `__ripNarrow` rides
  // (test/ui/branch-order.test.js). Nothing narrows a chain's container
  // (`if session.user` tests a value, not a container), so only the bare
  // spellings qualify.
  tsNarrowedContainer(cx, name, emitRef) {
    return () => {
      // Read at emission, like tsNarrowGuard: the record open then is the
      // block whose branches were tested.
      const narrowed = activeNarrowed(cx).some(({ node }) => wordOf(node) === name || thisField(node) === name);
      if (!narrowed) return emitRef();
      this.needs.add('narrowed');
      cx.b.tsOnly(() => cx.b.emit('__ripNarrowed('));
      const span = emitRef();
      cx.b.tsOnly(() => cx.b.emit(')'));
      if (span != null) this.narrowedDecls.push({ start: span[0], end: span[1] });
    };
  }

  // ── render: elements and attributes ────────────────────────────────

  // The receiver-surface cast for one render element (TS face only):
  // registers the (tag, namespace) surface — the emit() tail declares
  // exactly the registered set — and hands back `emit()`, which writes
  // the receiver bytes wrapped in the cast, plus the names the
  // branch's annotations spell. Everything is a passthrough when the
  // tag has no surface (an unrecorded var, a tag outside the
  // vocabulary): emit() writes the bare receiver, which stays the
  // scaffold's `any`, and the caller keeps its own quieting cast.
  tsElReceiver(cx, el) {
    const tag = cx.rstate?.tags?.get(el);
    const svg = cx.rstate?.svgEls?.has(el) === true;
    if (typeof tag !== 'string' || !surfaceableTag(tag, svg)) return super.tsElReceiver(cx, el);
    const name = elSurfaceName(tag, svg);
    this.domSurfaces.set(name, { tag, svg });
    return {
      surfaced: true,
      emit: () => {
        cx.b.tsOnly(() => cx.b.emit('('));
        cx.b.emit(el);
        cx.b.tsOnly(() => cx.b.emit(` as ${name})`));
      },
      valsName: attrValsName(tag, svg),
      hostText: hostText(tag, svg),
    };
  }

  // A render element's tag word joins the intrinsics channel when its
  // tag has a surface.
  tsNoteIntrinsicTag(cx, span, tag, svg) {
    if (surfaceableTag(tag, svg)) this.intrinsics.push({ start: span[0], end: span[1], kind: 'tag', tag, svg });
  }

  // A PROPERTY-road key's generated span joins the attrNames drop
  // channel: the face position is a real property access now, so tsgo
  // mints a `property` semantic token there — and the author wrote an
  // ATTRIBUTE, which must keep its TextMate color. The editor drops
  // the token on exactly these spans (the child-prop key precedent).
  tsPropertyRoadKey(cx, fn) {
    const start = cx.b.offset;
    fn();
    this.attrNames.push([start, cx.b.offset]);
  }

  // A pair's diagnostics record (TS face only): its key's and its whole
  // extent's source spans, and the generated relation sites its road
  // fills in as they emit (WHERE A PAIR'S DIAGNOSTIC LANDS, in
  // renderAttributes). Null when the pair has no row or no key text.
  tsPairRelationRecord(cx, pair) {
    const pid = rowIdOf(cx, pair);
    const extent = pid !== null ? cx.stores.selfSpan(pid) : null;
    const src = cx.b.source;
    if (extent === null || src === null) return null;
    let ke = extent[0];
    while (ke < extent[1] && !/[\s:]/.test(src[ke])) ke++;
    if (ke === extent[0]) return null;
    const rec = { key: [extent[0], ke], pair: [extent[0], extent[1]], sites: [] };
    this.renderPairs.push(rec);
    return rec;
  }

  // The face position a served record points at must answer with the
  // value's WHOLE type. The value's own last byte cannot promise that:
  // a call or an index ends in `)`/`]`, which names nothing, and the
  // name before it types a part (`String(item.id)` ends on `id`, a
  // number, when the key is a string). So the value emits as the one
  // member of a TS-only object literal, `({ __name: value }).__name`,
  // and the record points at the member — a `(property)` head carrying
  // exactly the value's type. JS bytes unchanged; the returned offset
  // is the member's first byte, or null when the face records nothing.
  tsServedValue(cx, name, fn) {
    let gen = null;
    cx.b.tsOnly(() => {
      cx.b.emit('({ ');
      gen = cx.b.offset;
      cx.b.emit(`${name}: `);
    });
    fn();
    cx.b.tsOnly(() => cx.b.emit(` }).${name}`));
    return gen;
  }

  // An attribute key's ruled hover record at `span`, by its road, beside
  // the unknown-name row a surfaced tag rejects; returns whether it
  // recorded. A bare word answers the type its road admits: presence,
  // spelled outright, for a boolean name; for any other, the value the
  // instantiated call (at `gen`) takes. A boolean or style key carries
  // its type outright. A route-checked href answers the type this position
  // actually admits — the project's route union the wrap checks against —
  // rather than the road's generic string; no absence arm, since the value
  // is a leading-`/` literal by construction, never nullish.
  tsNoteAttr(cx, road, recv, span, el, key, gen = null) {
    if (span === null) return false;
    const at = { start: span[0], end: span[1], kind: 'attr', name: key };
    if (road === 'bare') {
      if (recv.surfaced) this.intrinsics.push(BOOLEAN_ATTRS.has(key) ? { ...at, type: 'boolean | undefined' } : { ...at, gen });
      this.noteUnknownAttr(cx, span, renderTagOf(cx, el), key, true, el);
      return true;
    }
    if (!recv.surfaced) return false;
    if (road === 'boolean') this.intrinsics.push({ ...at, type: 'boolean | undefined' });
    else if (road === 'style') this.intrinsics.push({ ...at, type: 'string | __RipCSSProperties | undefined' });
    else if (road === 'route') this.intrinsics.push({ ...at, type: this.routesUnion, route: true });
    else this.intrinsics.push({ ...at, gen });
    if (road !== 'style') this.noteUnknownAttr(cx, span, renderTagOf(cx, el), key, false, el);
    return true;
  }

  // A scratch const's annotation: the attribute's surfaced value type
  // (its key spelled through `keyNode`'s token when given), else `any`.
  tsScratchType(cx, recv, key, keyNode = null) {
    cx.b.tsOnly(() => {
      if (!recv.surfaced) return cx.b.emit(': any');
      cx.b.emit(`: ${recv.valsName}['`);
      if (keyNode !== null) emitKeyLeaf(cx, keyNode, key);
      else cx.b.emit(key);
      cx.b.emit("'] | undefined");
    });
  }

  // The `satisfies` keyword is the pair's relation site — TS1360 stands
  // on the keyword, never on the expression.
  tsCheckBoolean(cx, site, grouped, fn) {
    if (grouped) this.tsEmit(cx, '(');
    fn();
    const satStart = cx.b.offset + 1;
    this.tsEmit(cx, grouped ? ' satisfies boolean | undefined)' : ' satisfies boolean | undefined');
    site([satStart, satStart + 'satisfies'.length]);
  }

  tsTextValue(cx, fn) {
    this.needs.add('text');
    this.tsEmit(cx, `${this.helpers.get('__ripText')}(`);
    fn();
    this.tsEmit(cx, ')');
  }

  tsMintHelpers(cx, used) {
    this.helpers = new Map(['__ripText', '__ripNarrow'].map((name) => [name, mintName(name, used)]));
  }

  tsWordRead(cx, leaf, fn) {
    const id = cx.stores.idOf(leaf);
    if (id === null) return fn();
    cx.b.mark(id, '$self', fn);
  }

  // The value checks against the surface's widened `propertyType |
  // string` road (Rip DOM attributes are coercive by design — numbers and
  // booleans stringify, so the road admits `| string` while a number into
  // a string-typed attribute still errors). The __ripRoute wrap CLOSES
  // WITHOUT a cast: it returns a string-literal type setAttribute already
  // accepts, and an `as any` here collapses tsgo's string-literal
  // completions inside the value to the current literal alone. An
  // UNSURFACED receiver keeps the quieting cast (the lib's string-only
  // setAttribute view is scaffold noise there).
  tsAttrValue(cx, recv, routeWrap, keySpan, fn) {
    if (routeWrap) this.tsEmit(cx, '__ripRoute(');
    const valStart = cx.b.offset;
    fn();
    const valEnd = cx.b.offset;
    if (routeWrap) {
      this.tsEmit(cx, ')');
      this.routeWraps.push({ key: keySpan, value: [valStart, valEnd] });
    } else if (!recv.surfaced) this.tsEmit(cx, ' as any');
  }

  // Armed only when the caller discovered routes; the wrap replaces
  // nothing at runtime.
  tsArmRoute(cx, value) {
    const wrap = this.routesUnion !== null && isRouteLiteralValue(value);
    if (wrap) this.needs.add('route');
    return wrap;
  }

  tsRehomeAttrDirectives(cx, el, objExpr) {
    if (!cx.tsDirectiveMap.has(objExpr)) return;
    const firstPair = objExpr[2];
    if (firstPair !== undefined && firstPair.length === 4 && !cx.rstate.suppressedPairs.has(firstPair) &&
        pairReplays(cx, el, firstPair)) {
      rehomeDirectives(cx, objExpr, firstPair);
    }
  }

  // The merge dissolves this pair into one `__clsx` argument, so the key
  // emits nothing of its own to claim a span from. The pair's extent
  // starts at the key, which is the span the reader points at; the key
  // as written rides along, since the record names it.
  tsNoteMergedClassKey(cx, pair, key) {
    const pid = rowIdOf(cx, pair);
    const extent = pid !== null ? cx.stores.selfSpan(pid) : null;
    if (extent !== null) (cx.rstate.pendingClassKeys ??= []).push({ span: [extent[0], extent[0] + key.length], key });
  }

  tsNoteIntrinsic(cx, span, kind, gen, name = null) {
    if (span === null || gen === null) return;
    this.intrinsics.push(name === null
      ? { start: span[0], end: span[1], kind, gen }
      : { start: span[0], end: span[1], kind, name, gen });
  }

  // ── render: events ─────────────────────────────────────────────────

  // The face type of a DOM event handler's parameter, or null for an
  // event name outside the vocabulary (a custom event carries no
  // claim — never a face error). The map lookup is a BARE indexed
  // access, so membership must be decided HERE: DOM_EVENTS gates the
  // emission, and dom-vocab-lib.test.js pins every vocabulary name
  // against the pinned lib's map so the index can never miss.
  // `target` and `currentTarget` intersect to the HOST ELEMENT where
  // the caller knows it (`hostText` — the walk-time tag+namespace
  // record; RULINGS.md § the render DSL): `currentTarget` IS the
  // listening element, and `target` is CLAIMED as it too — the
  // descendant an event bubbled from is untypeable, and the idiomatic
  // `e.target.value` on an input handler is the read the claim
  // exists to serve. Where no single host is known (a method serving
  // several elements reports each; none reports nothing) the slots
  // stay `any` — zero noise on legal reads while the event's own
  // surface (key, clientX, preventDefault) checks for real.
  tsEventTypeText(cx, events, hostType = null) {
    const known = events.filter((e) => DOM_EVENTS.has(e));
    if (known.length === 0) return null;
    const map = known.map((e) => `HTMLElementEventMap['${e}']`).join(' | ');
    const host = hostType ?? 'any';
    return `${known.length > 1 ? `(${map})` : map} & { target: ${host}; currentTarget: ${host} }`;
  }

  // The cast a listener's handler takes on the face: a function literal
  // with no params (the implicit-`it` rule may still hand it one) or one
  // BARE param takes `literalType`; any other literal none (arity
  // forgiveness, or the author's own annotation, governs); a non-literal
  // handler the event's function type.
  tsHandlerCastType(cx, value, known, literalType = known) {
    if (!isFunc(value)) return known;
    const params = value[2];
    return params.length === 0 || (params.length === 1 && wordOf(params[0]) !== undefined) ? literalType : null;
  }

  // An event listener's handler CALL casts in the face (TS-only): the
  // listener always passes the event object, and a handler declaring
  // fewer parameters is legal Rip (JS ignores extra arguments) —
  // TypeScript's arity check (TS2554) is the one diagnostic this call
  // shape can draw, and it would land on the user's directive span.
  // The handler EXPRESSION keeps its own marks (hover/references reach
  // the method); only the call shape quiets. The cast wraps the
  // expression in TS-ONLY grouping parens — an arrow-valued handler
  // would otherwise swallow the cast into its body (`() => body as
  // any` parses as `() => (body as any)`, and the arity error
  // survives). JS bytes unchanged.
  //
  // With `evTypeText`, a LITERAL unannotated ≤1-param handler casts to
  // the event's real function type instead of `any`: the assertion
  // contextually types the arrow's parameter, so `e` reads as the
  // actual event interface and the body checks against it, while
  // arity forgiveness holds (a fewer-params handler is assignable to
  // the 1-param signature). The caller passes evTypeText only for
  // that shape: a 2+-param handler is NOT assignable (the cast would
  // draw TS2352 on legal rip), an author-annotated param already
  // governs its own body, and a non-literal handler types at its own
  // declaration — all keep `as any`.
  // Returns the generated span of the `as` expression — where a handler
  // that cannot take the event draws TS2352 — or null where the cast
  // is `as any` (no claim, no relation).
  tsHandlerCast(cx, fn, evTypeText = null) {
    const start = cx.b.offset;
    cx.b.tsOnly(() => cx.b.emit('('));
    fn();
    // The type is text, or a function that emits it — a site whose type
    // spells a user name maps each copy to that name.
    cx.b.tsOnly(() => {
      if (evTypeText === null) cx.b.emit(') as any');
      else if (typeof evTypeText === 'function') { cx.b.emit(') as (e: '); evTypeText(); cx.b.emit(') => unknown'); }
      else cx.b.emit(`) as (e: ${evTypeText}) => unknown`);
    });
    return evTypeText === null ? null : [start, cx.b.offset];
  }

  // The `as` expression (its closing paren excluded) is the pair's
  // relation site — TS2352 stands on it.
  tsCastMemberHandler(cx, known, site, fn) {
    this.tsEmit(cx, '(');
    const castStart = cx.b.offset;
    fn();
    this.tsEmit(cx, known !== null ? ` as (e: ${known}) => unknown)` : ' as any)');
    if (known !== null) site([castStart, cx.b.offset - 1]);
  }

  tsListenerHead(cx, target, keyNode, event, ev, emitReceiver) {
    emitReceiver(target);
    cx.b.emit('.addEventListener(');
    emitQuotedWord(cx, keyNode[3], event);
    cx.b.emit(`, (${ev}`);
  }

  // The event WORD answers from the compiler's record (RULINGS.md, the
  // event-word row): the key's face position is the listener call's
  // string literal — no symbol for tsgo — so the handler signature the
  // casts enforce is served from here.
  tsNoteEventKey(cx, keyNode, eventName, known, el) {
    const keyId = rowIdOf(cx, keyNode);
    const keySpan = keyId !== null ? cx.stores.selfSpan(keyId) : null;
    if (keySpan === null) return;
    this.intrinsics.push({
      start: keySpan[0], end: keySpan[1], kind: 'event', name: eventName,
      type: known, tag: cx.rstate.tags.get(el) ?? null, svg: cx.rstate.svgEls.has(el),
    });
  }

  // The write-back READS the element and assigns into the cell, so its
  // param carries the event's real type with the host claim — that is
  // what makes `cell.value = e.target.value` check against the cell.
  // Without it the param is `any` and the channel is unchecked in both
  // directions, which lets a number cell take a string on first input.
  tsEventParam(cx, el, event) {
    const evText = this.tsEventTypeText(cx, [event], this.tsElReceiver(cx, el).hostText);
    if (evText !== null) this.tsEmit(cx, `: ${evText}`);
    else this.tsScaffoldType(cx);
  }

  // ── render: child components ───────────────────────────────────────

  // The row carries the keys the site passes, a bind's minted key under
  // the prop's own name, so a missing required prop is named from the
  // record rather than from the checker's elided sentence.
  tsNoteComponentUse(cx, use, span, name, props) {
    if (span === null) return;
    use.span = span;
    const keys = props.map(({ key }) => {
      const k = unquote(key);
      return bindTarget(k) ?? k;
    });
    this.componentUses.push({ start: span[0], end: span[1], name, keys });
  }

  // Every spelling of a prop KEY records its generated span into the
  // attrNames channel: the token-suppression correction is keyed by these
  // spans, so a prop key loses its `property` token while an object
  // literal inside the VALUE keeps every one of its own. The property
  // NAME is the props-object road's relation site — TS2322 and TS2353
  // both stand on it (WHERE A PAIR'S DIAGNOSTIC LANDS, in the intrinsic
  // pair loop); the key's source span is the anchor.
  tsNotePropKey(cx, start, keySpan, pair) {
    this.attrNames.push([start, cx.b.offset]);
    if (keySpan == null) return;
    const pid = pair !== null ? rowIdOf(cx, pair) : null;
    const extent = pid !== null ? cx.stores.selfSpan(pid) : null;
    const key = [keySpan[0], keySpan[1]];
    this.renderPairs.push({ key, pair: extent ?? key, sites: [[start, cx.b.offset]] });
  }

  // A boolean-shorthand key's derived span records a face row (the
  // builder's verbatim comparison makes it EXACT — same bytes), so
  // completions and diagnostics at the word's own position map into the
  // ctor object. Face-only: JS-mode rows would revise the corpus map
  // artifacts for an editor-consumer concern.
  tsShorthandProp(cx, p, markNode, recordAttr) {
    const mid = rowIdOf(cx, markNode);
    if (p.span == null || mid === null) return false;
    recordAttr(() => {
      cx.b.markSpan(mid, 'shorthandProp', p.span[0], p.span[1], () => cx.b.emit(p.key));
      return [p.span[0], p.span[1]];
    });
    cx.b.emit(': ');
    p.fn();
    return true;
  }

  // The host is the child's declared `__host`. The `__hostOf` call
  // asserts it by the direct index, which misses on a hostless child's
  // `{}` whatever shape the handler takes; the handler's `target` and
  // `currentTarget` are claimed through an Extract that resolves to never
  // on that miss, so the site draws the one report. The event word's
  // record serves the map entry (RULINGS.md, the event-word row). Every
  // copy of the child's name in the casts maps to the constructor
  // reference's span (`use`), so a rename of the child edits them with
  // it; a member path spells as text. The pair's relation site is the
  // listener's host cast: a hostless child's `{}` misses inside it, and
  // the diagnostics road re-anchors that miss on the key
  // (packages/vscode/src/diagnostics.js).
  tsChildListener(cx, pair, event, name, use) {
    const childName = () => {
      if (use !== null && use.span !== null) emitWordAt(cx, name, use.span);
      else cx.b.emit(name);
    };
    const hostRecord = () => emitHostRecord(cx, childName);
    const host = () => { cx.b.emit('Extract<'); hostRecord(); cx.b.emit(", { el: unknown }>['el']"); };
    const known = DOM_EVENTS.has(event)
      ? () => {
        cx.b.emit(`HTMLElementEventMap['${event}'] & { target: `); host();
        cx.b.emit('; currentTarget: '); host(); cx.b.emit(' }');
      }
      : null;
    const keyNode = isStruct(pair[2]) ? pair[2] : null;
    const keyId = keyNode !== null ? (rowIdOf(cx, keyNode) ?? null) : null;
    const keySpan = keyId !== null ? cx.stores.selfSpan(keyId) : null;
    if (keySpan !== null) {
      this.intrinsics.push({
        start: keySpan[0], end: keySpan[1], kind: 'event', name: event,
        type: DOM_EVENTS.has(event) ? `HTMLElementEventMap['${event}']` : null,
        child: name,
      });
    }
    const rec = this.tsPairRelationRecord(cx, pair);
    const receiver = (target) => {
      this.tsEmit(cx, '(');
      cx.b.emit(target);
      const hostStart = cx.b.offset;
      cx.b.tsOnly(() => { cx.b.emit(' as '); hostRecord(); cx.b.emit("['el']"); });
      if (rec !== null) rec.sites.push([hostStart, cx.b.offset]);
      this.tsEmit(cx, ')');
    };
    return { known, receiver };
  }

  // An `href:` prop on a child component route-checks the way an
  // intrinsic anchor's does. A component's tag is invisible cross-module,
  // so the PROP NAME is the key — `href` is a URL wherever it appears (a
  // forwarding component types it plain `string`, which would otherwise
  // let every literal escape). Only the ctor-object emission wraps; the
  // `_updateProp` re-emission stays unwrapped — the construction site
  // already reported the literal, once. `routeKey` is filled by the
  // ctor-object emission when it emits this prop's key (emitPair's
  // recordAttr), BEFORE fn runs — the two spans pair up into one
  // routeWraps entry here.
  tsRoutedProp(cx, pair, key, value) {
    if (!this.tsArmRoute(cx, value)) return null;
    const rec = { pair, key, routeKey: null };
    rec.fn = () => {
      this.tsEmit(cx, '__ripRoute(');
      const valStart = cx.b.offset;
      renderExpr(cx, value);
      const valEnd = cx.b.offset;
      this.tsEmit(cx, ')');
      if (rec.routeKey !== null) this.routeWraps.push({ key: rec.routeKey, value: [valStart, valEnd] });
    };
    return rec;
  }

  // ── render: blocks, loops and refs ─────────────────────────────────

  // A render-loop item's face type — the element type of its loop's
  // iterable thunk (iterThunkName), spelled through `self`, the
  // consumer's own name for the component instance — or null when the
  // loop has no thunk (the param then stays bare: an implicit `any` the
  // strict gauge still reports, never a silencing `any`). `NonNullable`
  // first (an optional prop iterates as `T[] | undefined`), then a
  // conditional infer rather than `[number]` — a non-array iterable
  // must fall to `any`, never to a face error on a line the user
  // cannot see.
  tsLoopItemTypeText(cx, entry, self) {
    const thunk = iterThunkName(cx, entry);
    return thunk === null ? null : `NonNullable<ReturnType<typeof ${self}.${thunk}>> extends readonly (infer __E)[] ? __E : any`;
  }

  // A block factory's face types: the alias minted for the instance type
  // its p() method carries in, and its loop params' types — an item takes
  // its loop's element type (tsLoopItemTypeText), an index the
  // reconciler's counter, and a threaded projection receiver is scaffold
  // state, like the block's node slots.
  tsFactoryTypes(cx, rec, used) {
    const ctx = mintName('__Ctx', used);
    const params = new Map();
    for (const entry of rec.loopStack) {
      const t = this.tsLoopItemTypeText(cx, entry, rec.self);
      if (t !== null) params.set(entry.itemVar, t);
      params.set(entry.indexVar, 'number');
    }
    for (const host of rec.hostParams) params.set(host, 'any');
    // A header param's type, the instance's (`this`) first; a p() re-bind
    // param's, the alias first and then `typeof` the header param it
    // writes into, so one hole reports once.
    const header = (n, i) => (i === 0 ? 'this' : params.get(n));
    const rebind = (_, i) => (i === 0 ? ctx : `typeof ${rec.paramNames[i - 1]}`);
    return { ctx, params, header, rebind };
  }

  tsFactoryAlias(cx, types, pad, self) {
    this.tsEmit(cx, `${pad}type ${types.ctx} = typeof ${self};\n`);
  }

  // A loop block's iterable thunk, emitted beside its factory.
  tsIterThunk(cx, rec, types, pad) {
    const entry = rec.loopStack.at(-1);
    const thunkName = iterThunkName(cx, entry);
    if (thunkName === null) return;
    const outerNames = rec.paramNames.slice(2, rec.paramNames.length - rec.hostParams.length);
    let text;
    withRecordContext(cx, rec, () => {
      text = capturedExprText(cx, () => expr(cx, entry.iter), { source: cx.b.source });
    });
    const params = [`${rec.self}: this`, ...outerNames.map((n) => types.params.has(n) ? `${n}: ${types.params.get(n)}` : n)];
    cx.b.tsOnly(() => cx.b.echo(() => cx.b.emit(`${pad}${thunkName}(${params.join(', ')}) { return ${text}; }\n`)));
  }

  // The typed channel, both roads: the WRITE wraps the cell bytes in a
  // TS-only `__ripRefCell('<tag>', …)` call, whose declared constraint
  // (src/ts/dom-types.js) accepts exactly the cells that can hold this
  // tag's element — a mismatch draws TS2345 anchored on the cell's own
  // name. The RHS cast stays: the assignment checks against the wrap's
  // return (the tag's element, nullable — teardown writes null), and hover
  // on the element var stays honest. Guarded on the tag-name shape; an
  // unrecognized tag keeps the unwrapped, uncast write.
  //
  // The `ref` WORD's ruled hover — "writes <element type> into <cell>" —
  // is served from this record (the word itself is spent by the lowering;
  // no face symbol describes the channel).
  tsRefTarget(cx, el, pair, refName) {
    const tag = renderTagOf(cx, el);
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
    const svg = cx.rstate.svgEls?.has(el) === true;
    this.needs.add('refCell');
    const word = this.tsWordSpanIn(cx, 'ref', pair);
    if (word !== null) this.intrinsics.push({ start: word[0], end: word[1], kind: 'ref', tag, svg, name: refName });
    return { tag, svg };
  }

  // The wrap's cell argument is the pair's relation site: a cell that
  // cannot hold this tag's element draws TS2345 there. The name is a
  // verified state member, so nothing the value draws on its own can stand
  // on the same span.
  tsRefWrite(cx, typed, site, elVar, cell) {
    if (typed === null) return super.tsRefWrite(cx, typed, site, elVar, cell);
    this.tsEmit(cx, `${typed.svg ? '__ripRefCellSvg' : '__ripRefCell'}('${typed.tag}', `);
    const cellStart = cx.b.offset;
    cell();
    site([cellStart, cx.b.offset]);
    this.tsEmit(cx, ')');
    cx.b.emit(`.value = ${elVar}`);
    this.tsEmit(cx, ` as ${hostText(typed.tag, typed.svg)} | null`);
  }

  // ── program and modules, face-only members ─────────────────────────

  // An annotation segment the face re-renders around the author's type
  // (`: { value: Item[]; read(): Item[]; … }` for the author's `Item[]`)
  // is a cover of the annotation, so the type words inside it — copies
  // of words the author wrote — map to their own occurrences in the
  // annotation's source, and a rename of `Item` reaches every copy. A
  // segment that repeats the source verbatim maps as one row already.
  emitAnnotationWords(cx, s) {
    if (s.role !== 'annotation') { cx.b.emit(s.text); return; }
    const id = cx.stores.idOf(s.node);
    const r = id !== null ? cx.stores.role(id, 'annotation') : null;
    const src = r?.sourceStart != null && cx.b.source !== null ? cx.b.source.slice(r.sourceStart, r.sourceEnd) : null;
    if (src === null || s.text.includes(src)) { this.noteImportedTypeWords(cx, s.text); return; }
    const words = new Map();
    for (const m of identifierMatches(src)) if (!words.has(m[0])) words.set(m[0], [r.sourceStart + m.index, r.sourceStart + m.index + m[0].length]);
    let cursor = 0;
    for (const m of identifierMatches(s.text)) {
      const at = words.get(m[0]);
      if (!at) continue;
      cx.b.emit(s.text.slice(cursor, m.index));
      cx.b.markSpan(id, 'identifier', at[0], at[1], () => this.noteImportedTypeWords(cx, m[0]));
      cursor = m.index + m[0].length;
    }
    cx.b.emit(s.text.slice(cursor));
  }

  // Type text whose words that ROOT a path and name an import join the
  // imported-reference channel: an annotation's words are reads whatever
  // line declares around them, and a qualifier there (`Dialog.ClosedBy`)
  // colors as the namespace it is only through that record.
  noteImportedTypeWords(cx, text) {
    const was = cx.declaringName;
    cx.declaringName = false;
    try {
      let at = 0;
      for (const token of typeIdentifierTokens(text)) {
        if ((token.start > 0 && text[token.start - 1] === '.') || importSpecOf(cx, token.value) === null) continue;
        cx.b.emit(text.slice(at, token.start));
        this.tsNoteNameSpan(cx, token.value);
        at = token.end;
      }
      cx.b.emit(text.slice(at));
    } finally { cx.declaringName = was; }
  }

  // The companion interface: a component binding is a VALUE (an
  // anonymous class expression), so an annotation naming it (`c:
  // Counter`) would find no type; the instance surface is the honest
  // companion, and TS's separate type/value namespaces make the
  // same-name pairing legal. Emitted after the binding statement, for
  // plain-name bindings only.
  componentCompanion(cx, compNode, name, exported, typeParams = null) {
    const info = this.componentInfo.get(compNode);
    if (info === undefined) return;
    const pad = '  '.repeat(cx.ind);
    // Generic component: the companion interface
    // carries the declaration's type params, and self-references in
    // the instance surface apply the bare param NAMES (`mount():
    // Select<TOption>` — extends clauses stay on the header).
    const vars = typeVarNames(typeParams);
    const selfArgs = selfArgsOf(vars);
    // The interface and the behavior object repeat the component's NAME;
    // each copy marks the binding's own declaration bytes — the nearest
    // whole-word occurrence ahead of the component expression — so a
    // rename reaching it lands on the one span every copy shares.
    const compId = cx.stores.idOf(compNode);
    const compSpan = compId !== null ? cx.stores.selfSpan(compId) : null;
    const nameAt = compSpan !== null && cx.b.source !== null ? wordStartBefore(cx.b.source, name, compSpan[0]) : -1;
    // A text segment repeats the component's name (`mount(): Name`) and
    // the module's own declared type names (`remove(item: Item)`): every
    // copy marks the declaration it copies, so a rename of either lands
    // where the declaration is.
    const declared = this.moduleTypeDeclarationSpans(cx);
    if (nameAt >= 0) declared.set(name, [nameAt, nameAt + name.length]);
    const emitNamed = (text) => emitCopiesOf(cx, text, declared, compId);
    cx.b.tsOnly(() => {
      cx.b.emit('\n' + pad);
      mark(cx, compNode, '$self', () => {
        cx.b.emit(`${exported ? 'export ' : ''}interface `);
        emitNamed(name);
        cx.b.emit(`${typeParams === null ? '' : renderType(cx.stores, cx.source, typeParams)} {`);
        // Every segment carrying a node marks its own row nested inside
        // the $self cover, so a diagnostic born in this second rendering
        // of a member's type anchors at the member the author wrote
        // rather than across the whole component. Scaffolding segments
        // have no source span and stay under the cover.
        for (const l of instanceTypeLines(info, `${name}${selfArgs}`, { road: 'face' })) {
          cx.b.emit('\n' + pad + '  ');
          const segs = () => {
            for (const s of l.segs) {
              if (s.node !== undefined) mark(cx, s.node, s.role, () => this.emitAnnotationWords(cx, s));
              else emitNamed(s.text);
            }
          };
          if (l.node !== undefined) mark(cx, l.node, l.role, segs);
          else segs();
        }
        cx.b.emit('\n' + pad + '}');
      });
    });
    // The behavior object the computed members' types read through,
    // emitted HERE because this is the one place a companion
    // interface is known to exist for its `this` parameter to name. A
    // generic component's params are not in scope at module level, so
    // the parameter takes the erased arguments — the gated-prototype
    // spelling.
    const bodies = info.computedBodies ?? [];
    if (info.behavior === null || bodies.length === 0) return;
    // The schema behavior const's guard, for the component spelling: a
    // user module binding of the minted `__X__computed` name redeclares
    // the face-only const (TS2451 on the component head) while the JS
    // runs fine. Loud and positioned beats a checker error blamed on
    // the wrong construct.
    if (cx.scopes[0]?.has(info.behavior) || cx.facts.moduleBound.has(info.behavior)) {
      throw positionedError(cx, compNode,
        `emitter: the module binds '${info.behavior}', the face-only name this component's ` +
        'computed types read through — rename the binding');
    }
    const selfType = `${name}${anyArgsOf(vars)}`;
    cx.b.tsOnly(() => cx.b.echo(() => {
      cx.b.emit('\n' + pad);
      mark(cx, compNode, '$self', () => {
        cx.b.emit(`const ${info.behavior} = {`);
        // A multi-statement body is already a BRACED FUNCTION BODY
        // (computedBody's funcBlock path) and takes the parameter list
        // directly; wrapping it in `return …` would emit
        // `return { let x = …; }`, which does not parse. A
        // single-expression body is a value and needs the return.
        // `this: Name` marks its copies only where the name's binding
        // is found.
        bodies.forEach(({ name: n, code, block }, i) => {
          cx.b.emit(`${i > 0 ? ',' : ''} ${n}: function (this: `);
          if (nameAt >= 0) emitCopiesOf(cx, selfType, declared, compId);
          else cx.b.emit(selfType);
          cx.b.emit(`) ${block ? code : `{ return ${code}; }`}`);
        });
        cx.b.emit(' };');
      });
    }));
  }

  // The schema behavior object, after its binding statement (the
  // companion placement): a TS-only line whose properties re-carry the
  // descriptor's compiled callable bodies, so the companion's
  // `ReturnType<typeof …>` members resolve to what each body returns.
  schemaBehavior(cx, schemaNode) {
    const story = this.schemaStories?.get(schemaNode) ?? null;
    const fns = this.schemaFns.get(schemaNode);
    if (story === null || fns === undefined) return;
    const text = behaviorObjectText(schemaNode[2][2], story.decl.name, fns, story.thisTypes);
    if (text === null) return;
    this.schemaBehaviorPending.delete(schemaNode);
    // The behavior const's name is face-only but not invisible: a user
    // binding of the same spelling in the scope the const lands in — or,
    // for a function-local schema, in any scope the const would shadow
    // — redeclares or captures it in the TS face (TS2451 blamed on the
    // schema head) while the JS runs fine — the worst kind of
    // divergence. Rejected loudly here, the `__schema`-shadow
    // precedent; every minted TYPE name is already guarded the same
    // way (buildSchemaTypeStory).
    const bound = story.scope
      ? cx.scopes.some((s) => s.has(story.behaviorName))
      : cx.scopes[0]?.has(story.behaviorName);
    if (bound || cx.facts.moduleBound.has(story.behaviorName)) {
      throw positionedError(cx, schemaNode,
        `emitter: ${story.scope ? 'an enclosing scope' : 'the module'} binds '${story.behaviorName}', the face-only name this schema's ` +
        'callable types read through — rename the binding');
    }
    const id = cx.stores.idOf(schemaNode);
    cx.b.tsOnly(() => cx.b.echo(() => {
      cx.b.emit('\n' + '  '.repeat(cx.ind));
      if (id !== null) cx.b.mark(id, '$self', () => { const bind = bindingNameSpan(cx, story.decl.node, 'target', story.decl.name); this.emitNamedCopies(cx, text, story.decl.name, bind?.id ?? null, bind?.span ?? null); });
      else cx.b.emit(text);
    }));
  }


  // ── directives and type declarations, face-only members ────────────

  // Emit already-rendered type text while marking every source-backed
  // identifier from the owning recorded span. Inserted identifiers (notably
  // Promise around async returns) stay unmarked; source identifiers match in
  // order, so repeated names retain occurrence identity without a query-time
  // ordinal guess.
  emitTypeText(cx, node, role, text) {
    // A typed parameter a lowering rebuilt (the constructor's promoted-
    // parameter strip) has no row; its type value keeps the author's.
    if (role === 'annotation' && isNode(node) && node[0] === 'typed-var' && node.length === 4 && rowIdOf(cx, node) === null) {
      const typeId = cx.stores.idOf(node[3]);
      if (typeId !== null) return this.emitTypeTextAt(cx, typeId, cx.stores.node(typeId), text);
    }
    const id = rowIdOf(cx, node);
    const row = id === null ? null : role === '$self'
      ? cx.stores.node(id) : cx.stores.role(id, role);
    this.emitTypeTextAt(cx, id, row, text);
  }

  // Type text placed against a row's source span: each identifier the
  // generated text shares with the source maps to its own occurrence.
  emitTypeTextAt(cx, id, row, text) {
    const source = cx.b.source;
    if (id === null || row?.sourceStart == null || source === null) {
      // A node a lowering built has no row to place the type's names in.
      cx.b.emit(text);
      return;
    }
    const sourceTokens = typeIdentifierTokens(
      source.slice(row.sourceStart, row.sourceEnd), row.sourceStart,
    );
    const generatedTokens = typeIdentifierTokens(text);
    const n = sourceTokens.length;
    const m = generatedTokens.length;
    // The streams differ only where the emitter INSERTED tokens (the
    // async Promise wrap, an augmentation's interface head) or dropped
    // some. A greedy first match would let an inserted token steal a
    // later source occurrence's span — the author's `Promise` marking the
    // wrapper while every annotation token before it fell to the
    // cover. So the pairing is an alignment, not a search: `still[i][j]`
    // counts how many source tokens an in-order pairing can still match
    // from sourceTokens[i:] against generatedTokens[j:], and the walk
    // marks a generated token only when pairing it NOW is the only way
    // to keep that count. A duplicate that could pair either way is
    // treated as the insertion, because insertions are prefix-shaped —
    // the author's own bytes are always the later occurrence. The
    // identity case (no insertions — almost every annotation) skips
    // the table entirely.
    const aligned = n === m && sourceTokens.every((s, i) => s.value === generatedTokens[i].value);
    let still = null;
    if (!aligned) {
      still = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          still[i][j] = sourceTokens[i].value === generatedTokens[j].value
            ? still[i + 1][j + 1] + 1
            : Math.max(still[i][j + 1], still[i + 1][j]);
        }
      }
    }
    let sourceAt = 0;
    let generatedAt = 0;
    for (let j = 0; j < m; j++) {
      const token = generatedTokens[j];
      cx.b.emit(text.slice(generatedAt, token.start));
      if (still !== null) {
        // Source tokens the generated text no longer carries fall away
        // to the enclosing cover row.
        while (sourceAt < n && sourceTokens[sourceAt].value !== token.value &&
               still[sourceAt + 1][j] === still[sourceAt][j]) sourceAt++;
      }
      const pair = sourceAt < n && sourceTokens[sourceAt].value === token.value &&
        (still === null || still[sourceAt][j + 1] < still[sourceAt][j]);
      if (pair) {
        const s = sourceTokens[sourceAt];
        cx.b.markSpan(id, 'identifier', s.start, s.end, () => this.tsNoteNameSpan(cx, token.value));
        sourceAt++;
      } else {
        this.tsNoteNameSpan(cx, token.value);
      }
      generatedAt = token.end;
    }
    cx.b.emit(text.slice(generatedAt));
  }

  // One rendered type/interface declaration as a TS-only cluster line.
  typeDeclLine(cx, s, pad) {
    // A declaration the types entry could not read reached here only
    // through a tolerant parse, which recorded the rejection at its
    // token; it renders as its name over `any`.
    const lines = isNone(s[2][3]) ? unreadTypeDecl(s[2][2]) : renderedType(cx, s, () => renderDecl(cx.stores, cx.source, s[2]));
    if (lines.length === 0) return;
    // A directive above the declaration follows it to its cluster
    // line — ONLY when the rendered declaration is a single
    // line, where a genuine error suppresses there and an unused
    // directive self-reports TS2578. A multi-line body (object
    // alias, interface) declines: its errors land on inner lines
    // the directive cannot govern (place-or-decline).
    const directives = takeTsDirectives(cx, s);
    if (directives !== undefined && lines.length === 1) {
      for (const d of directives) directiveLine(cx, d, pad, true);
    }
    cx.b.tsOnly(() => {
      cx.b.emit(pad);
      mark(cx, s, '$self', () => mark(cx, s, 'declaration', () => {
        this.emitTypeText(cx, s, 'declaration', lines.join('\n' + pad));
      }));
      cx.b.emit('\n');
    });
  }

  // ── hoisting and declarations, face-only members ───────────────────

  // Emit `: T` as a TS-only region, re-marked under (node, role) — the
  // annotation's generated manifestation (one-to-many; exact when
  // the emitted bytes equal the recorded span verbatim, cover
  // otherwise — the builder decides, never a declaration).
  emitAnnotation(cx, node, role, text) {
    cx.b.tsOnly(() => mark(cx, node, role, () => this.emitTypeText(cx, node, role, `: ${text}`)));
  }

  // A generated text that repeats a declared NAME (`Schema<Hop, Hop>`
  // beside `Hop = schema`, `mount(): Badge` in a component's surface,
  // `props?: { variant?: Variant }` in a constructor) emits in slices,
  // every whole-word copy marking the declaration's own span — so a
  // rename reaching the copy lands where the declaration is, and the
  // coincident-span dedup folds the edits into one. The owning
  // construct's own name and every TYPE the module declares are copies
  // alike: a props type names the aliases its members are annotated
  // with, and one unmarked copy refuses the whole rename. Words are
  // taken maximally, so a minted `__Name__behavior` is one word and is
  // not a copy.
  emitNamedCopies(cx, text, name, id, span) {
    if (id === null) { cx.b.emit(text); return; }
    const declared = this.moduleTypeDeclarationSpans(cx);
    if (name !== null && span !== null) declared.set(name, span);
    emitCopiesOf(cx, text, declared, id);
  }

  // The module's own type-shaped declarations, by name: `type`/`interface`
  // heads, schema declarations, and schema DERIVATIONS
  // (`UserPublic = User.pick(…)`), whose companion alias is a declaration
  // like any other. Spans come from the match's own group bounds, never a
  // search of the matched text — a derivation names two schemas on one
  // line, and a search cannot tell which occurrence declares.
  // A COPY per call: a caller adds its own construct's name to the map,
  // and a shared map would carry that into the next caller's answer.
  moduleTypeDeclarationSpans(cx) {
    if (this._typeDeclSpans === undefined) {
      const spans = new Map();
      if (cx.b.source !== null) {
        const DECL = new RegExp(String.raw`^(?:export\s+)?(?:(?:type|interface)\s+(${IDENT_SOURCE})|(${IDENT_SOURCE})\s*=\s*schema\b|(${IDENT_SOURCE})\s*=\s*${IDENT_SOURCE}\s*\.\s*(?:pick|omit|partial|required|extend)\b)`, 'gmd');
        for (const m of cx.b.source.matchAll(DECL)) {
          const at = m.indices[1] ?? m.indices[2] ?? m.indices[3];
          const name = cx.b.source.slice(at[0], at[1]);
          if (spans.has(name)) continue;
          spans.set(name, [at[0], at[1]]);
        }
        // An IMPORTED name has no declaration in this file, and a
        // generated text still spells it (a props type names the alias
        // its member is annotated with). Its copies mark the name's first
        // USE below the import statement — never the specifier, whose
        // bytes a rename of the LOCAL binding rewrites to the alias form
        // (`Tone as Shade`) while every use takes the bare new name; a
        // copy marked there would demand two different texts over one
        // span. Marked at a use, the copy's edit matches that use's own
        // and the coincident-span dedup folds them, whichever end the
        // rename started from. A local declaration of the same spelling
        // already claimed the name above and keeps it.
        // The search starts past the statement's terminator, so a module
        // path spelling the name (`./lib/eid.rip`) lies behind it, and a
        // word inside any string, regex, or comment is no use (the
        // editor paints a marked span with the copy's token, which a
        // literal's bytes must never carry). A name with no use below
        // the import marks nothing.
        // The captured group is the LOCAL name either way: the alias in
        // `Origin as local`, otherwise the specifier's own word.
        const SPEC = new RegExp(String.raw`(?:^|,)\s*(?:type\s+)?(?:${IDENT_SOURCE}\s+as\s+)?(${IDENT_SOURCE})`, 'gd');
        for (const clause of cx.b.source.matchAll(/^import\s+(?:type\s+)?\{([^}]*)\}/gmd)) {
          const after = this.statementEndAfter(cx, clause.index + clause[0].length);
          for (const sp of clause[1].matchAll(SPEC)) {
            const [start, end] = sp.indices[1];
            const name = clause[1].slice(start, end);
            if (spans.has(name)) continue;
            const use = new RegExp(`(?<!${IDENT_PART.source})${escapeRegExp(name)}(?!${IDENT_PART.source})`, 'g');
            use.lastIndex = after;
            for (let hit = use.exec(cx.b.source); hit !== null; hit = use.exec(cx.b.source)) {
              if (this.inOpaqueSpan(hit.index)) continue;
              spans.set(name, [hit.index, hit.index + name.length]);
              break;
            }
          }
        }
      }
      this._typeDeclSpans = spans;
    }
    return new Map(this._typeDeclSpans);
  }

  // A hoisted target's face type, the first that answers: its recorded
  // annotation, its schema story's type, a forward-referenced
  // component's constructor type, or a probed pin.
  hoistType(cx, entries, name, node, role, owner) {
    if (owner !== null) {
      cx.b.tsOnly(() => {
        if (isTypedWrapper(owner) && !this.strict) cx.b.emit('!');
        mark(cx, owner, 'annotation', () => cx.b.emit(`: ${annotationText(cx, owner)}`));
      });
      return;
    }
    // A schema binding declares its story type on its scope's hoist
    // line: a DECLARED type answers at every reference — the
    // evolving-let alternative leaves reads inside nested functions
    // hovering the evolving base `any` (tsgo quickinfo, plain-TS
    // parity), which is exactly where model bindings are used. A
    // scope's entries carry its own stories' types alone
    // (attachSchemaConsts), so a same-named binding in another scope
    // never annotates.
    const constType = entries.schemaConsts?.get(name) ?? null;
    if (constType !== null) {
      const bind = bindingNameSpan(cx, node, role, name);
      // A binding assigned inside a block (`if c then S = schema …`)
      // and read after is legal Rip, so outside strict the declared
      // type carries the definite-assignment assertion the typed
      // forward carries; strict sees the conditional assignment as the
      // checker reports it (TS2454).
      cx.b.tsOnly(() => {
        if (!this.strict) cx.b.emit('!');
        cx.b.emit(': ');
        this.emitNamedCopies(cx, constType, name, bind?.id ?? null, bind?.span ?? null);
      });
      return;
    }
    // A forward-referenced COMPONENT declares its published constructor
    // type (tsHoistComponentTypes). It precedes the pin because the type is
    // CONSTRUCTED from the component's own surface rather than probed
    // from a first write — a pin would answer the same question worse,
    // and only after a round trip.
    const ctorType = entries.componentTypes?.get(name) ?? null;
    if (ctorType !== null) {
      // Emitted as SEGMENTS, so the props block's member names map to
      // their declarations — a prop key at a use site lands here.
      const info = entries.componentInfos?.get(name) ?? null;
      const bindId = cx.stores.idOf(node);
      const bind = bindId !== null ? cx.stores.role(bindId, role) : null;
      const bindSpan = bind?.sourceStart != null && cx.b.source?.slice(bind.sourceStart, bind.sourceEnd) === name ? [bind.sourceStart, bind.sourceEnd] : null;
      cx.b.tsOnly(() => {
        cx.b.emit(`${this.strict ? '' : '!'}: `);
        if (info === null) {
          cx.b.emit(ctorType);
          return;
        }
        // Text segments repeating the name (`): Name;`) mark the
        // binding's own span, copy by copy.
        for (const seg of componentCtorSegments(info, name, '', name, { road: 'face' })) {
          if (seg.node !== undefined) mark(cx, seg.node, seg.role, () => cx.b.emit(seg.text));
          else this.emitNamedCopies(cx, seg.text, name, bindId, bindSpan);
        }
      });
      return;
    }
    // A pin: a caller-supplied inferred type for a still-hoisted
    // nested-referenced name, keyed by name + a hash of the first
    // write's VALUE source text (pinKey). Emitted like a typed forward
    // (`name!: T`) — the `!` keeps Rip's legal read-before-assign quiet,
    // exactly as annotated forwards do.
    const pin = entries.pinnable?.get(name);
    const pinType = pin?.key != null ? this.pins?.get(pin.key) : undefined;
    if (pinType === undefined) return;
    cx.b.tsOnly(() => {
      this.pinnedWrites.add(pin.node);
      const at = cx.b.offset;
      cx.b.emit(`${this.strict ? '' : '!'}: `);
      // The pin is a TYPE the checker inferred, and it spells the
      // module's own type names (`(h: NavHandlers) => void`); each is a
      // copy of that declaration, like every other generated copy.
      this.emitDeclaredTypeCopies(cx, pinType, cx.stores.idOf(node));
      this.pinSpans.push([at, cx.b.offset]);
    });
  }

  // True when source offset `at` lies in a string, regex or comment span.
  inOpaqueSpan(at) {
    return this.opaqueSpans.some(([start, end]) => at >= start && at < end);
  }

  // The end of the statement whose last clause closes at `at`: the first
  // terminator at or past it, or the end of the source when none follows.
  statementEndAfter(cx, at) {
    let end = cx.b.source.length;
    for (const t of this.terminatorStarts) if (t >= at && t < end) end = t;
    return end;
  }

  // ── names, kinds and spans, face-only members ──────────────────────

  // The source span of leaf `x` spelled as `text`, or null. A raw keyword
  // string resolves through keywordSpan; a node narrows to its tail when its
  // span carries a sigil or prefix.
  leafSpan(cx, x, text, within) {
    if (typeof x === 'string') return keywordSpan(cx, text, within);
    const id = cx.stores.idOf(x);
    if (id === null) return null;
    const n = cx.stores.node(id);
    let start = n.sourceStart;
    const end = n.sourceEnd;
    const src = cx.b.source;
    if (end - start !== text.length && src !== null) {
      const spelled = src.slice(start, end);
      if (spelled.endsWith(text) && !IDENT_PART.test(spelled[spelled.length - text.length - 1] ?? '')) start = end - text.length;
    }
    return [start, end];
  }

  // ── calls and operators, face-only members ─────────────────────────

  // The checked spellings of a stash-handle ask: a call whose callee
  // chain is EXACTLY `this.stash.source` (`@stash.source(...)`) or the
  // barrel accessor's `currentStash().source` / `currentStash()?.source`,
  // and whose first argument is a plain quoted string literal. A bound
  // alias (`d = @stash; d.source(...)`) or a computed key stays on
  // the package's permissive overload — the same syntactic-gate
  // doctrine as the href wrap. A component declaring its OWN `stash`
  // member shadows the ambient stash (the ambience splice skips the
  // name too), so its `.source(...)` calls are not stash asks and stay
  // unwrapped.
  sourceKeyArgOf(cx, node) {
    if (this.appStashSpec === null || !isCall(node)) return null;
    const arg = node[3];
    if (!isQuotedLiteral(arg)) return null;
    const callee = node[2];
    if (!isNode(callee) || callee.length !== 4 || wordOf(callee[3]) !== 'source') return null;
    const recv = callee[2];
    if (callee[0] === '.' && thisField(recv) === 'stash') return shadowsProvision(cx, 'stash') ? null : arg;
    if ((callee[0] === '.' || callee[0] === '?.') && isAccessorCall(cx, recv, cx.facts.appAccessors.stash)) return arg;
    return null;
  }

  // The router surface's twin: a call whose callee chain is EXACTLY
  // `this.router.push` / `this.router.replace`, or the barrel
  // accessor's `currentRouter().push` / `currentRouter()?.push` (and
  // `replace`), with a quoted string literal first argument. The
  // argument span joins routeWraps so completions know the slot.
  // On the ambient router nothing is emitted (its const conditional
  // checks the literal); on the accessor `wrap` asks callArg for the
  // `__ripRoute` wrap. A component declaring its own `router` member
  // shadows the ambient router; its calls stay unrecorded, as does
  // every non-router `.push`.
  routerArgOf(cx, node) {
    if (this.routesUnion === null || !isCall(node)) return null;
    const arg = node[3];
    if (!isQuotedLiteral(arg)) return null;
    const callee = node[2];
    if (!isNode(callee) || callee.length !== 4) return null;
    const method = wordOf(callee[3]);
    if (method !== 'push' && method !== 'replace') return null;
    const recv = callee[2];
    if (callee[0] === '.' && thisField(recv) === 'router') return shadowsProvision(cx, 'router') ? null : { arg, wrap: false };
    if ((callee[0] === '.' || callee[0] === '?.') && isAccessorCall(cx, recv, cx.facts.appAccessors.router)) return { arg, wrap: true };
    return null;
  }

  // ── components, face-only members ──────────────────────────────────

  // Segment lists from src/ts/components.js: named pieces re-mark
  // their recorded store rows (the builder decides exact vs cover by
  // verbatim comparison; mark() no-ops where a role has no row — the
  // span-less optional glyphs), plain pieces emit bare.
  emitSegments(cx, segs) {
    for (const s of segs) {
      if (s.node !== undefined) mark(cx, s.node, s.role, () => this.emitAnnotationWords(cx, s));
      else this.emitDeclaredTypeCopies(cx, s.text);
    }
  }

  // Generated text with no name of its OWN to copy — a props type's
  // structural pieces, an `_init` parameter — still spells the module's
  // declared types. Each copy marks its declaration; the owner is the
  // construct being emitted, since the SPAN is what identifies the
  // source bytes a rename must reach.
  emitDeclaredTypeCopies(cx, text, id = null) {
    const owner = id ?? cx.b.currentMark?.nodeId ?? null;
    if (owner === null) { cx.b.emit(text); return; }
    this.emitNamedCopies(cx, text, null, owner, null);
  }

  // TS-only member declares at the class top: one `declare name: T;`
  // line per non-callable member (methods/hooks are real class methods
  // and annotate through the shared param/return machinery), the
  // `children` projection slot, the `rest` view under extends, and the
  // `_`-prefix index signature — the compiler/runtime slot namespace
  // (`__`-prefixed user names reject at parse; minted `_el0`/`_t0`/
  // `_inst1` slots and the runtime's own `_root`/`_frame` family all
  // land here), so member accesses never draw TS2339-class noise on
  // generated shapes.
  componentMemberDeclares(cx, info, pad) {
    const line = (fn) => cx.b.tsOnly(() => {
      cx.b.emit(pad);
      fn();
      cx.b.emit('\n');
    });
    let hasChildren = false;
    for (const m of info.members) {
      if (m.name === 'children') hasChildren = true;
      if (!isDeclarableMember(m)) continue;
      this.noteMemberDecl(cx, m);
      const twin = gateTwinSource(m, info);
      if (twin !== null && m.annotation == null) {
        line(() => this.emitGateTwin(cx, m, twin));
        continue;
      }
      line(() => this.emitSegments(cx, memberDeclareSegments(m, info)));
      // An ANNOTATED gate keeps its declare line (the annotation is the
      // member's type) and gains the twin under a minted name, so its path
      // segments still claim their spans and answer at each depth.
      if (twin !== null) line(() => this.emitGateTwin(cx, m, twin, `__${m.name}__gate`));
    }
    // The projection channel, typed as what the runtime delivers — the
    // `__RipChildren` alias (declared once per module, below the
    // surfaces) that the editor shows as `Children`.
    if (!hasChildren) line(() => cx.b.emit('declare children?: __RipChildren;'));
    this.needs.add('children');
    line(() => cx.b.emit(`declare ${OFFERS}: ${offersRecordText(info)};`));
    // The host record spells the host component's name as the rest line
    // does, unmarked: the extends head's bytes belong to `__ripHost`,
    // where the name hovers as the component.
    line(() => cx.b.emit(`declare ${HOST}: ${hostTypeText(info)};`));
    // The ambience helper the `stash` field infers through is declared
    // once at MODULE scope, from the emit() tail — keyed off the USE,
    // never off companion emission: expression-valued and function-
    // nested components emit the field too, and a declaration parked on
    // the companion road would strand them (no companion, or a declare
    // at an illegal function-scope position). Declares hoist, so the
    // tail position serves every class in the module.
    const ambientLines = ambientClassDeclares(info);
    if (ambientLines.some((t) => t.includes('__ripAmbientStash('))) this.needs.add('ambience');
    for (const text of ambientLines) line(() => cx.b.emit(text));
    if (info.extendsTag !== null) {
      // The rest view holds the passthrough object, named through the
      // per-tag alias the module declares once (restAliasName).
      this._restTags.add(info.extendsTag);
      this.needs.add('classValue'); // the alias types the view's `class`
      line(() => cx.b.emit(`declare rest: ${restContainerType(restAliasName(info.extendsTag))};`));
    } else if (info.extendsComponent !== null) {
      // `_rest` is the object the rest view holds, which the lowering
      // spreads into the host's construction.
      line(() => cx.b.emit(`declare rest: ${restContainerType(restViewOfComponentText(info))};`));
      line(() => cx.b.emit(`declare _rest: ${restOfComponentText(info)} | undefined;`));
      // The host itself, referenced under the head's own bytes so the
      // name there resolves to the component it names and hovers as the
      // component. A construction inside a body: a type position hovers
      // as `typeof Host`, a bare value reference likewise, only the
      // target of `new` answers the construct signature the presenter
      // dresses; a field initializer would draw use-before-declaration
      // on a host bound later in the module; and `null!` is never, so a
      // required props parameter draws no arity error.
      line(() => {
        cx.b.emit('private static __ripHost() { return new ');
        if (info.hostSpan !== null && info.hostNodeId !== null) {
          let at = info.hostSpan[0];
          info.extendsComponent.split('.').forEach((seg, i) => {
            if (i > 0) { cx.b.emit('.'); at += 1; }
            const start = at;
            at += seg.length;
            cx.b.markSpan(info.hostNodeId, 'identifier', start, at, () => (i === 0 ? this.tsNoteNameSpan(cx, seg) : cx.b.emit(seg)));
          });
        } else {
          cx.b.emit(info.extendsComponent);
        }
        cx.b.emit('(null!); }');
      });
    }
    // The runtime base's API, declared because the inlined base types as
    // `any` and carries nothing into the class. `this` rather than the
    // component's name: an expression-valued component has no companion
    // interface for a name to reach, and `this` keeps `mount`'s return
    // the instance at hand rather than a fixed spelling.
    for (const text of runtimeApiDeclares('this')) line(() => cx.b.emit(text));
    line(() => cx.b.emit('[key: `_${string}`]: any;'));
  }

  // The gate's face twin. The read the author wrote
  // emits as a REAL ts-only expression (`user = __computed(() =>
  // this.stash.user!)`): every path segment maps to its own leaf,
  // so hover answers at each depth and a wrong path draws its error on
  // the segment the author wrote — and the `!` states the gate's own
  // contract (the body does not render until the value exists). The
  // member's type is the INSTANTIATED slot, which quickinfo prints
  // resolved (the memberDeclareSegments doctrine: a written node
  // echoes). The runtime road is untouched: `_init`'s `__gateBind`
  // remains the only assignment the shipped JS carries. A keyed gate's
  // key is a literal (verbatim) or a `params`/`query` chain, re-rooted
  // on `this` — the class ambience declares both records.
  emitGateTwin(cx, m, src, as = null) {
    if (as === null) mark(cx, m.nameNode, m.nameRole, () => cx.b.emit(m.name));
    else cx.b.emit(as);
    cx.b.emit(' = __computed(() => this.');
    mark(cx, src.pathNode, '$self', () => {
      const segs = gateChain(src.pathNode).slice(1);
      const leaves = chainLeaves(src.pathNode).slice(1);
      segs.forEach((seg, i) => {
        if (i > 0) cx.b.emit('.');
        emitLeaf(cx, leaves[i], seg);
      });
      // The path's root is a PROVIDED name (`@stash`, `@router`): its bytes
      // take the provision's head, as a plain read's do (tsNoteProvidedRead).
      if (segs[0] === 'stash' || segs[0] === 'router') {
        const hit = this.tsLeafSpansIn(cx, src.pathNode, segs[0])[0];
        if (hit !== undefined && !this.kinds.some((k) => k.start === hit[0] && k.label === segs[0])) {
          this.kinds.push({ start: hit[0], end: hit[1], label: segs[0], name: segs[0], optional: false });
        }
      }
    });
    if (src.key !== null) {
      cx.b.emit('(');
      if (src.keyParts === null) {
        cx.b.emit(src.keyCode);
      } else {
        mark(cx, src.key, '$self', () => {
          cx.b.emit('this.');
          const keyLeaves = chainLeaves(src.key).slice(-src.keyParts.length);
          src.keyParts.forEach((seg, i) => {
            if (i > 0) cx.b.emit('.');
            emitLeaf(cx, keyLeaves[i], seg);
          });
        });
      }
      cx.b.emit(')');
    }
    cx.b.emit('!);');
  }

  // The TS-only constructor: the props SURFACE —
  // `new Counter({ label: … })` checks and completes against the
  // declared props. A whole face-only line; stripping removes it and
  // the runtime's own constructor governs as in JS mode. Under a
  // REQUIRED prop, the inherited static `mount` narrows to `never` —
  // non-callable, so `Counter.mount()` errors (it constructs with NO
  // props, which would type-check while the runtime yields a required
  // container holding undefined). Requiredness is a type-story fact —
  // the annotation erases, so the gate can never be a runtime throw.
  // `never` because the override must stay assignable to the REAL
  // base's static side in the editor (inline runtime — TS2417
  // otherwise); only bottom is both assignable and uncallable.
  componentCtorDecl(cx, info, pad) {
    if (info.members.some((m) => m.kind === 'gate')) {
      cx.b.tsOnly(() => {
        cx.b.emit(`${pad}declare static mount: never;\n`);
        cx.b.emit(`${pad}private constructor() { super(); }\n`);
      });
      return;
    }
    const optional = propsParamOptional(info);
    if (!optional) {
      cx.b.tsOnly(() => cx.b.emit(`${pad}declare static mount: never;\n`));
    } else {
      // The static mount mirror the binding's published type carries
      // (componentCtorMembers, under the same condition). The base
      // supplies it at runtime but types as `any`, so the class must
      // declare it or a hoisted binding's assignment fails TS2741
      // against its own published type. A class expression has no name
      // for its own instance type; `typeof this` in a static member is
      // the constructor, so InstanceType of it is that type without one.
      cx.b.tsOnly(() => cx.b.emit(`${pad}declare static mount: (target?: globalThis.Node | string) => InstanceType<typeof this>;\n`));
    }
    cx.b.tsOnly(() => {
      cx.b.emit(`${pad}constructor(props${optional ? '?' : ''}: `);
      this.emitSegments(cx, propsTypeSegments(info, { road: 'face' }));
      cx.b.emit(') { super(props); }\n');
    });
  }

  // A component member's declaration name, at the coordinates the declare
  // line re-marks — the SAME role the face maps, so the span the editor
  // tests is the span the mapping resolves. Only members the face
  // declares as CONTAINERS are recorded: a member that declares its value
  // type directly has nothing to see past, and one whose own annotation
  // spells the container shape by hand meant that shape. The channel also
  // carries every IN-BODY reactive read (memberRead — where the lowering
  // appended `.value` to a bare name), so the channel's meaning is "a
  // position that answers VALUE-FIRST"; a consumer holding an instance
  // is in neither set and keeps the container.
  noteMemberDecl(cx, m) {
    const id = rowIdOf(cx, m.nameNode);
    const row = id !== null ? cx.stores.role(id, m.nameRole) : null;
    if (!row || typeof row.sourceStart !== 'number') return;
    // The member's minted kind (memberLabel). An optional member carries
    // its marker: the face declares the instance member required (its
    // cell is always assigned), so the `?` the author wrote survives only
    // here, and the head says `name?:` the way TypeScript's own does.
    const label = memberLabel(m);
    if (label !== null) {
      // An accept's row names its provider, so a miss reported on the name
      // can say which component was asked (mapTsDiagnostic).
      this.kinds.push({ start: row.sourceStart, end: row.sourceEnd, label, name: m.name, optional: m.optional === true,
        ...(m.kind === 'accept' && m.provider != null ? { provider: m.provider } : {}) });
    }
    if (declaresContainer(m)) this.memberDecls.push({ start: row.sourceStart, end: row.sourceEnd });
  }

  // `_init`'s props parameter type.
  initPropsType(cx, info) {
    cx.b.tsOnly(() => { cx.b.emit(': '); this.emitDeclaredTypeCopies(cx, propsTypeText(info, { road: 'face' })); });
  }



  // ── render: narrowing, face-only members ───────────────────────────

  // True when activeNarrowed holds any claim.
  hasNarrow(cx) {
    return activeNarrowed(cx).length > 0;
  }

  // The TS-only narrowing a block's function bodies open with — its
  // c() and each of its effects: one `__ripNarrow(claim)` assertion per
  // claim the enclosing branches tested, so every read under it in the
  // same function body is narrowed on the face by control flow — what
  // the checker narrows on and what the editor's hover reports. Echoed:
  // the claim's reads already publish at the branch condition. The
  // runtime keeps the claim true: a block is built only after its
  // condition held for the values it is called with, the flush runs an
  // owner before anything it owns, so the swap disposes the block's
  // effects before a binding under it re-runs, a row's re-bind disposes
  // its frame and re-tests before any arm exists again, and a block
  // leaving through a transition freezes its effects first (f()). A
  // nested function body is not narrowed — a handler can fire after the
  // flip while the leaving DOM lingers.
  // The statement form spells `__ripNarrow(c); ` per claim; the
  // expression form spells `(__ripNarrow(c), ` per claim for an arrow
  // whose body is the one expression that follows, and
  // tsNarrowGuardClose closes what it opened.
  narrowGuard(cx, form, trailing) {
    const chains = activeNarrowed(cx);
    if (chains.length === 0) return false;
    this.needs.add('narrow');
    // An echo claims no occurrence: the chain's reads are the branch
    // condition's, and a claim here would take the occurrence a later
    // emission in the same frame maps to.
    cx.b.suppressClaims = true;
    try {
      cx.b.tsOnly(() => cx.b.echo(() => {
        chains.forEach((c, i) => {
          if (i > 0) cx.b.emit(' ');
          cx.b.emit(`${form === 'statement' ? '' : '('}${this.helpers.get('__ripNarrow')}(`);
          renderExpr(cx, c.node);
          cx.b.emit(form === 'statement' ? ');' : '),');
        });
        if (trailing) cx.b.emit(' ');
      }));
    } finally {
      cx.b.suppressClaims = false;
    }
    return true;
  }

  // ── render: elements and attributes, face-only members ─────────────

  // The name a surfaced tag will reject, recorded so the mapper can say
  // which spelling works.
  noteUnknownAttr(cx, span, tag, name, bare, el) {
    if (knownBareAttribute(tag, name)) return;
    this.intrinsics.push({
      start: span[0], end: span[1], kind: 'unknown-attr', tag, name,
      message: unknownAttrMessage(tag, name, { bare, svg: cx.rstate.svgEls.has(el) }),
    });
  }
}

// ── directives and type declarations, face-only helpers ────────────

// Shared-renderer rejections (src/ts/types.js), positioned on the
// offending statement: a malformed alias body fails the TS-face
// compile from the declaration's own span (rule 5), with the same
// message class the dts consumer raises.
function renderedType(cx, stmt, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TypeTextError) throw positionedError(cx, stmt, `emitter: ${err.message}`);
    throw err;
  }
}

// A whole-line Rip comment spelling a TypeScript directive —
// `# @ts-expect-error …`, `# @ts-ignore …`, or the file-level
// `# @ts-nocheck` — reaches the TS face as a TS-only comment line
// (`// @ts-…`) under a PLACE-OR-DECLINE rule: a directive places only
// where TypeScript's line-granular suppression is PRECISE — where the
// governed thing's diagnostics land on the one face line beneath the
// directive. Where they cannot, it declines: the comment stays an
// ordinary Rip comment, the error stays visible, and no spurious
// TS2578 appears. Placements, and what still declines:
//   - a live statement — ALWAYS, on its own head line, however many
//     lines the statement emits (`tsWithDirectives`) — declining on
//     multi-line emissions would silently delete the author's escape
//     hatch on the dominant case (an arrow assigned to a typed
//     binding, whose error lands on the head line the directive
//     governs). An error that lands on an INNER line of a
//     lowering is simply not suppressed, and surfaces as TS2578
//     (unused) — visible and actionable, not a silent drop;
//   - the scope's hoist line for a bare typed forward, ONLY when that
//     line declares a single name (their only manifestation —
//     `let a!: T`). A multi-name hoist line DECLINES (`hoistLine`):
//     one directive would also swallow the sibling names' unrelated
//     errors;
//   - the scope-top cluster line for a type declaration, ONLY when the
//     rendered declaration is a single line. A multi-line body (object
//     alias, interface) DECLINES (`typeDeclLine`): its errors land
//     on inner lines the directive cannot govern;
//   - the overload row for def-sig signatures (always one line).

// One directive line: `//` + the comment's own bytes past the `#`
// (description preserved verbatim), the newline, and the pad that
// keeps the surrounding indentation intact (`padFirst` places the
// pad before the directive where the caller has not emitted it yet
// — class member rows own their pads) — all one TS-only region, so
// stripping deletes the whole line. The mapping row rides the
// caller-span mark: the comment's real trivia span against the
// emitted `// …` bytes — cover by the builder's comparison (`#`
// versus `//` never matches verbatim), on the governed statement's
// node under the 'tsDirective' role (the runtime-injection
// precedent for rows whose role has no RoleStore entry).
function directiveLine(cx, d, pad, padFirst = false) {
  cx.b.tsOnly(() => {
    if (padFirst) cx.b.emit(pad);
    cx.b.markSpan(d.nodeId, 'tsDirective', d.t.start, d.t.end, () => {
      cx.b.emit('//' + d.t.text.slice(1));
    });
    cx.b.emit(padFirst ? '\n' : '\n' + pad);
  });
}

// ── hoisting and declarations, face-only helpers ───────────────────

// `text` in slices, each whole word `declared` names marked on (id)
// with the declaration's span.
function emitCopiesOf(cx, text, declared, id) {
  if (declared.size === 0) { cx.b.emit(text); return; }
  let cursor = 0;
  for (const m of identifierMatches(text)) {
    const at = declared.get(m[0]);
    if (at === undefined) continue;
    cx.b.emit(text.slice(cursor, m.index));
    cx.b.markSpan(id, 'identifier', at[0], at[1], () => cx.b.emit(m[0]));
    cursor = m.index + m[0].length;
  }
  cx.b.emit(text.slice(cursor));
}

// The span a binding's own name occupies in the source, from the node
// and role that declare it — null when the role covers more than the
// name (a pattern) or the node has no row.
function bindingNameSpan(cx, node, role, name) {
  const id = rowIdOf(cx, node);
  if (id === null || cx.b.source === null) return null;
  const r = cx.stores.role(id, role);
  if (r?.sourceStart != null && cx.b.source.slice(r.sourceStart, r.sourceEnd) === name) return { id, span: [r.sourceStart, r.sourceEnd] };
  // No role spells the bare name: the declaration is the nearest
  // whole-word occurrence ahead of the node's own span (`Hop = schema`).
  const self = cx.stores.selfSpan(id);
  if (self === null) return null;
  // `+ 1` so an occurrence starting exactly AT the span admits: a
  // derivation's own span opens on its name (`UserPublic = User.pick(…)`),
  // where a search strictly ahead of the span finds nothing.
  const at = wordStartBefore(cx.b.source, name, self[0] + 1);
  return at < 0 ? null : { id, span: [at, at + name.length] };
}

// A scope's hoist line is the only manifestation of its bare typed
// forwards (`let a!: T`), so it takes their directives. Each remembers
// its forward: when the forward's annotation re-homes inline at a
// declaring write, applyDeclareInPlace moves the directive there.
function hoistDirectives(cx, forwards) {
  const out = [];
  for (const f of forwards) {
    for (const d of takeTsDirectives(cx, f) ?? []) { d.forwardOwner = f; out.push(d); }
  }
  return out;
}

// ── type syntax, face-only helpers ─────────────────────────────────

// The type text a typed form carries, else `missing`.
function typedText(cx, node, missing = '') {
  return isNone(node[3]) ? missing : renderType(cx.stores, cx.source, node[3]);
}

// A postfix type's spelling: the recorded source bytes (`as T` /
// `satisfies T`, the token's span) — byte-equal emission lets the
// builder classify the annotation row exact, the mapping contract's
// spelling at exact positions — else the rendered type.
function postfixTypeSpelling(cx, node) {
  const row = roleRow(cx, node, 'annotation');
  return row && row.sourceStart != null && cx.b.source !== null && !isNone(node[3][3])
    ? cx.b.source.slice(row.sourceStart, row.sourceEnd)
    : `${node[0] === 'cast' ? 'as' : 'satisfies'} ${renderType(cx.stores, cx.source, node[3])}`;
}

// ── names, kinds and spans, face-only helpers ──────────────────────

// Does the face assert a signature for an injected runtime name?
function runtimeNameTyped(runtime, name) {
  const signature = RUNTIME_TYPES[runtime]?.types?.[name];
  return signature !== undefined && signature !== 'any';
}

// A member's `property` role row when it carries a source span.
function propertyRow(cx, n) {
  const row = roleRow(cx, n, 'property');
  return row && typeof row.sourceStart === 'number' ? row : null;
}

// The innermost component declares its own `name` member, which
// shadows the provision the runtime would otherwise answer it with.
function shadowsProvision(cx, name) {
  return cx.cframes.length > 0 && cx.cframes[cx.cframes.length - 1].members.has(name);
}

// A keyword slot (`import` of `import.meta`, `default` of a specifier)
// is a raw string with no row of its own. Its token opens or closes the
// span of the node that holds it (`within`) or of the innermost frame:
// arithmetic on a recorded span, verified against the source at an
// identifier boundary, or no span at all.
function keywordSpan(cx, text, within) {
  const src = cx.b.source;
  if (src === null) return null;
  const at = (start, end) => {
    if (end - start < text.length) return null;
    if (src.startsWith(text, start) && !IDENT_PART.test(src[start + text.length] ?? '')) return [start, start + text.length];
    if (src.startsWith(text, end - text.length) && !IDENT_PART.test(src[end - text.length - 1] ?? '')) return [end - text.length, end];
    return null;
  };
  const id = within !== null ? rowIdOf(cx, within) : null;
  const own = id !== null ? cx.stores.selfSpan(id) : null;
  const hit = own !== null ? at(own[0], own[1]) : null;
  if (hit !== null) return hit;
  const f = cx.b.currentMark;
  return f === null ? null : at(f.sourceStart, f.sourceEnd);
}

// Is `name` a class-expression binding here?
function isClassName(cx, name) {
  return frameOwning(cx, name, 'classes') !== null;
}

// The kind a name's own DECLARATION minted, asked at any occurrence — so a
// read answers the way its declaration does. `let count` at a read is the
// same leak as at the declaration: the binding is a const cell, and the
// author declared a state. The walk is resolveBareRead's: a local or
// param shadows a member, and a component's own members are the
// authority for their names — a member with no kind of its own
// answers null, never a module binding that shares the spelling.
function kindOfName(cx, name) {
  const f = binderOf(cx, name);
  if (f === null) return null;
  if (f.reactive.has(name)) return f.computed?.has(name) ? 'computed' : 'state';
  if (f.readonly?.has(name)) return 'readonly';
  if (f.handles?.has(name)) return 'effect';
  if (f.bound.has(name)) return null;   // shadowed by a plain binding
  return f.memberKinds?.get(name) ?? null;
}

// ── calls and operators, face-only helpers ─────────────────────────

// A zero-argument call of an accessor's local binding, reached
// through no inner scope that rebinds the name (a parameter of the
// same name is a different binding).
function isAccessorCall(cx, x, local) {
  if (local === null || !isPlainCall(x) || x.length !== 3 || wordOf(x[2]) !== local) return false;
  return !cx.scopes.slice(1).some((sc) => sc.has(local));
}

// ── schema, face-only helpers ──────────────────────────────────────

// The scope-boundary classification the TS face's schema story
// places each schema's type declarations by (buildSchemaTypeStory's
// `boundary` hook): which scope owns a construct's names.
//
//   'skip'           nothing inside reaches this scope (a nested
//                    function, def, or component body)
//   'effect'         the body is its own function scope; only the
//                    handle name binds here
//   'reactive'       a reactive declaration — the value emits inline
//                    here UNLESS it is a multi-statement computed
//                    block (its own scope); the walker checks
//                    `n[0] === 'computed' && isBlock(n[3]) &&
//                    n[3].length > 3` for that split
//   'readonly'       the name const-binds; the value walks here
//   'class'          fields are members, not scope names; the head
//                    and field VALUES walk here
//   'loop'           for-in/of/as — vars declare in the for-head;
//                    the other slots walk here
//   'comprehension'  clause vars bind per-construct; value, clause
//                    sources, and guards walk here
//   'try'            catch patterns bind per-handler; parts walk
//   null             an ordinary node or a list — generic descent
function scopeBoundary(cx, n) {
  if (isList(n)) return null;
  if (!isStruct(n)) return 'skip';
  if (n[0] === 'def' || isFunc(n)) return 'skip';
  if (n[0] === 'component' && n.length === 4) return 'skip';
  if (isEffectDecl(cx, n)) return 'effect';
  if (isReactiveDecl(cx, n)) return 'reactive';
  if (isReadonlyDecl(cx, n)) return 'readonly';
  if (n[0] === 'class') return 'class';
  if (isSourceLoop(n)) return 'loop';
  if (isComprehensionNode(n)) return 'comprehension';
  if (n[0] === 'try') return 'try';
  return null;
}

function emitSchemaAliasBlock(cx, block, exp, pad, tail) {
  const nodeId = cx.stores.idOf(block.node);
  cx.b.tsOnly(() => {
    cx.b.emit(pad);
    const lines = () => {
      const at = cx.b.offset;
      const text = block.lines.map((l) => `${exp}${l}`).join('\n' + pad);
      emitSchemaTextMarked(cx, block, text, nodeId);
      recordSchemaFields(cx, block, text, at);
    };
    if (nodeId !== null) cx.b.mark(nodeId, '$self', lines);
    else lines();
    cx.b.emit(tail);
  });
}

// ── components, face-only helpers ──────────────────────────────────

// The gate descriptor of a member that takes a face TWIN, or null.
// A bare gate under a discovered stash emits the read the author
// wrote instead of a projection formula; an annotated gate honors its
// annotation (the declare road), and without a stash `this.stash` is
// undeclared on the class, so a twin would publish an error on every
// gate.
function gateTwinSource(m, info) {
  if (m.kind !== 'gate' || !info.appStashSpec) return null;
  const src = gateSource(m.node);
  return src.error ? null : src;
}

// The props a construction must pass.
function requiredProps(info) {
  return publicProps(info).filter((m) => !m.optional && !m.hasDefault).map((m) => m.name);
}

// Does a plain (`'plain'`) or state (`'state'`) member take a behavior
// thunk the form table cannot spell?
function behaviorValued(member, kind) {
  return kind === 'plain' ? plainBehaviorValued(member) : stateBehaviorValued(member);
}

// The mutable type a readonly member's `_init` write casts `this` to.
function readonlyCastText(member) {
  return member ? readonlyCastType(member) : 'any';
}

// A named handler ref (`@submit: @handleSubmit`, or the bare
// `@submit: handleSubmit` spelling) types the METHOD's event
// parameter at its definition: the render tree is scanned for
// `@event: method` attribute pairs before the methods emit, and a
// matched method's first parameter — when the author left it a bare
// name — takes the event's face type (the union, when one method
// serves several events). An annotated parameter is the author's own
// claim and is never overridden.
function handlerEventsOf(renderNode, members) {
  const handlerEvents = new Map();
  if (renderNode === null) return handlerEvents;
  // The walk carries the nearest enclosing ELEMENT (tag + namespace)
  // so the param's `target`/`currentTarget` can claim the host type
  // (RULINGS.md § the render DSL). A component use clears the context
  // — its listener attaches to the child's root, which this scan
  // cannot name — and a method serving several hosts claims their
  // union.
  const scan = (x, host) => {
    if (!isStruct(x) || (isNode(x) && (x[0] === 'type' || x[0] === 'schema'))) return;
    let next = host;
    // A render `switch` STATEMENT carries the host through to its
    // arms; its node shape is told apart before the tag test because
    // `switch` is also an SVG tag (the render walk's own dispatch
    // order).
    const tag = x[0] === 'switch' && x.length === 5 ? null : templateHeadTag(x);
    // `object` is BOTH the object-literal node head and an HTML tag.
    // Direct `:` pairs, shorthand ones included, mark the LITERAL (an
    // element's pairs arrive wrapped in their own object child), and a literal is
    // transparent — its element's context flows through to the
    // handlers it carries. Anything else spelled `object` is
    // ambiguous and clears the context: a real `<object>`'s handlers
    // must not inherit the outer tag, and no wrong claim beats either
    // right one.
    if (tag === 'object') {
      next = isObjectShape(x) && x.slice(2).some((p) => isNode(p) && p[0] === ':') ? host : null;
    } else if (tag !== null && TEMPLATE_TAGS.has(tag)) {
      next = { tag, svg: host?.svg === true || SVG_ONLY_TAGS.has(tag) };
    } else if (isCall(x) && /^[A-Z]/.test(wordOf(x[2]) ?? '')) {
      next = null;
    }
    // A shorthand `{@click}` is `@click: @click`, a handler as surely.
    const event = isValuePair(x) ? thisField(x[2]) : null;
    if (event !== null && DOM_EVENTS.has(event)) {
      const handler = wordOf(x[3]) ?? thisField(x[3]);
      if (handler != null && members.has(handler)) {
        if (!handlerEvents.has(handler)) handlerEvents.set(handler, { events: new Set(), hosts: new Set(), unknownHost: false });
        const rec = handlerEvents.get(handler);
        rec.events.add(event);
        if (host !== null && surfaceableTag(host.tag, host.svg)) {
          rec.hosts.add(hostText(host.tag, host.svg));
        } else {
          rec.unknownHost = true;
        }
      }
    }
    for (let i = isNode(x) ? 2 : 0; i < x.length; i++) scan(x[i], next);
  };
  scan(renderNode, null);
  return handlerEvents;
}

// ── render: narrowing, face-only helpers ───────────────────────────

// The claims the CURRENT record may assert: a claim whose chain root
// this record spells differently — a member shadowed by a loop
// variable or a render local, a loop variable rebound by an inner
// loop or renamed out of its way — would re-spell against the wrong
// value, so it drops here. A `this`-rooted chain has no such hazard.
function activeNarrowed(cx) {
  const rec = cx.renderRecord;
  if (!rec || !(rec.narrowed?.length > 0)) return [];
  return rec.narrowed.filter((claim) => claim.roots.every(({ name, owner, which }) => {
    if (rec.locals.has(name)) return false;
    if (owner === null) return !rec.bindings.has(name);
    const entry = rec.loopStack.find((e) => e.owner === owner);
    return entry !== undefined && (which === 'item' ? entry.itemVar : entry.indexVar) === name;
  }));
}

// ── render: elements and attributes, face-only helpers ─────────────

// A SYNTACTICALLY `/`-leading string value — a quoted literal, or an
// interpolated template whose leading chunk is `/`-leading text.
// These alone wrap in `__ripRoute(...)` for route checking; anything
// dynamic (a binding, a computed expression, a template opening on an
// interpolation) must pass unchecked BY CONSTRUCTION — never wrapped,
// so no inference can tighten it. External URLs (`https:`, `mailto:`,
// `#frag`) fail the leading-`/` test and pass the same way.
function isRouteLiteralValue(value) {
  const leads = (s) => s !== undefined && /^["'`]\//.test(s);
  return leads(wordOf(value)) || (isNode(value) && value[0] === 'str' && leads(wordOf(value[2])));
}

// The reading a rejected attribute NAME gets. tsgo's own report is
// the generic-argument mismatch, whose parameter type is the tag's
// WHOLE name union — sixty names, elided, with the one the author
// meant among the hidden ones. Both roads record this instead: the
// nearest spelling when the tables hold one (a DOM property's
// camelCase name folds to its attribute, and that fold is certain),
// and otherwise the road's own admission.
function unknownAttrMessage(tag, name, { bare, svg }) {
  const near = suggestAttribute(tag, name);
  if (near !== null) return `'${name}' is not a known attribute of <${tag}> — did you mean '${near}'?`;
  if (bare) {
    return `'${name}' is not a known attribute of <${tag}> — a bare word sets the boolean attribute it ` +
      `names; render a value with \`= ${name}\`, or spell \`name: value\``;
  }
  // Each namespace spells its own vocabulary: HTML lowercases, SVG
  // is verbatim and case-SENSITIVE. Naming the wrong rule would send
  // an author to the wrong fix.
  return `'${name}' is not a known attribute of <${tag}> — ` + (svg
    ? 'SVG attribute names are the spec\'s own, case-sensitive (`viewBox`)'
    : "HTML attribute names are the spec's own, lowercase") +
    '; `data-`/`aria-` names take any suffix';
}

// Does an element's attribute pair emit a replay line of its own? A
// `class:` merging into the element's clsx call and a factory-side
// `ref:` riding m() do not; an `@event:` pair's listener line does.
function pairReplays(cx, el, pair) {
  const R = cx.rstate;
  const word = wordOf(pair[2]);
  if (word === undefined) return true;
  const key = unquote(word);
  if ((key === 'class' || key === 'className') && R.pendingClassArgs !== null && R.pendingClassEl === el) return false;
  return !(key === 'ref' && R.sink.kind !== 'class');
}

// ── render: child components, face-only helpers ────────────────────

// A child's declared host record: `NonNullable<InstanceType<typeof
// Child>['__host']>`, the child's name emitted by `childName`.
function emitHostRecord(cx, childName) {
  cx.b.emit('NonNullable<InstanceType<typeof ');
  childName();
  cx.b.emit(`>['${HOST}']>`);
}

// ── render: blocks, loops and refs, face-only helpers ──────────────

// The face-only method a render loop's iterable re-emits into: its
// return type is the iterable's type, and `typeof ctx.<thunk>` is an
// entity name every consumer can spell, where `typeof` over the
// iterable itself takes an entity name alone (never a call, an
// index, or a literal). The header that types the loop's item is a
// class method the value never reaches — the iterable evaluates at
// the reconcile call one scope up — so a declaration the header can
// name is the one bridge. Null where the method would not see what
// the evaluation sees: the loop's own vars, the self param, a rename
// hazard, a render local of the enclosing block, or an async or
// generator context; the item then stays bare, an implicit `any` the
// strict gauge reports, where a name the method cannot see would
// type it `any` silently. A misspelled name is not such a case: the
// thunk re-spells it as an echo, the real copy at the reconcile call
// reports it, and the item takes `any` from the error type as a
// `for…of` binding would. Decided from the entry alone, so the
// header, the keyFn, and every nested factory threading the entry
// agree; each consumer runs after the walk, when the enclosing
// block's render locals are all known.
function iterThunkName(cx, entry) {
  const rec = entry.owner;
  const { iter } = entry;
  if (rec === undefined || iter === undefined) return null;
  if (containsAwait(cx, iter) || containsYield(cx, iter)) return null;
  if (referencesNames(iter, rec.parent.locals, cx.stores)) return null;
  const leaves = new Set();
  collectLeafNames(iter, leaves);
  for (const n of [rec.self, entry.itemVar, entry.indexVar, ...rec.renameHazardNames]) if (leaves.has(n)) return null;
  return `${rec.name}_iter`;
}


// The stash module's top-level keys, read off the binding's object
// literal (a single-argument call around one — `createStash {…}` —
// reads through). Plain, quoted, and shorthand keys are named; a
// computed key or a spread makes the set INCOMPLETE — the names found
// are still real, but a miss cannot list them as the whole stash.
// Null when the binding's value is not an object literal at all.
function stashKeysOf(sexpr, local) {
  let value = null;
  for (let i = 2; i < sexpr.length; i++) {
    const decl = isNode(sexpr[i]) && sexpr[i][0] === 'export' ? sexpr[i][2] : sexpr[i];
    if (isNode(decl) && decl[0] === '=' && decl[1].void !== true && wordOf(decl[2]) === local) { value = decl[3]; break; }
  }
  if (isPlainCall(value) && value.length === 4 && wordOf(value[2]) !== undefined && isNode(value[3]) && value[3][0] === 'object') value = value[3];
  if (!isNode(value) || value[0] !== 'object') return null;
  const keys = [];
  let complete = true;
  for (let i = 2; i < value.length; i++) {
    const entry = value[i];
    const key = entry[0] === ':' && entry[1].void !== true ? wordOf(entry[2]) : undefined;
    if (key === undefined) { complete = false; continue; }
    keys.push(/^["']/.test(key) ? key.slice(1, -1) : key);
  }
  return { keys, complete };
}

// The tag a render node's HEAD names, or null — every head spelling
// the render walk dispatches on, resolved through templateClasses
// so the two never disagree: a bare string (`input`, `input#one`), a
// dot chain (`input.field`, `.cls`), a call whose head is either, and
// the dynamic-class call (`tag.(…)` — `__clsx` as the chain's last
// member, or a `__clsx`-headed call standing as the head). The tag is
// the spelling's, unchecked against the vocabulary.
function templateHeadTag(x) {
  if (!isStruct(x) || !isNode(x)) return null;
  if (isCall(x)) {
    const callee = x[2];
    const word = wordOf(callee);
    if (word !== undefined) return word.length > 0 ? word.split('#')[0] || 'div' : null;
    if (!isStruct(callee)) return null;
    const tagExpr = clsxTagExpr(callee);
    if (tagExpr !== null) {
      const tagWord = wordOf(tagExpr);
      if (tagWord !== undefined) return tagWord.split('#')[0] || 'div';
      return templateClasses(tagExpr).tag;
    }
    return templateClasses(callee).tag;
  }
  const head = x[0];
  if (head === '.') return templateClasses(x).tag;
  return head.length > 0 ? head.split('#')[0] || 'div' : null;
}

// A member's minted word. The PROP test is the `@` sigil, not the operator:
// `@shades?: T := []` is a prop carrying a default, and reading its `:=`
// would call it a state. Only the two kinds a parent can supply answer
// `prop` — a public computed is still derived, so it stays a computed.
// A `plain` member is a plain property and mints nothing.
function memberLabel(m) {
  if (m.isPublic && (m.kind === 'prop' || m.kind === 'state')) return 'prop';
  return LABELED_MEMBER_KINDS.has(m.kind) ? m.kind : null;
}

// The schema type story, built once per module: the
// intrinsic block emits at the top as ONE TS-only region with a
// synthetic mapping row (injected text with no source), each schema's
// alias lines emit as TS-only cover manifestations of THEIR schema node
// (a diagnostic landing in an alias line cover-lands on the declaration
// that produced it), and schemaExpr reads the per-node story for the
// binding cast and the callable `this` parameters. TS type declarations
// hoist within their scope: the module's aliases emit here, at the top,
// and a function scope's aliases emit at that function's top
// (tsPlaceSchemaScope), where the names they declare are the ones its
// casts and annotations spell. Collisions on the emitted type names
// reject positioned.
function schemaStory(cx, program, programId) {
  const { b: builder, stores, face } = cx;
  let story;
  try {
    story = buildSchemaTypeStory(program,
      importedNames(program.slice(2).filter((s) => isModuleImportNode(s))),
      { boundary: (n) => scopeBoundary(cx, n), isBlock: (n) => isBlock(n) }, program);
  } catch (err) {
    if (!(err instanceof SchemaTypeError)) throw err;
    const e = new Error(`emitter: ${err.message}`);
    // A user-declaration offender positions through its node's store
    // span; descriptor-sourced offenders carry the offset.
    const id = err.node !== null ? stores.idOf(err.node) : null;
    const span = id !== null ? stores.selfSpan(id) : null;
    if (span) {
      e.start = span[0];
      e.end = span[1];
    } else if (err.start !== null) {
      e.start = err.start;
      e.end = err.start;
    }
    throw e;
  }
  if (story === null) return;
  const start = builder.offset;
  builder.tsOnly(() => builder.emit(story.intrinsicLines.join('\n') + '\n'));
  builder.syntheticRow(programId, 'schemaTypes', start);
  face.schemaStories = new Map();
  face.schemaModuleStories = story.stories;
  // A function scope's stories join the per-node map now — the cast and
  // the behavior object read it at the declaration — and its alias lines
  // wait for the scope's top. The scope is found again by any of its
  // body's own statement nodes (`keys`).
  face.schemaScopes = new Map();
  face.schemaScopeRecords = story.scopes.map((scope) => {
    const record = { stories: scope.stories, placed: false };
    for (const s of scope.stories) {
      s.scope = record;
      face.schemaStories.set(s.decl.node, s);
    }
    for (const k of scope.keys) face.schemaScopes.set(k, record);
    return record;
  });
  // A derived binding contributes an alias and nothing else, so it joins
  // the same block on the same terms — marked under its own assignment,
  // and the LAST block of either kind carries the separator before the
  // program's first line.
  const blocks = [
    ...story.stories.map((s) => ({ node: s.decl.node, exported: s.decl.exported, story: s,
                                   lines: s.faceAliasLines ?? s.aliasLines })),
    ...story.derivations.map((d) => ({ node: d.decl.node, exported: d.decl.exported, story: null,
                                      lines: d.aliasLines })),
  ];
  blocks.forEach((b, i) => {
    if (b.story !== null) face.schemaStories.set(b.node, b.story);
    emitSchemaAliasBlock(cx, b, b.exported ? 'export ' : '', '', i === blocks.length - 1 ? '\n\n' : '\n');
  });
  // A module whose only schemas are function-local emits the intrinsic
  // block alone; the blank line the last alias block otherwise carries
  // still separates it from the program.
  if (blocks.length === 0) builder.tsOnly(() => builder.emit('\n'));
}

function rejectUnplacedSchemas(cx) {
  // Every function scope's aliases were placed: a function form whose
  // emission reaches neither tsTypeDecls nor a statement-list seam
  // would otherwise leave a cast naming a type the face never declares —
  // an emitter defect, reported at the declaration rather than as a
  // checker error.
  for (const record of cx.face.schemaScopeRecords ?? []) {
    if (record.placed) continue;
    throw positionedError(cx, record.stories[0].decl.node,
      `emitter: the schema declaration '${record.stories[0].decl.name}' sits in a function form whose top the alias placement never reached`);
  }
  // Every behavior object owed was placed. The one declaration form with
  // none to follow is a declaration that is not a statement of its own
  // (`y = X = schema …`, an argument): its callable members' types would
  // name a const the face never declares.
  for (const [node, story] of cx.face.schemaBehaviorPending) {
    throw positionedError(cx, node,
      `emitter: the schema declaration '${story.decl.name}' declares callable members but is not a statement of its own, ` +
      'so its behavior object has no statement to follow — declare it on its own line');
  }
}

// The local binding a module exports as `stash` — the framework contract
// launch reads — or null. Every export spelling that names a LOCAL
// binding counts — `export stash = …`, `export { stash }`,
// `export { thing as stash }` (the local half) — while a re-export
// (`export … from`) carries no local binding and is excluded by its own
// head.
function stashLocalOf(program) {
  for (let i = 2; i < program.length; i++) {
    const s = program[i];
    if (!isNode(s) || s[0] !== 'export') continue;
    const decl = s[2];
    if (isNode(decl)) {
      if (decl[0] === '=' && decl[1].void !== true && wordOf(decl[2]) === 'stash') return 'stash';
      continue;
    }
    // A specifier list holds only names and ["as", {}, local, exported]
    // pairs.
    const specList = decl.every((x) => {
      const w = wordOf(x);
      return w !== undefined ? isIdentifierName(w)
        : x[0] === 'as' && wordOf(x[2]) !== undefined && wordOf(x[3]) !== undefined;
    });
    if (!specList) continue;
    for (const spec of decl) {
      if (wordOf(spec) === 'stash') return 'stash';
      if (spec[0] === 'as' && wordOf(spec[3]) === 'stash') return wordOf(spec[2]);
    }
  }
  return null;
}

// A stash module carries its own type on the face, so a component's
// `app` ambience can splice it by specifier
// (`import('<rel>').__RipStash`) without the component importing
// anything. TS-only THROUGH THE RECORDED REGION: the strip gate (TS face
// minus regions === JS face) must hold on stash modules too.
function emitStashType(cx, program, stashLocal) {
  const { b: builder, stores } = cx;
  cx.face.stashKeys = stashKeysOf(program, stashLocal);
  builder.tsOnly(() => {
    // `typeof stash` repeats the stash binding's name; the copy marks the
    // binding's own declaration bytes, so a rename reaches it.
    const decl = /^(?:export\s+)?(stash)\s*=/m.exec(builder.source ?? '');
    const rootId = decl !== null ? stores.idOf(program) : null;
    builder.emit('\nexport type __RipStash = typeof ');
    if (rootId !== null) builder.markSpan(rootId, 'identifier', decl.index + decl[0].indexOf('stash'), decl.index + decl[0].indexOf('stash') + 5, () => builder.emit(stashLocal));
    else builder.emit(stashLocal);
    builder.emit(';\n');
  });
}

// The face's module-scope helper declarations, each emitted ONCE when the
// program needed it. Declarations hoist, so the tail placement governs
// every earlier use. TS-only through the recorded region.
function emitHelperDecls(cx) {
  const { b: builder, face } = cx;
  // Ambient `RoutePath` — the route union under a clean public name, so
  // app code can annotate data-driven hrefs (a nav array, props
  // forwarded to an anchor) without reaching any internal spelling.
  // Injected only when this module REFERENCES the name and neither
  // declares nor imports its own — a user-defined `RoutePath` always
  // wins, so no duplicate-identifier clash is possible. The tests run
  // against the GENERATED face, where a multi-line import list has been
  // flattened to one statement, so the line-bounded import regex sees
  // every spelling; the face's own emissions never introduce the name.
  if (face.routesUnion !== null) {
    const faceText = builder.code;
    if (/\bRoutePath\b/.test(faceText)
        && !/\b(?:type|interface)\s+RoutePath\b/.test(faceText)
        && !/\bimport\b[^;\n]*\bRoutePath\b/.test(faceText)) {
      builder.tsOnly(() => builder.emit(`\ntype RoutePath = ${face.routesUnion};\n`));
    }
  }
  // The ambience helper, where every class that emitted
  // `stash = __ripAmbientStash(...)` can reach it (nested and
  // expression-valued components included). Named apart from the
  // runtime's `globalThis.__ripStash` so the face never shadows the
  // launch global's name.
  if (face.needs.has('ambience')) {
    builder.tsOnly(() => builder.emit('\ndeclare function __ripAmbientStash<T>(v: T): T;\n'));
  }
  // The route helper, for every `__ripRoute(...)` wrap. The parameter
  // type is the router surface's (routeArgType), the union INLINED, not
  // aliased: the error and the hover then read as the actual list of
  // routes instead of a helper's name. The `const T` keeps a literal
  // argument literal, so a typo reports against the union rather than
  // widening to `string` and passing.
  if (face.needs.has('route')) {
    builder.tsOnly(() => builder.emit(`\ndeclare function __ripRoute<const T extends string>(s: ${routeArgType(face.routesUnion, 'T')}): T;\n`));
  }
  // The intrinsic-element surfaces (src/ts/dom-types.js): exactly the
  // per-tag interfaces this module's receiver casts named, plus the
  // shared helpers/bases they read, the __RipClassValue alias when the
  // runtime types assertion referenced it, and the __ripRefCell
  // declares when a ref wrap emitted.
  if (face.domSurfaces.size > 0 || face.needs.has('classValue') || face.needs.has('cssProperties') || face.needs.has('refCell') || face.needs.has('children') || face._restTags.size > 0) {
    const surfaceText = domSurfaceDecls(face.domSurfaces.values(), {
      needsClassValue: face.needs.has('classValue'),
      needsCssProperties: face.needs.has('cssProperties'),
      needsRefCell: face.needs.has('refCell'),
      needsChildren: face.needs.has('children'),
      // One `__RipRest_<tag>` alias per extends tag the module uses.
      extra: [...face._restTags].sort().map((t) => `type ${restAliasName(t)} = ${restPassthroughText(t, 'face')};`),
    });
    if (surfaceText !== '') builder.tsOnly(() => builder.emit(surfaceText));
  }
  // The stash-key helpers — the strict source() constraint: a top-level
  // stash key, or a DOTTED path under one (legal, untyped at the package
  // surface). Spelled off the stash splice so it tracks the stash by
  // reference, never by copied text.
  if (face.needs.has('sourceKey')) {
    const stashKeys = `keyof import(${JSON.stringify(face.appStashSpec)}).__RipStash & string`;
    builder.tsOnly(() => builder.emit(`\ndeclare function __ripSourceKey<const T extends ((${stashKeys}) | \`\${${stashKeys}}.\${string}\`)>(s: T): T;\n`));
  }
  if (face.validatorRegistrations.length > 0) {
    const entries = face.validatorRegistrations
      .map(([name, fn]) => `${JSON.stringify(name)}: Exclude<ReturnType<typeof ${fn}>, null | undefined>;`).join(' ');
    builder.tsOnly(() => builder.emit(`\ndeclare module 'rip/validate' { interface Validated { ${entries} } }\n`));
  }
  // The indexed-loop helper (indexedReader). The constraint admits what
  // `.length` and `[i]` genuinely index: a type the checker cannot see
  // into (`never`, `any`, `unknown`), a nullish arm (the checker's own
  // complaint stands), an iterable (arrays, tuples, strings, typed
  // arrays, collections — a Map's missing `length` is still the
  // checker's own report), and an array-like with a numeric length that
  // is not a string index signature answering for one. A refused
  // argument yields `ArrayLike<any>`, so the header's `.length` and the
  // body's `[i]` draw no second complaint about the same loop.
  if (face.needs.has('indexed')) {
    builder.tsOnly(() => builder.emit('\ndeclare function __ripIndexed<T>(xs: T & __RipIndexed<T>): [T] extends [never] ? T : [__RipIndexed<T>] extends [never] ? ArrayLike<any> : T;\ntype __RipIndexed<T> = [T] extends [never] ? T : unknown extends T ? T : T extends null | undefined ? T : T extends Iterable<unknown> ? T : T extends { readonly length: number } ? (string extends keyof T ? never : T) : never;\n'));
  }
  // The narrowing assertion — an assertion signature over the condition
  // itself, so each `__ripNarrow(claim)` a block's function body opens
  // with narrows the claim's reads by control flow exactly as the tested
  // `if` would: a chain to its truthy part, a discriminant equality to
  // its arm.
  // The one text rule: a text child's value is a string, number, bigint or
  // boolean, each of which renders as its own spelling at every text site,
  // or null or undefined, which a guard the face cannot see into (a branch
  // closure narrows only some conditions) may have excluded. A symbol, an
  // object or a function renders as no intended text.
  if (face.needs.has('text')) {
    builder.tsOnly(() => builder.emit(`\ndeclare function ${face.helpers.get('__ripText')}(value: string | number | bigint | boolean | null | undefined): string;\n`));
  }
  if (face.needs.has('narrow')) {
    builder.tsOnly(() => builder.emit(`\ndeclare function ${face.helpers.get('__ripNarrow')}(c: unknown): asserts c;\n`));
  }
  // The narrowed-container helper: a cell with the null dropped from its
  // value — what a child's required prop admits under a branch that
  // tested the member. A plain cell shape, not an intersection with the
  // argument: the editor's presenters collapse a cell to its value and
  // pass any other shape through raw.
  if (face.needs.has('narrowed')) {
    builder.tsOnly(() => builder.emit('\ndeclare function __ripNarrowed<T extends { value: unknown }>(c: T): { readonly value: NonNullable<T[\'value\']>; read(): NonNullable<T[\'value\']> };\n'));
  }
}

// A top-level `globalThis.NAME ??= expr` DECLARES the global. The
// spelling is the boundary: `??=` says "install unless someone already
// did", which is a declaration wearing runtime clothes — DSL vocabulary
// like stamp's `sh`/`ok`/`run`, whose handlers import nothing by design.
// Plain `=` stays meaningless here on purpose (a test overwriting
// `globalThis.fetch` must not redeclare the host's fetch), and a
// non-top-level install is lifecycle state, not vocabulary (an app's
// guarded `__ripStash`, deleted on destroy, must not be declared
// ever-present). An identifier initializer declares `typeof` it — the
// module binding is lexically visible inside `declare global` — and any
// other initializer, a keyword literal included, declares `any`.
function globalInstalls(program) {
  const installs = [];
  for (let i = 2; i < program.length; i++) {
    const stmt = program[i];
    if (!isNode(stmt) || stmt[0] !== '??=' || stmt.length !== 4) continue;
    const target = stmt[2];
    if (!isNode(target) || target[0] !== '.' || wordOf(target[2]) !== 'globalThis') continue;
    const name = wordOf(target[3]);
    if (name === undefined || !isIdentifierName(name)) continue;
    const v = wordOf(stmt[3]);
    installs.push({ name, anchor: v !== undefined && isIdentifierName(v) && !PATTERN_LITERALS.has(v) ? v : null });
  }
  return installs;
}

// The block is TS-only, so the strip gate holds byte identity; `declare
// global` requires module shape, which the module marker guarantees for
// bare files. The type rides a MODULE-LEVEL alias: inside `declare
// global` the bare name resolves to the global being declared (TS2502),
// so `typeof sh` must be taken where `sh` still means the module binding
// and carried in by alias.
function emitGlobalDecls(builder, installs) {
  builder.tsOnly(() => {
    for (const g of installs) {
      if (g.anchor !== null) builder.emit(`\ntype __ripGlobal_${g.name} = typeof ${g.anchor};`);
    }
    builder.emit('\ndeclare global {');
    for (const g of installs) {
      builder.emit(`\n  var ${g.name}: ${g.anchor === null ? 'any' : `__ripGlobal_${g.name}`};`);
    }
    builder.emit('\n}\n');
  });
}

// The strip transform: delete the recorded TS-only regions from a
// TS-face emission. Deterministic and mechanical — regions were
// recorded as the face emitted them (never scanned out of generated
// text), ascending and disjoint by construction. The strip gate
// (test/lang/tsface.test.js) holds this equal to the JS-mode emission
// byte-for-byte across the corpus.
export function stripFace(code, tsRegions) {
  let out = '';
  let cursor = 0;
  for (const [start, end] of tsRegions) {
    out += code.slice(cursor, start);
    cursor = end;
  }
  return out + code.slice(cursor);
}
