// The face seam, JS side. A lowering both faces share reaches TS-only
// behavior through a HOOK: the shared module calls it unconditionally,
// the member below is the JS face's answer (nothing, null, false, an
// empty list, the plain emission), and TsEmitter (src/emit/face.js)
// overrides it. TS bytes interleaved with shared bytes take a hook named
// for what they mean there (tsCast, tsSeverPin, tsCheckBoolean); a hook
// that surrounds a shared emission is handed it as `fn`. Every hook is
// named `ts…`, and no other emitter member is. The sections group the
// hooks by what they serve, and face.js keeps the same sections.
//
// TsEmitter overrides these members and no others (src/emit/emitter.js
// checks at load). No shared module tests the face, reaches a face-only
// member (test/lang/tsface.test.js scans for one) or spells type text,
// so the browser build, which leaves face.js and everything it imports
// from src/ts/ out, ships no TS-only code
// (test/spawn/bundle/browser-bundle.test.js pins its absence).
//
// A member carrier: src/emit/emitter.js lends its members to Emitter;
// its instance holds no state.

import { descriptorSegments } from '../schema.js';
import { Emitter } from './core.js';

// Each comment says what a TS override owes at that point.
export class FaceHooks {
  // ── program and modules ────────────────────────────────────────────

  // The file-level `@ts-nocheck` line, ahead of every injection.
  tsHead() {}

  // The parse's literal and terminator channels, collected for source
  // searches.
  tsCollectSourceChannels() {}

  // The module's typed validator registrations, collected.
  tsCollectValidatorRegistrations() {}

  // An inline runtime unit's alias declarations, emitted; returns the
  // type its injected destructure asserts, or null for none.
  tsRuntimeUnitTypes() { return null; }

  // Everything declared after the program; returns the names of the
  // globals it declares.
  tsTail() { return []; }

  // A type-only import: erased; the override keeps it as `import type`.
  tsTypeOnlyImport(node) { this.eraseTypeOnly(node); }

  // A type-only re-export: erased; the override keeps it as `export type`.
  tsTypeOnlyExport(node) { this.eraseTypeOnly(node); }

  // An all-erased import's clause: gone; the override keeps it.
  tsErasedImportClause() {}

  // A type-only import specifier (`one`), kept with its separators.
  tsTypeOnlySpecifier() {}

  // An import specifier's declared name, recorded as an imported reference.
  tsNoteImportDecl() {}

  // A binding statement's companions after it: component interface,
  // schema behavior object.
  tsStatementTail() {}

  // A tail-returned schema binding's behavior object, after the return.
  tsReturnTail() {}

  // An exported binding's companions, after the export statement.
  tsExportTail() {}

  // ── directives and type declarations ───────────────────────────────

  // The statement's attached directive lines, then the statement (`fn`).
  tsWithDirectives(node, pad, fn) { fn(); }

  // Directive lines, emitted.
  tsDirectiveLines() {}

  // A render statement's attached directive lines, emitted.
  tsRenderDirectives() {}

  // A statement list's type and interface declarations, emitted as lines.
  tsTypeDecls() {}

  // A slotless branch's type declarations, queued for the next flush.
  tsQueueTypeDecls() {}

  // The type declarations queued by slotless lowerings, flushed as lines.
  tsFlushTypeDecls() {}

  // A def's overload signatures, emitted above its implementation.
  tsOverloadSigs() {}

  // A bodiless def-sig, queued for its implementation.
  tsQueueOverloadSig() {}

  // ── hoisting and declarations ──────────────────────────────────────

  // A scope's hoist entries' annotations and forward directives, attached.
  tsHoistEntries() {}

  // A hoisted name, emitted; the override also marks and types it.
  tsHoistName(entries, name, node, role) { this.hoistName(name, node, role, null); }

  // A scope's hoisted component bindings' types, recorded on its entries.
  tsHoistComponentTypes() {}

  // A hoist line's schema story types, attached to its entries (the
  // module's, or the scope `stmts` opens).
  tsAttachSchemaConsts() {}

