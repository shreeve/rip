# Product Roadmap

This document lists current open work only. Completed behavior belongs
in tests and permanent reference documentation
([WORKSPACE.md](WORKSPACE.md), [HMR.md](HMR.md), [SERVER.md](SERVER.md),
[ORM.md](ORM.md), [TYPES.md](TYPES.md), package READMEs).

No item here authorizes a silent design choice. Product decisions are
resolved before implementation depends on them.

## Package substrate

New packages follow [packages/AGENTS.md](../packages/AGENTS.md): mold
layout for simple library/CLI packages, earned shapes for larger trees,
Bun workspaces at the repo root (`packages/*` plus `test/browser`),
`install.linker = "hoisted"`, and a dependency-free compiler core.

Open substrate work is only what that contract still leaves undecided
for a given package (browser-safe subpath rules, publish metadata when
`private` lifts). Do not block direct-path package tests on a complete
publish story.

## Application foundation

- **Sites leftovers** — shipped architecture is [SERVER.md](SERVER.md).
  Open items live in [packages/sites/TODO.md](../packages/sites/TODO.md)
  (opt-in file logging, `public` edge posture, compression and security
  header pins, Manager watch defaults, appliance distribution, Cart
  cleanups). Process workers, control-plane registration, watch
  publication, and the structured startup report are already shipped.
