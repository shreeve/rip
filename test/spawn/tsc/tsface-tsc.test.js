// The TS face's TypeScript-validity gate: the INDEPENDENT
// verification that face output is real TypeScript — `tsc` is the
// repository's pinned TypeScript (test/support/tsc.js resolveTsc),
// exactly as test/toolchain/dts-tsc.test.js runs the declaration gate.
// These tsc-spawning tiers run under the extended-tier script
// (`bun run test:all`); a missing install throws (loud), never skips.
//
// Two tiers, because the corpus is a COMPILATION fixture set, not a
// type-correct program set (files reference undefined names, mix types
// deliberately — an editor surfaces those as ordinary diagnostics):
//
//   1. SYNTAX floor, whole corpus: every face must PARSE as
//      TypeScript — no TS1xxx (grammar) diagnostics anywhere. Faces
//      compile under runtimeDelivery 'none' with the feature-runtime
//      names ambient-declared, and each file gains `export {}` so it
//      checks in module scope (isolating fixture globals from each
//      other and from lib.dom; the appended line is isolation idiom,
//      not part of the artifact under test).
//   2. CLEAN rows: self-contained typed programs must check with ZERO
//      diagnostics — annotations engage the checker for real — and a
//      deliberate violation must FAIL, so the gate has teeth.
import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { spawnSync } from '../../support/spawn.js';
import { join } from 'path';
import { tmpdir } from 'os';
import { compile } from '../../../src/compiler.js';
import { describeExtended, EXTENDED } from '../../support/extended.js';
import { tscBatch } from '../../support/tscbatch.js';
import { resolveTsc } from '../../support/tsc.js';
import { AMBIENT } from '../../support/ambient.js';
import { ripFiles } from '../../support/rip-files.js';

// tsc is the repository's pinned TypeScript (resolveTsc), resolved only
// in the extended tier that spawns it. A missing install throws here —
// loud, a broken environment — never a silent skip.
const TSC = EXTENDED ? resolveTsc() : null;
const TSC_TIMEOUT = 120_000;


// tsc over a set of {name: text} files in a fresh temp dir; returns
// the combined diagnostic output. noImplicitAny stays OFF — unannotated
// Rip is legal, and the editor path suppresses the implicit-any family
// per-code instead (the gradual-typing posture — `SUPPRESSED_TS_CODES`
// in packages/vscode/src/translate.js).
const tscRun = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'rip-tsface-'));
  try {
    const names = [];
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text);
      names.push(name);
    }
    // noImplicitAny pinned OFF explicitly (TS 6 CLI defaults it on):
    // unannotated Rip is legal, and the editor path suppresses the
    // implicit-any family per-code instead (the gradual-typing posture).
    const r = spawnSync(TSC, ['--noEmit', '--target', 'es2022', '--lib', 'es2022,dom', '--module', 'esnext', '--noImplicitAny', 'false', ...names], {
      cwd: dir,
      encoding: 'utf8',
    });
    if (r.error) {
      throw new Error(`cannot run tsc at ${TSC} (${r.error.message}) — try re-running \`bun install\``);
    }
    return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const corpusDir = join(import.meta.dir, '../../corpus');
const corpusFiles = ripFiles(corpusDir);

// The rows run in the EXTENDED tier only; tsc is the repo's pinned
// TypeScript, so absence is a loud install error (resolveTsc throws),
// never a silent skip.
const describeTscExtended = describeExtended;

describeTscExtended('tier 1: every corpus TS face parses as TypeScript (no TS1xxx diagnostics)', () => {
  test('the whole corpus, one tsc program', () => {
    const files = { 'ambient.d.ts': AMBIENT };
    for (const f of corpusFiles) {
      const source = readFileSync(join(corpusDir, f), 'utf8');
      const faced = compile(source, { path: f, runtimeDelivery: 'none', face: 'ts' });
      files[f.replace(/\.rip$/, '.ts')] = `${faced.code}\nexport {};\n`;
    }
    const { output } = tscRun(files);
    const syntaxErrors = output.split('\n').filter((line) => /error TS1\d{3}:/.test(line));
    expect(syntaxErrors, `TS-face syntax errors:\n${syntaxErrors.join('\n')}`).toEqual([]);
  }, TSC_TIMEOUT);
});

