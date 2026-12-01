# Type Architecture

Rip types are recorded, erased, and delegated.

- An annotation emits no JavaScript bytes.
- The compiler records annotation text and spans in side tables.
- TypeScript performs semantic checking and inference.
- Shipping modules are JavaScript plus optional `.d.ts` declarations.
- Editors consume a non-shipping TypeScript face mapped back to Rip.

There is one Rip language, not separate typed and untyped dialects.
Type-free programs pay no runtime or output cost.

**Status:** this architecture is the shipping contract. Open product
directions (optional-parameter strictness, workspace-wide editor
features, render-DSL face positions) live in
[ROADMAP.md](ROADMAP.md), not as missing milestones in this file.

## Two consumers, one program

The compiler serves two TypeScript consumers without changing the
shipping target.

### Shipping declarations

`compile()` exposes generated `.d.ts` declarations for module
boundaries. The CLI writes them only when requested. CI validates the
declarations with external `tsc`.

### Editor face

`face: 'ts'` renders the same program as TypeScript for the editor
broker. This artifact never ships. Every TS-only byte is recorded in
`tsRegions`.

The load-bearing invariant is:

```text
stripFace(TypeScriptFace, tsRegions) === JavaScriptOutput
```

The corpus gates this equality byte-for-byte under every runtime
delivery mode.

## Type surface

Rip supports:

- typed bindings and forwards;
- parameter, rest, default, optional, and destructured annotations;
- function and arrow return types;
- casts with `as`, and `satisfies` checks;
- type aliases and interfaces, with block bodies whose bare-colon members take their type from the indented block beneath them;
- typed class, static, string-named, and prototype members;
- overload signatures;
- typed reactive, computed, and readonly containers;
- schema and model declarations;
- typed component props, members, constructors, and declaration
  companions;
- exported typed declarations;
- type-only imports (`import type { T } from './m.rip'`) and re-exports (`export type { T } from './m.rip'`).

Examples:

```rip
x: number = 5
def parse(input: string): Result
  Result.new input

value = raw as User
routes = { home: '/', about: '/about' } satisfies Record<string, RoutePath>

type Pair<T> = [T, T]

interface Named
  name: string
  nick?: string

class Box
  value: number = 0

export count: number := 0
```

`::` is prototype access. Type annotations use one colon.

`expr as T` asserts: the checker takes `T` as the expression's type. `expr satisfies T` checks: the expression must be assignable to `T`, and keeps its own inferred type — so `routes.home` above is still the literal `'/'`, and `routes.hom` is still a missing member, where a `Record<string, RoutePath>` annotation or cast would widen both. Both operators erase to nothing, bind alike (looser than arithmetic and member access, tighter than comparison), chain in either order, and their type text runs to the first operator or clause keyword (`v = x satisfies T if c` keeps its guard). Each word is contextual: `satisfies = 2` and `{ as: 1 }` are ordinary names. Under gradual checking a `satisfies` is author type information and opens its line; a cast is not.

## Front-end representation

A type annotation is one token to the program grammar and a tree of its own to the grammar's types entry. So is a `type`/`interface` declaration, a generic parameter list, and a schema callable's parameter list. Every TypeScript artifact renders a type from that tree and the source spans (`src/ts/types.js`).

### Lexer

`rewriteTypes` (`src/types.js`, run as a tail pass by `tokenize`) folds
each annotation into one `TYPE` token, each
cast into one `CAST` token, and each `satisfies` into one `SATISFIES`
token. The token carries the type's source text and its exact span,
and the annotation's own tokens ride beside it as its payload
(`typeTape`), renamed where a type reads them differently.

The lexer decides which tokens a type spans; what they spell is the
grammar's to judge. It owns structural decisions:

- balanced generic delimiters;
- annotation boundaries;
- typed-forward versus implicit-object runs;
- parameter/return/class-field positions;
- positioned rejection of unsupported class generic syntax.

### Grammar and side tables

The program grammar shifts the token as one terminal. Its payload
parses first, from the grammar's `TypeAnnotation` entry, so the token's
value is `["type", {}, raw, body]`: `raw` the type's source text, `body`
the type's tree of `type-*` nodes (a name, string, number, literal or
`this` type is its leaf). The grammar is the only judge of type
structure: a payload the entry cannot read rejects at its offending token
with the parser's own message, and the lexer's `explain` names the fix
for the few shapes that message would mislead on (a bare function type
as an arrow's return, an interpolated string, a predicate outside a
return type or on a getter, a signed `readonly` outside a mapped row,
`in` as a type variable's name, a misplaced `unique symbol`, a trailing
comma in type arguments, an unclosed generic, an alias with no type or a member where
it takes a type). Each payload kind is its own start: a return
position's payload opens with a zero-width `RETURNS` (only a return type
may be a predicate, `v is T`), a readonly declaration's annotation with
a zero-width `CONSTANT` (only a constant or a readonly member may be a
`unique symbol`), a def's generic list with a zero-width `GENERICS` and a
component's with `COMPONENT_GENERICS`, a schema callable's parameter list
with a zero-width `PARAMS`, and a declaration's with its head.

