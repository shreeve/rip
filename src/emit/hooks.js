// The face seam, JS side. A lowering both faces share reaches TS-only
// behavior through a HOOK on the compile's face (`cx.face.tsCast(cx, …)`):
// the shared module calls it unconditionally, the member below is the JS
// face's answer (nothing, null, false, an empty list, the plain
// emission), and TsFace (src/emit/face.js) overrides it. TS bytes
// interleaved with shared bytes take a hook named for what they mean
// there (tsCast, tsSeverPin, tsCheckBoolean); a hook that surrounds a
// shared emission is handed it as `fn`. Every hook is named `ts…`. The
// sections group the hooks by what they serve, and face.js keeps the
// same sections.
//
// Shared modules import one another's functions directly, so a face can
// change nothing but these hooks. No shared module tests the face,
// reaches a face-only member (test/lang/tsface.test.js scans for one) or
// spells type text, so the browser build, which leaves face.js and
// everything it imports from src/ts/ out, ships no TS-only code
// (test/spawn/bundle/browser-bundle.test.js pins its absence).

import { descriptorSegments } from '../schema.js';
import { expr, mark } from './core.js';
import { hoistName } from './scope.js';
import { eraseTypeOnly } from './modules.js';
import { emitMemberName } from './components.js';
import { emitParam } from './functions.js';