const CLEAN_ROWS = [
    // hoisted-let typing: annotation reaches the declaration
 'x: number = 5\nx = 7',
 'r: Map<string, number>\nr = Map.new()',
    // the TS2454 class stays quiet (definite-assignment
    // assertion): read-before-assign and conditional-assign-then-read
    // are LEGAL Rip (hoisted reads yield undefined) — annotating must
    // not make them diagnostics
 'y: number\nz = y\ny = 1',
 'flag = true\ny: number\nif flag\n  y = 1\nz = y',
    // params/returns/defaults/rests, async Promise spelling
 'def f(a: string, b: number = 2): boolean\n  b > 1 and a.length > 0\nf("s", 3)',
 'def go(a: number): number\n  await a\ngo(1)',
 'sum = (...xs: number[]) -> xs.length\nsum(1, 2)',
    // structured aliases/interfaces, generics, member use
 'type Opts = {a: number, b?: string}\npair = ({a, b}: Opts = {a: 2}) -> a\npair({a: 1, b: "s"})',
 'interface P<T extends string>\n  x: T\n  m(v: T): number\nuse = (p: P<"k">) -> p.m(p.x)',
    // overloads through the face
 'def pick(a: number): string\ndef pick(a: string): string\ndef pick(a)\n  String(a)\npick(1).length',
    // class surface
 'class A\n  x: number = 5\n  m: (v: number): number -> v + @x\na = A.new()\na.m(2)',
    // reactive containers/readonly/effect handles
 'count: number := 0\ntotal: number ~= count * 2\nro: string =! "s"\ncount = total + ro.length',
    // void definitions
 'def save!(x: number)\n  x\nsave(1)',
    // generators: the void spelling and the async wrap are both
    // WRONG for one (TS2505 / a Promise the iterator never yields), so
    // neither is emitted — every surface that annotates a return has a
    // row here, and each was red before the rule reached it
 'def pump!()\n  yield 1\npump()',
 'pump! = ->\n  yield 1\npump()',
 'class A\n  pump!: ->\n    yield 1\na = A.new()\na.pump()',
 'o =\n  pump!: ->\n    yield 1\no.pump()',
    // the author-spelled iterator passes through unwrapped, which is
    // the escape hatch that makes emitting nothing above sufficient
 'def numbers(): Generator<number>\n  yield 1\nn: number = numbers().next().value\nn = 2',
 'def drain(s: number): AsyncGenerator<number>\n  yield await s\ndrain(1)',
 'o =\n  drain: (s: number): AsyncGenerator<number> ->\n    yield await s\no.drain(1)',
    // the component companion renders each member's type a SECOND
    // time, and IT is what a consumer reads — so the use site here
    // CONSUMES the generator (`.next()`), which a companion still
    // publishing `void` cannot satisfy. Calling it and dropping the
    // result would pass against either spelling and pin nothing.
 'C = component\n  pump! = ->\n    yield 1\n  drain = (s: number): AsyncGenerator<number> ->\n    yield await s\n  render\n    div "x"\nuse = (c: C) -> c.pump().next()\nconsole.log C, use',
    // a bare `true`/`false` render word is its spelling as text, which
    // createTextNode(string) takes
 'C = component\n  render\n    div\n      true\n      p false\nconsole.log C',
    // object-literal methods: the return annotation types the CALL,
    // in the standalone literal and in the argument position where a
    // literal is contextually typed (`Object.assign`)
 'o =\n  lit: (x: number): string ->\n    String(x)\nn: number = o.lit(1).length\nn = 2',
 'a = Object.assign((->),\n  inner: (x: number): string ->\n    String(x)\n)\nn: number = a.inner(1).length\nn = 2',
    // casts: the assertion reaches the checker — `items`
    // evolves to string[] from the cast, so the member chain types
 'raw = JSON.parse("[]")\nitems = raw as string[]\nk = items[0].length\nk = 2',
    // satisfies: the check leaves the value's own type standing —
    // the key stays a known member and a literal field against a
    // literal union keeps its literal type, where a `Record<string,
    // Entry>` annotation would widen both
 'type Path = "/d" | "/e"\ntype Entry = { href: Path, name: string }\nentries = { dialog: { href: "/d", name: "Dialog" } } satisfies Record<string, Entry>\nn: number = entries.dialog.name.length\nhere: "/d" = entries.dialog.href\nn = 2',
    // TS directive comments: each row carries a REAL violation
    // beneath its directive, so a clean check proves the directive
    // landed on the diagnostic-bearing line (the self-checking
    // property's positive half; TS2578 teeth below). Operands are
    // annotated because this gate pins noImplicitAny OFF — evolving-
    // let inference is the editor posture, not the gate's.
 'count: number = 3\nratio: number = 1.5\n# @ts-expect-error totals mix\nbadTotal: string = count + ratio',
 'name = "world"\nn: number\n# @ts-expect-error interpolation is a string\nn = "hi #{name}"',
 'items: string[] = ["a", "b"]\nflag: boolean\n# @ts-expect-error element is a string\nflag = items[0]',
    // the callback spelled `=>` keeps the whole statement on one face
    // line, so the directive governs the error directly. Its `->` twin
    // lowers to a multi-line function body and is pinned in PLACED_ROWS
    // instead, where WHERE the error lands is the thing under test.
 'items: number[] = [1, 2, 3]\n# @ts-expect-error reduce yields a number\ntotal: string = items.reduce(((acc, n) => acc + n), 0)',
 'type Pair = [number, string]\np: Pair\np = [1, "a"]\n# @ts-expect-error index 1 is the string arm\nk: number = p[1]',
 '# @ts-ignore\nbroken: number = "s"\nbroken = 2',
    // hoist-line placement: single-name only — the forward's
    // unresolved type (TS2304) fires on `let q!: Missing`, the one
    // line the directive governs
 '# @ts-expect-error unresolved forward type\nq: Missing\nq = 1',
    // cluster placement: the single-line alias body's TS2304 fires on
    // the scope-top cluster line the directive follows it to
 '# @ts-expect-error unresolved alias body\ntype X = Missing\nz = 1\nz = 2',
    // class member placement (the review-round HIGH): the field row
    // carries the violation, the directive sits directly above it
 'class A\n  # @ts-expect-error field violation\n  x: number = "s"\na = A.new()',
    // file-level @ts-nocheck: the whole file skips checking
 '# @ts-nocheck\nx: number = 5\nx = "not a number"',
    // types-gaps wave: type declarations in LOWERED value bodies —
    // the alias renders inside the IIFE (statement slots exist), so
    // the cast beneath it resolves; an erased alias would draw TS2304
 'x = try\n  type T = number\n  v = 1 as T\n  v\ncatch e\n  0\nx = 2',
 'q: number = 1\nx = switch q\n  when 1\n    type S = string\n    "a" as S\n  else "b"\nx = "c"',
    // the SLOTLESS twin: a ternary-lowered branch's alias flushes to
    // the enclosing list — TS hoists type declarations, so the
    // displaced line still governs the arm's cast
 'q: number = 1\nc = q > 0\ng = if c\n  type M = number\n  1 as M\nelse\n  0\ng = 2',
    //  schema type story: the parse result carries the field
    // types (a validation kind), and every behavior split types
 'S = schema :shape\n  name! string\n  size? integer\n  label: (p) -> p + @name\np = S.parse({})\nn: string = p.name\nn = "z"',
    // :model — statics through ModelSchema, the typed query chain
    // over declared columns, relation accessors between same-file
    // models, and callable `this` (hook + scope) typed per (ii)
 'Org = schema :model\n  title! string\nUser = schema :model\n  name!  string\n  active? boolean\n  @times\n  @belongsTo Org\n  beforeSave: -> @name = @name.trim()\n  @scope :live, -> @where(active: true)\nrun = ->\n  u = await User.find(1)\n  if u\n    s: string = u.name\n    org = await u.org()\n    t: string = org.title if org\n    rows = await User.live().where(name: "a").all()\n    made = await User.create(name: "n", orgId: 1)\n    s = made.name',
    // :enum narrows through the bare-member type guard; :union types
    // the parse result as the constituent union
 'Role = schema :enum\n  :admin\n  :viewer\nv = JSON.parse("x")\nr: Role = "admin"\nr = Role.parse(v)\nif Role.ok(v)\n  r = v',
 'Click = schema :shape\n  kind! "click"\n  x! integer\nScroll = schema :shape\n  kind! "scroll"\n  dy! integer\nEvent = schema :union\n  @on :kind\n  Click\n  Scroll\ne = Event.parse(JSON.parse("x"))\nn: number = if e.kind is "click" then e.x else e.dy\nn = 2',
    // the algebra generics: a derived schema types through TS's own
    // Pick/Omit (the face needs no emission for it)
 'Base = schema :shape\n  a! string\n  b? integer\nView = Base.omit("b")\nw = View.parse({})\ns: string = w.a\ns = "z"',
    // A derivation's COMPANION and the type its algebra call yields are
    // two independent computations of one shape — the folder projects
    // the field set, the intrinsic `pick`/`omit` signatures apply TS's
    // own Pick/Omit. Assigning each to the other is what makes them one
    // claim: were the folder to drift from `projectableFields`, a
    // companion naming a field the algebra does not (or missing one it
    // does) fails here rather than shipping a wrong shape. The model
    // arm carries the implicit columns — id and @times — which is
    // where the two field sets are computed most differently.
 'Base = schema :shape\n  a! string\n  b? integer\nView = Base.omit("b")\nv: View = View.parse({})\nechoed = View.parse({})\nechoed = v\ns: string = v.a\ns = "z"',
 'User = schema :model\n  name! string\n  @times\nView = User.pick("id", "name", "createdAt")\nv: View = View.parse({})\nechoed = View.parse({})\nechoed = v\ni: number = v.id\nn: string = v.name\nn = "z"\ni = 2',
    // the story inside a function scope: the aliases are block-scoped
    // under the schema's own name, so the parse result, a behavior
    // member, the model statics and query chain, and an `input:`-style
    // consumer all type there as they do at module scope; a tail
    // declaration's behavior object follows the return
 'mk = ->\n  S = schema :shape\n    name! string\n    size? integer\n    label: (p) -> p + @name\n  p = S.parse({})\n  n: string = p.name\n  n = "z"\n  S',
 'mk = ->\n  S = schema :shape\n    a! string\n    full: ~> @a\nv = mk().parse({})\ns: string = v.full\ns = "z"',
 'run = ->\n  U = schema :model\n    name! string\n    active? boolean\n    @scope :live, -> @where(active: true)\n  u = await U.find(1)\n  s: string = u.name if u\n  rows = await U.live().all()\n  s = "z"',
    // a scope takes its declared parameters, and every chain step keeps
    // the model's scopes, from the model and from a scope alike
 'P = schema :model\n  name! string\n  @scope :named, (n: string) -> @where(name: n)\n  @scope :live, -> @where(name: "a")\nq: PQuery = P.named("a").where(name: "b").live()\nq = P.where(name: "b").limit(2).named("c")\nq = q.includes().unscoped().withDeleted()',
    // `in` over a list is membership, so any value may be sought in it,
    // through a bound container and a constructed one alike
 'f = (x: unknown, xs: unknown[], s: string, word: string) ->\n  a: boolean = x in xs\n  b: boolean = x in xs.slice()\n  c: boolean = s in word\n  d: boolean = "k" in { k: 1 }\n  [a, b, c, d]\nconsole.log f',
    // a key that could equal an element is a fair question, however much
    // wider its type; an empty list takes any key
 'f = (n: number | undefined, u: unknown, s: string, xs: number[]) ->\n  a: boolean = n in xs\n  b: boolean = u in xs\n  c: boolean = s in ["a", "b"]\n  d: boolean = "x" in []\n  e: boolean = s not in ["a"]\n  [a, b, c, d, e]\nconsole.log f',
    // a required field its transform supplies is optional at create: the
    // transform reads the whole input, and `!` judges what it returns
 'T = schema :model\n  eid! string, -> it.eid or "minted"\n  name! string\nrun = ->\n  t = await T.create(name: "x")\n  s: string = t.eid',
    // order takes trusted SQL, a {field: direction} object, or a list of
    // them; order, limit, and offset start a chain from the model
 'O = schema :model\n  name! string\n  rank? integer\nrun = ->\n  a = await O.order(name: "desc").limit(2).offset(1).all()\n  b = await O.where(name: "x").order([{ rank: "ASC" }, { name: "desc nulls last" }]).all()\n  c = await O.order("name ASC").first()\n  d = await O.limit(5).order(id: "asc").all()\n  n: string = a[0].name',
 'post = (path: string, opts: { input: Schema<unknown> }) -> path\nrun = ->\n  Signup = schema :input\n    name! 2..20\n    age? ~integer\n  post "/signup", input: Signup',
 'mk = (c: boolean) ->\n  if c\n    S = schema :shape\n      a! string\n  v = S.parse({})\n  a: string = v.a\n  a = "z"\n  S',
    //  the component member model — every member kind's declare,
    // methods/hooks, the ctor and _init props annotations, the
    // companion interface used as an annotation type
 'Counter = component\n  count := 0\n  @title: string\n  @max?: number\n  @step: number := 1\n  total: number ~= count * 2\n  limit: number =! 100\n  note = "n"\n  bump = (n: number): number -> count += n\n  mounted = -> 1\nuse = (c: Counter) -> c.count.value\nconsole.log Counter, use',
    //  a two-component program — child props in all three prop
    // classes, a callback prop the child calls, a DOM listener on a
    // hosted child, children through slot, extends — the composed face
    // checks clean
 'Chip = component extends span\n  @label := "c"\n  @onPick?: (label: string) => void\n  fire = ->\n    onPick? label\n  render\n    span.chip\n      = @label\nDeck = component extends section\n  name := "n"\n  picked = (label: string) -> 1\n  onClick = (e: MouseEvent) -> 1\n  render\n    section.deck\n      Chip label: name, onPick: picked, @click: @onClick\n        "projected"\nconsole.log Chip, Deck',
    //  offer/accept + the dynamic render layer (swap/reconcile
    // scaffolding, bind, ref) stay quiet through the face
 'App = component\n  offer theme := "dark"\n  items := [1]\n  vis := true\n  sel := ""\n  el := null\n  onClick = -> vis = !vis\n  render\n    div\n      button @click: onClick\n      if vis\n        p "on"\n      ul\n        for item in items\n          li key: item\n            = item\n      input type: "text", value <=> sel\n      div ref: el\nSub = component\n  accept theme from App\n  render\n    span\n      = @theme\nconsole.log App, Sub',
    // The GPT addendum F1: a declared @children prop owns the key —
    // the face carries NO duplicate `children` entries (was TS2300 ×4
    // + TS2717 ×2 on this five-line legal component)
 'Child = component\n  @children: string\n  render\n    div "x"\nHost = component\n  msg := "hi"\n  render\n    section\n      Child children: msg\nconsole.log Child, Host',
    // A bind into a CHAIN notifies the root container with
    // `.touch?.()` — a nested write changes no container identity. The
    // member is annotated so the container type is real and the call
    // meets a checked receiver; an inferred `any` would type-check
    // whatever the face spelled and prove nothing.
 'Form = component\n  data: { first: string } := { first: "" }\n  render\n    input type: "text", value <=> data.first\nconsole.log Form',
    // The context API from source: a read is the provider's offered
    // container, through an alias and a generic provider alike, the probe
    // answers a boolean, and a wrap keeps the function's own parameters
    // and return (plus the undefined a routed throw leaves)
 'Root = component\n  offer open := false\n  offer depth: number := 1\n  render\n    slot\nSelect<T extends { id: number }> = component\n  offer @options: T[] := []\n  render\n    slot\nAlias = Root\nPart = component\n  mounted = ->\n    setContext("extra", 1)\n    flag: boolean = getContext(Root, "open").value\n    depth: number = getContext(Alias, "depth").value\n    ids: number[] = getContext(Select, "options").value.map((o) -> o.id)\n    has: boolean = hasContext(Root, "open")\n    safe = __catchErrors((n: number) -> n + 1)\n    m: number | undefined = safe(1)\n    console.log flag, depth, ids, has, m\n  render\n    span\nconsole.log Part',
];

