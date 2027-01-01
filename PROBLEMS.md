# PROBLEMS — Rip

Inconsistencies and broken parts of the syntax, language and packages,
found while preparing [docs/REFERENCE-PLAN.md](docs/REFERENCE-PLAN.md).
Open work only: delete an entry when its fix lands with a pin, as the
rules ask (AGENTS.md rule 6). Every entry was reproduced on main
(2026-10-09, after `97a1db09`) by a probe that ran the compiler or the
package; entries marked **✔** were re-run independently. A full re-verification
pass on main (2026-10-10, after `d00d26b5`) reproduced every remaining
entry; changes it found are noted on the entries. Repros are
inline — run a `.rip` snippet with `bin/rip f.rip`, or compile it with
`bin/rip -c f.rip` to see the JavaScript.

Severity: **H** high (silent miscompile, security, data loss, a failing
documented example), **M** medium (legal-looking code rejected, invalid
JavaScript emitted, silent acceptance of bad input), **L** low (messages,
naming, cosmetics).

Contents: [Language core](#language-core) ·
[Templates, components, reactivity](#templates-components-reactivity) ·
[Schema and ORM](#schema-and-orm) · [Rip Sites](#rip-sites) ·
[Rip App](#rip-app) · [Standard packages](#standard-packages) ·
[Tooling](#tooling) · [Documentation](#documentation) ·
[Package mold](#package-mold) · [Duplicate spellings](#duplicate-spellings) ·
[Unconfirmed and design questions](#unconfirmed-and-design-questions)

---

## Language core

### Silent miscompiles

**C7 M — Class-body `x: 1`, `x: 0`, `x: ""`, `x: []`, `x: {}`, `x: true`, `x: null` silently drop the value.**
```coffee
class A
  @s: 1
  x: 1
p A.s, A.new().x    # undefined undefined
```
The value is read as a TypeScript literal type (`static s;`, `x;`).
`x: -1`, `x: f()` reject with "a class field takes '=' for its value".

**C8 ✔ M — The implicit `it` parameter captures a source binding named `it`.**
```coffee
fs = []
for it in [1, 2]
  fs.push -> it
p (f() for f in fs)  # [undefined, undefined]
```
Also `it = 3; f = -> it` returns `undefined`. Rule 2: a minted parameter
never captures a source binding.

**C9 M — In a nested function, `=` to a `def` or `class` name declares a local instead of writing the outer binding.**
`def f` → `g = -> f = -> 2; g(); p f()` prints 1 (the inner function
emits `let f;`). A plain outer name is written, as HANDOFF.md states. The
`export` variant is pinned in test/rip/modules.rip as a recorded limit,
which pins the bug rather than the correct behavior (rule 6).

**C10 M — Writes to unwritable bindings slip past the checks as destructuring or `.=`.**
`x =! 1` then `[x] = [2]`, `{x} = o` or `x .= trim()` compile to writes
to a `const` (caught only by Bun's bundler; a browser fails at runtime).
`x ~= a + 1` then `[x] = [50]` fails at runtime. Plain, compound and `?=`
writes reject, positioned. Inside a component the same bypass reaches a
member: `s =! 1` then `[s] = [5]` in a method writes it silently.

**C11 M — An `@`-parameter assignment is placed before a later `super()`.**
`constructor: (@a) -> v = a * 2; super(v)` in a subclass emits
`this.a = a` first: runtime ReferenceError. Also with
`if c then super(1) else super(2)`.

**C34 ✔ M — A spaced slash after a name becomes a regex call.**
`x = w /2 + 1 /g` emits `w(/2 + 1 /g)` (TypeError at runtime when `w` is
a number); `w /2 + h /2` rejects only because `2` is no regex flag.

**C35 M — `in` on a Set or Map tests a property, not membership.**
`1 in Set.new([1])` is false and `'size' in s` true; the membership
lowering knows arrays and strings only.

**C36 M — A chained comprehension reads an outer binding instead of rejecting.**
`(b for a in xs for b in a)` rejects ("chained clauses nest") unless an
outer `a` exists; with `a = 1` in scope it compiles to `for (let b of a)`
over the outer `a`.

### Legal-looking code emits invalid JavaScript

**C12 M — A function-tail `switch` with a collecting loop in two `when` arms declares `const _result` twice.** Bun rejects the output.

**C13 M — `break`/`continue` inside a function inside a loop is not rejected.**
`for a in xs` → `[3].forEach (x) -> continue if x` emits `continue;` in
the callback. A top-level `f = -> continue` rejects correctly.

**C14 M — A rest element in the middle of parameters or an object pattern emits invalid JavaScript.**
`f = (a, ...b, c) -> c` and `{a, ...b, c} = o`. Array-pattern middle rest
is lowered correctly in an assignment only: a parameter pattern
`([a, ...b, c]) ->` and a loop variable `for [a, ...b, c] in xs` pass it
through and Bun rejects it.

**C37 M — A function-tail `switch` that yields rejects; a tail `if` or `try` does not.**
The tail switch is always wrapped in an IIFE, so `yield` in an arm
rejects ("cannot cross the IIFE boundary"); the same body as a tail `if`
emits a plain `function*`.

### Legal-looking code rejected, or inconsistent

**C44 M — A curried arrow with a block body does not parse.**
```coffee
f = (a) -> (n) ->
  a + n
```
`1:18: Unexpected 'dedent' — expected indent`. The one-line form
`f = (a) -> (n) -> a + n` and the explicit nest (`(a) ->` with an
indented `(n) ->` under it) both compile.

**C17 ✔ M — Inline `try` with a paren-less call before `catch`/`finally` fails to parse.**
`y = try f 1 catch then 2`, `x = try JSON.parse s catch then null`,
`try f! x catch then y`, `try f x finally g()` → "Unexpected 'catch'".
`try f(1) catch then 2` works, and `if a then f b else c` closes the call
at `else`. AGENTS.md Style prescribes both `try expr catch then fallback`
and the juxtaposed call. Not pinned in test/rip.

**C18 M — `not` and `!` bind differently with `**`.** `not 2 ** 2` is
`(!2) ** 2` → 0 (pinned in operators.rip); `!2 ** 2` is `!(2 ** 2)` →
false. They read as one operator with two spellings.

**C19 M — A `break` in a statement-`switch` `when` inside a loop is a silent no-op.**
`for a in [5,1,7]` → `switch a` / `when 1 then break` emits
`case 1: break; break;`; the loop continues. In a match arm the same
`break` rejects ("nothing to leave").

**C20 M — A tight `%w` after an operand lexes as a word array.**
`x = i%w(3)` and `x = n%w.length` reject with "Unexpected '['" or
"unclosed %w."; `x = i %w(3)` silently becomes `i(["3"])`.

**C21 L — `for x in src() by step()` evaluates `step()` before `src()`.** Range loops keep source order (pinned).

**C23 L — `not s =~ /e/` matches against the string `"false"`.** `not`
binds tighter than `=~`, and `toMatchable` stringifies the boolean.

**C25 L — Assorted rejections of legal-looking forms.**
`unless a … else if c`;
`[a, ..., b] = c` (parameters accept the `...` marker); `a?[1..2]`
(`a?[0]` works); `x = a ?.5 : 1`.

**C41 M — An implicit call in a ternary's then branch swallows the else colon.**
`ok ? f b : c`, `ok ? f 1 : c` and `ok ? g! b : c` reject "Unexpected
':'"; `ok ? f(b) : c` compiles. The implicit call does not close at the
colon the pending `?` claims.

**C42 L — A ternary split across lines, or with an arrow in its then branch, rejects.**
`x = ok ? b :` + an indented `c`, a leading `: c` line, and
`ok ? -> b : c` all fail to parse; JavaScript accepts each shape.

**C26 L — A postfix comprehension on a module's last line builds a throwaway array.** `f a for a in b` as the final line emits a collecting IIFE; followed by another line it emits a plain loop and a stray `};`.

**C27 L — An `in` container that is an unresolved global is read up to three times.** `a in someGlobal` emits `b` three times with no capture; doctrine says an unresolved identifier is not repeat-safe.

**C28 L — `window?` on an undeclared global throws ReferenceError.** It compiles to `window != null` (documented), unlike CoffeeScript's `typeof` guard.

**C31 L — A chained statement postfix if-else rejects with an unrelated message.**
`return x if a else y if b else z` fails "'return' is not supported in
expression position"; `r = x if a else y if b else z` chains to
`a ? x : (b ? y : z)`. The returned-ternary production reduces at the
first `else` operand.

**C38 L — Duplicate keys in an object literal and duplicate class methods compile silently.**
`{a: 1, a: 2}` is `{a: 2}` and the last duplicate method wins, while a
duplicate name in one pattern rejects.

### Error messages

**C29 L — The unexpected token appears in its own "expected" list.**
`x = 1 if b then c` → "Unexpected 'if' — expected …, if, …";
`x = f!!`, `x = a[0]!`, `obj.m! = ->` → "Unexpected '!' — expected …, !, …".

**C30 L — Messages name things the user did not write.**
`x = {:a}` → "@-keys are only supported in class bodies";
`f! ?= -> 5` → "Unexpected '??='"; `on := true` → bare "Unexpected ':='" (`on` is reserved, `true`).

---

## Templates, components, reactivity

**T5 M — `<=>` into a loop variable's field never notifies the collection.**
`for todo in todos` → `input value <=> todo.title` writes the data but
emits no `touch`, so dependents (`count ~= todos.filter …`) and sibling
text never update. `<=> user.name` does call `touch` (docs/TYPES.md
says a bind into a chain calls it). Cause: `bindRootTouch`
(src/emit/render.js) returns null for loop variables. The rejection
for `input value <=> s` (a bare loop variable) recommends binding "a
chain into row data" — this broken path.

**T8 M — A state write from inside an effect is dropped or kept depending on batching.**
An effect `count = 10 if count > 10` keeps 50 when `set50()` is called
directly, and 10 when the same method runs from a click (inside
`__batch`). Computed self-writes reject loudly; state self-writes are
dropped silently. There is no public batch API (packages use `__batch`).

**T11 M — Void elements accept children.** `input disabled` (with `disabled := false` in scope) renders `<input>` with a text child `"false"` and no attribute; `input "text"`, `br x`, `img` + child all compile.

**T12 M — `Component.suffix` compiles to a call rendered as text.** `Child.big` renders `undefined`; `Child.one label: "x"` throws "Child.one is not a function". `UI.Child` namespace paths work.

**T13 L — `null` renders differently by text form.** A reactive bare `r` renders `""` (then `"undefined"` after `r = undefined`); `= r` renders `"null"`; a non-reactive `s =! null` renders `"null"`.

**T14 L — `ref:` inside a `for` holds the last row and clears while rows remain.** Expected a rejection inside a loop body.

**T15 L — `ref: @el` rejects with a wrong hint** ("declare `el := null`" when it is declared); `<=>` accepts `@x`.

**T16 ✔ L — `h1 (@heading)` and `h1 this.heading` get a "bare" error for spellings the user did not write.** Both say "bare `@heading` is not rendered as text — use `= @heading`"; neither is bare, and `= @heading` is the only working form.

**T17 L — Destructuring writes bypass the "silently freezes the render" guard.** `[count] = [5]`, `{count} = {count: 5}`, `Object.assign this, count: 3` compile; `count++` and `this.count = 5` reject.

**T18 L — Reading a member declared below gives a raw runtime TypeError.** `a := b + 1` above `b := 1` fails at construction; doctrine ("a member may read any member written above it") suggests a positioned compile error naming both sites.

**T19 M — Shallow reactivity has no diagnostics, and a new array of the same objects does not refresh rows.** `todos.push …` and `todo.done = true` change data, not DOM; `items = [...items]` after an in-place field write leaves rows stale (`__reconcile` skips `===` items).

**T22 ✔ M — A render local that reads itself shadows the member: `count = count + 1` renders NaN.**
With `count := 3`, render `count = count + 1` then `p count` emits
`let count; count = count + 1;` and shows `NaN`.

**T23 M — A bare `count++` in render writes state inside a render effect.**
`p` + indented `count++` emits `this._t0.data = this.count.value++` (runs
on every render). `count += 1` in the same place rejects.

**T26 M — A bare word before a children arrow becomes a call rendered as text.**
`div hidden ->` + an indented `span "kid"` emits
`createTextNode(String(hidden(() => span("kid"))))`; `div title: "t", ->`
keeps its children.

**T27 M — `~name` and `<=>` inside a nested call in an element argument are template forms.**
`p f ~mask` emits `f({__transition__: "mask"})` and `p f a <=> name`
emits `f({__bind_a__: this.name.value})`; both belong to the element only.

**T28 M — A parenthesized inline branch as an element argument makes its value an element.**
`p (if ok then a-b else 0)` emits `createElement('0')`.

**T29 M — A component's positional argument before a children arrow is dropped.**
`Bar n, ->` + an indented `span "k"` emits `new Bar({})`.

**T30 L — A bare `.` element after `then`/`else` fails to parse.**
`if ok then .card "y"` rejects "Unexpected '.'"; `if ok then div.card "y"`
works.

**T31 M — `@query` and `@params` are `undefined` in a component that is not a page, and nothing says so until it runs.**
```coffee
export Lister = component
  term := @query.q ?? ''
  render
    div term
```
`rip check` passes. Mounted inside a page, it throws "Cannot read
properties of undefined (reading 'q')" and the page shows a gap where the
component was. `@router.query.q` works. Route-only is deliberate (the
runtime says so); the checker types both as present in every component. A
component under `components/` that names either should reject.

**T32 M — `rip check` rejects a component nested in another that is defined later in the same file.**
```coffee
export Page = component
  render
    Outer
      Inner
Outer = component
  render
    div
      slot
Inner = component
  render
    span 'hi'
```
"Type 'Outer' is missing the following properties from type 'Component':
_state, _owner, …", at `Inner`. It runs correctly. With `Outer` defined
above `Page`, or imported, the same source checks clean.

**T33 M — An array holding an inline branch, followed by another attribute, loses the element's children.**
`button class: [if on then 'b' else 'c'], id: 'z'` + an indented
`span 'y'` rejects "Unexpected 'indent'" at the child. With the array last,
or the branch in parentheses outside an array, it compiles.

**T24 M — A call or a string as a handler runs at the wrong time or never.**
`@click: go()` emits `(this.go())(e)` — `go` runs on every click and the
result is called; `@click: "go()"` emits `("go()")(e)`.

---

## Schema and ORM

**S10 L — An unknown field type throws SchemaError, the data-failure class.**
A handler that maps SchemaError to 400 reports a declaration bug as a
client error; the async-ensure misuse has its own SchemaEnsureError.
An aliased import (`import {Address as Addr}`) as a field type fails
with a hint to import a file that is already imported.

**S3 M — Constraints on non-matching types are silently ignored.**
`n! integer, /^1/` accepts 5; `b! boolean, 1..5`, `d? date, 1..3`,
`s! string, -5..3` are accepted. A default of the wrong type or out of
range fails on every parse instead of at declaration (a literal-union
default is checked at declaration).

**S4 M — `integer` has no 32-bit bound, and docs/ORM.md's money claim is wrong.**
`price! integer, 0..` accepts 3e9 and 1e300; the column is `INTEGER`
(INT32 — `SELECT 3000000000::INTEGER` fails). ORM.md says integer cents
are exact "to 2^53 cents (≈ $90 trillion)"; the column caps near
$21.4M. `~integer` turns `"9007199254740993"` into `…992` silently;
`number` accepts `Infinity`.

**S5 M — A required `@belongsTo` foreign key is not validated before the INSERT.** `Order.create!(total: 5)` sends an INSERT without `user_id` (NOT NULL) after hooks ran; `userId: 'abc'` passes validation for an INTEGER column.

**S6 M — A coercer that returns a Promise passes.** The field value becomes a Promise; registration rejects only functions declared async.

**S9 L — ORM wording.** `where({firstName: 'A', first_name: 'B'})` silently ANDs both (`create` rejects the conflict); `@ensure "bad", :nope, …` attributes the failure to a nonexistent field; `upsert on: [:email, :firstName]` calls an existing non-unique field "unknown".

**S12 M — Assigning a misspelled field and saving saves nothing.**
`u.firstNmae = 'Grace'; u.save!` issues no SQL and no error; `set!`
throws. docs/ORM.md describes only the `set!` guard.

**S13 L — Enum fields reject Rip symbols.** `role! Role, [:viewer]` then
`parse({role: :admin})` → "expected one of: admin, viewer", though the
default `[:viewer]` becomes `'viewer'` and `read()` accepts symbols.

**S14 L — A range on a named-coercer field is skipped when the coercer's output is not a number.**
`a! ~:pz2, 1..5` with a coercer returning a non-number passes (S3's class,
reached through a coercer).

**S15 H — A schema's name is global to the app even when the module does not export it, and `rip check` does not see a collision.**
```coffee
# a.rip
Report = schema
  at! string
export aOf = (v: unknown) -> Report.parse(v)
# b.rip
import { aOf } from './a.rip'
Report = schema
  pdf! string
```
`rip check` passes both; loading `b.rip` throws "schema name 'Report' is
already registered with a different definition". In a browser app that
takes down every page, not just the one that imports it: the spinner stays
and the only word of it is in the console. A name that is not exported
should be its module's own, or the checker should report the pair.

**S16 L — `Enum.toJSONSchema().enum` is typed `unknown`.** `for s in Status.toJSONSchema().enum` runs and fails `rip check`. An enum has no typed way to list its members.

---

## Rip Sites

**W7 M — An async `prefix` block registers its routes without the prefix.** `prefix '/api', -> cfg = loadConfig!(); get '/ping' …` serves `/ping`, not `/api/ping`: `fn?.()` is not awaited and `finally` restores the prefix. `App(fn)` has the same `fn?.()`. Same class as #432.

**W8 M — Coded 5xx messages reach the client.** `error! 'db password is hunter2', 500, 'db_down'` → body `{"error":"db password is hunter2"}`. The README says "Raw failures and 5xx details are masked"; the code says a coded error "ships as authored". One is wrong.

**W10 L — A numeric enumeration in `read()` becomes a range.** `read 'qty', [1, 2, 3]` rejects 3.

**W11 L — Smaller Sites edges.** A handler returning a bigint, symbol or function sends an empty 204; `error 'x', '404'` and `error 'x', 302` become a masked 500; a JSON string body spreads into read data (`"hello"` → `read('0')` is `'h'`); an `input:` route given an array body loses the reason; `onError` returning a plain object works although the README requires a Response; the README says validators and `registerValidator` are re-exported, and they are not.

**W13 M — `@cache` accepts an overflowing duration and emits broken headers.**
`@cache '99999999999999 hours'` and `@cache 1e300` send
`max-age=359999999999996400` / `max-age=1e+300` with `Expires: Invalid
Date`.

**W14 L — `read()` merges params over query over body, undocumented.**
`POST /users/7?role=admin` with body `{role: 'user'}` reads `role` as
`'admin'`; the README says only "merges".

---

## Rip App

**A1 M — Async callbacks escape the router's guards.** An async `onNavigate` that throws becomes an unhandled rejection (README: callbacks "cannot break it … by throwing"); an async redirect loop runs past the "ten nested navigations" guard.

**A3 L — `createMutation` callbacks written with `->` inside a component get the wrong `this`.** The action `(x) -> @n + x` compiles to an arrow, but `onSuccess: (r) -> @n = r` compiles to a method on the options object, silently writing there. The `=>` warning is a source comment only.

**A4 L — Sites' `@cache` parses a different duration dialect than App's `staleTime`.** App's grammar is lowercase and finite (`'5 min'`, `'2h'`); compare the two before an app moves a duration between them.

**A5 L — Keyed sources share one cell between an object key and its JSON text** (`cellFor({a:1})` is `cellFor('{"a":1}')`).

**A6 L — Keyed sources split one key by property order.**
`cellFor({a:1,b:2})` and `cellFor({b:2,a:1})` are different cells (the
flip side of A5).

**A7 H — A stash entry named `has`, `keys`, `del`, `inc`, `dec`, `flip`, `join`, `peek`, `reset`, or `source` is silently hidden by the stash's own method.**
A store object with `has: (id) -> …` answers the stash's path lookup
instead, so `store.has('a')` is false and a list comes up empty. No
error at creation, and `rip check` passes. Creating or assigning such a key
should reject, naming it.

**A8 M — The outgoing page reacts to the incoming address before it is unmounted.** A page with `order ~= find(@params.id)` recomputes with the next page's params while it is still mounted, so an effect that redirects when nothing is found sends the visitor away from where they were going. `id =! @params.id` avoids it. A page's `@params` and `@query` should stay as they were from the moment it is leaving.

**A9 M — A failure while loading or drawing a page shows nothing on the page in development.** A module that throws leaves the launch spinner turning; a child whose construction fails leaves a gap (`__childFailureReporter` writes to the console only). HMR has a popup for a failed update; a first load has none.

**A10 M — Editing a schema during development pops "update failed to compile".** The edited module registers its name again with a new definition, and `SchemaRegistry.replace`, which the message itself recommends, is never set by `src/browser.js`. A reload clears it.

---

## Standard packages

**P9 M — swarm's `-q` summary hides failures, and the exit code is 0 when tasks died.** The README Quick Start with `-w 4 -q` reports success while tasks sit in `.swarm/died/`.

**P10 M — fake `unique` dedupes by closure identity.** The README's inline `fake.unique -> fake.email()` creates a new closure per call, so it never dedupes, and its strong `Map` leaks one entry per call (packages/fake/fake.rip ~240).

**P11 M — time accepts invalid input silently.** `time.duration('garbage')` → zero; `time.duration(NaN).humanize()` → "a month"; `time(true)` is a valid date; `age('2030-01-01', '2026-01-01')` → -4.

**P12 M — csv accepts bad input and loses data.** `CSV.write 'abc'` writes three lines; `CSV.write [['a','b']], sep: ''` writes `a""b`, which reads back as one field; `sep: ''`, `mode: 'bogus'` and unknown options are ignored; with `headers: true` an extra field is dropped and duplicate headers collapse; single-column empty rows do not round-trip; the README's `CSV.writer(sep: '\t', excel: true)` passes an option the writer ignores.

**P13 M — x12 accepts bad input.** `X12.load!` of an empty file returns the default ISA envelope; `get "EB(0)-1"` → `""`; `set "EB(?)", 5` → null silently; `set "NM1(0)-3", "Q"` throws a raw TypeError (packages/x12/x12.rip ~304).

**P15 M — rsx's rejections and mixed content disagree with its README.** The mismatched-close-tag and non-string errors carry no offset; `parse '</a>'` says "expected </>, got </a>"; `<p>hi <b>there</b> you</p>` drops the text though `textKey` is described as the mixed-content key.

**P28 M — rsx silently drops an attribute or element named `__proto__`.** `parse '<a __proto__="x" id="1"/>'` → `{"a":{"@attrs":{"id":"1"}}}` and `parse '<a><__proto__>x</__proto__></a>'` → `{"a":{}}`: the tree is built from plain `{}` objects, whose `__proto__` setter swallows the assignment.

**P16 L — Barcode encoders ignore unknown options and disagree on errors.** `hieght:`, `colums:`, `eccc:` are accepted (rip/pdf rejects unknown keys); a QR miss throws `"finder"` while the others say "not found"; `encodeQR ''` encodes while Code 128 and PDF417 reject empty text.

**P18 L — rip-curl drops non-JSON bodies and malformed header lines.**

**P19 L — rip/script ends on an unknown control symbol without error** (`:skp` aborts silently; `trace` accepts `[:bogus]`); the README trace omits the `\r` actually sent.

**P23 ✔ M — time `set` ignores `:quarter` and `:week`; `get(:week)` is undefined.**
`time.utc('2024-01-31').set(:quarter, 2)` and `.set(:week, 2)` return the
date unchanged, though prettyUnit accepts both (an unknown unit throws).

**P24 L — time `set` rolls over where parsing rejects.** `set(:month, 13)`
on 2024-01-31 gives 2025-02-28; parsing `2024-13-01` is invalid.

**P25 L — rsx `maxBytes` compares UTF-16 length, not bytes.**

**P26 L — validate's `ssn` and `state` check format only.** Area 000/666/9xx,
group 00 and serial 0000 pass; `state` accepts `ZZ`. Tighten or document.

---

## Tooling

**X1 M — The piped REPL silently discards input still incomplete at EOF.** `printf 'x = (1\ny = 2\n' | bin/rip -r` exits 0 with no diagnostic; a file or stdin run reports `1:5: unclosed '('`.

**X2 L — `rip -e` gives an unpositioned message for incomplete input** ("--eval input is incomplete" versus `1:5: unclosed '('` elsewhere).

**X3 L — An unknown stdlib import from a file says "Cannot find package 'rip'"**; `-e` and the REPL say "Cannot resolve import 'rip/nope'". `if x 1` (missing `then`) errors at 1:1 with a ~60-token expected list.

**X4 L — `rip check emptydir` exits 0.** "no .rip files found" passes CI;
a missing path exits 2.

**X5 M — Assigning in a function to a name the module uses for a function replaces it, and nothing warns when the types agree.**
```coffee
size = (v: string) -> v.length
export bump = (v: string) ->
  size = (x: string) -> x.length * 2
  size(v)
p size('ab'), bump('ab'), size('ab')   # 2 4 4
```
The scope rule is deliberate (HANDOFF.md). `rip check` catches it only
when the types differ, as in `text = String(v)` under a helper named
`text`. A lint rule for writing to a module-level function from inside
another would catch the rest.

**X6 L — `rip check` and `rip lint` read every file under the directory, and only naming paths on each run leaves any out.** A project with ignored scratch files (`misc/agents/…`) gets their errors in its own list, so a clean project cannot exit 0. Skipping what git ignores, or an `exclude` in `package.json#rip`, would do.

---

## Documentation

**D1 ✔ M — AGENTS.md rule 9 says a `main` ruleset requires the `test` and `browser` jobs; none exists.** `gh api repos/shreeve/rip/rulesets` → `[]`; branch protection → "Branch not protected". Nothing blocks merging a red PR, and GitHub refuses auto-merge for want of a required check.

**D3 M — packages/db still documents the retired Harbor extension.** README lines ~43–45 and ~153 and `example.rip` line 6 use `INSTALL`/`harbor_serve`; "Mental model" says Harbor runs inside DuckDB (ECOSYSTEM.md's Harbor caution, still true).

**D4 M — The migration timeout "zero means no limit" claim persists on the Rip side.** src/cli/migrate.js ~107 and docs/ORM.md's `timeoutMs: null` row; Harbor clamps zero to its cap (ECOSYSTEM.md's migration-timeout caution).

**D5 L — packages/sites/README.md describes exact-path rehash and a reload on the next hash.** Lines ~1018–1022, ~1203, ~1290 (the Manager snapshots the whole tree) and ~1074 (feed.rip recovers in place); the watch-time assembly failure's Hub `assembly` message is undocumented (ECOSYSTEM.md's Sites watch cautions).

---

## Package mold

**M2 L — barcodes and tui are neither mold nor listed as earned shapes.** barcodes has no `**Runtime:**` line, a `test/` tree and `"bench": "rip test/bench.rip"`; tui has `test/`, `bench/`, `demo/` and `## Quick start`.

**M3 L — Bin names and Runtime lines break the mold.** `"swarm"` and `"rip-shat"` (googlesheets) are not `rip-<name>`; fake and googlesheets say "server-side" instead of `not browser-safe — …`. `rip.browser: true` packages use `globalThis` (http.rip ~103; app index/feed/launch), which the mold forbids and ECOSYSTEM.md calls too broad (caution 10).

---

## Duplicate spellings

Not bugs — each pair compiles identically — but every one is a choice an
agent can get "wrong" and a reviewer must normalize. docs/REFERENCE-PLAN.md
proposes a preferred form for each.

| Meaning | Spellings |
|---|---|
| equality | `is` · `==` · `===` |
| inequality | `isnt` · `!=` · `!==` |
| logic | `and` · `&&` — `or` · `\|\|` — `not` · `!` (differ with `**`, C18) |
| assignment | `?=` · `??=` — `or=` · `\|\|=` — `and=` · `&&=` |
| booleans | `yes` · `on` · `true` — `no` · `off` · `false` |
| conditional expression | `if c then a else b` · `c ? a : b` · `a if c else b` |
| delegation | `yield from` · `yield*` |
| optional access and call | `a?[0]` · `a?.[0]` — `f? x` · `f?(x)` · `f?.(x)` |
| template handler | `(-> a(); @b())` · `-> a(); @b()` · a method |

`then`/`else` (low-precedence and/or) and `??` (nullish) are distinct
operators, not spellings.

---

## Unconfirmed and design questions

Re-checked 2026-10-10; confirmed defects were promoted to numbered
entries above (C34–C36, C38, T24, S11, S12, W14, P24–P26, X4, D8).
What remains is design, to document or decide:

- At statement level `f a if b else c` is the Python ternary `b ? f(a) :
  c` (docs/REFERENCE-PLAN.md) — `f` is not called when `b` is false.
- `%%` and `//` throw on BigInt operands (loudly): document, or lower
  BigInt-aware.
- Inside components `->` callbacks become arrows (src/emit/chains.js `call`);
  users learn it only from the generator-arrow error.