// Each comment says what a TS override owes at that point.
export class JsFace {
  constructor() {
    // The face records: the records only the editor reads, reported in
    // every emit() result. Only face.js writes them, so the JS face
    // leaves them empty. The Context's records are the shared
    // lowerings' to write, whether or not the JS face ever fills them.

    // Generated spans of each route-checked surface, KEY and VALUE: on
    // an ATTRIBUTE surface (intrinsic `a href:`, a child component's
    // `href:` prop) the key is the pair's key and the value is the
    // `__ripRoute`-wrapped literal; on a ROUTER surface
    // (`this.router.push`/`.replace`, or the accessor's, with a literal
    // argument) the key is NULL and the value is the argument literal —
    // a mismatch stays on the literal, where tsgo anchors a call
    // argument, and the span records so completions know the slot is
    // route-constrained. The diagnostics road moves a mismatch covering
    // EXACTLY a keyed value onto its key; an unrecorded call (an
    // array's `.push`) can never match. Recorded at emission, TS face
    // only.
    this.routeWraps = [];
    // Per member initializer: the member NAME's source span and the
    // lowered write's left-hand side (`this.name`) in generated
    // coordinates — bytes the author never wrote, so a complaint
    // standing on exactly that side is about the member and lands on
    // its name, where tsgo anchors a declaration's own mismatch. TS
    // face only.
    this.memberInits = [];
    // Generated spans of each `__ripSourceKey`-wrapped literal, and of
    // the member NAME of each ambient `@stash.<name>` access: a
    // mismatch covering exactly one is a stash-key miss, a member miss
    // covering exactly one is on the stash, and the diagnostics road
    // words each from these records — never from the checker's
    // sentence. TS face only.
    this.sourceKeys = [];
    this.stashMembers = [];
    // SOURCE spans of intrinsic-element positions whose hover the editor
    // SERVES from the compiler's own record rather than from a tsgo
    // symbol: the element TAG word
    // (its face position is a string literal, which carries no symbol)
    // and the `ref` channel word (spent whole by the lowering). Each
    // row carries what the served answer is built from — the tag, its
    // namespace, and for `ref` the cell's name. TS face only.
    this.intrinsics = [];
    // [canonical, minted] per face name minted off its canonical spelling
    // because the program took it (TsFace.helper): the editor reads tsgo's
    // text back through it (unmintFaceNames). Absent when none was; TS
    // face only.
    this.faceNames = undefined;
    // Per `__ripIndexed(…)` wrap of an indexed loop's iterable: the
    // argument's generated span, the loop head's source span, the head's
    // spelling and the `for … of` spelling the report suggests, and
    // whether this wrap is the loop's reporting one (mapTsDiagnostic).
    // TS face only.
    this.indexedLoops = [];
    // SOURCE span and spelling of every component tag's constructor
    // reference, where a construction of a non-component reports
    // (mapTsDiagnostic). TS face only.
    this.componentUses = [];
    // Per module-scope component, the props a construction must pass —
    // what a missing-prop diagnostic names (packages/vscode/src/diagnostics.js).
    this.componentProps = {};
    this.stashKeys = null;
    // Per render pair: the key's and the pair's SOURCE spans, and the
    // road's relation sites in GENERATED coordinates — the diagnostics
    // road's anchor table (WHERE A PAIR'S DIAGNOSTIC LANDS, below).
    this.renderPairs = [];
    // Generated `[start, end]` spans of `:=` state names. The face binds the
    // CELL with `const`, but rip lets you assign to the NAME (`clicks = 5` →
    // `clicks.value = 5`), so TypeScript's `readonly` classification describes
    // the container, not the binding the author writes to. Only the emitter can
    // tell them apart — `=!`, `~=` and `~>` also emit `const` and really are
    // immutable — so it reports the state names and the editor clears the
    // modifier on those alone. Recorded at EVERY occurrence, not the
    // declaration alone: `readonly` describes the BINDING, so a name
    // cleared where it is declared and painted immutable where it is
    // written and read is three colors for one binding, and the write
    // site is the position that proves the classification false.
    this.mutables = [];
    // Generated `[start, end]` spans of a hoisted CLASS-EXPRESSION binding's
    // declaration name. TypeScript classifies a binding from its
    // DECLARATION's initializer, so `let Shape = class {…}` colors `class`
    // and needs nothing — but a forward reference splits the declaration
    // from the class expression (`let Box;` … `Box = class {…}`), and the
    // initializer tsgo would have read is not there. The name is the
    // author's class either way, so the color is corrected rather than the
    // hoist changed. Components ride this too: one lowers to a class
    // expression, and a forward-rendered child is ordinary library shape.
    this.classDecls = [];
    // Generated `[start, end]` spans of a PIN's type text: the annotation
    // itself, never the name it lands on. A pin is a type the compiler
    // INFERRED and wrote into the face, and it is an ordinary annotation
    // there — so a reader asking whether a position was ANNOTATED cannot
    // tell it from the author's own, and takes every pinned position for
    // a claim. Recorded here because only the emitter knows which
    // annotations it wrote itself. Two bindings can share one hoist line,
    // one pinned and one the author's, so the span is the unit.
    this.pinSpans = [];
    // Whether the face AUGMENTS a scope its whole program shares — a
    // `declare global` or a `declare module` — which every file sees
    // without importing this one.
    this.augments = false;
    // Generated `[start, end]` spans of RENDER ATTRIBUTE names — a
    // component call's prop keys, every spelling. A plain key survives
    // into the ctor object verbatim, so its `property` token maps and
    // forwards, while a two-way bind's MINTED key (`__bind_value__`)
    // maps nowhere verbatim and drops — adjacent attributes in two
    // colors. The ruling suppresses rather than synthesizes: the editor
    // drops the token on exactly these spans, every attribute falls back
    // to the TextMate attribute scope, and no token is ever invented at
    // a span the mapper could not verify. TS face only.
    this.attrNames = [];
    // Generated spans of every reference to an IMPORTED name, each with
    // the module it came from: `[start, end, name, specifier]`. One
    // file's compile cannot know an imported name's KIND — that lives in
    // the declaring module — so the compiler reports WHERE to ask and
    // WHOM, and the editor resolves.
    this.importedRefs = [];
    // Generated spans of each free SOURCE reference to an injected name:
    // `[start, end, name, runtime, typed]`, where `typed` says the face
    // asserts a signature for the name (a name with none rides as
    // `any`: runtimeNameTyped). A reference an enclosing
    // scope binds (a parameter spelled like the name) is not one; a
    // member or key spelled like it never reaches this funnel. Checkers
    // read it to report what a module uses untyped. TS face only.
    this.runtimeRefs = [];
    // Component member DECLARATION name spans (TS face only): the source
    // position where the author declared a member, paired with whether the
    // face types it through the lowering's own behavior object. A
    // declaration speaks the author's vocabulary — the member was written
    // `people := []` and reads as an array — where a CONSUMER holding an
    // instance really does write `ref.people.value`, so the container the
    // face declares is right at consumer positions and wrong here. The
    // editor needs the distinction and cannot derive it: both positions
    // resolve to the same face symbol.
    this.memberDecls = [];
    // Source spans of a bare member read or passed under the branch that
    // tested it: the face narrows the REFERENCE (`ctx.found.value`), and a
    // hover on the name lands on the member, so the editor drops the
    // nullish arms here itself.
    this.narrowedDecls = [];
    // Minted KIND labels: a declaration's own name span and the word rip
    // spells that construct with. The lowering's `const`/`let` describes the
    // cell it binds, never the construct the author declared — the same leak
    // the token audit refuses in the COLOR, refused here in the words.
    this.kinds = [];
  }