// The clean rows check as ONE tsc program: one file per row,
// module-isolated by their appended `export {}`, diagnostics
// attributed back per row by tsc's file-prefixed output. Row faces
// compile only when the extended tier will consume them.
let cleanBatch = null;
const cleanFiles = { 'ambient.d.ts': AMBIENT };
if (EXTENDED && TSC) {
  for (const [i, src] of CLEAN_ROWS.entries()) {
    const faced = compile(src, { runtimeDelivery: 'none', face: 'ts' });
    cleanFiles[`row${i}.ts`] = `${faced.code}\nexport {};\n`;
  }
}
const runCleanBatch = () => {
  cleanBatch ??= tscBatch(TSC, cleanFiles, ['--module', 'esnext', '--noImplicitAny', 'false']);
  return cleanBatch;
};

describeTscExtended('the module marker: two non-module faces coexist in one program VERBATIM', () => {
  // The VERBATIM rows: these faces check as the EDITOR serves them —
  // no harness-appended `export {}` — because each non-module face
  // carries its OWN marker. Without it both would be global
  // scripts: shared top-level names redeclare (TS2451) and schema
  // intrinsic aliases duplicate (TS2300).
  test('no TS2451 between two PLAIN typed script files sharing top-level names', () => {
    const a = compile('count: number = 3\nratio: number = 1.5\ntotal = count + ratio\nconsole.log(total)', { runtimeDelivery: 'none', face: 'ts' });
    const b = compile('count: number = 10\ntotal: number = count * 2\nconsole.log(total)', { runtimeDelivery: 'none', face: 'ts' });
    expect(a.code.endsWith('\nexport {};\n')).toBe(true);
    expect(b.code.endsWith('\nexport {};\n')).toBe(true);
    const { output } = tscRun({ 'a.ts': a.code, 'b.ts': b.code });
    const errors = output.split('\n').filter((line) => /error TS\d+:/.test(line));
    expect(errors, `verbatim plain faces should coexist:\n${errors.join('\n')}`).toEqual([]);
  }, TSC_TIMEOUT);

  test('no TS2300 between two schema-declaring script files', () => {
    const a = compile('Alpha = schema :model\n  name! string\nrun = -> Alpha.count()', { runtimeDelivery: 'none', face: 'ts' });
    const b = compile('Beta = schema :shape\n  size! integer\np = Beta.parse({})', { runtimeDelivery: 'none', face: 'ts' });
    expect(a.code.endsWith('\nexport {};\n')).toBe(true);
    expect(b.code.endsWith('\nexport {};\n')).toBe(true);
    const { output } = tscRun({ 'ambient.d.ts': AMBIENT, 'a.ts': a.code, 'b.ts': b.code });
    const errors = output.split('\n').filter((line) => /error TS\d+:/.test(line));
    expect(errors, `verbatim schema faces should coexist:\n${errors.join('\n')}`).toEqual([]);
  }, TSC_TIMEOUT);

  test('component faces VERBATIM: two files declaring same-named components coexist (M12-E)', () => {
    // Each face carries its own marker, so the class bindings AND
    // the companion interfaces stay module-scoped — as global scripts
    // the interfaces would silently merge and the lets redeclare.
    const a = compile('Counter = component\n  count := 0\n  @title: string\nconsole.log Counter', { runtimeDelivery: 'none', face: 'ts' });
    const b = compile('Counter = component\n  count := "s"\n  @title: number\nconsole.log Counter', { runtimeDelivery: 'none', face: 'ts' });
    expect(a.code.endsWith('\nexport {};\n')).toBe(true);
    expect(b.code.endsWith('\nexport {};\n')).toBe(true);
    const { output } = tscRun({ 'ambient.d.ts': AMBIENT, 'a.ts': a.code, 'b.ts': b.code });
    const errors = output.split('\n').filter((line) => /error TS\d+:/.test(line));
    expect(errors, `verbatim component faces should coexist:\n${errors.join('\n')}`).toEqual([]);
  }, TSC_TIMEOUT);

  test('cross-file component import VERBATIM: the consumer face checks the child\'s props (M12-E)', () => {
    // The editor's cross-file shape: the child mirrors as chip.rip.ts
    // and the parent face imports './chip.rip' — the tsconfig's
    // allowImportingTsExtensions posture, mirrored here. The exported
    // const carries the class type, so prop CHECKING crosses files.
    const chip = compile('export Chip = component\n  @size: number := 1\n  render\n    span.chip\n      = @size\n', { runtimeDelivery: 'none', face: 'ts', path: 'chip.rip' });
    const clean = compile('import { Chip } from "./chip.rip"\nApp = component\n  n := 2\n  render\n    div\n      Chip size: n\nconsole.log App\n', { runtimeDelivery: 'none', face: 'ts', path: 'app.rip' });
    const cleanRun = tscRun({
 'ambient.d.ts': AMBIENT,
 'chip.rip.ts': chip.code,
 'app.rip.ts': clean.code.replace('from "./chip.rip"', 'from "./chip.rip.ts"'),
    });
    const cleanErrors = cleanRun.output.split('\n').filter((line) => /error TS\d+:/.test(line))
      // allowImportingTsExtensions is unavailable as a bare CLI flag
      // on every pinned tsc; the extension-rewrite above plus
      // tolerating ONLY the TS5097 advisory keeps the row's teeth on
      // the PROP surface.
      .filter((line) => !line.includes('TS5097'));
    expect(cleanErrors, `cross-file component face should check clean:\n${cleanErrors.join('\n')}`).toEqual([]);
    // Teeth: a wrong-typed prop at the call site FAILS across files.
    const bad = compile('import { Chip } from "./chip.rip"\nApp = component\n  render\n    div\n      Chip size: "wide"\nconsole.log App\n', { runtimeDelivery: 'none', face: 'ts', path: 'app.rip' });
    const badRun = tscRun({
 'ambient.d.ts': AMBIENT,
 'chip.rip.ts': chip.code,
 'app.rip.ts': bad.code.replace('from "./chip.rip"', 'from "./chip.rip.ts"'),
    });
    expect(badRun.output).toContain('TS2322');
    // The container brand (F1): a plain `{ value: … }` literal at the
    // call site FAILS too — the runtime would double-wrap it; only
    // real containers (which carry `read()`) pass, and the parent's
    // bare-member pass above is exactly that cell.
    const literal = compile('import { Chip } from "./chip.rip"\nApp = component\n  render\n    div\n      Chip size: { value: 3 }\nconsole.log App\n', { runtimeDelivery: 'none', face: 'ts', path: 'app.rip' });
    const literalRun = tscRun({
 'ambient.d.ts': AMBIENT,
 'chip.rip.ts': chip.code,
 'app.rip.ts': literal.code.replace('from "./chip.rip"', 'from "./chip.rip.ts"'),
    });
    expect(/error TS2(322|353)/.test(literalRun.output)).toBe(true);
  }, TSC_TIMEOUT);

  test('a user interface merging with the companion: conflicts are LOUD, augmentation is silent ', () => {
    // TS declaration merging governs a user-written `interface
    // Counter` beside `Counter = component`: a CONFLICTING member
    // draws TS2717 visibly; a compatible member AUGMENTS the
    // instance type silently (arguably typing an untyped member).
    // carries the disposition — the companion keeps the
    // component's own name (renaming it would break the `c: Counter`
    // ergonomics for everyone to guard this rare collision).
    const conflict = compile('interface Counter\n  count: string\nCounter = component\n  count := 0\nconsole.log Counter\n', { runtimeDelivery: 'none', face: 'ts' });
    const conflictRun = tscRun({ 'ambient.d.ts': AMBIENT, 'a.ts': conflict.code });
    expect(conflictRun.output).toContain('TS2717');
    const augment = compile('interface Counter\n  extra: number\nCounter = component\n  count := 0\nconsole.log Counter\n', { runtimeDelivery: 'none', face: 'ts' });
    const augmentRun = tscRun({ 'ambient.d.ts': AMBIENT, 'a.ts': augment.code });
    expect(augmentRun.output.split('\n').filter((l) => /error TS\d+:/.test(l))).toEqual([]);
  }, TSC_TIMEOUT);

  test('the marker also scopes the INLINE runtime bindings (the TS2451 redeclare class, closed structurally)', () => {
    // Two inline-delivery faces each bind `const { __schema, … }`;
    // as modules the bindings are file-scoped. (Full inline faces
    // carry runtime-body hints beyond this gate's flags, so the pin
    // here is the structural one: both carry the marker.)
    const a = compile('Alpha = schema :shape\n  a! string', { runtimeDelivery: 'inline', face: 'ts' });
    const b = compile('Beta = schema :shape\n  b! string', { runtimeDelivery: 'inline', face: 'ts' });
    expect(a.code.endsWith('\nexport {};\n')).toBe(true);
    expect(b.code.endsWith('\nexport {};\n')).toBe(true);
  });
});

