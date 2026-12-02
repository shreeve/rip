# The Rip rebuild (v4)

A record of the rebuild that took Rip's compiler from the engine that had been cobbled forward from
v1 to v4 into the engine it is today. It says what was decided, what landed, what it cost and what
is still open. It is a ledger, not doctrine: the rules live in [AGENTS.md](../AGENTS.md) and the
next phase is [CLEANROOM.md](CLEANROOM.md). Open items live in [ROADMAP.md](ROADMAP.md).

## 1. Summary

The rebuild started on main `79c0e4af` (2026-11-24) with a read-only audit of the grammar, the
emitter and the runtime. The audit found a sound design on top of an engine that had grown by
accretion: an IR that was not the IR, about nine thousand lines of structure decided before the
grammar, a 20,793-line emitter with the TypeScript face woven through it, and a type-check path
dominated by its own overhead. The plan was to rebuild in place, one component at a time, with the
whole suite green at every merge.

It ended on main `143e156f` (2026-12-02), when the owner declared v4 done. Pull requests #497 to
#689 landed in numbered steps and then in four passes (the last split into 4 and 4b). The tests,
the corpus and the owner's own applications were the oracle throughout: the gate required a written
reason for every change in compiled output, and no PR merged with a newly failing application file.

The headline outcome:

- The emitter is `src/emit/`, split by area, with the TS face out of the browser bundle. The old
  single-class `src/emitter.js` is gone.
- Types, schema bodies and implicit closing are parsed by the grammar and the driver, not by token
  rewriting. Types are parsed once.
- Render lines follow four written slots, one tag per line, and a binding never decides how a line
  reads.
- The reactive runtime is class-based: about 6x less memory per state.
- Compiled output is smaller and several constructs are much faster (value-position control flow,
  schema validation, reactive fan-out).
- The browser bundle is 202,874 B brotli, under the 204,800 B ceiling.
- Source is 37,270 code lines, which is above the shrink goal (36,365). The owner accepted the
  honest floor (section 4, PASS 4).
- Six regressions that Philip's review found between Nov 22 and Dec 1 were reproduced and fixed with
  pins (PASS 4b).
- The suite grew to 16,081 tests in 30 lanes, 51 audit invariants green.

## 2. Why: the verdict and the target

### The verdict

Rip's design is sound and its discipline is rare: reject loudly, side tables instead of fat nodes,
exact UTF-16 mappings, every defect pinned, and a zero-build path from source to running code. That
discipline made a rebuild safe. The cost of accretion showed in four places:

1. **An IR that was not the IR.** Calls had no head, so `state a, 0` and `a := 0` printed the same
   tree, as did `import "x"` and `import("x")`. Leaves were bare strings whose kind was guessed from
   the first character, and spans were recovered by matching spellings. There were about 125 heads,
   null placeholders, a `","` string for an elision, and a `.parenthesized` flag set on arrays.
2. **Nine thousand lines of structure before the grammar.** Twelve passes ran after the scanner
   (lexer, implicit, types, schema, render). 45 of 139 terminals existed only to carry a decision
   the lexer had made from context. Schema bodies and `type` declarations never reached the tree,
   and the emitter re-entered the lexer passes to parse schema callables.
3. **A 20,793-line emitter.** One class, 516 methods, dispatch by an `if` ladder, 18 whole-tree
   walks, and a TS face of about 1.6k to 2.0k lines interleaved through 68 shared methods, so the
   browser build could not drop it.
4. **A type-check path spending most of its time on overhead.** `rip check packages/ui` took 7.3 s
   where tsgo needed 1.05 s on the same mirror.

### What was kept