  // ── program and modules ────────────────────────────────────────────

  // A capture's emission (`fn`); the override diverts its records into
  // throwaway arrays around it (capturedExprText).
  tsScratchRecords(cx, fn) { fn(); }

  // The file-level `@ts-nocheck` line, ahead of every injection.
  tsHead(cx) {}

  // The tree and token-tape facts the face's records read, collected.
  tsCollectSourceFacts(cx) {}

  // The module's typed validator registrations, collected.
  tsCollectValidatorRegistrations(cx) {}

  // An inline runtime unit's alias declarations, emitted; returns the
  // type its injected destructure asserts, or null for none.
  tsRuntimeUnitTypes(cx) { return null; }

  // Everything declared after the program; returns the names of the
  // globals it declares.
  tsTail(cx) { return []; }

  // A type-only import: erased; the override keeps it as `import type`.
  tsTypeOnlyImport(cx, node) { eraseTypeOnly(cx, node); }

  // A type-only re-export: erased; the override keeps it as `export type`.
  tsTypeOnlyExport(cx, node) { eraseTypeOnly(cx, node); }

  // An all-erased import's clause: gone; the override keeps it.
  tsErasedImportClause(cx) {}

  // A type-only import specifier (`one`), kept with its separators.
  tsTypeOnlySpecifier(cx) {}

  // An import specifier's declared name, recorded as an imported reference.
  tsNoteImportDecl(cx) {}

  // A binding statement's companions after it: component interface,
  // schema behavior object.
  tsStatementTail(cx) {}

  // A tail-returned schema binding's behavior object, after the return.
  tsReturnTail(cx) {}

  // An exported binding's companions, after the export statement.
  tsExportTail(cx) {}

  // ── directives and type declarations ───────────────────────────────

  // The statement's attached directive lines, then the statement (`fn`).
  tsWithDirectives(cx, node, pad, fn) { fn(); }

  // Directive lines, emitted.
  tsDirectiveLines(cx) {}

  // A render statement's attached directive lines, emitted.
  tsRenderDirectives(cx) {}

  // A statement list's type and interface declarations, emitted as lines.
  tsTypeDecls(cx) {}

  // A slotless branch's type declarations, queued for the next flush.
  tsQueueTypeDecls(cx) {}

  // The type declarations queued by slotless lowerings, flushed as lines.
  tsFlushTypeDecls(cx) {}

  // A def's overload signatures, emitted above its implementation.
  tsOverloadSigs(cx) {}

  // A bodiless def-sig, queued for its implementation.
  tsQueueOverloadSig(cx) {}

  // ── hoisting and declarations ──────────────────────────────────────

  // A scope's hoist entries' annotations and forward directives, attached.
  tsHoistEntries(cx) {}

  // A hoisted name, emitted; the override also marks and types it.
  tsHoistName(cx, entries, name, node, role) { hoistName(cx, name, node, role, null); }

  // A scope's hoisted component bindings' types, recorded on its entries.
  tsHoistComponentTypes(cx) {}

  // A hoist line's schema story types, attached to its entries (the
  // module's, or the scope `stmts` opens).
  tsAttachSchemaConsts(cx) {}

  // A declare-in-place statement's inline type (`let x: T`), emitted.
  tsInlineAnnotation(cx) {}

  // A first write's value (`fn`), emitted; the override checks a pinned
  // one apart from its pin.
  tsSeverPin(cx, node, fn) { fn(); }

  // An annotated prototype member's interface augmentation, emitted.
  tsAugment(cx) {}

  // A member initializer's name and lowered target, recorded.
  tsMemberInitSite(cx) {}

  // A declaration's minted kind, recorded at its role's source span.
  tsNoteKind(cx) {}

  // A state name's generated span (from `start`), recorded as writable.
  tsNoteMutable(cx) {}

  // ── type syntax ────────────────────────────────────────────────────

  // TS-only text, emitted.
  tsEmit(cx) {}

  // A node's recorded `: T` annotation, emitted after its name.
  tsAnnotation(cx) {}

  // A typed form's `?` and `: T`, emitted after its name.
  tsTyped(cx) {}