  // A declare-in-place statement's inline type (`let x: T`), emitted.
  tsInlineAnnotation() {}

  // A first write's value (`fn`), emitted; the override checks a pinned
  // one apart from its pin.
  tsSeverPin(node, fn) { fn(); }

  // An annotated prototype member's interface augmentation, emitted.
  tsAugment() {}

  // A member initializer's name and lowered target, recorded.
  tsMemberInitSite() {}

  // A declaration's minted kind, recorded at its role's source span.
  tsNoteKind() {}

  // A state name's generated span (from `start`), recorded as writable.
  tsNoteMutable() {}

  // ── type syntax ────────────────────────────────────────────────────

  // TS-only text, emitted.
  tsEmit() {}

  // A node's recorded `: T` annotation, emitted after its name.
  tsAnnotation() {}

  // A typed form's `?` and `: T`, emitted after its name.
  tsTyped() {}

  // A field's or parameter's `?`, emitted after its name.
  tsOptionalMarker() {}

  // A function's return annotation, emitted after its parameter list.
  tsReturnAnnotation() {}

  // A generic def's type parameters, emitted after its name.
  tsTypeParams() {}

  // A parameter list's per-position TS suffixes (`?`, `: T`), or null.
  tsParamSuffixes() { return null; }

  // A lone plain arrow parameter, emitted; the override adds its parens
  // and arity `?`.
  tsLoneArrowParam(node, param) { this.emitParam(param); }

  // Does a function value take its parameter types from its context?
  tsContextuallyTyped() { return false; }

  // A cast or `satisfies`: the value under the node's marks; the
  // override adds the assertion around it.
  tsPostfixType(node) {
    this.mark(node, '$self', () =>
      this.mark(node, 'annotation', () =>
        this.mark(node, 'value', () => this.expr(node[2]))));
  }

  // Does a constructor expression print its own group?
  tsSealsItself() { return false; }

  // A value (`fn`), emitted; the override casts it (`any` by default).
  tsCast(fn) { fn(); }

  // A non-null assertion, emitted.
  tsNonNull() {}

  // A minted declaration's face type (`any`, or a fixed kind), emitted.
  tsScaffoldType() {}

  // A parameter's echoed `: T`, emitted when there is one.
  tsEchoType() {}

  // ── classes ────────────────────────────────────────────────────────

  // A member's `private ` modifier, emitted (always, for a lowering-owned
  // method).
  tsPrivate() {}

  // A class's promoted constructor parameters, declared as fields.
  tsDeclarePromotedFields() {}

  // A class's `@field` assignments, declared as fields.
  tsDeclareAssignedFields() {}

  // ── names, kinds and spans ─────────────────────────────────────────

  // The source span a leaf's word maps to, or null.
  tsMappedLeafSpan() { return null; }

  // The source spans of the leaves under a node spelling a word, sorted.
  tsLeafSpansIn() { return []; }

  // The one leaf span under a node spelling a word, or null.
  tsWordSpanIn() { return null; }

  // A name, emitted; the override also records its correction channels.
  tsNoteNameSpan(value) { this.b.emit(value); }

  // A word's minted kind, recorded at its source span.
  tsNoteNameKind() {}

  // A node's head keyword, recorded as consumed vocabulary.
  tsNoteHeadKeyword() {}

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
  tsReadName(name) {
    const m = this.b.currentMark;
    const src = this.b.source;
    if (m !== null && src !== null && src.slice(m.sourceStart, m.sourceEnd) === name) {
      this.b.mark(m.nodeId, m.role, () => this.b.emit(name));
    } else {
      this.b.emit(name);
    }
    return null;
  }

  // A read that answers its value type (a `.value` unwrap's name, a
  // bind's container), recorded at its source span.
  tsNoteValueRead() {}

  // A member property's value read, recorded at its source span.
  tsNotePropertyValueRead() {}

  // A member name's channel records (`nameStart` its generated start).
  tsNoteMemberName() {}

  // A provided name's read (`@stash`, `@router`), recorded with its kind.
  tsNoteProvidedRead() {}

  // ── calls and operators ────────────────────────────────────────────