The doctrine in AGENTS.md (enforced more strictly); the test battery as the specification (3,225
language rows, corpus snapshots, negative and mapping tests, the generated-scopes inventory, the
audit scoreboard); types recorded, erased and delegated, with the strip identity `stripFace(face,
tsRegions) === js`; components that compile to direct DOM code; and the consumer corpus (350 package
files, 99,042 lines of Rip, plus the owner's applications) as the differential oracle.

### The target

- The tightened s-expression tree is the contract between parser and everything else. It evolves in
  place; there is no second format.
- The grammar owns structure. The lexer keeps layout and regex-vs-divide.
- One scope and binding pass replaces the 18 walks. Lowering is split by area. The TS face is a
  strategy, absent from the browser build. Mapping is a mode: recorded when a caller asks.
- **Output rule** (owner, 2026-11-25): compiled output may change wherever a better way exists, as
  long as every difference has a written reason. The consumer-corpus gate surfaces every moved
  output. Behavior pins (`test` and `fail` rows) are immovable.

Planned and not done: the full proposed `src/` layout (only the emitter moved, to `src/emit/`), a
binary tree encoding, production publication of precompiled JavaScript, and the checker work
(section 9).

### Decisions at the start

Rebuild in place per CLEANROOM, not from an empty repository. The parser contract is the documented
s-expression tree, not `-s` bytes (the tree stays Rip's IR, tightened in place). Quick wins and the
syntax removals first, on the current engine. Syntax additions only after the rebuild: not the type
test or literal membership, `ensure` never started, the fresh binding spelled `new x` not started.
Engine language: JavaScript (Rig had no wasm32 target yet). Production publication of precompiled
JavaScript: not yet. Comments state invariants, constraints and trade-offs. Checker work happens in
the Trig repository: the default checker becomes Trig, not tsrs (tsrs stays selectable through
`RIP_CHECKER`).

## 3. The plan's steps and what each produced

| Step | What | Result |
|---|---|---|
| 0 | Syntax decisions, quick wins | `enum` and `new X` removed (#509, #511); `.=`, `do <expr>` and `on`/`off` removed (#497); pick `.{...}`, `yes`/`no` and `X.new` kept |
| 1 | Mutation audit, CLEANROOM's precondition | 757 pins (#507), consumer-corpus gate (#508, #510), 8 bugs fixed (#504) |
| 6 | Runtime | class-based signals (#498); HMR and dev hooks measured at 1% to 3%, so no separate production runtime |
| 2 | Enhance the s-expressions (shortened) | #515, #516, #517, #518 |
| 3 | Front end | done 2026-11-27: #519, #520, #521, #523, #525, #526, #530, #545, #554, #564, #565, C34 #562, fixes #544 #546 #549 #551 #557 #566; PR 3 skipped |
| 4 | Emitter into `src/emit/` | done 2026-11-28: #555 #559 #560 #561, split #563, tree #567, cleanup #571, face.js out of the browser #575; fixes #547 #550 #552 #553 #556 #568 #572 #573 #574 |
| 5 | Planned output improvements | done 2026-11-28: 5a #576, 5b #581, 5c #577; fixes #578 #579 #580 |
| 5b | Shrink pass (owner, 2026-11-28) | bundle goal met at 203,596 B (#587, #591, #582, #584, #586, #588); line goal stayed open |
| 7 | Trig | worked in the trig repository, later |

### Steps 0 and 1

Seven removals were proposed on measured use over the 99,042-line corpus. The loose `then`/`else`
operators were kept but made single-shot, one per expression (#497). The
mutation audit (section 8) gave the pins and the consumer-corpus gate. The cold review of #504 found
two over-broad fixes that would have shipped as new silent miscompiles.

### Step 2: the s-expressions

The owner shortened the nine-PR plan after PR 4 (2026-11-26).
- **#515** the kinds table becomes the registry; a validator runs over the corpus and every row.
- **#516** one `["call", {opt, await}, callee, ...args]` for headless calls, `optcall`,
  `dammit!`/`dammit?`, `super`, dynamic import.
- **#517** modifiers in an attribute record; one `loop` kind; named `try` slots; no null
  placeholders; an absent slot is `["none", {}]`.
- **#518** leaves become nodes with ids and spans.
- Deferred: spellings (5), plumbing rows (8), the version header (9). Folded into step 4:
  `.parenthesized` (6) and the two wrong shapes, `x = b if c else d` and `f! x` (7).

PRs 3 and 4 used a temporary converter (`src/emitter-shape.js`) so the old emitter was not reworked
first. It was removed with #567.

### Step 3: the front end

The first reduced plan failed on contact: it moved schema, render, types and postfix conditionals
into the grammar but left implicit calls and objects in the rewriter, and all four run before the
implicit passes. A three-seat panel (a CoffeeScript designer, an LALR(1) specialist, a PEG/layout
specialist) re-planned it, and the owner approved its defaults:

- Keep LALR(1) and the Solar generator. PEG's ordered choice silently picks the first alternative,
  which rule 1 forbids.
- Postfix `if`/`unless` stays a lexer decision (unbounded lookahead).
- Implicit calls and objects open lexically. When the parser has no action for the next token, the
  driver inserts the innermost closer the layout pass opened and retries once (Haskell's
  `parse-error(t)` rule); if the retry fails it reports the original error. This needs an acceptance
  check on a copy of the parse stack.
- Types and schema become entry points of the one Solar table.

What the PRs did: #519 gates (old-vs-new tree and token diffs); #520 driver speed and the acceptance
hook; #521 gate factoring; #523 types as an entry point; #525, #526, #530 a lexer-owned mode stack,
embedded schema code parsed at parse time (deleting `schemaSubParse`), and the schema DSL grammar;
#545 fused retag and layout passes; #554 driver-owned closing (C17 and C41 pinned); #564 render
inline; #565 pruned context-carrying terminals; #562 made the regex-vs-divide ambiguity (C34)
reject. PR 3 (table compression) was skipped on the owner's condition that it must win on brotli
size; it was done as #631.

The profile showed `emit()` was about 53% of a compile, the lexer about 18%, the parser driver about
11% and source-map serialization about 15% (made lazy in #524); the earlier "front end is 84%"
figure did not hold.

### Step 4: the emitter

The 20,793-line emitter became `src/emit/`: `analyze.js` (one scope and binding pass), one lowering
file per area (`core`, `patterns`, `loops`, `components`, `render`, `schema`, `reactive`, `match`),
`face.js` (the TS face, out of the browser bundle), `builder.js` and `mapping.js`.

- **Engine language: JavaScript.** Rig had neither a wasm32 target nor callable exports, and its own
  rebuild had about a week to run. The documented tree makes a later port mechanical.
- **In place.** A second emitter grew beside the first for a while; the final route cleaned and
  split the existing one (#555, #559 to #563), moved the parser tree over (#567) and took the face
  out of the browser (#575). Emit ended 8% to 14% faster. The bundle fell from about 229 KB before
  step 4 to 208.6 KB at #575.

### Step 5: planned output improvements

- **5a #576** declarations at first write; the pin pass stays. Fixes: #578, #579, #580.
- **5b #581** value-position control flow assigned into branches instead of IIFEs: IIFEs 419 to 229,
  `if`/`try`/`switch` values 2.4x to 12x faster. It also closed a tail-return tunnel miscompile.
- **5c #577** one child-mount helper (`__mountChild`, `__setupChild`): component JS about 32%
  smaller, about 25 ns more per child mount (accepted by the owner).

### Step 5b: the shrink pass

The owner's hard goals, against the pre-rebuild baseline: source under 36,365 code lines, bundle
under 200 KB (204,800 B). The bundle goal was met at 203,596 B (#587 parse-table encoding and strict
browser parser,
#591 the face seam, #582, #584, #586, #588 dedupe). The line goal was
not: about 38.75k lines remained when dedupe ran out, and the owner approved a structural phase
(#592 to #603): real modules (#592), a render merge (#593, -149 code), a comment pass (#596,
#598 to #601), the render root-word rules (#597, #602) and context regrouping (#603). It left
main at 38,408 code and 18,310 comment lines, bundle 201,170 B.

The comment rule from that phase (owner, 2026-11-28): keep what you need to use or change the code
(maps, contracts, invariants, non-obvious why); delete what restates the next line, history and
untrue statements; add key information where it is missing. #596 over-deleted and #598 restored the
comments.

## 4. The four passes

After the structural phase the owner asked for continuous improvement in passes: measure, rank the
levers, land PRs, certify on a quiet machine. Each pass ended with a full certification (all test
lanes, the audit run alone, the browser and live tests, and an application check). Code and bundle
figures per pass are in the table in section 7.

### PASS 1: types once, one home per fact (1e432eb6 to 88780601)

Goal: the owner's lead item, "move it into the grammar, and don't do this three times; do it once."
24 PRs, #604 to #627.

- **Types, parsed once:** #609 (the grammar parses type and interface bodies and generics), #614
  (the hand validator is deleted; a strict parse rejects positioned), #619 (one tree-and-span
  renderer; the string re-parser is deleted), #626 (invalid TypeScript is rejected, each case
  checked against tsc). Net about -310 code. The owner's estimate of about 2,500 lines was not
  reachable: about 1,000 lines of `types.js` decide which tokens are a type, which is semantic
  evidence.
- **One home per fact:** #612, #616, #623, #624 (schema emission parsed once, closing a Never-List
  breach), #625, #607, #610, #604, #615.
- **Silent-miscompile classes closed:** #608, #622 (11 host globals and inline runtimes immune to
  user bindings), #617, #605, #620, #627.
- **Speed:** #606, #624. **Test reliability:** #611, #613, #621, #618.

Numbers: code -983, comments -181, bundle +3,231 B (the type grammar now parses every type form,
which costs parse-table states, 1,710 to about 1,970). TS face emit -8%; schema validate -60% / -50%
/ -23% (ok / parse / safe-invalid); reactive -58% / -35% / -19% (fan-out / write to effect / batch).
Applications (443 files): 430 identical, 0 changed, 0 newly failing. Certified: 15,649 tests, audit
51 green.

### PASS 2: bundle and rejections (88780601 to cfbdba19)

12 PRs: #628 to #635 and #637 to #640 (#636 closed, replaced by #639).

- **Bundle:** #631 parse-table encoding in the generator (cells predicted from column and row
  defaults, first-appearance state numbering, one `case` per action body): -4,723 B, decoded tables
  proven identical (1,969 states, 58,862 cells). #634 token names derived at load. Message dedupe
  saves nothing, because brotli already does it.
- **Rejections the owner approved:** #630 and #640 reject a component rendered as a value and any
  source name `globalThis`.
- **Render:** the binding-free token pass (#636) was built and reviewed, but two review rounds each
  found a silent-miscompile class, because a pass without binding knowledge has to guess. It was
  closed and deferred. #639 landed the safe subset.
- **TS face:** #632 casts render from the type tree and every `__rip*` name is minted; #635 branch
  narrowing for optional links; #637 type mapping rows recorded at emission.
- **Other:** #629, #633, #638 clean-up; #628 a private editor mirror per audit run.

Numbers: code -39, comments +39, `rip.min.js.br` -4,036 B, `rip.min.js` -201,210 B (the parse
table), cold import of `parser.js` -44% and of `rip.min.js` -24%. Applications: 430 identical.
Certified: 15,746 tests, audit 51 green. Withdrawn with evidence: an import-elision "fix" that broke
a running program (a key-only mention of a type-only export then threw at load); base semantics were
kept and pinned.

### PASS 3: render by syntax (cfbdba19 to d9f0ea6c)

28 PRs: #641 to #646, #648 to #669 (#647 closed). Goal: make a render line readable by syntax alone,
so no binding decides a reading, and fix the correctness issues found on the way.

- **Render:** #660 deleted the binding-guessing token pass. Supporting PRs: #649 (marks reject under
  a value reading), #658 (a line's block belongs to its head), #659 (three package sites written `=
  x`), #656 (one text rule), #664 (one tag per line), #666 (an unbound bare word in text rejects).
  #644, #648 and #651 reject a component or same-module class called without `new`.
- **Correctness:** #652 (a reactive child prop evaluates once, not twice; 666 sites in the
  applications), #655 (a throwing computed recovers; a throwing effect no longer stops the flush),
  #645 (template literal types parse as type syntax; fixes a load crash).
- **Editor:** #646 and #650 (refuse instead of answering through a stale or partial mirror), #653,
  #669; highlighting #668 (code-as-comment bleeds 98 to 0 across 958 files).
- **`rip check`:** #654 (walk 952 to 417 ms, wall -22%), #657, #661, #662, #665 (`--public`
  attribution). **Speed and docs:** #641, #663, #667.

Numbers: code +179, comments +135, bundle +2,326 B, JS compile -4% to -11%. The pass spent its lines
on correctness and the render rules, not on cutting. Certified: 16,012 tests, audit 51 green.
Applications: 163 changed files, all landed and enumerated patterns (#656, #652, and the
owner-applied edits for the render rules); 0 newly failing.

Closed or bounded with evidence: #647 (batched pin probes made pin text timing-dependent); the
`_`-in-render fix (not small; done in PASS 4); #666's tight-call rejection (`span parseInt(x)` is
legitimate). Studies with no code: a lexer rewrite (no), a Pug-style markup form (superseded by the
four-slot rule), in-memory tsgo faces (rejected: startup 25x to 90x slower, answers identical).

### PASS 4: the honest floor (77aa324e to d0a5fa78)

Nine PRs: #672 to #674, #676 to #680, and #675 (docs).

- **Correctness:** #672 render `_` (each generated render function declares its own `let _`); #677 a
  render `switch` evaluates its subject once (and fixed two `matchChain` silent miscompiles); #678 a
  closing bracket on the last line of an indented schema island compiles.
- **Shrink:** #673 (-84), #674 (-115), #676 (-118), #679 (-85), #680 (-97). Each was byte-identical
  or only inlined runtime text moved, and each measured neutral on speed.
- **Pin pass:** re-measured; the owner keeps it.

Numbers: code -432, comments +51, `src/emit` 15,259 to 15,138 code lines, bundle -1,212 B.

The goals, honestly. Whole `src/` under 36,365 was not reached (37,133; the measured clean floor is
about 37,100 to 37,290, a gap of about 770 lines). No clone of 12 lines or more is left in
production code. Closing the gap needs removals the owner declined: the pin mechanism (about -500),
runtime re-validation of hand-built schemas, `.d.ts` through tsgo, moving the HMR UI out of the
bundle. An emitter of 10k lines is not reachable cleanly either: the floor is about 15.1k. It would
mean deleting `analyze.js`'s rule-2 doctrine pass (3,221 lines, the silent-miscompile guard) or a
render grammar move the owner ruled out. That is a one-walk architecture, which is clean-room work.

Certified: 16,033 tests, audit 51 green, browser 25, live 13. Applications: 27 changed files,
exactly #677's enumerated list.

### PASS 4b: six regressions (d0a5fa78 to 143e156f)

Philip reviewed the changes from Nov 22 to Dec 1 and found six regressions. Each was reproduced on
both ends, then fixed at the owning layer. PRs #681 to #689.

| # | Regression | Fix | PR |
|---|---|---|---|
| 1 | `sqlSkeleton` leaks a `$$` body after a digit (patient data in error text); the splitter also split inside `1$$a;b$$` | one migrate lexer for both; every dollar-quote shape is redacted, even one glued to a name (fail closed) | #681 |
| 2 | keyed reorder mounts children with stale row data | one reconcile is one `__batch` | #685 |
| 3 | a stopped effect retains memory | `unlink` clears the `_readLink` memo; late reads of a disposed effect drop; `kill()` mid-evaluation stops tracking | #682 |
| 4 | the second effect error vanishes | the writer catches the first; every later one goes to the effect error reporter | #682 |
| 5 | `rip check` misses a wrong-type `in` | an `__in` list key must overlap the element type, like TypeScript's `===` | #684 |
| 6 | the REPL swallows a line after an unclosed backtick | line-bound delimiters are reported at once (also fixes `x = "abc`) | #683 |

Five pre-existing evaluation-order bugs found while reproducing were fixed in #686: a
slice-assignment start read twice, `for x in a() by b()` evaluating the step before the source, a
slice end that lost its grouping (plus a prefix-fusion fix: `-(--m)` was `---m`), an awaiting value
block followed by `.x`, `[0]`, a call or `**` reading the Promise, and `loop it` running zero times
(now rejects). The cold review found 2 blockers and 4 should-fix items; all were fixed and
rechecked. 22 pins.

Also: **#687** keyed-row content loss (a block root that anchors an `if`, `switch` or `for` now
moves with its content, and a new row no longer loses it; it moves output in 85 application files,
so it was held for the owner, who approved it); **#688** the S6 stack overflow (three analyze walks
are iterative over chain spines, byte-identical; S6 shapes emit at 64,000 links, main had 8,000);
**#689** ROADMAP.

Numbers: code +137, comments +99, bundle +1,395 B. Certified on `143e156f`: 16,081 tests in 30
lanes; audit 51 invariants green, 0 red; browser 25 passed, 1 skipped; live 13 passed; applications
443 files, 345 identical, 85 changed (exactly #687's set), 0 newly failing, 13 failing on both sides
for pre-rebuild reasons; medlabs 305 of 305. Every fix landed with pins that fail on the previous
main.

## 5. Owner rulings that shape the language

These are the rulings that are not obvious from the code. AGENTS.md holds the doctrine; the render
rules are written out in [TEMPLATES-PLAN.md](TEMPLATES-PLAN.md) (decisions 10 to 13); the rest are
pinned in `test/rip`. A PR number is where it landed.

### Syntax removed and kept

- Removed: `enum` (#509), `new X` construction (#511), `.=`, `do <expr>` and `on`/`off` (#497).
  `X.new` stays the construction spelling.
- Kept: pick `.{...}` / `?.{...}` (zero current uses), `yes`/`no`.
- Not added: a type-test form (`x is a string`) and literal membership. The guard statement
  (`ensure`) was never started.
- **Fresh binding is spelled `new x`** ("an x exists already; this is a new, lexically scoped x in
  this block"), preferred over `own x`. Not built; after the rebuild.
- **Default checker is Trig**, not tsrs; tsrs stays selectable through `RIP_CHECKER`.
- Duplicate spellings (`is`/`==`, `not`/`!`, and so on) are a lint matter, not a grammar matter, to
  keep JavaScript paste-ability.

### Render

- **Four slots** (owner, 2026-11-30; #660, #664): a render line is 1) head (component or tag, by
  spelling), 2) classes and attributes (boolean shorthand included), 3) text, 4) children (a block
  or `->`). A trailing plain value (word, chain, tight call, string) is text whatever it is spelled
  like. Alone on its own line a tag-spelled word is an element, and a value there is `= x`.
- **Bindings never choose a reading** (#660). The binding-guessing token pass was deleted. A bound
  tag-spelled head that carries positional content rejects with a fix-it; a bound head with only
  attributes or a block stays an element. Philip's medlabs lines changed 0.
- **One tag per render line** (#664). A word after a tag is text, never a tag; former nesting
  rejects with "put `X` on its own indented line". Components are included.
- **A one-line `->` ending a render line is an indented block** and belongs to the head. Callbacks
  need parentheses.
- **One text rule** (#656): every single-value text path renders `x ?? ''`, with no `String()`. null
  and undefined show nothing; 0 and false show. A multi-part interpolation keeps template semantics.
- **Render `=~` and `_`** (#672): each generated render function (create, effect, block factory,
  prop cell, handler) that holds a match declares its own `_`. A `_` read in a function with no
  match of its own, when the render writes `_`, rejects with the computed fix-it (`m ~=
  name.match(...)`).
- **A tight call is an element child only when its arguments include an attribute** (`span(class:
  KEYS, 'arrow keys')`); `caption(w.pr)` is a value call. Rejecting every unbound tight call was
  dropped (#666): `span parseInt(x)` is legitimate. Boolean shorthand is a slot-2 attribute.
- **A component rendered as a value rejects** (#630, #640). An uppercase first letter means a
  component, all-caps included.
- **A component or same-module class called without `new` rejects**, in render and in ordinary code,
  for proven classes only (#648, #651).
- **A render `switch` evaluates its subject once** (#677); leave transitions now always play.
- **A reactive child prop evaluates exactly once** (#652), through an updater effect seeded at
  construction. The child's write-back is kept.

### Runtime and types

- **A throwing effect does not stop the flush** (#655). The writer catches the first error; every
  later one goes to the effect error reporter (#682). A computed that throws recovers on the next
  change.
- **A keyed reorder is one batch** (#685). A row child's own `mounted` write takes effect when the
  reconcile ends.
- **A block root anchoring `if`/`switch`/`for` moves with its content** (#687).
- **The `in` overlap rule** (#684): an `in` list key must overlap the element type. Disjoint fails;
  a wider key passes; `never[]` takes anything.
- **Switches reject non-booleans** (`hmr: 1`), like `mappings` (#605). **`(Title)` is always a
  value** (#605).
- **One bundle** (owner, 2026-11-28): the schema runtime and HMR/dev code stay in the browser
  bundle. No lazy-load or dev split.
- **Rip code must keep working** (owner, 2026-11-28): no runtime-semantics change without the
  owner's explicit ruling. The pin pass is kept (measured: about -27% `rip check` time, but 9 true errors
  lost and 356 hovers to `any`). Re-measured in PASS 4: benefit unchanged, cost 30% of an
  all-packages run.
- **Fail closed on patient data** (#681): `sqlSkeleton` redacts every dollar-quote shape, even one
  glued to a name.

### Types and grammar

- **Types are parsed once, by the grammar** (owner, 2026-11-28). Five forms that ship invalid TS
  reject: `read: => string`, `typeof -1`, `Foo<A = -1>`, `m(-1): void`, `Foo<T = number>`. A
  one-line `{a: number b: string}` rejects ("it would be a comma in the middle").
- **Language rulings made during the rebuild** (pinned in `test/rip`): `x.y :z` is a call; a class
  field or component prop typed by one bare literal with no value rejects (C7); `:it` is a symbol,
  never a bare `it`; bare `it` with no binding rejects except in a parameterless function value; a
  block `def` or `class` after a write to its name rejects; a loop guard or `by` writing the loop
  variable rejects (`when (i is 1)` is fine); conflicting annotations reject; an implicit `key: x =
  v` rejects (braces or parentheses are legal); shorthand keys must be names; the C34
  regex-vs-divide ambiguity rejects; member reads off literals and code expressions in types reject.
- **`@primaryKey` message becomes `@primary`** (#615). **`src/grammar/test` stays where it is**
  (owner, 2026-11-28).

### Process rulings

- **The owner approves every merge**, or delegates the call by the owner's bar ("clean, succinct, correct,
  POLS; prior code keeps working"). An approval relayed by another session is not approval.
- **Application gate:** before any PR that can change output merges, the owner's roughly 443
  application files compile with main and with the PR, and the medlabs tests run. A newly failing
  file or a medlabs failure blocks the merge.
- **An unexplained output difference stops the PR.** **One `main` and no worktrees at rest.**

## 6. Audit findings that still matter

The two audits that opened the rebuild (grammar and IR; back end and runtime) produced many
findings. These are the ones that still matter, and what became of each.

### Grammar and IR

| Finding | Status |
|---|---|
| The s-expression is not the IR; leaves are bare strings | Fixed in part: kinds registry #515, one call head #516, attribute records #517, leaves as nodes #518. Spellings, plumbing rows and the version header were deferred (section 9) |
| About 9,000 lines of structure run before the grammar | Types and schema now go through the grammar (#523, #525, #526, #530, #609, #614, #619). Render stays a token pass but follows syntax alone (#660). The render-into-grammar move is ruled out: element lines cannot move because juxtaposition is lexer-made and tag-versus-name is scope |
| Defects at the pass boundaries (C7, C17, C41, C34, C8) | C17 and C41 pinned by #554; C34 rejects positioned (#562); C7 rejects (class field typed by one bare literal); C8 ruled so bare `it` with no binding rejects |
| Combinatorial rule explosion; declared conflicts | Step 3 PR 4 (#521) factored the gates (the plan counted 292 declared conflicts and targeted 180 of them). The generator now predicts table cells (#631) |
| `parser.js` is 501 KB (29 KB brotli); `ruleNames` unused | `ruleNames` export folded into step 3 PR 5 (#523) so the browser bundle drops it; parse-table encoding #631 (`rip.min.js` -201,210 B); strict parser in the browser, repair table generated into `src/parser-repair.js` (#587) |
| `x = b if c else d` and `f! x` parse into the wrong shape | Planned as step 2 PR 7; folded into step 4, with no separate PR |
| Context-carrying terminals (45 of 139) | Step 3 PR 10 (#565) pruned them |
| `=` writes the enclosing scope (C8, C9, C36) | Not changed. `new x` is the agreed spelling, deferred until after the rebuild |
| `in` is overloaded and wrong for Set and Map (C35) | The `in` overlap rule for the checker (#684). No membership syntax |
| Missing syntax: `ensure`, type test, literal membership | Owner: no type test, no membership; `ensure` never started |

### Back end and runtime

| Finding | Status |
|---|---|
| The emitter is one class of 516 methods, 18 tree walks | `src/emit/` split by area (#563); one scope and binding pass in `analyze.js`; #688 made the deep chain walks iterative |
| The TS face is woven through 68 shared methods | `face.js`, out of the browser bundle (#575, #591) |
| About 30 ASCII identifier regexes break the one-vocabulary rule; `import { Size, Größe }` miscompiles | Tree facts replace source regexes (#625, five latent bugs fixed); export census reads parser records (#653); one identifier vocabulary, with `TS_IDENT_SOURCE` the sanctioned counterpart in TS text (#669). The `Größe` miscompile was fixed with the emitter's one identifier vocabulary (#495) |
| `emit()` re-enters the lexer for schema bodies (`schemaSubParse`) | Deleted by step 3 PR 6b (#526) and #624 |
| A `switch` in tail position gets a needless IIFE; a render tag or parameter named `p` pulls in stdlib | Value-position control flow written into branches (#581); IIFEs 419 to 229. A render `<p>` no longer pulls in the stdlib (#516) |
| Child-component scaffolding is about 28% of emitted bytes | One mount helper (#577): component JS about 32% smaller |
| Hoisted `let x;` defeats TypeScript inference (the reason for the pin pass) | Declarations at first write (#576). The pin pass stays: it still catches real errors |
| `rip check` spends its time on Rip's overhead | Walk 952 to 417 ms (#654), order-independent verdicts (#657); `--public` attribution (#661, #662, #665). `rip check packages/ui` was flat at 1.94 s over PASS 1 |
| A `__state` costs 603 B; each effect run re-adds itself to every dependency | Class-based signals (#498): about 6x less memory per state, 11x faster construction |
| Comment lines are 30.5% of `src/` | The comment rule (section 3, step 5b) became a review lens |
| Browser payload is 82% compiler | Shipping a runtime-only bundle needs production publication: not yet |

## 7. Final numbers

Start-versus-end figures that appear in the project's own results records. The start column is the
pre-rebuild baseline `d3e626ec` (2026-11-25, the last main before step 2) unless noted. The line
counter is the repository's hand-written code-line count, which excludes generated files.

| Measure | Start | End (`143e156f`) |
|---|---:|---:|
| `src/` code lines | 36,365 | 37,270 |
| `src/` comment lines | 17,100 | 18,453 |
| Old emitter code lines (`emitter.js` plus `builder.js`) / `src/emit/` | 13,378 | 15,138 (end of PASS 4) |
| `rip.min.js.br` | 202.7 KB | 202,874 B |
| `rip.min.js` | 1.18 MB (`79c0e4af`) | 806,338 B |
| Tests (language rows / `test:all`) | 3,225 language rows (`79c0e4af`) | 16,081 tests in 30 lanes |
| Audit invariants green | | 51 (first recorded at PASS 1) |
| Owner applications (443 files) | 430 compile, 13 fail for pre-rebuild reasons | 345 identical, 85 changed by #687, 0 newly failing, 13 fail on both sides |
| medlabs tests | 305 | 305 |

Where the lines went across the rebuild:

| Point | Code lines | Comment lines | `rip.min.js.br` |
|---|---:|---:|---:|
| `d3e626ec`, pre-rebuild | 36,365 | 17,100 | 202.7 KB |
| `2504cd9c`, end of step 4 | 39,480 | | |
| `5177a1d5`, after step 5 | 39,303 | | 224.2 KB |
| `0181d158`, start of structural phase | 38,758 | 17,767 | 203,596 B |
| `1e432eb6`, start of PASS 1 | 38,408 | 18,310 | 201,170 B |
| `88780601`, end of PASS 1 | 37,425 | 18,129 | 204,401 B |
| `cfbdba19`, end of PASS 2 | 37,386 | 18,168 | 200,365 B |
| `d9f0ea6c`, end of PASS 3 | 37,565 | 18,303 | 202,691 B |
| `d0a5fa78`, end of PASS 4 | 37,133 | 18,354 | 201,479 B |
| `143e156f`, end of PASS 4b | 37,270 | 18,453 | 202,874 B |

Source grew while both engines coexisted and came back down by the passes. It did not return to the
baseline because the passes spent lines on correctness: new positioned rejections, the
double-evaluation fix, the render rules, the editor's honest-refusal machinery.

Speed (interleaved A/B, rotated order): compile about 20% faster than the September and pre-rebuild
versions, with output 17% smaller (PASS 1); emit 8% to 14% faster after the face left the browser
(#575); value-position control flow 2.4x to 12x (#581); the speed figures per PR are in section 4.

## 8. Mutation audit

The mutation audit perturbs the engine mechanically (lexer passes, parser-table cells, emitter
branches), runs the suite against each mutant, and counts the survivors. A survivor is engine
behavior no test constrains, so a rewrite could change it silently. It is CLEANROOM's precondition
([CLEANROOM.md](CLEANROOM.md)) and should be rerun before that work starts. The tool is
`scripts/mutate.mjs`; its header documents the commands (`gen`, `gen-table`, `run`, `report`).

The Nov 25 result: 28,033 mutants, 6,131 survived both test stages. The 1,221 survivors in the lexer
passes were triaged by hand: 757 pinned (#507), 428 equivalent with reasons, the bugs fixed (#504)
or listed. Of the other 4,910, the consumer-corpus gate (#508, #510) kills the 495 that move any
package or row output. That left 4,415 unobserved: 2,173 parser-table cell flips, 2,168 in the
emitter, and 74 in `render.js`, `compiler.js` and `schema.js`.

The per-line survivor lists were dropped: they point at the old file layout (`emitter.js` no longer
exists) and would mislead. Rerun the tool to regenerate them against the current engine. The
riskiest emitter groups were never reviewed by agents; that review waits for a reason.

## 9. Open follow-ups

Each item is in [ROADMAP.md](ROADMAP.md) unless marked "not there".

From PASS 4b (not fixed):

- A child component whose own render root is control flow, or that has several roots, still loses
  content when its row moves; a multi-root child beside another root renders nothing at mount; an
  arm leaving through a transition is not carried when its row moves. ("Row content that a move
  leaves behind".)
- Not there: a nested flush delivers an outer-queued effect's error into the body of the effect
  whose write started it; index and call chains past about 8,000 links reject (loudly); `loop (it
  for it in xs).length` and `loop (do (it = 3) -> it)` reject although neither reads an outer `it`
  (loudly); the TS face prints a redundant paren for an update under a cast.

From PASS 4:

- A render local in a `switch` `when` (inside a loop) compiles while the same local in an `else if`
  link rejects. ("Render loop-row locals in branch tests".)
- Not there: #672 nits (an unused `let _` in a few shapes; TS7034 when a loop `key:` reads the
  source's match; the TS item stays implicitly `any` when a loop source writes `_`); component
  computeds share one `_`; an optional pin-pass cross-run cache. The pin pass itself is kept.

From PASS 3, all in ROADMAP: editor request-lifecycle gaps, a real-engine highlighting harness,
`--public` under-reports and misattributions, the no-`new` calls not yet rejected, render text read
by binding alone, editor mis-colorings.

Plan items never done: the deferred s-expression PRs (spellings, plumbing rows, the version header
documented in PIPELINE.md); production publication of precompiled JavaScript with a runtime-only
bundle (ROADMAP: deliberately deferred); the Trig and Rig end state (`rip check` on native Trig, the
editor once Trig has a language service, the browser once Rig builds wasm32), worked in the trig
repository; the `new x` fresh binding and the `ensure` guard statement (neither started; CLEANROOM's
non-goal applies: no language changes during the engine rewrite); the line goal (36,365) and emitter
goal (10k), whose floor the owner accepted and which are clean-room work if wanted.

Flakes seen, none open: `landing.census` under concurrent audits in one checkout (fixed by
#628), two timing-bet tests in `packages/sites` (fixed by #671), and the `packages/vscode`
editor suite stalling under a Bun 1.4.5 stdout-read defect (it runs with `--max-concurrency=1`;
whether to file it upstream is the owner's call).

## 10. Lessons for process

- **Cold reviews paid on almost every behavior-moving PR.** A fresh agent with only the diff and
  AGENTS.md, told to break it, found a blocker or a silent class again and again: #504, types PR 1,
  #630, #632, #635, #649, #651, #652, #660, #662, #664, #665, #666, #672, #677, #682, #685, #686,
  #687. Rechecks after fixes found new defects at least four times. Keep both. Byte-identical
  refactors got clean reviews with readability findings only.
- **Certify the merged main, one lane at a time.** The main checkout is what the global `rip` runs
  from. Each lane starts only with the 1-minute load under 6. The audit runs alone: concurrent
  audits in one checkout share an editor mirror and turn `landing.census` red.
- **Idle sleep invalidates a run.** The machine slept through background runs in PASS 4b (test
  durations of 900 s and more, dozens of failures). Treat such a run as invalid, not as failures,
  and run the gates in the foreground.
- **A byte-identical gate beats judgment.** The consumer-corpus gate (`bun
  scripts/consumer-diff.mjs`) plus the application check made "no silent change" a fact instead of a
  claim.
- **A token pass that guesses at scope produces silent miscompiles.** The binding-free render pass
  (#636) found two classes in two review rounds. Stop after one round of new silent classes and
  narrow rather than iterate. Tailwind class spellings include `/`, `?` and `:`; never assume a
  shorthand's character set. Bound fix rounds the same way: #642, #647, #650, the `_` fix and #666's
  second commit were settled by a stop rule.
- **Measure before claiming.** A claimed `rip check` regression of 15 s to 42 s was load, refuted by
  an interleaved run. A worker's A/B against a stale base was wrong (#676: -616 B claimed, about
  -100 B real); re-measure every delta on the merged head. In-process A/B is biased by import order:
  rotate, force GC, add an A/A control. Above load of about 8, timing is void. Brotli moves about
  150 B on edits that change nothing, so judge bundle effect by `rip.min.js` too. "Identical across
  N runs" missed #647's timing dependence; a determinism claim needs an adversarial harness.
- **Workers drift to more lines unless the brief says lines are the goal,** and they compress
  contract comments when restructuring. Give an explicit default (restore or keep) rather than
  "judge each hunk". A worker's "approved queue" fix still needs checking against "existing code
  keeps working" (the import-elision fix).
- **Shell hygiene.** A failed `cd` followed by `;` ran a `cp` in the wrong directory and created a
  stray `packages` directory that every application then resolved as its stdlib. Use absolute
  destinations and `&&` after every `cd`. An unquoted zsh variable holding a file list is one
  argument. A load-wait loop that greps process text matches its own shell; match real processes by
  PID, and never `pkill` by pattern.
- **Briefs say "no sub-agents"** unless wanted, and name the worktree: sub-agents edit in the
  orchestrator's directory otherwise.