  // A field's or parameter's `?`, emitted after its name.
  tsOptionalMarker(cx) {}

  // A function's return annotation, emitted after its parameter list.
  tsReturnAnnotation(cx) {}

  // A generic def's type parameters, emitted after its name.
  tsTypeParams(cx) {}

  // A parameter list's per-position TS suffixes (`?`, `: T`), or null.
  tsParamSuffixes(cx) { return null; }

  // A lone plain arrow parameter, emitted; the override adds its parens
  // and arity `?`.
  tsLoneArrowParam(cx, node, param) { emitParam(cx, param); }

  // Does a function value take its parameter types from its context?
  tsContextuallyTyped(cx) { return false; }

  // A cast or `satisfies`: the value under the node's marks; the
  // override adds the assertion around it.
  tsPostfixType(cx, node) {
    mark(cx, node, '$self', () =>
      mark(cx, node, 'annotation', () =>
        mark(cx, node, 'value', () => expr(cx, node[2]))));
  }

  // Does a constructor expression print its own group?
  tsSealsItself(cx) { return false; }

  // A value (`fn`), emitted; the override casts it (`any` by default).
  tsCast(cx, fn) { fn(); }

  // A non-null assertion, emitted.
  tsNonNull(cx) {}

  // A minted declaration's face type (`any`, or a fixed kind), emitted.
  tsScaffoldType(cx) {}

  // A parameter's echoed `: T`, emitted when there is one.
  tsEchoType(cx) {}

  // ── classes ────────────────────────────────────────────────────────

  // A member's `private ` modifier, emitted (always, for a lowering-owned
  // method).
  tsPrivate(cx) {}

  // A class's promoted constructor parameters, declared as fields.
  tsDeclarePromotedFields(cx) {}

  // A class's `@field` assignments, declared as fields.
  tsDeclareAssignedFields(cx) {}

  // ── names, kinds and spans ─────────────────────────────────────────

  // The source span a leaf's word maps to, or null.
  tsMappedLeafSpan(cx) { return null; }

  // The source spans of the leaves under a node spelling a word, sorted.
  tsLeafSpansIn(cx) { return []; }

  // The one leaf span under a node spelling a word, or null.
  tsWordSpanIn(cx) { return null; }

  // A name, emitted; the override also records its correction channels.
  tsNoteNameSpan(cx, value) { cx.b.emit(value); }

  // A word's minted kind, recorded at its source span.
  tsNoteNameKind(cx) {}

  // A node's head keyword, recorded as consumed vocabulary.
  tsNoteHeadKeyword(cx) {}

  // The name a rewritten read spells, ahead of the `.value` (or after the
  // `this.`) the lowering adds. When the innermost open mark's SOURCE
  // SPAN is exactly this identifier (the operand/value/target role of
  // the read site), the bare identifier re-marks that same (nodeId,
  // role) — an EXACT row on the read site nested inside the role's
  // cover row over the whole lowered read (one-to-many; serialization
  // prefers the exact row, so a breakpoint on the read lands on the
  // identifier). Any other enclosing span (a spread args role, a
  // lowered construct's $self) gains no inner row — re-marking it
  // around the identifier would serialize a name row whose source text
  // is not the identifier. The face maps the name to its leaf instead
  // and returns the leaf's source span; the JS face returns null.
  tsReadName(cx, name) {
    const m = cx.b.currentMark;
    const src = cx.b.source;
    if (m !== null && src !== null && src.slice(m.sourceStart, m.sourceEnd) === name) {
      cx.b.mark(m.nodeId, m.role, () => cx.b.emit(name));
    } else {
      cx.b.emit(name);
    }
    return null;
  }

  // A read that answers its value type (a `.value` unwrap's name, a
  // bind's container), recorded at its source span.
  tsNoteValueRead(cx) {}

  // A member property's value read, recorded at its source span.
  tsNotePropertyValueRead(cx) {}

  // A member name's channel records (`nameStart` its generated start).
  tsNoteMemberName(cx) {}

  // A provided name's read (`@stash`, `@router`), recorded with its kind.
  tsNoteProvidedRead(cx) {}

  // ── calls and operators ────────────────────────────────────────────

  // A call's checked-ask argument, registered for callArg's wrap.
  tsRegisterCheckedArgs(cx) {}

  // A call argument a checked ask registered, emitted with its wrap;
  // returns whether it was one.
  tsCheckedArg(cx) { return false; }