- **UI** — `rip/ui` ships `Combobox`, `Dialog`, `Drawer`, and `Menu`
  ([RFC 1](RFCS.md#rfc-1-split-ripui-into-headless-components-and-ripemail)).
  The next component lands when the medlabs screen that needs it has
  used its API.

## Browser delivery

Shipped and CI-certified: `<script type="text/rip">`,
`assembleRipBundle` → `bootApp` → `launch`, Workspace publication
consume ([WORKSPACE.md](WORKSPACE.md)), and real-browser Playwright
(`bun run test:browser`) across Chromium and WebKit.

Product HMR for the contracted Cart bars is done
([HMR.md](HMR.md)); optional seam compression only, not morph.

Still open:

- **Sites pin for precompressed `bundle.json`.** Janus (≥ v1.6) already
  selects `.br` / `.zst` / `.gz` sidecars from `Accept-Encoding` when
  `files { precompressed }` is on (Sites Caddyfiles already enable it).
  Remaining work is a Sites certification pin that
  `GET /bundle.json` with `Accept-Encoding: br` returns the Manager
  sidecar bytes — not new Janus transport. Track under
  [packages/sites/TODO.md](../packages/sites/TODO.md) edge policy.
- **Production precompiled output** (CSP-clean path with no in-browser
  compiler) remains deliberately deferred; the on-the-fly compiler
  stays. That is not a Workspace milestone name — just a later product
  leaning.

This delivery layer is distinct from compiler runtime `inline`/`import`
emission.

## Language candidates

These candidates are evidence-backed but not accepted features.

### Fresh binding declaration

Rip's function-scoped assignment intentionally captures an existing
outer binding. Closure-dense token walks sometimes need explicit fresh
intent:

```rip
own index = out.length
```

`own` is already reserved by `for own`. A feature design must define:

- function and flattened-expression scopes;
- interaction with hoisting and typed declarations;
- mapping and rename behavior;
- alpha-renaming where two declarations land in one JS scope.

Revisit when another real fresh-intent defect appears or a static
analysis experiment finds a meaningful population. Revisited during
the 2026-09 grammar overhaul and deferred again on the same grounds:
the four design points above are still open, and shipping the
keyword without the alpha-renaming story would trade one silent
capture for a silent TDZ.

### Continue-safe cursor loop

Token walkers need a mutable index update that runs after `continue`.
A candidate loop form must preserve:

- update-before-next-test ordering;
- explicit index mutation;
- `continue` behavior;
- break/return/yield/await control targets;
- single evaluation of header operands.

The syntax remains undecided.

### Structural partial matching

Compiler code repeatedly tests adjacent token shapes. A constrained
partial match could replace conjunction ladders:

```rip
token is like {kind: 'UNARY_MATH', value: '~'}
```

The first design should support value-only partial object matching,
without bindings or guards. Sequence matching is a separate extension.

### Diagnostics for arithmetic-looking member typos

`object.data-src` is legal subtraction and cannot become hyphenated
member access. A lint-tier diagnostic may warn on assignment-shaped
uses such as:

```rip
object.data-src = value
```

Bracket access remains the language spelling.

### Schema identity through value selection

A direct schema binding receives its assignment name for diagnostics,
registry identity, and debugging. A schema selected through a
value-position `if`, `try`, or `switch` does not currently receive the
outer binding name:

```rip
Selected = if individual
  schema :shape
    firstName! string
    lastName! string
else
  schema :shape
    companyName! string
```

The selected schema's `name` is `null`. A complete design must tunnel
identity without changing branch evaluation, mappings, or anonymous
schema behavior.

## Type and editor directions

Architecture: [TYPES.md](TYPES.md). Still open:

### Bare optional parameters under strict checking

An untyped optional parameter emits the valid TypeScript spelling
`name?`, whose value type remains implicit `any`. A strict project asks
for missing annotations to be diagnosed, so the language must choose
and pin one contract: surface the diagnostic, or render an explicit
`name?: any` matching declaration output.

### Whole-workspace features

The editor currently materializes the import closure of open files.
Workspace-wide references, rename, and auto-import may expand that
closure lazily; the feature that requests the expansion owns its cost.

### Language-server session defect (Bun 1.4.5)

One test process running several language-server sessions sometimes
stops reading a server's stdout: the server has replied and the bytes
sit unread in the worker's socket. `packages/vscode` runs `test:editor`
with `--max-concurrency=1` because of it. Whether to file it upstream
is the owner's call.

### Rename and references

- `pick('total')` key strings are not renamed by a field rename; the
  stale key then fails with TS2345.
- References and rename refuse while another file in the closure does
  not compile. An exact local-binding answer (declaration facts from
  `analyze.js`) would serve them without the whole program checking.

### Editor request lifecycle

- A request during a long watch batch refuses instead of waiting.
- A close during another buffer's refresh refuses once.
- A `.rip` file reached only through a `.ts` re-export is outside the
  import closure.
- A lighter stale-mirror design keeps the disk mirrors: answer through
  the face last written and told to tsgo, and hash-check closed files
  before applying edits. Unmeasured.
- tsgo crashes on a request for a closed document's diagnostics. Noted
  here only; no upstream report.
- A workspace path containing `[id]` loses `rip/*` and `process` once the
  first file closes.
- An answer can be mapped through a newer face than the one it was asked
  against (a race between a request and a face rewrite).
- Adding a folder to an already multi-root workspace gets no warning;
  the warning is issued at startup only.
- Re-gating an importer when an open dependency's annotations change
  costs about 0.8 ms per re-pull for a 10-import importer.

### `rip check` speed

The pin pass stays serial: pin text depends on shared checker state.
The inherited-`any` walk costs about 23k round trips on `packages/ui`.

### `rip check --public` attribution

The audit reads the checker's resolved types, so a position whose
`any` is written in source but erased or sealed by resolution needs the
WRITTEN type node to be seen:

- Under-reports: `PromiseSettledResult<any> | {…}`; an intersection
  with a lib generic carrying a package `any`; an explicit type
  argument equal to its default (`CustomEvent<any> | null`);
  `Promise<any> | number`; `any[] | false`; a dependency alias
  (`Nullable<any[]>`); and the `any` in packages/app's `StashRecord`
  (`type StashRecord = Record<string, any>`), reported nowhere.
- Misattribution: an optional property of a foreign alias blames the
  lib (`{ h?: OnErrorEventHandler }` reports `p().h()` with no site),
  and a bare `x: CustomEvent` reports the lib's default `any`; only
  the `| null` forms are sealed.

### Calls the no-`new` rule does not yet reject

A capitalized call on a class is a missing `new`. Still uncaught:
`export default class Foo` then `Foo(1)`, a class declared inside an
`if`, a tagged `Foo"hi"`, a handler `@click: (Foo)`, and a class from
an earlier REPL line.

### Render text

The slot's text still goes through `String(children)`. The
single-value text rule (`x ?? ''`) does not cover it: the TS face
needs `__ripText` routing.

Render text reads names by their binding alone:

- A tight call on an unbound name (`p fomat(x)`) compiles to a global
  call, where a spaced call or a bare unbound name rejects. Render
  text should learn the JS globals tsgo's lib knows, so only those
  stay legal and an unbound tight call rejects like a bare name.
- `p _ + 1` with no match in scope reads a global `_`.
- A type-only import used as a path root (`p cfg.a`) compiles to a
  value read of a name that has no value.
- The spaced-call fix-it spells `globalThis.parseInt("7")`; it should
  offer the tight spelling (`parseInt("7")`).

### Render loop-row locals in branch tests

A render local of a loop row reads in a `switch`'s `when` test (the
pick runs in the row's own factory), but the same local in an
`else if` test rejects: each `else if` link is a block factory of its
own, where the row's local is out of scope.

```rip
for r in rows
  loc = r.id
  div
    switch k
      when loc then span "L"         # compiles
    if k is 1 then span "one"
    else if k is loc then span "L"   # rejects
```

Flattening an if-chain into one swap, as a `switch` is, would make
the two agree.

### Row content that a move leaves behind

A keyed row that moves carries the nodes its own block owns. Three
shapes still lose or strand content:

- A child component in a row whose own render root is an `if`, a
  `switch` or a `for`, or that renders several roots: its content
  stays where the row was, and a row created mid-update loses it.
- A child component with several roots, placed beside another root of
  a block, renders nothing at mount: its nodes stay in a fragment that
  is never inserted.
- An arm leaving through a transition (`~fade`) when its row moves
  stays in the old spot until the transition ends.

The fix belongs to the component's mount seam: a component handle that
moves all of its rendered nodes, as a block's `m()` does.

### Editor highlighting mis-colorings

The VS Code grammar, highlight.js grammar and vim plugin color these
lines wrongly (counts are corpus sites):

- Object values read as type annotations (PascalCase, CONST, `null`,
  `onError: (err) => …`): 486; interpolation is lost.
- `@prop: Type` loses its annotation (636), as do `name?: T :=`,
  qualified types, and params before a return type or in nested parens.
- Render text such as `item.name` scopes as a CSS class, and values
  cut at the first comma leave a trailing identifier as an attribute.
- Keywords used as object keys or members keep keyword color (959;
  `yes:`/`no:` 746).
- Contextual words used as identifiers color as keywords: `from`,
  `own`, `it`, and `use` (not a keyword at all).
- `s =~` splits into `=` and `~`.

Grammar pins test each rule's regex; a tokenization harness on the real
TextMate engine (`vscode-textmate` + `vscode-oniguruma` as dev
dependencies) would catch bleeds the regex pins cannot.

### Render-DSL intelligence — CLOSED

Every render attribute, event, property, ref, and tag position is a tsgo-native typed position in the face (docs/TYPES.md § Intrinsic element typing): generated per-tag surfaces plus TS-only receiver casts make the existing lowering's own bytes check, complete, and hover, with shipped output byte-identical under the strip gate. What remains is not a gap but decided semantics, named there: a `<=>` bind checks the element→cell direction and lets the DOM coerce the write back, removal on a falsy value is spelled `or undefined`, and selector-token words share one lexer token (no per-word rows).

## Rip-native hypermedia

Design and phased acceptance: [FRAME.md](FRAME.md). Not started.
Work begins after browser-delivery and app/server foundations can host
inert fragment swaps, and after FRAME's open surface decisions are
closed (exact `$` / prop spelling, optional load-on-mount, fragment
trust policy).

## Clean-room engine

[CLEANROOM.md](CLEANROOM.md) is shelved until v4 is declared done. It
is not scheduled product work and does not belong in the edit loop.

## Roadmap hygiene

- One owner and one acceptance contract per item.
- Syntax changes update all three editor grammars.
- Implemented items leave this file (point at permanent docs instead).
- Completed probes and campaign ledgers do not accumulate here.