Some forms are valid TypeScript in certain positions only, and the
grammar admits each only there. A signature's type
variables (a def, a function or constructor type, a method, call or
construct signature) take `const`; an alias's or an interface's take a
variance (`in`, `out`, `in out`); a component's take neither, since its
faces carry the list on an interface and on a construct signature. Every
type-variable list may trail a comma, a type-argument list never. A
getter returns no predicate (the class model refuses a class getter's)
and a setter's one parameter is never `this`. `unique symbol` is only the
whole type of a readonly member or of a `=!` constant outside a class
body. The analyzer refuses a predefined type (`string`, `number`, …) or a
reserved word as the name of anything that declares a type: a type
variable, an alias, an interface, a mapped or inferred key, a class, and
a component's or schema's binding (`typeNameReason` in `src/types.js`).
What only TypeScript's checker can decide stays its own: a variance on an
alias is valid only when the alias resolves to an object, function,
constructor or mapped type (TS2637), which may sit behind another alias.

In a tolerant (editor) parse the payload instead keeps its raw
text and the body `["none", {}]` and the rejection is recorded. That
type reads as `any` on every face, an unread generic list drops, and an
unread `type`/`interface` keeps its name over `any`, so the declaration
degrades alone; an alias being typed keeps to its own lines, so the rest
of the buffer keeps its face (`test/lang/types.test.js` pins it).

A rule that erases the annotation (a typed declaration, a return type)
records its span under a semantic role such as `annotation` or
`returnType`; the role's `childNodeId` names the annotation's value,
which the parse result's `entryValues` holds (`stores.entryValue`). The
shapes that keep the annotation in the tree (a typed parameter, a cast,
a `satisfies`, a bodiless signature's return) hold the value in their
annotation slot. Every TypeScript output renders a type value through
`renderType` (and a declaration through `renderDecl`): the tree gives the
structure and each leaf's span its spelling, the source between child
spans keeps its punctuation with its trivia folded, and Rip's spellings
lower at their leaves (`yes` → `true`, a single-quoted string literal
double-quoted). The renderer records each word's offset as it writes it
(`typeRendering`: every leaf, and each word a gap copies), so the
face maps every type word from the write, never by matching the
rendered text. Nothing re-reads type text: the `typeof` reads and the
type-only import elision read the tree's name leaves, and `raw` is read
only for the name of a declaration a tolerant parse could not read.

## Back-end artifacts

### JavaScript

JS emission drops type text. Erased spans receive honest cover or
zero-width mapping rows; the emitter never invents a generated
location for bytes that do not exist.

Imports erase at two depths. A binding used only in type positions elides from its clause automatically, but the statement survives — every binding erased leaves a bare `import 'mod'`, because the emitter cannot know the module carries no side effect the program needs. `import type … from …` is the author supplying that knowledge: the whole statement erases from the JS, module load included, and rides the TS face as written. The keyword is contextual under TypeScript's lookahead rule — `type` followed by `{`, `*`, or an identifier that is not `from` opens a type-only import, so `import type from 'mod'` (a default binding named `type`) and `import { type } from 'mod'` keep their plain readings. Only the statement form exists; an inline `import { type A, B }` or `export { type A }` is rejected at the keyword, with the statement form named. `export type { … } from …` is its mirror for a facade that publishes another module's types: the statement erases from the JS whole, so the module is never loaded for it, and the face and the shipped declarations keep it as written. Only the brace selects the keyword — `export type Name = …` is a declaration and `export type = 1` a binding named `type` — and the source is required: a local type exports at its own declaration, so there is no `export type { T }`.

### Declarations

`src/ts/dts.js` renders exported/module-visible declarations. Untyped
files requested as declarations produce the trivial valid surface.

### TypeScript face

The normal emitter renders annotations, casts, declarations, overloads,
reactive containers, schema intrinsics, and component types through
TS-only regions.

`src/ts/types.js` owns the one type renderer and signature rendering, so
the face and declarations cannot drift in structure or spelling.

## Ownership boundary

Rip owns:

- recognizing and spanning type syntax;
- erasure and byte identity;
- side-table roles and bidirectional mappings;
- `.d.ts` and TypeScript-face rendering;
- structural diagnostics;
- translation between Rip and generated positions.

TypeScript owns:

- semantic type checking;
- inference;
- assignability diagnostics;
- hover, completions, definitions, references, rename, signature help,
  and semantic tokens.

TypeScript is an external tool, never a compiler dependency. The editor
package carries the pinned TypeScript/`tsgo` toolchain it brokers.

## Reactive containers

A state exports its container, not an unwrapped snapshot:

```ts
{ value: T; read(): T; touch(): void }
```

A computed exports its `value` readonly and carries no `touch` — it has
no notify seam at runtime.

`read(): T` is the structural brand shared with the runtime's container
detection, preventing an ordinary `{value: …}` object from satisfying a
binding-container slot.

`touch` is the writable container's notify seam, which a bind into a
chain calls because a nested write changes no container identity. A slot
that holds a container rip minted — a module reactive, `rest`, a
component's own `:=` member — spells it `touch(): void`, so a consumer
holding that container calls it unguarded. A slot that ACCEPTS a
container from elsewhere — a prop, a bind channel — spells it
`touch?(): void`, because the sharing contract admits a caller-supplied
`{ value, read }`, which the runtime treats as a container but which has
no `touch`.

Typed initializers are checked without changing runtime bytes.

## Schemas and models

Schema descriptors project into:

- output and input shapes;
- validation/schema constructor types;
- model data/create companions;
- query, CRUD, scope, and relation surfaces;
- callable `this` types;
- enum and union outputs.

A derived binding (`UserPublic = User.pick('id', 'email')`) gets a type companion under its own name, so it can be annotated and re-exported like any declared schema. The companion is the resolved shape, projected by the same folder the browser bundler uses, so a derivation types as what the runtime builds. The projection is conservative exactly where it cannot know the shape: an unknown base or dynamic keys yield no companion rather than a guessed one, and the binding keeps the type its algebra call infers. A `:mixin` base is not such a case — `derive` refuses only `:union` and `:enum`, so a derivation from a mixin is a plain `:shape` and takes its companion like any other.

Runtime delivery and type rendering are separate: using schema syntax
delivers the runtime machinery while the TS face and declarations carry
the static contract.

The names those runtimes inject are typed beside the runtime table, in `src/ts/runtime-types.js`, as the reactive and stdlib names are, with signatures read off schema.js and orm.js: `schema.sequence` reads with no argument, clears with `null`, and sets a name with `start` as its one option; `schema.transaction` takes the block alone or options first, with `on` the one option it reads itself; `schema.connect` and `schema.setAdapter` speak Adapter Contract v2's floor; `SchemaError` constructs and narrows to the error the validator throws, issues and all. The aliases those signatures name (`__RipAdapter`, `__RipSchemaIssue`, `__RipSequence`, and their kin) are declared beside them, in the runtime's declaration a face imports, and the editor shows them under plain names (`Adapter`, `SchemaIssue`). `__schema` returns `unknown`: a named declaration casts its result to its type story wherever it is written — at module scope, where the aliases emit at the program's top, or inside a function body, where they emit at that function's top under the schema's own name, block-scoped — so only an anonymous schema value, which has no name to type, meets the open return. A declaration that rebinds an enclosing scope's name rejects positioned, as a second declaration in one scope does, and so does a named declaration in a parameter default, which sits where no scope's aliases are visible. An injected name the table does not type arrives as `any`, and `rip check` tells a strict project so in the words it uses for an untyped import — the runtime named, every such name listed, the first use located — because the remedy is a table entry in the rip checkout, never an annotation in the project. The compiler records each free reference to an injected name at emission (`runtimeRefs`: a key, a member, a parameter, or a schema callable's own parameter spelled like the name is not one), so the note scans no generated code.

The same signatures are the declaration beside each typed runtime, `src/runtime/<key>.d.ts`, generated by `bun run decls` and byte-gated, and they are what a face reads: the editor and `rip check` build faces that import each runtime, so the import resolves to that declaration, and a direct import of the runtime's JavaScript (`import { registerCoercer } from '../../src/runtime/schema.js'`) receives the same types; a face that inlines a runtime asserts the same signatures, and nothing a program can see differs between the roads. The module's other exports, which no program receives injected, take their signatures from `src/ts/runtime-exports.js`, a companion the generator merges; each export has exactly one owner, and the generator refuses an export neither names and any signature spelling `any`, so an open value is `unknown` and a declaration never carries an unchecked name. A brace body lays out one member per line, and a declaration spanning lines stands as its own paragraph while one-line declarations stay packed, so a change to one signature reads as one line in its own hunk. The extended tier checks each runtime's JavaScript against its declaration with tsc, in both senses: the implementation satisfies every declared shape, and every export is declared. What JavaScript inference cannot prove, a literal narrower than its base type, the declaration does not claim: `SchemaError` narrows to `Error` with its issues, not to a `name` of `"SchemaError"`, and `__readonly` returns the frozen cell its implementation builds, not its argument.

## Components

Component type rendering has one shared owner:
`src/ts/components.js`.

It produces:

- TS-only class member declarations;
- required, optional, and bindable props;
- constructor and inherited-element surfaces;
- the same-name companion interface;
- `.d.ts` component declarations.

The face and declaration paths consume the same model.

A component's name at a USE site hovers the component's signature — `component Button` (`… extends input` when it forwards onto a tag) with the author's props in value-first spelling. tsgo's raw answer there is the construct signature over the lowered props surface; the editor re-dresses it (`presentComponentSignatureHover`): bind twins, the minted children slot, and the extends passthrough out, container unions collapsed under the same brand check as the reactive-cell presenter, a required prop's intersection group folded back as a required row. An import-bound use answers identically through tsgo's alias dress. The signature renders in a `rip` code fence — the extension's own grammar colors it the way the source reads — with no TS semicolons on the rows. A prop KEY at the use site answers the same vocabulary (`presentPropSlotHover`): the slot's bind-container arm collapses under the brand check, so `outline:` hovers `(property) outline?: boolean | undefined` — the trailing `undefined` is tsgo's optional-property convention, kept so these keys hover like every other optional property.

**Children and `slot`.** The projection channel is typed as what the runtime delivers. A child body arrives as the DOM the parent built — one element, a `DocumentFragment` for several, a `Text` node for inline text — and no body leaves the key absent; an explicit `children:` prop may pass any value, which `slot` renders as-is when it is a `Node` and as text otherwise. So the props and instance surfaces declare `children?: Node | string | number | boolean | null` — the runtime's own admission, the shape `ReactNode` and Solid's `JSX.Element` take — and a parent passing an object where a node belongs is a type error. The face names the union through a per-module alias, `__RipChildren`, that the editor scrubs to `Children` and that carries the explanatory sentence as its doc, so `slot` hovers `(slot) children?: Children | undefined` and the name expands one hop behind; the shipped `.d.ts` spells the union inline, self-contained, and because the union names `Node` (and an `extends` surface names `HTMLElementTagNameMap`) the file opens with `/// <reference lib="dom" />` — it declares its own lib dependency, so a consumer compiled with the language lib alone still resolves every name it uses; a declaration file naming no DOM global carries no directive. A component that declares `@children: T` owns the key and answers `T`. Booleans render as their text (`String(true)`), which is why `boolean` is in the union; a runtime that rendered them as nothing would drop it.

**An optional member keeps its marker.** `@label?: string` hovers `(prop) label?: string | undefined` at its declaration, at a bare read, and at a `@label` sigil read — tsgo's own display for an optional member under strict, the marker beside the absence arm, the same form a `:shape` field's `age?` takes (a `:model` field's column is nullable, so its row property is `age: number | null`, never absent). The face declares the instance member required (its cell is always assigned in `_init`; the optionality lives on the props type), so the `?` the author wrote survives only in the kind record the emitter writes, and the editor re-emits it from there rather than reading it off tsgo's head.

A component body has two kinds of name. The names it declares — state, computed, readonly, methods, gates, and props at their reads — resolve bare, and `@name` is the same read spelled through the instance: it never shadows, so it is the spelling to reach for when a local carries the member's name. The names it is provided — `stash`, `router`, `params`, `query`, and under `extends` the `rest` view of the undeclared caller props — appear nowhere in the body, so they take the sigil alone: `@stash`, `@router`, `@params`, `@query`, `@rest`. The runtime fields never resolve bare because they are not members; a bare `rest` inside an `extends` component is rejected by the emitter, while a local the author binds as `rest` is their own name and stays bare. A caller may pass an undeclared key a value or a reactive name (`Btn disabled: busy`): the props surface admits either, and the name's container may hold `undefined` as the value may; a read of the view answers the value and tracks the name, so `@rest.disabled is true` and `@rest.id ?? mint()` mean what they say however the caller spelled it. A declared prop with a default is the one slot whose container holds the value alone: its default fills an omission, a caller's `undefined` reaches the member past it, and a caller-supplied container that may hold `undefined` is refused, since the member reads as `T` inside. The refusal is stricter than the runtime, and stands: the runtime admitting a cell it would then read past the default is the same lie under another name. The view is also never assigned: it reads through the map the runtime forwards from, so the emitter rejects every write that reaches it — `@rest` itself, any chain rooted there, and the same shapes inside a destructuring pattern; a value the caller should see is set on the element in render or declared as a prop. The view is typed as the tag's passthrough object — each attribute under its own spelling, typed through the tag's DOM interface, plus the `data-`/`aria-` templates, never a catch-all — named on the face through a per-tag alias the editor shows as `Rest<tag>` and spelled inline in the shipped declarations, so `@rest.disabled` on a `button` is `boolean | undefined` and hovers `(rest) rest: Rest<button>`.

`extends` names a host, and the host may be a component the module binds or imports as well as a tag: the Drawer's `Popup = component extends Dialog.Popup` forwards the caller's undeclared props onto the first class-scope construction of `Dialog.Popup` in its render, spread into that construction's props ahead of the line's own keys, and a later update to a rest key reaches the host through its own prop updater — a declared prop of the host writes the member, an undeclared one rides on to the host's rest, and a key the line itself passes is the line's. The tag form keeps the same rule: an attribute the element's own line sets, its selector's `id` included, is never written from rest, whether the caller's value is fixed or reactive; listeners are not keys, so the line's and the caller's both run, and `@rest` still reads the caller's value, so a line that wants the override spells it (`id: @rest.id ?? mint()`). The props surface says the same: a key the host line sets is left out of it, on both hosts, unless the body reads it back through `@rest.<key>`, so `DialogTrigger type: 'submit'` is refused at the keyboard rather than dropped at the element. Two keys merge instead of shutting rest out, in two modes decided by whether the body reads the key back. In automatic mode, the default, a tag host's `class` write ends with the rest view's `class` read, so the line's classes and the caller's both hold, and its `style` merges by key, the caller's keys the line does not set written alongside the line's; each write is an effect even when the line's value is static, since the caller's may be reactive or arrive through an update, and a rest write touches the view. A style key both sides set is refused, never resolved by precedence: a literal line style has known keys, which the props surface subtracts from the caller's object (and a string, which merges by no key, is not admitted there), while a computed line style is checked at each write by the runtime, which throws naming the part and the key. Manual mode is entered by reading: a body that reads `@rest.class` owns the class list, with no automatic append, and one that reads `@rest.style` owns the style object, with no merge and no shared-key check, since it is negotiating keys on purpose. A component host follows the same two modes on the value its line passes down: in automatic mode the wrapper passes `class` as the line's list with the caller's appended and `style` as the runtime merge of the line's object with the caller's, re-pushed through the updater effect on every rest write, and the host then merges that one value with its own line as it does any caller's; a body that reads the key back passes exactly what it spells. In both modes the surface admits `class`, `className`, and `style` on every extends component: a tag host's surface carries them, a wrapper's inherits them through its host's, and a wrapper's literal line style subtracts its own keys the way a tag host's does, while the host's line keys stay the host's to refuse at its write. `class` and `className` are one key in the rest map, so a caller's `className` reaches a `@rest.class` read and the merge alike. This is delegation, never inheritance: nothing of the host's body is visible in the wrapper, no member is overridden, and the wrapper's class is not a subclass of the host's. The props surface is the wrapper's own props intersected with the host's less the keys the wrapper declares (their bind twins and `children` included), spelled through `ConstructorParameters<typeof Host>` and distributed over the host's required-prop arms, and `@rest` holds that object. A render that never constructs the host at class scope is rejected as the tag form is; so is a component extending itself.

**`asChild`: the projected element is the host.** A caller of a tag-extending component may pass `asChild` (the boolean shorthand of `asChild: true`) with exactly one element as the body, and the component renders that element as its host instead of creating its tag: the host line in `_create` reads `this._asChild ? this._adoptChild() : document.createElement('button')`, every line after it writes to whichever element the fork chose, and the slot's append is skipped, since the slot is the host. So the line's attributes and listeners, its `data-part` stamp, the `ref:` on the host line, the setup effects, and the caller's other undeclared props all land on the projected element, under the extends rules unchanged: a key the line sets is the line's and rest never writes it, a listener the line adds and one the caller passes both run, and a `class` from rest replaces the element's own, so the element's styles belong on the child. A `style` object on the line replaces the child's as well, since the style writer remembers one object per element. A component child qualifies through its root element; text, a fragment, the comment a failed child leaves, or no body throws at mount naming the part. `asChild` takes `true` or nothing and is fixed at construction: a container or any other value is refused there, an update is refused, and it is never written as an attribute. It rides the rest map, so a wrapper built with `extends Dialog.Trigger` forwards it to the part it constructs and the part that binds the tag consumes it, and the props surface of a tag-extending component carries `asChild?: boolean`, which a wrapper's surface inherits. A declared prop named `asChild` on an extends component rejects at compile, as `rest` does, and a member named `_asChild` collides with the runtime's slot. Under HMR a rebuilt child hands its new root to the part above it (docs/HMR.md).

**A component named through a member path.** A tag, an `extends` host, and an accept provider each take a member path as well as a bare name: `Menu.Popup side: 'top'`, `component extends Dialog.Popup`, `accept open from Dialog.Root`. The path is plain property access rooted at an identifier, any depth, and its leaf is a component name; a lowercase leaf is a member read, never a tag, and `this` roots no path. The root resolves as a bare tag's name does, so a module namespace serves its parts behind the qualifier (`import * as Menu from 'rip/ui'`, or `export * as Menu from './menu.rip'` re-published by a package entry), a tag constructs through an object or a class static holding a component the same way, and a root bound nowhere rejects at compile naming the path. A host or a provider named through a path must root at an import: their types reach the declaration file through the path, and a declaration file carries imports and the module's own components, never a plain value, so a path rooted at a module binding rejects at compile. The lowering constructs through the member (`new Menu.Popup({…})`), the child's failure comments and the extends record carry the dotted text, and the runtime is unchanged: the context walk matches the class the member holds. On the face, the accept indexes `__offers` through the path (`typeof Dialog.Root`), the host is referenced through it, and each segment maps to its own bytes, so the part's name hovers the component's signature under its own name, defines into its module, and takes the token a bare tag takes, while the qualifier takes the namespace token whether it is a module or an exported object of the declaring module's own components (the compile records such objects as `partNames`, beside its `export * as` names, and the editor corrects tsgo's readonly-variable token from that record); the qualifier's hover stays what tsgo says it is — a module, or the object's type. A tag whose target is no component is the face's report, not the emitter's, since the emitter cannot tell what an import holds: tsgo's construction diagnostic (TS7009 under strict, TS2351 for a value with no construct signature) re-anchors on the tag's own bytes as `'Menu.Trigger' is not a component, so it cannot be rendered as one`, through the sites the emitter records (`componentUses`); gradual holds TS7009 with the rest of the implicit-any family, and the runtime reports the failed child at mount.

**`offer` and `accept`.** An offer is a state declaration and nothing else, `offer open := false`, so every offered value is a writable container. `offer` opens a declaration the way `export` does, so it takes an annotation like any other state, `offer @side: Side := 'left'`, and an unannotated one types from what its initializer spells. An accept names the component it reads from, `accept open from Dialog`, and lowers to `getContext(Dialog, 'open')`: the runtime answers from the nearest ancestor that is an instance of that component and passes over a nearer one offering the same key, and a read with no such ancestor, or one naming a member that ancestor does not offer, throws at mount naming both. The calls underneath are callable from source and read the same way, `getContext(Provider, key)` and `hasContext(Provider, key)`; a read by key alone is refused at the call. A source call is typed by the runtime table as the accept is: the provider is a component, whose instances carry the record (`__RipProvider`), the key is one it offers, and a read answers that member's container (`__RipOffers<P>[K]`), so a provider whose instances carry no record, a plain class included, is refused on the provider argument and a key the record lacks on the key, in the checker's words; `setContext` takes a string key, the offered names being the key vocabulary. The lowering's own read is the same call, and its copy of a miss folds into the declare line's one report. Under HMR the walk also matches on the definition's `__hmrId`, since a swap re-points living instances one at a time and a part rebuilt before its provider names the next class. The provider is any binding that holds the component, so an alias provides as its original does (`Drawer = Dialog`). The accepted member's type is the provider's own offered member. Every component's face and declaration carry a TS-only `__offers` record, each offered name with the container an accept takes and empty when it offers nothing, and an accept indexes through it: `NonNullable<InstanceType<typeof Dialog>['__offers']>['open']`. It indexes what the provider OFFERS rather than what it has, because a member the provider merely carries is the miss the runtime throws on. The record is declared on every component because the class's `_`-prefixed slot signature would otherwise answer a missing one as `any`, and it is optional on the companion interface so a hand-built value owes none; a `__`-prefixed user name rejects at parse, so the key is never an author's. A miss is reported once, on the accept's name, in the runtime's words: `Part offers no 'open'`, or `'Plain' is not a component, so it offers nothing to accept` (`mapTsDiagnostic`). The provider's name is a reference wherever the face spells it, in the lowered read and in the member's type, and each carries the span the author wrote after `from`, so the component renames and navigates through it. `rip check --public` does not count the record: each entry repeats a member already counted.

## Intrinsic element typing

The render DSL's element positions are tsgo-native typed positions in the face — checking, completions, and hover happen at the lowering's OWN source-mapped bytes, through generated per-tag surfaces (`src/ts/dom-types.js`) and TS-only receiver casts. Nothing shipped changes: every added byte is a tsOnly region, held byte-identical by the strip gate.

**The surfaces.** Per used `(tag, namespace)` the emit tail declares `__RipAttrVals_<tag>` (the attribute-values interface: the names `attributeNamesFor` accepts, values below, `data-${string}`/`aria-${string}` template rows, shared `__RipGlobalAttrVals`/`__RipSvgAttrVals` bases) and `__RipEl_<tag>` (the receiver surface: generic `setAttribute<A extends keyof Vals & string>(name: A, value: Vals[A])`, name-constrained `toggleAttribute`/`removeAttribute`, `addEventListener` with the typed event-map overload plus a `(type: string, …)` overload admitting custom events, and the writable property members the lowering assigns — `className`, `value`/`checked`, the `innerHTML` family). Each render branch casts its element receiver `(el as __RipEl_<tag>)` TS-only; branch keys own exact mapping rows (rerouted through the primitive channel where they were interpolated), so a diagnostic lands on the author's key or value bytes and completions answer at the word's own position. `test/lang/dom-types.test.js` locksteps the surface vocabulary against `src/dom.js`; `test/spawn/tsc/dom-surfaces-tsc.test.js` locksteps every tag's declarations against the pinned lib; `test/spawn/tsc/dom-typing-pins.test.js` pins the tsgo mechanics the design stands on.

**Value policy.** The property roads are STRICT — the DOM property's own type (`value: 42` on an input is a number into a string property; v3 parity). The setAttribute road is the property type WIDENED by `| string` — attributes are string serializations, so `width: '400'` passes while `alt: 42` still errors; a name with no matching property is plain `string`. The widening is a policy with a stated cost: any string passes any attribute (`maxlength: 'abc'` checks — the road admits serializations, not their grammar). SVG attribute values are uniformly `string | number` (the DOM-side properties are readonly `SVGAnimated*` objects — their types describe the live object, never the serialization written), names matched verbatim (case-sensitive); `class` and `style` are the two exceptions, typed as on HTML since both write through the runtime on either namespace. `class`/`className` positions take `__RipClassValue | __RipClassValue[]` — the clsx vocabulary MINUS `number`, which the runtime's `__clsx` silently drops (the one entry that types the merge road rides the components runtime's `types` assertion). Template keys value `string | number | boolean`. `style` positions take `__RipCSSProperties | string` — the object form is the declaration vocabulary, lib.dom's `CSSStyleProperties` less the live object's own members, camelCased, with `--custom` template keys; the editor shows the alias as `CSSProperties`. Values are written as given — the runtime appends no unit — so the type admits a number only on the unitless properties and as `0` anywhere: `fontSize: 14` is a type error where `lineHeight: 1.4` and `margin: 0` check. Every `style:` value leaves the setAttribute road — a browser would stringify an object — for the runtime's `__style(el, value)`, which sets a string as the attribute, writes an object by key clearing what the last object set, and removes on null; the value checks through the scratch const's annotation as on the absence fork, and the key's hover reads from a typed record.

**Absence removes on the attribute road.** A value that reaches `null` or `undefined` REMOVES the attribute instead of serializing into it, so `aria-busy: @loading` on an absent optional prop writes no attribute rather than the string `undefined`. Every attribute value the road cannot prove non-nullish by its spelling — anything but a quoted string, a number, a boolean literal, or an interpolation — emits through a scratch const that forks on `== null`: a fresh element declines the set, and an updating effect removes. The value still checks, at that const, against the attribute's own type widened by `| undefined` — the spelling rip code uses for an absent value — and reaches `setAttribute` already narrowed. The runtime removes on `null` too, which the type does not invite: a nullable value says so with `?? undefined`. An attribute whose own DOM property is nullable (lib.dom declares `role` as `string | null`) keeps that arm, since it is the attribute's and not the road's; the check therefore anchors on the author's bytes and the road's admission is the same `propertyType | string` as ever. The test reads the value's spelling alone and never the face's own wraps, so the JS emission and its TS face fork identically. FALSE is not absence: `aria-expanded: @open` writes `aria-expanded="false"` when open is false, because a false ARIA state is a state and not a missing one — `or undefined` is how an author asks for removal on any falsy value (`data-open: @open or undefined`), and a bare boolean-attribute shorthand is how one asks for the boolean-attribute road.

**One spelling.** An attribute answers to its own name and no other — the HTML spec's (lowercase), and SVG's (verbatim, case-sensitive). A DOM property's camelCase name is where the attribute's VALUE type is read from (the CAMEL bridge, shared with the extends-props surface: lib.dom carries no `readonly`, only `readOnly`), never a second key an author may write, so one attribute cannot be spelled two ways across a codebase. `readOnly:` is not an attribute name and rejects; `readonly:` is the name, and types `boolean | undefined` through the property. `for:` is likewise the name, typing through `htmlFor`.

**A name the vocabulary does not hold is the SURFACE's rejection, on every road.** `readOnly` inline, `readOnly` on its own line under the element, `readOnly:`, and `notAnAttr:` all reach `setAttribute` and all fail against the tag's name union — a diagnostic beside the file's others, never a compile refusal, because emission asks no name question on the untyped road either (`= someUndefinedName` compiles to a runtime ReferenceError). The own-line word is an attribute of the enclosing element whatever it spells, exactly as the inline word is: a tag word there is a child element and an in-scope value is text, and a bare word that is neither names no custom element either (the platform requires a hyphen), so reading it as an element would build a DOM node no face can see out of a misspelling. tsgo's own report names the whole union with the wanted spelling elided, so the emitter records the tag, the name, and the nearest spelling at the key's own bytes, and the mapper reads the claim back from that row: a case fold answers certainly (`readOnly` → `readonly`), a near miss within two edits answers once, and a tie or a distant best declines rather than guessing. The absence road's scratch const indexes the tag's value surface by the same name, and tsgo reports that miss too (TS2339 on the same span); the mapper folds that echo into the row's one report.

**Events.** The handler casts carry the event's real function type with `target`/`currentTarget` claimed as the HOST element (RULINGS.md — the re-ruling superseding `any`-by-design): a literal `(e) ->` handler's param types contextually, a named method checks against the event's function type at the binding AND types its own declared bare param through the render walk's tag record (a method serving several hosts claims their union; an unknowable host stays `any`). A custom event name is legal DOM (src/dom.js) — it rides the string overload, its literal handler's param takes contextual `any` (quiet under `noImplicitAny`, no claim), and no did-you-mean exists for event names (a misspelling IS a legal custom event). The event WORD hovers the handler's event type from the compiler's intrinsics record (its face position is the listener call's string literal — no symbol): `(event) @click: HTMLElementEventMap['click'] & { target: <button>; currentTarget: <button> }`; on a component the word serves the bare map entry, while the handler's casts claim `target`/`currentTarget` as the element the child inherits through `extends` (the child's `__host` record, `{ el: <tag interface> }`, or `{}` for a child with no host, where the index is a miss the mapper words as the listener having no element — a child notifies its parent through a callback prop); a custom name serves `(custom event) @saved: any` on a component as on a native element, since a host document may read its own spellings.

**Refs.** Both ref roads wrap the cell bytes in a TS-only `__ripRefCell('<tag>', …)`/`__ripRefCellSvg` call whose declared constraint admits exactly the cells that can hold the tag's element — v3's nominal trick carried whole, plus two arms v4 blesses by ruling: `V = any` and the documented `el := null` idiom. A rejected cell draws TS2345 anchored on the cell's own bytes; the write checks against the wrap's return (the tag's element, nullable — teardown writes null, so a non-nullable cell rejects). Featureless lib interfaces (`HTMLSpanElement`) are type-identical to their base and admit AS the base — the same admission v3's checker makes.

**Owner-acknowledged semantics** (documented, not defects):

- A BOOLEAN attribute admits `boolean | undefined`, not any truthy value. The road lowers to `!!expr` / `if (expr)`, which would take anything, so the author's own expression states its type through a TS-only `satisfies` — a string or a length rejects (TS1360) on the row that wrote it, and the shipped bytes are untouched. The looser reading is a spelling away and says what it means: `disabled: @items.length > 0`.
- Removal on a falsy value is spelled with the absence it produces. `data-open: @open or undefined` writes the truthy value itself, and `aria-invalid: !!errors.field?.firstName or undefined` writes `true` for an error STRING rather than the message. `!!expr` alone is not that spelling: it reaches `false`, which the road serializes. The value checks against the attribute's own type at the scratch const, `| undefined` for the remove arm.
- The merge-road `class:` key has no generated bytes of its own (the pair dissolves into one `__clsx` call), so it answers from the compiler's record — the same answer the unmerged spelling gives, because a selector class on the tag does not change what the key means.
- Selector-token words (`div#id.class`) live inside one lexer token — no per-word rows; grammar-validated, hover forgone.
- A `<=>` bind checks the direction that can be wrong: the write-back listener carries the event's real type with the host claim, so `cell.value = e.target.value` checks against the CELL and a number cell bound to a text input rejects on the bind's own row. The cell→element write stays unchecked — the DOM coerces on assignment, and the element receiver there is a scaffold local.
- A misspelled key's error lists the constraint union (TS2345) — argument positions carry no did-you-mean; the extends-props road (an object-literal position) keeps its TS2561 suggestion.
- Unknown-lowercase-with-args stays a call (TS2304, unrewritten — the standing divergence); a bare misspelled attribute rejects at compile (above v3, which shipped the markup silently).
- `data-*`/`aria-*` admit any suffix by design (v3's admission): `aria-labl` passes.
- A 2+-parameter literal handler keeps `as any`, so the CALL is forgiven — arity forgiveness is legal Rip by design (v3 rejects it). The cast lands on the arrow, not inside it, so under strict the surplus parameters still draw TS7006 for want of a contextual type.

## Typed routes

Route checking is a discovery/compile split, like the stash: the editor server and `rip check` discover the project's route tree (`appRoutesFor` in `packages/vscode/src/mirror.js` — the fixed contract `<root>/app/routes`, walked under the same project-root anchor as the stash), and the compiler takes the answers as the pure options `routesUnion` and `routeParams`. The walker re-implements `buildRoutes`' conventions in pure JS; the differential test in `packages/app/test/routes-discovery.test.js` is the drift guard.

The union is TS text over the routable files: statics as string literals, dynamic segments as `${string}` template holes, `[[optional]]` segments contributing both expansions, and catch-alls contributing their bare prefix and a `${string}` tail — the two shapes the runtime matches, so a root catch-all admits every `/`-leading literal; that is the author's routing decision, and hover shows it as `/*rest`. A `_404.rip` not-found page contributes nothing: it is where an unmatched navigation lands, not a route, and only its directory's dynamic segments type its `@params`. Zero members — no routable files — leaves checking **unarmed**, never `never`, which would reject every literal.

Three surfaces check against the union, and the gate is **syntactic**: only a value that is syntactically a `/`-leading string literal or a `/`-leading interpolated template wraps in the TS-only `__ripRoute(...)` helper (declared at the emit tail). Anything dynamic — a binding, a computed expression, a template opening on an interpolation — and anything external (`https:`, `mailto:`, `#frag`) passes by construction, never by inference. What the check judges is the literal's **path part** — the text before the first `?` or `#`, a template's holes intact — so `'/cart?page=2'`, `"/orders/#{id}#items"`, and `'/?template=#{name}'` pass when their paths are members, and `'/cartz?page=2'` fails exactly as `'/cartz'` does, with the suggestion keeping the query (`Did you mean '"/cart?page=2"'?`). The parameter type is one spelling for all three surfaces (`routeArgType` in `src/ts/components.js`): a `const` type parameter binds the argument's literal type, a conditional strips the tail and tests the path against the union, and a valid path answers `union | literal` rather than the literal alone — tsgo's string-literal completions read the parameter type at the literal being typed, and the literal alone would offer itself back and nothing else.

- Intrinsic `<a href:>` — both the plain and reactive attribute branches.
- A child component's `href:` prop — keyed on the prop NAME, because a component's tag is invisible cross-module; the value emits once, in the constructor object (inside its `__prop` cell when reactive), and wraps there.
- `router.push` / `router.replace` — via the ambient router type (`routerAmbienceType` in `src/ts/components.js`): `Omit` the two members and re-add them in method syntax with the same `const P` conditional the helper's parameter carries. The conditional is the mechanism, not the reading: the editor's hover on `@router` presents both members with the route union as their parameter (`presentRouterHover`), the way tsgo prints the resolved parameter at a call site. Not a generic `Router<R>` (arrow-typed properties make the instantiations mutually unassignable under strictFunctionTypes) and not an intersection (which unions the overloaded parameter). The barrel's accessor is a fourth receiver for the same check: `currentRouter().push` / `currentRouter()?.push` (and `replace`), with `currentRouter` the module's own value import from `'rip/app'` under whatever local name the clause gives it. The package's `Router` types those members on plain `string`, so there the literal wraps in `__ripRoute(...)` like an href. The gate stays syntactic: a bound handle (`r = currentRouter(); r?.push(...)`), a parameter shadowing the import, or the same name imported from anywhere else lands on the permissive signature.

Diagnostics anchor where tsgo anchors the construct the lowering mimics, through one mechanism: the `routeWraps` channel. The emitter records a key/value generated-span pair per checked surface — the pair's KEY for the two attribute surfaces (a JSX attribute's anchor, and the anchor every other mistyped attribute in the render DSL reports on: a render pair's relation site re-anchors on its key the same way, see `test/audit/RULINGS.md` § Diagnostics), and NO key for a `push`/`replace` argument, whose mismatch stays on the literal, a call argument's anchor and the bytes a suggestion proposes to replace. `mapTsDiagnostic` re-maps a diagnostic covering exactly a keyed value onto its key; an unrecorded call — an array's `.push`, route-membered element type or not — can never match, and an error interior to a recorded value (an interpolated expression's own defect) keeps its exact position. A mismatch on a recorded value also names the nearest STATIC route within two edits, in the words tsgo's own annotation form uses (`Did you mean '"/cart"'?`); a template argument and a dynamic member are never measured. The same recorded spans are completion's gate: a string slot is route-constrained exactly when its face offset sits inside a recorded value, never inferred from the labels tsgo returns. A member initializer (`nav: RoutePath = '/orderz'`) lowers to a write the author never spelled (`this.nav = …`); the emitter records that write's left-hand side beside the member's name (`memberInits`), and a diagnostic standing on exactly that side lands on the NAME — where tsgo anchors a declaration's own mismatch, and where the same annotation on a local lands already.

The ambient `RoutePath` alias (the union under a public name, for data-driven hrefs like a nav array) injects only when the module references the name and neither declares nor imports its own — a user's `RoutePath` always wins. Route files with named params get `@params` tightened to their exact shape (`{ id: string }`, optionals as `page?: string`, catch-alls as `rest: string`), by exact file identity; every other file keeps `Record<string, string>`.

Gating mirrors v3: router and `@params` typing require a discovered stash; href checking and `RoutePath` work stash-free. The escape hatches are the ordinary ones — a `string`-typed binding or an `as string` cast — and the CLI's pin-pass recompile receives identical route options through the same memo as the main pass.

## Typed source handles

`@stash.source(path, key?)` answers a typed handle: the ambience splice (`stashMethodsType`, `src/ts/components.js`) instantiates the package's `StashMethods` at the StashData-projected shape, whose keyed overload answers `SourceHandleFor<D[K]>` for a top-level key (a keyed family's element type, anything else `NonNullable`d, with the handle re-nulling as `value: T | null`); any other string — dotted paths included — stays legal on the permissive overload and answers the untyped handle.

The strict check lives in a THIRD home, because the obvious two can't hold it: the template-literal constraint that separates a dotted path from a typo is unspellable in Rip source (structured types carry no template-literal types), and inlining it into the ambience as an anonymous type literal echoes its `import(...)` splices on every `@stash` hover — the leak the `__ripAmbientStash` indirection exists to prevent. So it rides the same construction as route checking: the emitter wraps a SYNTACTIC string-literal first argument of exactly `@stash.source(...)` — or of `currentStash().source(...)` / `currentStash()?.source(...)`, with `currentStash` the module's own value import from `'rip/app'` — in the TS-only `__ripSourceKey(...)`, declared once per module at the emit tail with the constraint `(keyof __RipStash & string) | \`${keyof __RipStash & string}.${string}\`` — a module-scope declare renders in no hover. A typo'd key (flat or dotted-under-a-typo'd-prefix) errors at the literal; a legal dotted path matches the template arm and stays untyped; a dynamic key or a bound alias (`d = @stash; d.source(k)`) is never wrapped and lands on the package's permissive overload — the same syntactic-gate doctrine as hrefs.

### Render text children

Every render text child, at every site (a block line, an element's inline or own-line child, a render local or loop variable, live text, `= expr`, a lone interpolation `"#{x}"`, a child component's children), passes on the TS face through the face-only `__ripText(value: string | number | bigint | boolean | null | undefined): string`, declared once per module that uses it, so one rule types them all. The JavaScript renders one value by the text rule, `value ?? ''`: null and undefined show nothing and every admitted kind its own spelling, the DOM converting. The face writes the same `?? ''` after the check, `__ripText(value) ?? ''`, so its left operand is a call and never reads as never-nullish (TS2869). A lone interpolation checks as the string it spells, `__ripText(`${x}`)`, so it admits any value as the template did; a multi-part interpolation or a quoted string is its own text, with no `?? ''`. A symbol, an object, a function and a component class report TS2345 at the value. A bare member or state word, whose lowering spells more than the word, is marked over the word so the report lands there. Like every name the face declares in the module (its helpers, aliases and element surfaces), the helper's name is minted against the module's bindings and declared types, so a program may take any of them; the one exception is the stash module's exported `__RipStash`, which other modules reach by specifier.

### Branch narrowing in render templates

Inside a render `if`, every function body the branch's block owns, its `c()` and each of its effects, opens, on the TS face only, with one `__ripNarrow(claim)` assertion per claim the enclosing branches tested: with `user <~ @stash.user` declared, under `if user.partner` the effect that binds `user.partner.name` reads as `__effect(() => { __ripNarrow(ctx.user.value.partner); _t0.data = __ripText(ctx.user.value.partner.name) ?? ''; })` on the face and stays bare in the JavaScript. `__ripNarrow` is declared once per module as an assertion signature over the condition itself (`asserts c`), so the narrowing is control flow exactly as the tested `if` would narrow: the checker narrows every later read under the claim in the same function body, and the editor's hover on such a read shows the narrowed type. A bare member's hover cannot ride that: the assertion narrows the reference `ctx.found.value` and the hover lands on the member `found`, whose type is the container, so the compiler records the source spans of such reads and passes (`narrowedDecls`) and the editor's value-first presenter drops the nullish arms there itself. A postfix `!` would satisfy the checker but leave the hover at the declared union, which is why the face spells the assertion instead. The gate is syntactic, like hrefs and stash keys: a claim is a `.` or `?.` chain rooted at a member or a loop variable (`found`, `session.user`, `@stash.user.profile`, `step.timer`, `error.fields?.name`), an existence test of such a chain (`found?`), an equality of such a chain against a literal, or a `not`, `and` or `or` of claims; a top-level `and` splits into one claim per operand. A negated condition, an `unless` or an else branch, claims the negation: under `unless nc is null` the body asserts `__ripNarrow(!(ctx.nc.value === null))`, the else of `if found` asserts `__ripNarrow(!ctx.found.value)`, a negated `or` splits into one negated claim per operand, and a double negation cancels. An else-if chain carries its links' negations down to its last else alone: a middle arm asserts only its own test, and a link's test reads its subject unnarrowed as a switch's case labels do, so the face stays linear in the chain's length. A render `switch` lowers each `when` to the equality of its discriminant against the arm's tests, so under `switch it.kind` the `when 'a'` arm's `c()` and effects open with `__ripNarrow((it.kind === "a"))` and the arm's reads of `it` narrow to that member of the union; a test list asserts the `or` of its tests, and the default arm asserts every test's negation. A call, an index, a render local at the root, or a comparison the checker does not narrow on proves nothing the face can spell. Nested branches accumulate their enclosing branches' claims; a claim drops in a block that spells its root differently, a member shadowed by a loop variable or a render local, or a loop variable rebound by an inner loop. No nested function body inside the branch (a handler, a callback) opens with the assertion: a handler can fire after the flip while a leaving block's DOM lingers, so the claim need not hold there, and the checker agrees, since it carries no narrowing of a cell's `.value` or of a loop variable the row re-binds into a closure. A loop's batched reconcile, whose arrow body is one expression, takes the same assertion in comma form. A bare member the branch tested, bare or by existence, and then passes to a child (`Child item: found`) passes its CONTAINER, which no assertion on `.value` reaches, so that position wraps in `__ripNarrowed(…)`: a cell with the null dropped from `value` and `read()` (a plain cell shape, which the editor collapses to its value as it does any other), declared once per module beside `__ripNarrow`. A dotted chain has no container to pass, so only the bare spellings qualify.

The assertion is honest because the runtime keeps it: the reactive flush is owner-ordered (an effect never runs before an effect whose owner frame encloses its own), so the branch's swap disposes the block's bindings before any of them re-runs against the state that dismissed the block, and a block leaving through a transition freezes its effects at the flip while its DOM plays out the animation. `test/ui/branch-order.test.js` is that invariant's gate; a scheduler change that breaks it makes the face lie, which is why the gate lives beside the emission rather than only in the runtime's own tests.

The wrap's constraint is the checker's, not the reader's, and the reader's message is built from records, never from the checker's sentence: the emitter records each wrapped literal's generated span (`sourceKeys`) and each ambient `@stash.<name>` member name (`stashMembers`), and a stash module's own compile carries its top-level keys (`stashKeys`, with `complete` false when a spread or computed key hides some). `mapTsDiagnostic` words a TS2345 covering exactly a recorded literal as `'userz' is not a stash key — did you mean 'user'?` (a dotted literal judged on its head, the suggestion keeping its tail; the key list when nothing is near and the record holds the whole stash), and a member miss covering exactly a recorded name as `'userz' is not on the stash — did you mean 'user'?` (keys and the method surface alike), so the ambience's expansion never prints. Display-only, like the route prettifying.

The remaining template-literal casualty is `Duration`: it stays `number | string` (the runtime `DURATION_RE` parse is the sole authority on duration strings) rather than v3's template-literal form.

## Indexed loops

`for k, v in xs`, `for x in xs by n`, and the comprehension clauses of either lower to an indexed loop: the header reads the iterable's `.length` and the body reads its `[i]`. JavaScript admits both on anything, and so does a record's index signature — `obj: Record<string, number>` types `obj.length` as a number — so `for k, v in obj` would check clean and run zero times. The face wraps every read of the iterable such a header makes in the TS-only `__ripIndexed(…)`, declared once per module at the emit tail with a constraint that admits what indexing genuinely reaches — `never`, `any` and `unknown` (the checker's own verdicts stand), a nullish arm (its own complaint stands), any iterable (arrays, tuples, strings, typed arrays; a Map's missing `length` stays the checker's own report), and an array-like whose numeric `length` is not a string index signature answering for one — and whose result is the argument's own type, so a loop that passes types exactly as before. A refused argument yields `ArrayLike<any>`, so the loop draws no second complaint about its `.length` or `[i]`. The emitter records each wrap's generated span with the loop head's source span and spellings (`indexedLoops`), and `mapTsDiagnostic` reports the first read's TS2345 on the head, in the loop's words — `` `for k, v in obj` indexes an array, and 'Record<string, number>' is not one — an object is iterated with `for k, v of obj` `` — and drops the other reads' reports of the same fact. The argument type is the one fact taken from the checker's sentence. A plain `for x in xs` is a `for…of` and takes the checker's own iterability verdict; a range iterates numbers and never wraps.

## Declared globals

A top-level `globalThis.NAME ??= expr` declares the global. The `??=`
spelling says "install unless someone already did" — DSL vocabulary,
like stamp's `sh`/`ok`/`run` — and the face emits the typed declaration
for it: `typeof` the initializer when it is an identifier, `any`
otherwise. Plain `=` and non-top-level installs declare nothing on
purpose: a test overwriting `globalThis.fetch` and an app's guarded,
destroy-cleared lifecycle globals are not vocabulary.

The declaring package becomes its own program in the mirror (an
automatic project boundary), so the vocabulary stays package-scoped and
reaches importers the way the runtime does — importing the module runs
the installer. A non-importing neighbor keeps its cannot-find.

## Editor pipeline

The VS Code/Cursor extension:

1. compiles each Rip buffer with `face: 'ts'`;
2. materializes the open file's import closure under
   `.rip/editor/`;
3. runs `tsgo --lsp --stdio` over that real mirror tree;
4. translates requests and responses through MappingStore;
5. publishes Rip parser/emitter diagnostics directly.

The mirror is deterministic scratch state keyed by source and compiler
hashes. It is never committed or shipped.

`rip check`, the editor and the audit start their checker through one
function, `tsgoBinaryPath()` in `packages/vscode/src/tsgo.js`, and the
`RIP_CHECKER` environment variable picks the engine: `tsgo` (the
default, the root install's TypeScript 7), `tsrs` (the `tsrs` package's
Rust binary, installed separately with `bun add -d tsrs`), or an
absolute path to any binary that speaks the same `--lsp --stdio`
protocol. An engine that is named but not installed rejects; nothing
falls back to another engine. The engines answer the same TypeScript
version identically, so a switch changes speed and memory, not
results; moving to a new TypeScript version is the change the audit
judges.

Synthetic generated ranges do not receive fabricated Rip positions.
Diagnostics without an honest source mapping are dropped.

## Diagnostic publishing

Every mode checks the same always-on program; modes differ in which
diagnostics publish.

Gradual — the default — publishes a diagnostic only where type
information reaches its mapped source line: an annotation in the
declaration's header, the compiler's own types (schemas, components),
flow along assignment, or an import of a typed export (annotated `.rip`
exports, relative `.ts` modules, and bare workspace `.rip` packages).
Inference alone never publishes, and an annotation is how you ask for
more. What inference produces over unannotated Rip is dominated by
confident errors about correct code: a parameter is typed from its
`= {}` default, so every legitimate `opts.foo` reads as "does not exist
on type `{}`"; an object built by spread reads as closed to the key set
it was built with. Those
land exactly where the author declined to annotate, and no edit but an
annotation answers them. The case the other side would catch —
`answer = 42` later misused as a string — is genuine but was not found
anywhere in this repository.

Type information reaches along BINDINGS, never text. Three rules follow. A function body is a hole in whatever value contains it: a body that reads a typed binding types one local inside it, never the name the function lands in nor the rest of the body — `f = (x) -> …`, `memo((x) -> …)`, and the method in `handlers = run: (x) -> …` all lose their bodies and keep their headers, so a long `main = -> …` is not typed whole because one line of it calls a typed helper. A member name or an object key is not a read — `styles = { position: 'fixed' }` reads no binding called `position`, whatever annotated function of that name the file declares. And what remains of a value outside its bodies is what it reads: `r = typedFn(x)` types `r`, and an annotation left standing in the value — `f = (x: T) -> …`, `api = fetch: (): number -> 42` — is type information the author wrote into it and types the name.

The gate lives in `packages/vscode/src/scopes.js`, shared verbatim by the editor and `rip check`, and both read the token tape the compile itself consumed — so the two gate one text, a `__DATA__` payload is not code (it seeds no binding and holds no annotation), and an open buffer's tolerant compile gates its recovered face rather than throwing it open mid-edit. The gate fails OPEN: a gate scopes.js cannot build publishes everything, since an empty annotation set would read as "nothing is annotated" and silence the file.

Names and modules that do not resolve, and definition cycles, publish
in every mode — defects no annotation answers. One exception spells the
difference between a typo and stated intent: a bare import DECLARED in
the governing package.json but not installed is held under gradual
(`rip check` counts it with the install remedy), while strict publishes
it; undeclared-and-uninstalled stays a defect everywhere. Gradual rides
TypeScript 7's default `strict` and subtracts only what it deliberately
loosens: `strictNullChecks` (the lever that changes types, not just
which diagnostics publish), `useUnknownInCatchVariables` (an
unannotated `catch` answers `any`; `catch error: any` is the spelling
that keeps it under strict, the annotation on the face alone), and `noImplicitThis` (`this` in an
unannotated object-literal method is `any`). Everything else — present
and future strict-family members — stays on, so new strictness arrives
as a visible leak, never as silent inference loss. Any strictness the
project's own tsconfig chain sets is yielded to whole.

Syntax-class diagnostics (the TS1000–1999 band) also publish in every mode: a face that does not parse invalidates every conclusion the checker draws from the file, and the malformed bytes are the emitter's, never the author's. One whose generated span maps to no source position reports at the file head rather than dropping — a vanished syntax error reads as a clean file.

## Project configuration

The nearest `package.json` is the project boundary. Its `rip` object
controls editor presentation:

```json
{
  "rip": {
    "strict": true,
    "noCheck": ["vendor/**"]
  }
}
```

`strict` surfaces implicit-any diagnostics and enables
use-before-assignment checking for typed forwards. A pinned hoist line
never stands in for the definition it was inferred from: the first write
of a pinned binding checks without the pin as its contextual type, so an
unannotated parameter reports there whether or not the binding is read
before it is defined. `noCheck` suppresses
diagnostics for matching paths while keeping those files in the
TypeScript program so imports continue to resolve.

A nested package whose mode FLIPS against its parent package's becomes
its own program in the mirror (the same automatic boundary a
globals-declaring package gets): host floors and null posture are
per-program, so the package's own mode governs them. The flip cuts both
ways — a strict package inside a gradual workspace gets its complaints
(`null` refused where the loose base admits it), and a gradual package
inside a strict workspace keeps its loose base instead of riding strict
nulls and refused floors.

Host types are the toolchain's, not a project's: the rip checkout
declares `@types/bun` once, pinned to its `.bun-version`, and its
`node_modules/@types` is a type root of every program the checker
builds. A project installs nothing to type `Bun`, `process`, or a
`bun:*` module. A project's own `node_modules/@types` still comes first
for any name both hold, so a pinned install of its own wins the way it
does at run time.

Configuration changes refresh open editor documents without a window
reload. `rip check [paths...]` applies the same project configuration,
materializes the same TypeScript faces and import closure, and translates
diagnostics through the same mapping seam without starting an editor.
`rip check --strict` is the preview before flipping: every package in the workspace checks as if it set `rip.strict`, nothing on disk is edited, and dependencies outside the workspace keep their own posture — as they would after the flip.

A check answers for the paths it was given. The closure is compiled and
checked whole — a target's types cannot resolve otherwise — but a
dependency's own diagnostics report through its own check, counted here
in one summary line instead. The editor draws the same line by a
different rule: it publishes per open document, so a dependency stays
silent until you open it.

## Correctness gates

- **Erasure:** typed and untyped twins emit identical JavaScript.
- **Zero cost:** type-free programs gain no type/runtime preamble.
- **Strip identity:** removing TS-only regions reproduces JS bytes.
- **Declaration validity:** corpus declarations pass `tsc --noEmit`.
- **Face validity:** corpus faces pass `tsc --noEmit`.
- **Fuzz drift:** seeded annotated constructs preserve strip identity
  and produce their required TS regions.
- **Audit:** real Rip fixtures compare compilation, diagnostics,
  runtime behavior, and editor answers against TypeScript twins.
- **Suppression matrix:** the audit's gradual pair
  (`test/audit/corpus/gradual/`) asserts every family gradual holds
  publishes nothing in gradual AND still publishes under strict — a
  family quiet in both modes is a failure — plus the published set,
  pinned per line, with `rip check` and the editor answering alike.
- **Mapping:** annotations, diagnostics, hover, and definitions
  round-trip through exact UTF-16 offsets.

## File map

| Area | Files |
|---|---|
| type claims | `src/types.js` |
| lexer pipeline | `src/lexer.js` |
| grammar span labels | `src/grammar/grammar.rip`, `src/grammar/solar.rip` |
| shared type rendering | `src/ts/types.js` |
| declarations | `src/ts/dts.js` |
| TS face and strip | `src/emit/face.js`, `src/emit/hooks.js` |
| schema type rendering | `src/ts/schema.js` |
| component type rendering | `src/ts/components.js` |
| editor broker | `packages/vscode/src/` |
| diagnostic gate | `packages/vscode/src/scopes.js` |
| type gates | `test/lang/`, `test/toolchain/`, `test/audit/` |

Open type/editor work is tracked in [ROADMAP.md](ROADMAP.md).