  // A call argument, emitted; the override types a bare `:name` by its name.
  tsArgument(cx, arg) { expr(cx, arg); }

  // A bound method read (`fn`), emitted; the override casts it to the
  // method's own type.
  tsCastBoundMethod(cx, self, name, fn) { fn(); }

  // The emitter for one read of an indexing header's iterable, or null.
  tsIndexedReader(cx) { return null; }

  // ── reactive declarations ──────────────────────────────────────────

  // A reactive declaration's type annotation, emitted after its name.
  tsReactiveAnnotation(cx) {}

  // A reactive declaration's annotation, pinned as its cell's type
  // argument.
  tsEnforceType(cx) {}

  // ── schema ─────────────────────────────────────────────────────────

  // The schema type story's module block, after runtime injection.
  tsSchemaStory(cx) {}

  // The schema scope a statement list belongs to, or null.
  tsSchemaScopeOf(cx) { return null; }

  // A statement list's schema scope, placed ahead of its statements.
  tsPlaceSchemaScope(cx) {}

  // A schema declaration's type story, or null.
  tsSchemaStoryOf(cx) { return null; }

  // A schema declaration's story, checked against its scope, and its
  // compiled bodies kept for the behavior object.
  tsSchemaDeclaration(cx) {}

  // A schema literal's segments; the override adds the face's.
  tsSchemaSegments(cx, node, descriptor, schemaName, fns) { return descriptorSegments(descriptor, schemaName, fns); }

  // A schema literal's word, emitted; the override maps it to its source.
  tsSchemaWord(cx, seg) { cx.b.emit(seg.word); }

  // A schema literal's face segment, emitted.
  tsSchemaSegment(cx) {}

  // A schema code site's face-only annotation, emitted into its context.
  tsSchemaInsert(cx) {}

  // A schema callable parameter's declared annotation, emitted after its
  // name into the site's context.
  tsSchemaParamType(cx) {}

  // The face a schema code site's context emits under.
  tsBodyFace() { return this; }

  // A compiled schema code site, spliced into the output with its rows;
  // the override also lands the records its body face kept.
  tsSpliceBody(cx, fn) { cx.b.splice(fn.sub.b); }

  // A schema value's cast to its declared type, emitted.
  tsSchemaValueCast(cx) {}

  // ── components ─────────────────────────────────────────────────────

  // A component binding's type parameters, emitted on its class.
  tsComponentTypeParams(cx) {}

  // A component head's host span and node, recorded; returns them.
  tsComponentHeadSpans(cx) { return null; }

  // A component's type story, walked and kept; returns it, or null.
  tsComponentTypeInfo(cx) { return null; }

  // The member kinds a component's body reads answer with.
  tsMemberKinds(cx) { return new Map(); }

  // A component class's member declarations, emitted.
  tsComponentDeclares(cx) {}

  // A module component's required props, recorded.
  tsNoteComponentProps(cx) {}

  // A component class's constructor declaration, emitted.
  tsComponentCtor(cx) {}

  // A component `_init`'s props parameter type, emitted.
  tsInitPropsType(cx) {}

  // A plainish member's `_init` write target, emitted; the override
  // casts a readonly member's `this`.
  tsInitTarget(cx, m) { emitMemberName(cx, m.node, m.name); }

  // A member's value, captured a second time for the face's behavior
  // object.
  tsCaptureBehavior(cx) {}

  // Does a component gate have a face twin to answer its segments?
  tsGateTwinned(cx) { return false; }

  // A gate binding's stash projection type argument, emitted.
  tsGateTypeArg(cx) {}

  // A lookup from a component method's name to its first parameter's
  // type, or null for none.
  tsCallableParamTypes(cx) { return null; }

  // ── render: narrowing ──────────────────────────────────────────────

  // The bare member names the active narrowing claims cover, or null.
  tsNarrowedReadNames(cx) { return null; }

  // A block's narrowing assertions, by form (`statement`, `expression`,
  // `line`, `thunk`, `inline`); returns whether it emitted any.
  tsNarrowGuard(cx) { return false; }

  // What an expression or thunk narrowing guard opened, closed.
  tsNarrowGuardClose(cx) {}

  // The container's emission, wrapped where a branch narrowed it.
  tsNarrowedContainer(cx, name, emitRef) { return emitRef; }

  // ── render: elements and attributes ────────────────────────────────