  // A call's checked-ask argument, registered for callArg's wrap.
  tsRegisterCheckedArgs() {}

  // A call argument a checked ask registered, emitted with its wrap;
  // returns whether it was one.
  tsCheckedArg() { return false; }

  // A call argument, emitted; the override types a bare `:name` by its name.
  tsArgument(arg) { this.expr(arg); }

  // A bound method read (`fn`), emitted; the override casts it to the
  // method's own type.
  tsCastBoundMethod(self, name, fn) { fn(); }

  // A constructed container's membership helper, opened.
  tsMembershipHelper() { this.b.emit(Emitter.MEMBER_IN + '('); }

  // A membership `in` test's key (`key`), emitted; the override checks it
  // against the container's (`container`) key type.
  tsMemberKey(container, key) { key(); }

  // The emitter for one read of an indexing header's iterable, or null.
  tsIndexedReader() { return null; }

  // ── reactive declarations ──────────────────────────────────────────

  // A reactive declaration's type annotation, emitted after its name.
  tsReactiveAnnotation() {}

  // A reactive declaration's annotation, pinned as its cell's type
  // argument.
  tsEnforceType() {}

  // ── schema ─────────────────────────────────────────────────────────

  // The schema type story's module block, after runtime injection.
  tsSchemaStory() {}

  // The schema scope a statement list belongs to, or null.
  tsSchemaScopeOf() { return null; }

  // A statement list's schema scope, placed ahead of its statements.
  tsPlaceSchemaScope() {}

  // A schema declaration's type story, or null.
  tsSchemaStoryOf() { return null; }

  // A schema declaration's story, checked against its scope, and its
  // compiled bodies kept for the behavior object.
  tsSchemaDeclaration() {}

  // A schema declaration's pinned field types, or null.
  tsSchemaDeclarationPins() { return null; }

  // A schema descriptor's recorded word occurrences by spelling, or null.
  tsSchemaWords() { return null; }

  // A schema literal's segments; the override adds the face's.
  tsSchemaSegments(descriptor, schemaName, fns) { return descriptorSegments(descriptor, schemaName, fns, fns.get('adapter') ?? null); }

  // A schema literal's face segment, emitted.
  tsSchemaSegment() {}

  // A schema value's cast to its declared type, emitted.
  tsSchemaValueCast() {}

  // ── components ─────────────────────────────────────────────────────

  // A component binding's type parameters, emitted on its class.
  tsComponentTypeParams() {}

  // A component head's host span and node, recorded; returns them.
  tsComponentHeadSpans() { return null; }

  // A component's type story, walked and kept; returns it, or null.
  tsComponentTypeInfo() { return null; }

  // The member kinds a component's body reads answer with.
  tsMemberKinds() { return new Map(); }

  // A component class's member declarations, emitted.
  tsComponentDeclares() {}

  // A module component's required props, recorded.
  tsNoteComponentProps() {}

  // A component class's constructor declaration, emitted.
  tsComponentCtor() {}

  // A component `_init`'s props parameter type, emitted.
  tsInitPropsType() {}

  // A plainish member's `_init` write target, emitted; the override
  // casts a readonly member's `this`.
  tsInitTarget(m) { this.emitMemberName(m.node, m.name); }

  // A member's value, captured a second time for the face's behavior
  // object.
  tsCaptureBehavior() {}

  // Does a component gate have a face twin to answer its segments?
  tsGateTwinned() { return false; }

  // A gate binding's stash projection type argument, emitted.
  tsGateTypeArg() {}

  // A lookup from a component method's name to its first parameter's
  // type, or null for none.
  tsCallableParamTypes() { return null; }

  // ── render: narrowing ──────────────────────────────────────────────

  // The bare member names the active narrowing claims cover, or null.
  tsNarrowedReadNames() { return null; }

  // A block's narrowing assertions, by form (`statement`, `expression`,
  // `line`, `thunk`, `inline`); returns whether it emitted any.
  tsNarrowGuard() { return false; }

  // What an expression or thunk narrowing guard opened, closed.
  tsNarrowGuardClose() {}