describeTscExtended('tier 2: self-contained typed faces check CLEAN — annotations engage the checker', () => {
  for (const [i, src] of CLEAN_ROWS.entries()) {
    test(JSON.stringify(src), () => {
      const errors = runCleanBatch().byFile.get(`row${i}.ts`);
      expect(errors, `tsc rejected the TS face:\n${errors.join('\n')}\n---\n${cleanFiles[`row${i}.ts`]}`).toEqual([]);
    }, TSC_TIMEOUT);
  }

  test('no diagnostic escapes row attribution — a global tsc error cannot vanish between rows', () => {
    expect(runCleanBatch().unattributed).toEqual([]);
  }, TSC_TIMEOUT);

  test('the gate has teeth: an annotation violation FAILS the check (TS2322)', () => {
    const faced = compile('x: number = 5\nx = "not a number"\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2322');
  }, TSC_TIMEOUT);

  test('a scope call has teeth: an argument outside the declared parameter type, or one too many, FAILS at the call', () => {
    const program = (call) => `P = schema :model\n  name! string\n  @scope :owned, (ownerId: number) -> @where(id: ownerId)\n  @scope :live, -> @where(name: "a")\nmaybe = (): number | null -> null\n${call}\n`;
    for (const [call, code] of [['P.owned("x")', 'TS2345'], ['P.owned(maybe())', 'TS2345'], ['P.where(name: "a").owned("x")', 'TS2345'], ['P.live(1)', 'TS2554']]) {
      const faced = compile(program(call), { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, call).not.toBe(0);
      expect(output, call).toContain(code);
    }
  }, TSC_TIMEOUT);

  test('a key test has teeth: `in` over an object still takes only a property key', () => {
    for (const body of ['a = x in o', 'a = x in (-> o)()']) {
      const faced = compile(`f = (x: unknown, o: Record<string, number>) ->\n  ${body}\n  a\nconsole.log f\n`, { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, body).not.toBe(0);
      expect(output, body).toContain('TS2345');
    }
  }, TSC_TIMEOUT);

  test('a membership test has teeth: a key no element can equal FAILS (TS2345)', () => {
    for (const body of ['a = "a" in xs', 'a = "a" not in xs', 'a = 1 in ["a", "b"]', 'a = "a" in xs.slice()']) {
      const faced = compile(`f = (xs: number[]) ->\n  ${body}\n  a\nconsole.log f\n`, { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, body).not.toBe(0);
      expect(output, body).toContain('TS2345');
    }
  }, TSC_TIMEOUT);

  test('order has teeth: a key the model lacks, a direction it does not take, or a limit that is not a number FAILS', () => {
    const program = (call) => `O = schema :model\n  name! string\n${call}\n`;
    for (const [call, code] of [['O.order(nmae: "asc")', 'TS2353'], ['O.order(name: "down")', 'TS2345'], ['O.where(name: "a").order([{ nmae: "asc" }])', 'TS2353'], ['O.limit("2")', 'TS2345']]) {
      const faced = compile(program(call), { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, call).not.toBe(0);
      expect(output, call).toContain(code);
    }
  }, TSC_TIMEOUT);

  test('a reactive child prop\'s cell keeps the constructor object\'s teeth: an excess key (TS2353) and a value outside the prop\'s type (TS2322) FAIL', () => {
    const program = (prop) => `Kid = component\n  @opts: { a: number } := { a: 0 }\n  @size: 'sm' | 'lg' := 'sm'\n  render\n    b "k"\nApp = component\n  n := 1\n  render\n    Kid ${prop}\nconsole.log App\n`;
    const clean = compile(program("opts: { a: n }, size: (if n > 0 then 'sm' else 'lg')"), { runtimeDelivery: 'none', face: 'ts' });
    expect(tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${clean.code}\nexport {};\n` }).status).toBe(0);
    for (const [prop, code] of [['opts: { a: n, b: 2 }', 'TS2353'], ["size: (if n > 0 then 'sm' else 'xl')", 'TS2322']]) {
      const faced = compile(program(prop), { runtimeDelivery: 'none', face: 'ts' });
      expect(faced.code, prop).toContain("__prop('");
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, prop).not.toBe(0);
      expect(output, prop).toContain(code);
    }
  }, TSC_TIMEOUT);

  test('the function-scope story has teeth: a parse result read against the wrong type FAILS inside the function (TS2322)', () => {
    // Under an untyped `__schema` the read is `any` and checks clean
    // whatever it is assigned to; the story's cast is what makes the
    // violation visible, in a function body as at module scope.
    const faced = compile('mk = ->\n  S = schema :shape\n    a! string\n  n: number = S.parse({}).a\n  n = 1\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2322');
  }, TSC_TIMEOUT);

  // A source context read is typed as the accept lowering is, so the
  // refusals the record carries land on the call's arguments: a provider
  // whose instances carry no record (a plain value, an empty class), and
  // a key the provider does not offer.
  test('the context API has teeth: a provider that is no component, or a key it does not offer, FAILS at the call (TS2345)', () => {
    const program = (call) => `Root = component\n  offer open := false\n  render\n    slot\nPlain = 5\nclass Empty\nread = -> ${call}\n`;
    for (const call of ["getContext(Plain, 'open')", "getContext(Empty, 'open')", "getContext(Root, 'opne')", "hasContext(Plain, 'open')", "hasContext(Root, 'opne')"]) {
      const faced = compile(program(call), { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'ambient.d.ts': AMBIENT, 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, call).not.toBe(0);
      expect(output, call).toContain('TS2345');
    }
  }, TSC_TIMEOUT);

  test('object-literal method returns have teeth: the annotation reaches the checker (TS2322)', () => {
    // The bodies return a CONCRETE 42, never `any`: a wrong return
    // type over an `any` body checks clean whether the annotation is
    // honored or dropped, so such a probe passes vacuously and pins
    // nothing. Both literal positions are here — the standalone one
    // and the contextually-typed argument — because the method
    // shorthand is emitted once for both.
    for (const src of [
      'o =\n  lit: (x: number): string ->\n    42\n',
      'a = Object.assign((->),\n  inner: (x: number): string ->\n    42\n)\n',
    ]) {
      const faced = compile(src, { runtimeDelivery: 'none', face: 'ts' });
      const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
      expect(status, `tsc accepted a violated return annotation:\n${faced.code}`).not.toBe(0);
      expect(output).toContain('TS2322');
    }
  }, TSC_TIMEOUT);

  test('satisfies has teeth: a missing field FAILS the check (TS2741) and a misspelled key stays a miss (TS2551)', () => {
    // `as Entry` would let the missing field through; `satisfies`
    // reports it, on the value's own line.
    const missing = compile('type Entry = { href: string, name: string }\nx = { href: "/a" } satisfies Entry\n', { runtimeDelivery: 'none', face: 'ts' });
    const mismatch = tscRun({ 'mod.ts': `${missing.code}\nexport {};\n` });
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.output).toContain('mod.ts(2,');
    expect(mismatch.output).toContain('TS2741');
    // no key union in the type, and the checker still knows the keys
    const typo = compile('type Entry = { href: string, name: string }\nentries = { dialog: { href: "/d", name: "Dialog" } } satisfies Record<string, Entry>\nk = entries.dailog\n', { runtimeDelivery: 'none', face: 'ts' });
    const miss = tscRun({ 'mod.ts': `${typo.code}\nexport {};\n` });
    expect(miss.status).not.toBe(0);
    expect(miss.output).toContain('TS2551');
  }, TSC_TIMEOUT);

  test('casts have teeth: an `as` assertion the erased face would hide FAILS the check (TS2322)', () => {
    // `raw` is any (JSON.parse), so the ERASED face checks clean —
    // only the cast's face bytes make the string→number violation
    // visible to the checker.
    const faced = compile('raw = JSON.parse("x")\nn: number = raw as string\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2322');
  }, TSC_TIMEOUT);

  test('the assertion does not blunt the checker: a violation against a FORWARD annotation still fails (TS2322)', () => {
    // `let y!: number` suppresses only definite-assignment analysis
    // (TS2454); the declared type keeps checking every write.
    const faced = compile('y: number\ny = "not a number"\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2322');
  }, TSC_TIMEOUT);

  test('unused directive above a class FIELD draws TS2578 — the self-check reaches class bodies', () => {
    const faced = compile('class A\n  # @ts-expect-error\n  x: number = 5\na = A.new()\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2578');
  }, TSC_TIMEOUT);

  test('the directive self-check has teeth: an @ts-expect-error with NO error beneath it FAILS (TS2578)', () => {
    // The unused-directive report is the property that keeps stale
    // directives visible — placement drift in either direction turns
    // a clean file red (TS2578 here, the suppressed error's code in
    // the clean rows above).
    const faced = compile('x: number = 5\n# @ts-expect-error\nx = 7\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2578');
  }, TSC_TIMEOUT);

  test('the erased-statement disposition: an unused directive above a CLEAN type alias surfaces TS2578, never a swallow', () => {
    const faced = compile('z = 1\n# @ts-expect-error\ntype X = number\nz = 2\n', { runtimeDelivery: 'none', face: 'ts' });
    const { status, output } = tscRun({ 'mod.ts': `${faced.code}\nexport {};\n` });
    expect(status).not.toBe(0);
    expect(output).toContain('TS2578');
  }, TSC_TIMEOUT);

  test('the JS emission never sees the violation — the erased face stays silent (the M10-A gap, closed by the face)', () => {
    const plain = compile('x: number = 5\nx = "not a number"\n', { runtimeDelivery: 'none' });
    const { status } = tscRun({ 'mod.js': plain.code, 'mod.d.ts': 'declare let x: number;\n' });
    // The JS pair alone cannot catch the write — that is exactly why
    // the editor consumes the TS face.
    expect(plain.code).toContain('x = "not a number"');
    expect(typeof status).toBe('number');
  }, TSC_TIMEOUT);
});

// The PLACED rows: every directive reaches the face, and these pin where
// the error lands relative to the ONE generated line a directive governs.
// On the governed line → suppressed, clean. INSIDE a multi-line lowering →
// the inner error stays VISIBLE and `@ts-expect-error` additionally draws
// TS2578 — loud on both counts, never a silent swallow.
// Rows: [src, visibleCodes, expect2578].
const PLACED_ROWS = [
  // comprehension-valued: the error lives INSIDE the lowered IIFE —
  // visible, plus the unused-directive report
  ['items: string[] = ["a"]\n# @ts-expect-error\nbad = (s.nope() for s in items)\nbad = []', ['TS2339'], true],
  // switch-as-value: same class, error inside a branch
  ['k = 1\n# @ts-expect-error\nv = switch k\n  when 1 then "a".nope()\n  else "b"\nv = "c"', ['TS2339'], true],
  // the @ts-ignore variant: same visibility, and ignore never
  // reports unused
  ['items: string[] = ["a"]\n# @ts-ignore\nbad = (s.nope() for s in items)\nbad = []', ['TS2339'], false],
  // block-bodied callback (`->`): the TS2322 sits on the governed
  // declaration line — suppressed, clean
  ['items: number[] = [1, 2]\n# @ts-expect-error\ntotal: string = items.reduce(((acc, n) -> acc + n), 0)\ntotal = "s"', [], false],
  // multi-name forwards: the governed forward suppresses; the
  // sibling forward's unrelated error stays visible
  ['# @ts-expect-error\na: Missing\nb: AlsoMissing\na = 1\nb = 2', ['TS2304'], false],
];

describeTscExtended('the placed rows: every directive PLACES — suppression lands, siblings stay visible', () => {
  let batch = null;
  const files = { 'ambient.d.ts': AMBIENT };
  if (EXTENDED && TSC) {
    for (const [i, [src]] of PLACED_ROWS.entries()) {
      const faced = compile(src, { runtimeDelivery: 'none', face: 'ts' });
      files[`placed${i}.ts`] = `${faced.code}\nexport {};\n`;
    }
  }
  const runBatch = () => {
    batch ??= tscBatch(TSC, files, ['--module', 'esnext', '--noImplicitAny', 'false']);
    return batch;
  };

  for (const [i, [src, visibleCodes, expect2578]] of PLACED_ROWS.entries()) {
    test(JSON.stringify(src), () => {
      // The directive reaches the face (the always-place posture).
      expect(files[`placed${i}.ts`]).toContain('@ts-');
      const errors = runBatch().byFile.get(`placed${i}.ts`) ?? [];
      if (visibleCodes.length === 0) {
        // The governed error is suppressed; nothing else fires.
        expect(errors,
          `expected a clean file:\n${errors.join('\n')}\n---\n${files[`placed${i}.ts`]}`).toEqual([]);
      }
      for (const code of visibleCodes) {
        expect(errors.some((e) => e.includes(code)),
          `expected ${code} to stay visible:\n${errors.join('\n')}\n---\n${files[`placed${i}.ts`]}`).toBe(true);
      }
      expect(errors.some((e) => e.includes('TS2578'))).toBe(expect2578);
    }, TSC_TIMEOUT);
  }

  test('no diagnostic escapes placed-row attribution', () => {
    expect(runBatch().unattributed).toEqual([]);
  }, TSC_TIMEOUT);
});