  // An element receiver: its bytes, and whether a typed surface backs it.
  tsElReceiver(cx, el) { return { surfaced: false, emit: () => cx.b.emit(el), valsName: null, hostText: null }; }

  // A render element's tag word, recorded in the intrinsics channel.
  tsNoteIntrinsicTag(cx) {}

  // A property-road key (`fn`), emitted; the override records its span.
  tsPropertyRoadKey(cx, fn) { fn(); }

  // A render pair's diagnostics record, or null.
  tsPairRelationRecord(cx) { return null; }

  // A served value (`fn`), emitted; returns its record, or null.
  tsServedValue(cx, name, fn) {
    fn();
    return null;
  }

  // An attribute key's hover record by its road; returns whether it
  // recorded.
  tsNoteAttr(cx) { return false; }

  // A scratch const's attribute type annotation, emitted.
  tsScratchType(cx) {}

  // A boolean attribute's value (`fn`), emitted; the override checks it.
  tsCheckBoolean(cx, site, grouped, fn) { fn(); }

  // A text child's value (`fn`), emitted; the override checks it by the
  // one text rule.
  tsTextValue(cx, fn) { fn(); }

  // A render word's read (`fn`), emitted; the override marks it over the
  // word.
  tsWordRead(cx, leaf, fn) { fn(); }

  // The face's own names, minted against `used` (every source binding
  // and runtime alias) and the module's own words.
  tsMintHelpers(cx) {}

  // An attribute value (`fn`), emitted; the override wraps a route or
  // quiets an unsurfaced receiver.
  tsAttrValue(cx, recv, routeWrap, keySpan, fn) { fn(); }

  // Arms the route-check helper for an href value that takes one;
  // returns whether it does.
  tsArmRoute(cx) { return false; }

  // An attribute object's directives, moved onto its first pair's line.
  tsRehomeAttrDirectives(cx) {}

  // A merged `class:` key's span, kept for the element's clsx records.
  tsNoteMergedClassKey(cx) {}

  // A render key's intrinsics record (`kind`, the generated offset its
  // answer reads at, and the key's name when the record carries one).
  tsNoteIntrinsic(cx) {}

  // ── render: events ─────────────────────────────────────────────────

  // The event parameter type for a set of events on a host, or null.
  tsEventTypeText(cx) { return null; }

  // The type a listener's handler is cast to, or null.
  tsHandlerCastType(cx) { return null; }

  // The handler (`fn`), cast; returns the cast's generated span, or null.
  tsHandlerCast(cx, fn) {
    fn();
    return null;
  }

  // A member-name handler (`fn`), emitted; the override casts it to the
  // event's function type.
  tsCastMemberHandler(cx, known, site, fn) { fn(); }

  // A listener's head, `<target>.addEventListener('<event>', (<ev>`.
  tsListenerHead(cx, target, keyNode, event, ev) {
    cx.b.emit(`${target}.addEventListener('${event}', (${ev}`);
  }

  // An element event key's record.
  tsNoteEventKey(cx) {}

  // A listener parameter's event type, emitted.
  tsEventParam(cx) {}

  // ── render: child components ───────────────────────────────────────

  // A child component use, recorded at its constructor reference's span
  // (`use.span` keeps it for the casts).
  tsNoteComponentUse(cx) {}

  // A child prop key's records (`start` its generated start).
  tsNotePropKey(cx) {}

  // A boolean-shorthand prop with a face span, emitted; returns whether
  // it was one.
  tsShorthandProp(cx) { return false; }

  // A child listener's typed pieces (`known` event type, `receiver`), or
  // null.
  tsChildListener(cx) { return null; }

  // A child prop whose href route-checks, as its props entry; or null.
  tsRoutedProp(cx) { return null; }

  // ── render: blocks, loops and refs ─────────────────────────────────

  // A render loop's item type text, or null.
  tsLoopItemTypeText(cx) { return null; }

  // A block factory's minted context alias and param types, or null.
  tsFactoryTypes(cx) { return null; }

  // A block factory's instance type alias, emitted.
  tsFactoryAlias(cx) {}

  // A loop block's iterable thunk, emitted.
  tsIterThunk(cx) {}

  // A ref's typed write channel (`{ tag, svg }`), armed; or null.
  tsRefTarget(cx) { return null; }

  // A ref's cell write: the cell (`cell`), then its `.value = el`.
  tsRefWrite(cx, typed, site, elVar, cell) {
    cell();
    cx.b.emit(`.value = ${elVar}`);
  }
}