  // The container's emission, wrapped where a branch narrowed it.
  tsNarrowedContainer(name, emitRef) { return emitRef; }

  // ── render: elements and attributes ────────────────────────────────

  // An element receiver: its bytes, and whether a typed surface backs it.
  tsElReceiver(el) { return { surfaced: false, emit: () => this.b.emit(el), valsName: null, hostText: null }; }

  // A render element's tag word, recorded in the intrinsics channel.
  tsNoteIntrinsicTag() {}

  // A property-road key (`fn`), emitted; the override records its span.
  tsPropertyRoadKey(fn) { fn(); }

  // A render pair's diagnostics record, or null.
  tsPairRelationRecord() { return null; }

  // A served value (`fn`), emitted; returns its record, or null.
  tsServedValue(name, fn) {
    fn();
    return null;
  }

  // An attribute key's hover record by its road; returns whether it
  // recorded.
  tsNoteAttr() { return false; }

  // A scratch const's attribute type annotation, emitted.
  tsScratchType() {}

  // A boolean attribute's value (`fn`), emitted; the override checks it.
  tsCheckBoolean(site, grouped, fn) { fn(); }

  // An attribute value (`fn`), emitted; the override wraps a route or
  // quiets an unsurfaced receiver.
  tsAttrValue(recv, routeWrap, keySpan, fn) { fn(); }

  // Arms the route-check helper for an href value that takes one;
  // returns whether it does.
  tsArmRoute() { return false; }

  // An attribute object's directives, moved onto its first pair's line.
  tsRehomeAttrDirectives() {}

  // A merged `class:` key's span, kept for the element's clsx records.
  tsNoteMergedClassKey() {}

  // A render key's intrinsics record (`kind`, the generated offset its
  // answer reads at, and the key's name when the record carries one).
  tsNoteIntrinsic() {}

  // ── render: events ─────────────────────────────────────────────────

  // The event parameter type for a set of events on a host, or null.
  tsEventTypeText() { return null; }

  // The type a listener's handler is cast to, or null.
  tsHandlerCastType() { return null; }

  // The handler (`fn`), cast; returns the cast's generated span, or null.
  tsHandlerCast(fn) {
    fn();
    return null;
  }

  // A member-name handler (`fn`), emitted; the override casts it to the
  // event's function type.
  tsCastMemberHandler(known, site, fn) { fn(); }

  // A listener's head, `<target>.addEventListener('<event>', (<ev>`.
  tsListenerHead(target, keyNode, event, ev) {
    this.b.emit(`${target}.addEventListener('${event}', (${ev}`);
  }

  // An element event key's record.
  tsNoteEventKey() {}

  // A listener parameter's event type, emitted.
  tsEventParam() {}

  // ── render: child components ───────────────────────────────────────

  // A child component use, recorded at its constructor reference's span
  // (`use.span` keeps it for the casts).
  tsNoteComponentUse() {}

  // A child prop key's records (`start` its generated start).
  tsNotePropKey() {}

  // A boolean-shorthand prop with a face span, emitted; returns whether
  // it was one.
  tsShorthandProp() { return false; }

  // A child listener's typed pieces (`known` event type, `receiver`), or
  // null.
  tsChildListener() { return null; }

  // A child prop whose href route-checks, as its props entry; or null.
  tsRoutedProp() { return null; }

  // ── render: blocks, loops and refs ─────────────────────────────────

  // A render loop's item type text, or null.
  tsLoopItemTypeText() { return null; }

  // A block factory's minted context alias and param types, or null.
  tsFactoryTypes() { return null; }

  // A block factory's instance type alias, emitted.
  tsFactoryAlias() {}

  // A loop block's iterable thunk, emitted.
  tsIterThunk() {}

  // A ref's typed write channel (`{ tag, svg }`), armed; or null.
  tsRefTarget() { return null; }

  // A ref's cell write: the cell (`cell`), then its `.value = el`.
  tsRefWrite(typed, site, elVar, cell) {
    cell();
    this.b.emit(`.value = ${elVar}`);
  }
}
