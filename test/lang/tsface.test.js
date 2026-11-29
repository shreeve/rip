// The TS emission face  — the editor face's
// compiler-side contract:
//
//   1. THE STRIP GATE :
//      TS-face output with the recorded TS-only regions deleted equals
//      JS-mode output BYTE-FOR-BYTE, across the whole corpus under
//      all three runtime deliveries. The face can never diverge from
//      shipped semantics.
//   2. REGION SHAPES: every recorded TS-only region looks like type
//      syntax (annotations, the arrow-param parens TS requires, whole
//      type/interface/overload/companion statements) — an emission
//      change cannot quietly reclassify code bytes as "TS-only".
//   3. EMISSION PINS per surface: annotations (hoist line, params,
//      returns, class fields, const lowerings), structured aliases/
//      interfaces (generics included), overload rows, hoisted-let
//      typing.
//   4. MAPPING PINS: TS-face rows ride the SAME MappingBuilder mark
//      protocol — annotations get exact rows when the emitted bytes
//      match their recorded store spans, cover rows otherwise; no
//      parallel mapping path exists to test.
//   5. NEGATIVE: malformed type forms reject loudly and POSITIONED
//      (rule 5); an unknown face rejects at the API boundary.
//
// The face's TypeScript VALIDITY is gated separately in
// test/lang/tsface-tsc.test.js (against the repo's pinned TypeScript).
import { describe, test, expect } from 'bun:test';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { compile, CompileError } from '../../src/compiler.js';
import { toMatchable, zip } from '../../src/runtime/stdlib.js';
import { getContext, hasContext } from '../../src/runtime/components.js';
import { __setErrorHandler, __handleError } from '../../src/runtime/reactive.js';
import { TsFace } from '../../src/emit/face.js';
import { stripFace } from '../support/strip.js';
import { JsFace } from '../../src/emit/hooks.js';
import { Context } from '../../src/emit/core.js';
import { routeArgType } from '../../src/ts/components.js';
import { ripFiles } from '../support/rip-files.js';

const corpusDir = join(import.meta.dir, '../corpus');
const corpusFiles = ripFiles(corpusDir);

const ts = (source, opts = {}) => compile(source, { runtimeDelivery: 'none', face: 'ts', ...opts });
const js = (source, opts = {}) => compile(source, { runtimeDelivery: 'none', ...opts });

// The module marker: every non-module program's face ends with a
// TS-only `export {};` — the byte pins spell it through this constant
// (module-shaped fixtures carry their own import/export and no marker).
const MARKER = '\nexport {};\n';

// ── 1. the strip gate ────────────────────────────────────────────────

// Every TS-only region, trimmed, must take one of the type-syntax
// shapes the face emits. `(` and `)` are the parens TS requires
// around an annotated single arrow param (JS mode drops them); `!: T`
// is a bare typed forward's definite-assignment spelling.
// Names take the full TS/Rip identifier shape — unicode identifiers
// are legal in both (`type Ω = number`).
const ID = String.raw`[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*`;
const REGION_SHAPES = [
  /^!?: \S/u,                                             // annotation `: T` / forward `!: T`
  /^satisfies \S/u,                                       // a schema field default's value enforcement: `v satisfies T`
  /^<\S/su,                                               // a type ARGUMENT list: an annotated reactive's `__state<T>(v)`, and a generic `def`'s own `<T>` parameters
  /^!$/u,                                                 // a component prop assertion's bare `!` (state fallbacks like `props.label!`)
  /^\?$/u,                                                // JS arity: the `?` on a bare unannotated trailing param
  /^[()]$/u,                                              // arrow-param / cast parens
  /^as\s+\S/u,                                            // the cast's `as T` spelling
  /^this: \S/u,                                           // schema callable `this` param 
  /^export \{\};$/u,                                      // module marker
  new RegExp(String.raw`^declare (static |readonly )?${ID}\??: \S`, 'su'), // component member declare (optional for the projection channel) / static-mount narrowing / =! readonly 
  new RegExp(String.raw`^${ID}(: \S[^;]*)?;$`, 'su'),      // the field a promoted param or a constructor-body `@x =` declares (bare when the assignment's own inference is the honest type)
  /^\[key: `_\$\{string\}`\]: any;$/u,                    // the component slot-namespace index signature (M12-E)
  /^private$/u,                                            // the lowering's own methods (_create/_setup), no consumer's surface
  new RegExp(String.raw`^private static __ripHost\(\) \{ return new ${ID}(\.${ID})*\(null!\); \}$`, 'u'), // the extends host referenced under the head's own bytes, a bare name or a member path
  /^constructor\(props\??: \{ .*\{ super\(props\); \}$/su, // the component props ctor (M12-E)
  /^as any\)?$/u,                                          // scaffold/handler quieting casts (M12-E)
  /^\) as any$/u,                                          // handler cast's TS-only close (arrow-safe grouping)
  /^\) as \(e: .*\) => unknown$/su,                        // handler cast's TYPED close (the event's function type)
  /^__ripRefCell(Svg)?\('[a-zA-Z][\w-]*',$/u,              // ref-wrap opener (the cell-admission call around the cell bytes)
  new RegExp(String.raw`^${ID} = __computed\(\(\) => __${ID}__computed\.${ID}\.call\(this as any\)\);$`, 'su'), // an unannotated computed's INFERRED position — a field with no type node, so quickinfo prints the resolved type instead of echoing a projection
  new RegExp(String.raw`^(readonly )?${ID} = (__state\()?__${ID}__computed\.${ID}\.call\(this as any\)\)?;$`, 'su'), // an unannotated private plain, `=!`, or state member's INFERRED position, through the thunk of its initializer
  new RegExp(String.raw`^const __${ID}__(behavior|computed) = \{`, 'su'), // the behavior objects (schema callable / component computed return types)
  new RegExp(String.raw`^(export )?type ${ID}`, 'u'),      // alias / schema alias
  new RegExp(String.raw`^/\*\* [^\n]* \*/\ntype __Rip${ID}`, 'u'), // a minted alias carrying its doc — the sentence the editor shows on the name
  new RegExp(String.raw`^(export )?interface ${ID}`, 'u'), // interface / schema intrinsic block
  new RegExp(String.raw`^function ${ID}\(.*\): [^;]+;$`, 'su'), // overload signature
  /^\/\/[ \t]*@ts-(expect-error|ignore|nocheck)(\s|$)/u,        // directive comment line
  /^\(\{ __(key|bind):$/u,                                 // served-value wrap opener (a `key:` / `<=>` record's typed position)
  /^\}\)\.__(key|bind)$/u,                                 // served-value wrap closer
  /^__ripRoute\($/u,                                       // route-literal wrap opener (href / push / replace checking)
  /^declare function __ripRoute<const T extends string>\(s: T extends `\/\$\{string\}` \? .* : T\): T;$/su, // the route helper declare, the path-part conditional with the union inlined
  /^__ripSourceKey\($/u,                                   // stash-key wrap opener (source() literal checking)
  /^__ripNarrowed\($/u,                                    // narrowed-container wrap opener (a container passed under the branch that tested its member)
  /^declare function __ripNarrowed<T extends \{ value: unknown \}>\(c: T\): \{ readonly value: NonNullable<T\['value'\]>; read\(\): NonNullable<T\['value'\]> \};$/u, // the narrowed-container helper declare
  /^stash = __ripAmbientStash\(0 as any as .*\);$/su,           // the stash ambience member (class road)
  /^declare function __ripAmbientStash<T>\(v: T\): T;$/u, // the ambience helper declare
  /^declare function __ripSourceKey<const T extends \(.*\)>\(s: T\): T;$/su, // the stash-key helper declare
  /^__ripNarrow_*\(.*\);$/su,                               // branch-narrowing assertions (statement form) a block's c() and effects open with
  /^\(__ripNarrow_*\(.*\),$/su,                             // the expression form's opener (a loop's batched reconcile)
  /^\)+$/u,                                                // the expression form's closers
  /^create_block_\d+_iter\(ctx: this.*\) \{ return .*; \}$/su, // a render loop's iterable thunk (the element type a call iterable reaches through)
  /^declare function __ripNarrow_*\(c: unknown\): asserts c;$/u, // the narrowing helper declare
  /^__ripIndexed\($/u,                                     // indexed-loop wrap opener (an iterable `for k, v in` / `by` reads by index)
  /^__ripText_*\($/u,                                      // text-child check opener (the one text rule; the name minted against source bindings)
  /^declare function __ripText_*\(value: string \| number \| bigint \| boolean\): string;$/u, // the text-check helper declare
  /^declare function __ripIndexed<T>\(xs: T & __RipIndexed<T>\): .*;\ntype __RipIndexed<T> = .*;$/su, // the indexed-loop helper declare and its constraint
];

describe('the strip gate: TS face minus recorded regions === JS mode, byte-for-byte', () => {
  for (const file of corpusFiles) {
    test(file, () => {
      const source = readFileSync(join(corpusDir, file), 'utf8');
      for (const runtimeDelivery of ['none', 'inline', 'import']) {
        const faced = compile(source, { path: file, runtimeDelivery, face: 'ts' });
        const plain = compile(source, { path: file, runtimeDelivery });
        expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
        // Regions are ascending, disjoint, in-range — the splice
        // transform's preconditions.
        let prev = 0;
        for (const [start, end] of faced.tsRegions) {
          expect(start).toBeGreaterThanOrEqual(prev);
          expect(end).toBeGreaterThan(start);
          expect(end).toBeLessThanOrEqual(faced.code.length);
          prev = end;
          const text = faced.code.slice(start, end).trim();
          expect(
            REGION_SHAPES.some((re) => re.test(text)),
            `unrecognized TS-only region shape in ${file}: ${JSON.stringify(text)}`,
          ).toBe(true);
        }
        // JS mode records no regions — the strip gate is not vacuous
        // there, it is structural.
        expect(plain.tsRegions).toEqual([]);
      }
    });
  }

  test('the gate is not vacuous: typed corpus files produce TS-only regions', () => {
    const faced = compile(readFileSync(join(corpusDir, 'types.rip'), 'utf8'), {
      path: 'types.rip', runtimeDelivery: 'none', face: 'ts',
    });
    expect(faced.tsRegions.length).toBeGreaterThan(0);
  });

  // A child component listener's host cast (`(__hostOf(…) as …['el'])`)
  // is face-only: every byte of it records as a region.
  test('a child component listener strips to the JS listener', () => {
    const source = 'Child = component extends button\n  render\n    button "x"\nApp = component\n  render\n    Child @click: -> 1\n';
    const faced = ts(source);
    expect(faced.code).toContain("['el'])");
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(source).code);
  });
});

// ── 1a. the route-checking emissions ────────────────────────────────
//
// Compiled WITH the route options (`routesUnion`), the face wraps
// syntactic route literals in `__ripRoute(...)` on three surfaces —
// intrinsic `<a href>` (plain and reactive), and a child component's
// `href:` prop — and declares the helper plus the ambient `RoutePath`
// at the tail. Every one of those bytes is a recorded TS-only region:
// the strip gate must hold under the options, and the JS emission must
// not know they exist.

describe('route options: TS-only wraps, strip identity, JS indifference', () => {
  const ROUTES = '"/" | "/cart" | `/orders/${string}`';
  const src = [
    "nav: RoutePath = '/cart'",
    '',
    'Button = component extends a',
    '  render',
    '    a',
    '      slot',
    '',
    'Page = component',
    "  id := '7'",
    '  render',
    "    a href: '/cart', 'Cart'",
    '    a href: "/orders/#{@id}", \'Order\'',
    "    a href: 'https://example.com', 'External'",
    "    a href: nav, 'Dynamic'",
    "    div href: '/cart'",
    "    Button href: '/cart'",
    '    Button href: nav',
  ].join('\n') + '\n';
  const routed = (opts = {}) => ({ path: 'routes-fixture.rip', routesUnion: ROUTES, ...opts });

  test('the strip gate holds and every region keeps a recognized shape', () => {
    for (const runtimeDelivery of ['none', 'inline', 'import']) {
      const faced = compile(src, routed({ runtimeDelivery, face: 'ts' }));
      const plain = compile(src, routed({ runtimeDelivery }));
      expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
      for (const [start, end] of faced.tsRegions) {
        const text = faced.code.slice(start, end).trim();
        expect(
          REGION_SHAPES.some((re) => re.test(text)),
          `unrecognized TS-only region shape under route options: ${JSON.stringify(text)}`,
        ).toBe(true);
      }
      // The options are face-only: the JS emission is byte-identical
      // with and without them.
      expect(plain.code).toBe(compile(src, { path: 'routes-fixture.rip', runtimeDelivery }).code);
    }
  });

  test('the three checked surfaces wrap; dynamic and external values never do', () => {
    const faced = compile(src, routed({ runtimeDelivery: 'none', face: 'ts' }));
    // A wrapped intrinsic href closes WITHOUT the coercive `as any`
    // (the wrap already returns a string-literal type) and CASTS ITS
    // RECEIVER to the anchor's own surface — an any-receiver call
    // suppresses the argument's string-literal completions in tsgo.
    expect(faced.code).toContain(` as __RipEl_a).setAttribute('href', __ripRoute("/cart"));`);          // intrinsic, plain
    expect(faced.code).toContain(` as __RipEl_a).setAttribute('href', __ripRoute(\`/orders/\${this.id.value}\`));`); // intrinsic, reactive template
    expect(faced.code).toContain('href: __ripRoute("/cart")');                        // component prop
    expect(faced.code).toContain(`setAttribute('href', "https://example.com")`);      // external passes bare — the surface's string road admits it
    // A dynamic value takes the road's absence fork, so it checks at the
    // scratch const — against the attribute's own type, widened by the
    // `undefined` that means absent — and reaches setAttribute already
    // narrowed. The runtime still removes on `null`; the type does not
    // invite it.
    expect(faced.code).toContain(`const __v: __RipAttrVals_a['href'] | undefined = nav; if (__v != null)`);
    expect(faced.code).toContain(`.setAttribute('href', __v); }`);
    expect(faced.code).toContain('href: nav');                                        // dynamic prop passes bare
    expect(faced.code).toContain(`declare function __ripRoute<const T extends string>(s: ${routeArgType(ROUTES, 'T')}): T;`);
    expect(faced.code).toContain(`type RoutePath = ${ROUTES};`);
    // A non-anchor element's href is a plain attribute — never wrapped
    // (its surface has no such key; the checker, not the wrap, owns
    // that complaint).
    const divLine = faced.code.split('\n').find((l) => l.includes('_el5 as __RipEl_div).setAttribute'));
    expect(divLine).toContain(`setAttribute('href', "/cart")`);
    expect(divLine).not.toContain('__ripRoute');
  });

  test('unarmed (no route options): no wraps, no helper, no RoutePath', () => {
    const faced = compile(src, { path: 'routes-fixture.rip', runtimeDelivery: 'none', face: 'ts' });
    expect(faced.code).not.toContain('__ripRoute');
    expect(faced.code).not.toContain('type RoutePath');
  });

  test('a query or fragment on a `/`-leading literal is still syntactically a route literal: it wraps, and the helper judges its path part', () => {
    const queried = [
      'Button = component extends a',
      '  render',
      '    a',
      '      slot',
      '',
      'Page = component',
      "  x := 'a'",
      '  go: ->',
      "    @router.push '/?page=2'",
      '    @router.replace "/?template=#{@x}"',
      '  render',
      "    a href: '/?page=2', 'static'",
      '    a href: "/?template=#{@x}", \'interpolated\'',
      "    a href: '/cart#top', 'fragment'",
      "    Button href: '/cart?x=1#y', 'prop'",
      '',
    ].join('\n');
    // The router ambience rides a discovered stash (gating mirrors v3).
    const faced = compile(queried, routed({ runtimeDelivery: 'none', face: 'ts', appStashSpec: './stash.rip' }));
    // The gate is syntactic and unchanged: the leading `/` decides the
    // wrap, and the bytes inside stay the author's whole literal — the
    // split at the first `?` or `#` is the parameter type's, not the
    // emitter's.
    expect(faced.code).toContain(`setAttribute('href', __ripRoute("/?page=2"))`);
    expect(faced.code).toContain(`setAttribute('href', __ripRoute(\`/?template=\${this.x.value}\`))`);
    expect(faced.code).toContain(`setAttribute('href', __ripRoute("/cart#top"))`);
    expect(faced.code).toContain('href: __ripRoute("/cart?x=1#y")');
    // The ambient router emits nothing around its argument, and the
    // parameter type does the judging; a quoted argument's slot records
    // for completions, a template's does not (routerArgOf).
    expect(faced.code).toContain('this.router.push("/?page=2")');
    expect(faced.code).toContain('this.router.replace(`/?template=${this.x.value}`)');
    expect(faced.routeWraps.filter((w) => w.key === null).map((w) => faced.code.slice(...w.value))).toEqual(['"/?page=2"']);
    // One parameter type, both surfaces: the helper's declare spells
    // exactly the text the router ambience spells for `push`/`replace`.
    const helper = faced.code.match(/declare function __ripRoute<const T extends string>\(s: (.*)\): T;/su)[1];
    expect(helper).toBe(routeArgType(ROUTES, 'T'));
    expect(faced.code).toContain(`push<const P extends string>(url: ${routeArgType(ROUTES, 'P')}, opts?: { noScroll?: boolean }): boolean;`);
    // The path part is the text before the FIRST `?` or `#`, whichever
    // comes first, and a template's holes ride into the compared path.
    expect(helper).toContain('T extends `${infer Q}?${string}` ? (Q extends `${infer R}#${string}` ? R : Q) : T extends `${infer Q}#${string}` ? Q : T');
  });

  test('a literal source() key wraps in __ripSourceKey; a dynamic key never does', () => {
    const stashed = [
      'Page = component',
      '  ok: ->',
      "    @stash.source('user.name').reset()",
      "    key = 'user'",
      '    @stash.source(key).reset()',
      '  render null',
      '',
    ].join('\n');
    for (const runtimeDelivery of ['none', 'inline', 'import']) {
      const opts = { path: 'stash-fixture.rip', runtimeDelivery, appStashSpec: './stash.rip' };
      const faced = compile(stashed, { ...opts, face: 'ts' });
      const plain = compile(stashed, opts);
      expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
      for (const [start, end] of faced.tsRegions) {
        const text = faced.code.slice(start, end).trim();
        expect(
          REGION_SHAPES.some((re) => re.test(text)),
          `unrecognized TS-only region shape under a stash: ${JSON.stringify(text)}`,
        ).toBe(true);
      }
      expect(faced.code).toContain('source(__ripSourceKey("user.name"))');
      expect(faced.code).toContain('source(key)');
      expect(faced.code).toContain('declare function __ripSourceKey<const T extends ((keyof import("./stash.rip").__RipStash & string) | `${keyof import("./stash.rip").__RipStash & string}.${string}`)>(s: T): T;');
    }
  });

  test('the app accessors check like the ambient members, optional-chained or not; aliases, dynamics, and shadows stay bare', () => {
    const accessed = [
      "import { currentStash, currentRouter as cr } from 'rip/app'",
      '',
      'currentRouter = -> cr()',
      '',
      'go = ->',
      "  currentStash().source('user').reset()",
      "  currentStash()?.source('user.name').reset()",
      "  cr().push('/cart')",
      "  cr()?.push('/')",
      "  cr().replace('/cart')",
      "  cr()?.replace('/')",
      "  key = 'user'",
      '  currentStash()?.source(key).reset()',
      '  d = currentStash()',
      "  d?.source('user').reset()",
      '  r = cr()',
      "  r?.push('/cart')",
      "  currentRouter().push('/cart')",
      '',
      "shadow = (currentStash) -> currentStash().source('user')",
      '',
    ].join('\n');
    const ROUTES = '"/" | "/cart"';
    for (const runtimeDelivery of ['none', 'inline', 'import']) {
      const opts = { path: 'accessors-fixture.rip', runtimeDelivery, appStashSpec: './stash.rip', routesUnion: ROUTES };
      const faced = compile(accessed, { ...opts, face: 'ts' });
      const plain = compile(accessed, opts);
      expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
      for (const [start, end] of faced.tsRegions) {
        const text = faced.code.slice(start, end).trim();
        expect(
          REGION_SHAPES.some((re) => re.test(text)),
          `unrecognized TS-only region shape under the accessors: ${JSON.stringify(text)}`,
        ).toBe(true);
      }
      expect(plain.code).toBe(compile(accessed, { path: 'accessors-fixture.rip', runtimeDelivery }).code);
      expect(faced.code).toContain('currentStash().source(__ripSourceKey("user"))');
      expect(faced.code).toContain('currentStash()?.source(__ripSourceKey("user.name"))');
      expect(faced.code).toContain('cr().push(__ripRoute("/cart"))');
      expect(faced.code).toContain('cr()?.push(__ripRoute("/"))');
      expect(faced.code).toContain('cr().replace(__ripRoute("/cart"))');
      expect(faced.code).toContain('cr()?.replace(__ripRoute("/"))');
      expect(faced.code.match(/__ripSourceKey\(/g)).toHaveLength(2);
      expect(faced.code.match(/__ripRoute\(/g)).toHaveLength(4);
      expect(faced.code).toContain('source(key)');
      expect(faced.code).toContain('d?.source("user")');
      expect(faced.code).toContain('r?.push("/cart")');
      expect(faced.code).toContain('currentRouter().push("/cart")');
      expect(faced.code).toContain('currentStash().source("user")');
      expect(faced.code).toContain(`declare function __ripRoute<const T extends string>(s: ${routeArgType(ROUTES, 'T')}): T;`);
      expect(faced.code).toContain('declare function __ripSourceKey<const T extends');
      // A router argument records with no key: the mismatch stays on
      // the literal, and the span still tells completions the slot.
      expect(faced.routeWraps.map((w) => [w.key, faced.code.slice(...w.value)])).toEqual([
        [null, '"/cart"'], [null, '"/"'], [null, '"/cart"'], [null, '"/"'],
      ]);
    }
  });

  test('the accessors are the barrel\'s: the same names from elsewhere, or under a type-only import, never wrap', () => {
    const ROUTES = '"/" | "/cart"';
    for (const importLine of [
      "import { currentStash, currentRouter } from './mine.rip'",
      "import type { currentStash, currentRouter } from 'rip/app'",
    ]) {
      const src = [importLine, "go = ->", "  currentStash()?.source('user')", "  currentRouter()?.push('/cart')", ''].join('\n');
      const faced = compile(src, { path: 'accessors-fixture.rip', runtimeDelivery: 'none', appStashSpec: './stash.rip', routesUnion: ROUTES, face: 'ts' });
      expect(faced.code).not.toContain('__ripSourceKey');
      expect(faced.code).not.toContain('__ripRoute');
      expect(faced.routeWraps).toEqual([]);
    }
  });

  test('a user-declared RoutePath wins: the ambient alias stays out', () => {
    const declared = "type RoutePath = string\n" + src;
    const faced = compile(declared, routed({ runtimeDelivery: 'none', face: 'ts' }));
    expect(faced.code).not.toContain(`type RoutePath = ${ROUTES};`);
  });

  test('an imported RoutePath wins in every spelling — multi-line lists included', () => {
    // The guard reads the import's bindings, whatever the source's line
    // breaks — a formatter's multi-line list must suppress the alias
    // exactly like the single-line spelling, or the face carries a
    // TS2440 clash.
    for (const importText of [
      "import { RoutePath } from './nav.rip'\n",
      "import {\n  RoutePath,\n} from './nav.rip'\n",
    ]) {
      const faced = compile(importText + "nav: RoutePath = '/cart'\n", routed({ runtimeDelivery: 'none', face: 'ts' }));
      expect(faced.code).not.toContain(`type RoutePath = ${ROUTES};`);
    }
  });

  test('a class or a component named RoutePath wins too, and a string spelling the name references nothing', () => {
    // A class and a component's companion interface are types: an
    // ambient alias beside either is a duplicate identifier (TS2300).
    for (const declared of ['class RoutePath\n', "RoutePath = component\n  render\n    div 'x'\n"]) {
      const faced = compile(declared + 'nav: RoutePath[] = []\n', routed({ runtimeDelivery: 'none', face: 'ts' }));
      expect(faced.code).not.toContain(`type RoutePath = ${ROUTES};`);
    }
    const quoted = compile("label = 'RoutePath'\n", routed({ runtimeDelivery: 'none', face: 'ts' }));
    expect(quoted.code).not.toContain('type RoutePath');
  });
});

// ── 1b. captures leave no trace ──────────────────────────────────────
//
// An indexed loop — `for k, v in xs`, `for x in xs by n`, and the
// comprehension clauses of either — reads its iterable's `.length` and
// `[i]`, which JavaScript admits on anything and a record's index
// signature types as a number. The face wraps every such read in
// `__ripIndexed(…)`, so the checker refuses what the loop would run
// zero times over; the first read's record carries the report.
describe('indexed loops: the iterable wraps on the face, the record carries the report, JS indifference', () => {
  const loops = [
    'rec: Record<string, number> = { a: 1 }',
    'for k, v in rec',
    '  console.log k, v',
    'for x in rec by 2',
    '  console.log x',
    'for x in rec by -1',
    '  console.log x',
    'n = 2',
    'for x, i in rec by n',
    '  console.log x, i',
    'ys = (v for k, v in rec when v > 1)',
    'for y, i in rec.keys()',
    '  console.log y, i',
    '',
  ].join('\n');

  test('every read of the iterable wraps, and the loop records its head once', () => {
    const faced = ts(loops);
    // The two-variable form reads twice (the bound and the element) and
    // the stepped forms read twice or three times (a runtime step tests
    // both bounds); an impure iterable binds once and reads the binding.
    expect(faced.code).toContain('for (let v = 0; v < __ripIndexed(rec).length; v++) {\n  let k = __ripIndexed(rec)[v];');
    expect(faced.code).toContain('for (let _i = 0; _i < __ripIndexed(rec).length; _i += 2) {\nlet x = __ripIndexed(rec)[_i];');
    expect(faced.code).toContain('for (let _i = __ripIndexed(rec).length - 1; _i >= 0; _i--) {\nlet x = __ripIndexed(rec)[_i];');
    expect(faced.code).toContain('for (let _step = n, i = _step > 0 ? 0 : __ripIndexed(rec).length - 1; _step > 0 ? i < __ripIndexed(rec).length : _step < 0 && i >= 0; i += _step) {\nlet x = __ripIndexed(rec)[i];');
    expect(faced.code).toContain('for (let v = 0; v < __ripIndexed(rec).length; v++) {\n  let k = __ripIndexed(rec)[v];\n  if ((v > 1)) {');
    expect(faced.code).toContain('for (let _ref = __ripIndexed(rec.keys()), i = 0; i < _ref.length; i++) {\n  let y = _ref[i];');
    expect(faced.code.match(/__ripIndexed\(/g)).toHaveLength(12);
    // One record per read, the loop's head on each, the report on the
    // first; the comprehension's head is its whole clause.
    const heads = faced.indexedLoops.map((r) => [loops.slice(...r.head), faced.code.slice(...r.value), r.report]);
    expect(faced.indexedLoops.map((r) => faced.code.slice(...r.wrap))).toEqual(faced.indexedLoops.map((r) => `__ripIndexed(${faced.code.slice(...r.value)})`));
    expect(heads).toEqual([
      ['for k, v in rec', 'rec', true], ['for k, v in rec', 'rec', false],
      ['for x in rec by 2', 'rec', true], ['for x in rec by 2', 'rec', false],
      ['for x in rec by -1', 'rec', true], ['for x in rec by -1', 'rec', false],
      ['for x, i in rec by n', 'rec', true], ['for x, i in rec by n', 'rec', false], ['for x, i in rec by n', 'rec', false],
      ['for k, v in rec when v > 1', 'rec', true], ['for k, v in rec when v > 1', 'rec', false],
      ['for y, i in rec.keys()', 'rec.keys()', true],
    ]);
    expect(faced.indexedLoops.filter((r) => r.report).map((r) => [r.construct, r.of])).toEqual([
      ['for k, v in rec', 'for k, v of rec'],
      ['for x in rec by 2', 'for key, value of rec'],
      ['for x in rec by -1', 'for key, value of rec'],
      ['for x, i in rec by n', 'for x, i of rec'],
      ['for k, v in rec when v > 1', 'for k, v of rec'],
      ['for y, i in rec.keys()', 'for y, i of rec.keys()'],
    ]);
    // The helper declares once per module, at the tail.
    expect(faced.code.match(/declare function __ripIndexed</g)).toHaveLength(1);
    expect(faced.code).toContain('\ndeclare function __ripIndexed<T>(xs: T & __RipIndexed<T>): [T] extends [never] ? T : [__RipIndexed<T>] extends [never] ? ArrayLike<any> : T;\ntype __RipIndexed<T> = ');
  });

  test('the JS is indifferent, and the strip reproduces it', () => {
    const faced = ts(loops);
    const plain = js(loops);
    expect(plain.code).not.toContain('__ripIndexed');
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    expect(plain.indexedLoops).toEqual([]);
  });

  test("a comprehension in an indexed clause's iterable leaves the clause its own head", () => {
    const src = 'rec: Record<string, number> = { a: 1 }\nys = (v for k, v in (z for z in rec))\n';
    const faced = ts(src);
    expect(faced.indexedLoops.filter((r) => r.report).map((r) => [src.slice(...r.head), r.construct, r.of])).toEqual([
      ['for k, v in (z for z in rec)', 'for k, v in (z for z in rec)', 'for k, v of (z for z in rec)'],
    ]);
  });

  test('a plain `for x in xs`, a range, and a `for … of` never wrap', () => {
    const faced = ts('xs = [1, 2]\nfor x in xs\n  console.log x\nfor i in [0..3]\n  console.log i\nfor k, v of { a: 1 }\n  console.log k, v\n');
    expect(faced.code).not.toContain('__ripIndexed');
    expect(faced.indexedLoops).toEqual([]);
  });
});

// The TS face re-emits certain bodies into a scratch builder (a
// component computed's copy for the behavior object). The capture runs
// in the TS emission ONLY, so anything it consumes from shared state —
// a temp name, a channel entry — exists in one face and not the other.
// These gates hold the two leak classes the capture must roll back.

describe('scratch captures leave no trace in the real emission', () => {
  test('a computed body minting loop temps does not desync later temps between faces', () => {
    // The computed's `for…of` mints an un-memoized `_ref` for its
    // iterable. Un-rolled-back, the mint runs only under the TS face,
    // so the LATER minting site (`tally`) drifts one name apart
    // between the faces and the strip gate breaks.
    const src = 'getData = -> {a: 1, b: 2}\n\nCart = component\n' +
      '  total ~= do ->\n    sum = 0\n    for k, v of getData()\n      sum += v\n    sum\n' +
      '\ndef tally(rows)\n  out = 0\n  for k, v of rows()\n    out += v\n  out\n';
    const faced = ts(src);
    const plain = js(src);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    // Not vacuous: the later site really re-mints the first free name.
    expect(plain.code).toContain('_ref1 = rows()');
    expect(faced.code).toContain('_ref1 = rows()');
  });

  test('token-correction spans all slice to their own name in the emitted face', () => {
    // A captured body that reads a state/class/imported name
    // reaches noteNameSpan with the scratch builder installed;
    // un-shadowed, the channel keeps a scratch-relative span that
    // slices to arbitrary bytes of the real face.
    const src = 'count := 0\n\nCounter = component\n  double ~= count * 2\n';
    const faced = ts(src);
    const name = /^[$_A-Za-z][$\w]*$/;
    for (const channel of ['mutables', 'classDecls']) {
      for (const [start, end] of faced[channel]) {
        expect(faced.code.slice(start, end)).toMatch(name);
      }
    }
    for (const [start, end, refName] of faced.importedRefs) {
      expect(faced.code.slice(start, end)).toBe(refName);
    }
    // The state's spans: declaration and the computed's read — no third.
    expect(faced.mutables.map(([s, e]) => faced.code.slice(s, e))).toEqual(['count', 'count']);
  });

  test('import reference metadata keeps the original name behind an alias', () => {
    const faced = ts('import { Color as Shade } from "./colors.rip"\nx = Shade.red\n');
    expect(faced.importedRefs.map(([start, end, importedName, specifier]) => ({
      localText: faced.code.slice(start, end), importedName, specifier,
    }))).toEqual([
      { localText: 'Shade', importedName: 'Color', specifier: './colors.rip' },
      { localText: 'Shade', importedName: 'Color', specifier: './colors.rip' },
    ]);
  });

  // The record an importer's editor colors a qualifier from: the names a
  // tag constructs through — a module namespace, or an exported object
  // literal whose every value is one of the module's own components.
  test('partNames records an exported object of the module\'s own components', () => {
    const faced = ts([
      'Panel = component',
      '  render',
      '    div',
      '',
      'Row = component',
      '  render',
      '    div',
      '',
      'export Controls = { Panel, Row: Panel }',
      'export Quoted = { "Panel": Panel }',
      'export Stacked = {',
      '  Panel',
      '  Row',
      '}',
      'export * as Menu from "./menu.rip"',
      '',
    ].join('\n'));
    expect(faced.componentNames).toEqual(['Panel', 'Row']);
    expect(faced.namespaceExports).toEqual(['Menu']);
    expect(faced.partNames).toEqual(['Controls', 'Quoted', 'Stacked']);
  });

  test('a component declared below the object that exports it still qualifies', () => {
    const faced = ts('export Controls = { Panel }\n\nPanel = component\n  render\n    div\n');
    expect(faced.partNames).toEqual(['Controls']);
  });

  test('partNames excludes an object holding anything but the module\'s own components', () => {
    const faced = ts([
      "import { Button } from './button.rip'",
      '',
      'Panel = component',
      '  render',
      '    div',
      '',
      'export Mixed = { Panel, a: 1 }',
      'export Spread = { Panel, ...Mixed }',
      'export Imported = { Button }',
      'export Plain = { a: 1 }',
      'export Empty = {}',
      'Private = { Panel }',
      'export { Private }',
      '',
    ].join('\n'));
    expect(faced.componentNames).toEqual(['Panel']);
    expect(faced.partNames).toEqual([]);
  });
});

// ── 2/3. emission pins per surface ───────────────────────────────────

describe('TS-face emission pins', () => {
  test('typed declaration: the hoist line carries the annotation; the assignment stays bare', () => {
    expect(ts('x: number = 5\nx = 7\n').code).toBe('let x: number = 5;\nx = 7;' + MARKER);
  });

  test('a cast type continues past a line ending in | or &, and only there', () => {
    expect(ts('x = y as A |\n  B\n').code).toBe('let x = (y as A | B);' + MARKER);
    expect(ts('x = y as A &\n  B\nz = 1\n').code).toBe('let x = (y as A & B);\nlet z = 1;' + MARKER);
    expect(ts('x = y as A\nfoo()\n').code).toBe('let x = (y as A);\nfoo();' + MARKER);
  });

  test('a cast constructor under `.new` prints its own group, once', () => {
    expect(ts('x = (k as any).new()\n').code).toBe('let x = new (k as any)();' + MARKER);
    expect(ts('x = (k as any).new(1)\n').code).toBe('let x = new (k as any)(1);' + MARKER);
  });

  test('a block body inside explicit brackets claims its annotations like its unbracketed twin', () => {
    const body = '  fetch: ->\n    type T = number\n    sent: T = 1\n    r: number\n    r = 2\n    try\n      g()\n    catch e: any\n      e\n    sent + r\n';
    const want = 'let o = {fetch() {\n  type T = number;\n  let sent: T = 1;\n  let r: number = 2;\n' +
      '  try {\n    g();\n  } catch (e: any) {\n    e;\n  }\n  return (sent + r);\n}};' + MARKER;
    expect(ts(`o =\n${body}`).code).toBe(want);
    expect(ts(`o = {\n${body}}\n`).code).toBe(want);
    expect(ts(`o = make({\n${body}})\n`).code).toBe(want.replace('let o = {', 'let o = make({').replace('}};', '}});'));
  });

  test('a ctor field only a bound arrow assigns spells its any; a directly-assigned one stays bare', () => {
    // TypeScript's constructor inference reads direct assignments but
    // never descends into arrows — a bare declaration for an
    // arrow-only field is an implicit any (TS7008 under
    // noImplicitAny) on generated-only bytes no source position
    // answers for. The direct field keeps the inference, which is the
    // honest type.
    const faced = ts('class S\n  constructor: (name: string) ->\n    @label = name\n    @sync = =>\n      @dirty = false\n');
    expect(faced.code).toContain('\n  label;\n');
    expect(faced.code).toContain('\n  sync;\n');
    expect(faced.code).toContain('\n  dirty: any;\n');
    // A direct assignment ANYWHERE in the body supplies the
    // inference — the arrow's earlier write does not force the any.
    const both = ts('class T\n  constructor: () ->\n    @go = =>\n      @n = 1\n    @n = 2\n');
    expect(both.code).toContain('\n  n;\n');
    expect(both.code).not.toContain('n: any');
    // And the author's ANNOTATION rides whichever assignment carries
    // it: an arrow's earlier unannotated write must not cost a later
    // annotated one its type on the declaration.
    const late = ts('class U\n  constructor: () ->\n    @go = =>\n      @n = 1\n    @n: number = 2\n');
    expect(late.code).toContain('\n  n: number;\n');
  });

  test('bare typed forward: the annotation reaches the hoist line with the definite-assignment assertion', () => {
    // `!` because a forward has no declaration-site initializer: plain
    // `let r: T` would raise TS2454 on read-before-assign patterns
    // that are legal Rip (hoisted reads yield undefined) — noise the
    // unannotated twin never draws.
    // The bare `r` read before the write keeps `r` legitimately
    // hoisted (a straight-line forward would re-home inline).
    expect(ts('r: Map<string, number>\nr\nr = Map.new()\n').code)
      .toBe('let r!: Map<string, number>;\n\nr;\nr = new Map();' + MARKER);
  });

  test('a forward\'s annotation re-homes inline at its declaring write', () => {
    // A straight-line forward's write qualifies for Tier 1
    // declare-in-place: the annotation moves onto the declaration
    // (no `!` — the initializer makes the assertion unnecessary),
    // and stripping restores the untyped twin's bytes.
    const faced = ts('r: number\nr = 5\n');
    expect(faced.code).toBe('let r: number = 5;' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js('r: number\nr = 5\n').code);
  });

  test('a use-before-write forward keeps the hoist-line manifestation', () => {
    // The bare `console.log r` read before the write disqualifies
    // declare-in-place, so the annotation keeps its `!` hoist-line
    // spelling exactly as before.
    const faced = ts('r: number\nconsole.log r\nr = 5\n');
    expect(faced.code).toBe('let r!: number;\n\nconsole.log(r);\nr = 5;' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js('r: number\nconsole.log r\nr = 5\n').code);
  });

  test('a sibling RUN of bare forwards (the sibling run): every member reaches the hoist line as `name!: T`, strip is the twin', () => {
    // The bare `a`/`b` reads before the writes keep both members
    // legitimately hoisted (straight-line forwards re-home inline).
    const src = 'a: number\nb: string\na\nb\na = 1\nb = "s"\n';
    const faced = ts(src);
    expect(faced.code).toBe('let a!: number, b!: string;\n\na;\nb;\na = 1;\nb = "s";' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    // Generic members carry their full type text.
    expect(ts('a: Map<string, number>\nb: Set<number>\na\nb\na = Map.new()\nb = Set.new()\n').code)
      .toBe('let a!: Map<string, number>, b!: Set<number>;\n\na;\nb;\na = new Map();\nb = new Set();' + MARKER);
  });

  test('the TS2454 repros: forward read-before-assign and conditional-assign-then-read stay assertion-declared', () => {
    const bare = ts('y: number\nz = y\ny = 1\n');
    expect(bare.code).toBe('let y!: number;\n\nlet z = y;\ny = 1;' + MARKER);
    expect(stripFace(bare.code, bare.tsRegions)).toBe(js('y: number\nz = y\ny = 1\n').code);
    const conditional = ts('flag = true\ny: number\nif flag\n  y = 1\nz = y\n');
    expect(conditional.code).toContain('let y!: number;');
    expect(stripFace(conditional.code, conditional.tsRegions))
      .toBe(js('flag = true\ny: number\nif flag\n  y = 1\nz = y\n').code);
  });

  test('unannotated hoisted names stay bare — evolving-let, never an invented type', () => {
    expect(ts('y = 1\ny = "s"\n').code).toBe('let y = 1;\ny = "s";' + MARKER);
  });

  test('a LATER annotated assignment still types the hoist line (first annotation wins)', () => {
    // The leading bare `q` read keeps `q` legitimately hoisted (a
    // straight-line first write would declare in place instead).
    expect(ts('q\nq = null\nq: number = 5\n').code).toBe('let q: number;\n\nq;\nq = null;\nq = 5;' + MARKER);
  });

  test('a forward inside a def body types the def\'s own hoist line', () => {
    // The bare `r` read before the write keeps `r` legitimately
    // hoisted in the def's scope (straight-line re-homes inline).
    expect(ts('def f()\n  r: number\n  r\n  r = 5\n  r\n').code)
      .toBe('function f() {\n  let r!: number;\n  r;\n  r = 5;\n  return r;\n}' + MARKER);
    // The  erasure filter reaches def bodies — the def path
    // routes through liveStmts like every other function body.
    expect(js('def f()\n  r: number\n  r\n  r = 5\n  r\n').code)
      .toBe('function f() {\n  let r;\n  r;\n  r = 5;\n  return r;\n}');
  });

  test('an inner scope\'s annotation never leaks to a sibling scope\'s same-named hoist', () => {
    // The bare `m` read before the write keeps `m` legitimately
    // hoisted in its own scope (straight-line re-homes inline).
    const src = 'outer = ->\n  n = 1\n  inner = ->\n    n = 5\n  inner\nt = ->\n  m: string\n  m\n  m = "s"\n  m\n';
    const code = ts(src).code;
    expect(code).toContain('let m!: string;');
    expect(code).not.toContain('n: string');
  });

  test('params: plain, default, rest, pattern — annotations flow; defaults keep their values', () => {
    expect(ts('f = (a: string, b: number = 2, ...rest: boolean[]) -> a\n').code)
      .toBe('let f = function(a: string, b: number = 2, ...rest: boolean[]) {\n  return a;\n};' + MARKER);
    expect(ts('p = ({a, b}: {a: number, b: string}) -> a\n').code)
      .toBe('let p = function({a, b}: {a: number, b: string}) {\n  return a;\n};' + MARKER);
  });

  // The destructure is the LOWERING's own statement — no seam exists
  // where an author could narrow, so TypeScript's `unknown` catch type
  // would publish on legal rip. The annotation is minted with the
  // parameter and scoped to it: an IDENTIFIER catch keeps `unknown`,
  // which the author governs the ordinary ways. Both tries carry the
  // branch separately, so both are pinned; stripping restores the JS.
  // The match lowering carries no narrowing at all — RULED (2026-08-03):
  // toMatchable is pure coercion, `(v: unknown) => string`, so the face and
  // the JS twin are the same bare call. The liveness probes below keep
  // the annotation honest against the runtime it describes: soften the
  // helper back toward v3's null answer and `=> string` becomes a lie
  // no byte pin would catch.
  test('the match seam needs no assertion, because the helper cannot answer null', () => {
    const src = "text = 'abc'\nfound = text =~ /b+/\nnth = text[/(b)/, 1]\n";
    const code = ts(src).code;
    // No narrowing anywhere: the receiver is a string by the helper's
    // own contract, so the face and the JS twin are the same call.
    expect(code).toContain('toMatchable(text).match(/b+/)');
    expect(code).toContain('toMatchable(text).match(/(b)/)');
    expect(js(src).code).toContain('toMatchable(text).match(/b+/)');
    const withPrelude = compile(src, { runtimeDelivery: 'inline', face: 'ts' }).code;
    expect(withPrelude).toContain('toMatchable: (v: unknown) => string');
    // LIVENESS — the trio that keeps the signature from being a lie.
    // `=> string` is honest only because the runtime answers a string
    // for EVERY receiver (RULED 2026-08-03: pure coercion, never null,
    // never a throw); any nullable implementation would make the
    // annotation above a false claim while byte pins stayed green.
    expect(toMatchable('one\ntwo')).toBe('one\ntwo');
    expect(toMatchable(null)).toBe('');
    expect(toMatchable('plain')).toBe('plain');
  });

  // The injected runtime's face type is an ASSERTION on the IIFE's
  // value, so its members are the runtime's OWN property names — never
  // the aliases the destructure mints when a user binding collides.
  // Key them by the local and the pattern reads a property the asserted
  // type does not declare: every name in the unit types as an error,
  // invisibly, because the injection's synthetic mapping swallows the
  // TS2339 that would say so. The liveness pair is the same program
  // without the shadow.
  test('the injected runtime asserts its own property names, not the minted aliases', () => {
    const shadowed = compile("__state = 'mine'\ncount := 1\nconsole.log(__state, count)\n",
      { runtimeDelivery: 'inline', face: 'ts' }).code;
    expect(shadowed).toContain('{ __state: __state_,');                 // the alias is minted
    expect(shadowed).toContain('as { __state: <T>(value: T');           // and the assertion still keys by the NAME
    expect(shadowed).not.toContain('as { __state_:');
    const plain = compile("count := 1\nconsole.log(count)\n",
      { runtimeDelivery: 'inline', face: 'ts' }).code;
    expect(plain).toContain('as { __state: <T>(value: T');
  });

  // The validation and persistence runtimes assert their signatures the
  // way the reactive and stdlib runtimes do, read off schema.js and
  // orm.js: `sequence` reads, clears, and sets; `transaction` takes the
  // block alone or options first; the migration verbs throw. The fused
  // unit types EVERY name it binds — a bare `any` in the assertion is a
  // name the table forgot — and the aliases the signatures reference are
  // declared ahead of the destructure, TS-only, so the JS keeps its bytes.
  test('the schema and orm runtimes type every injected name, with their aliases declared ahead', () => {
    const src = "schema.sequence('id', start: 2)\nexport User = schema :model\n  name! string\n";
    const r = compile(src, { runtimeDelivery: 'inline', face: 'ts' });
    const at = r.code.indexOf(' as { __schema:');
    expect(at).toBeGreaterThan(-1);
    const assertion = r.code.slice(at, r.code.indexOf(';\n', at));
    // `__schema` returns `unknown`: every named declaration casts its
    // result through its type story wherever it is written, so only an
    // anonymous schema value meets the open return.
    expect(assertion).toContain('{ __schema: (descriptor: unknown) => unknown; SchemaError: {');
    expect(assertion).toContain('SchemaError: { new (issues: __RipSchemaIssue[], schemaName?: string | null, schemaKind?: string | null): __RipSchemaError; prototype: __RipSchemaError }');
    expect(assertion).toContain('schema: { transaction: { <T>(fn: () => T): Promise<Awaited<T>>; <T>(options: { on?: __RipAdapter; [option: string]: unknown }, fn: () => T): Promise<Awaited<T>> }');
    expect(assertion).toContain('sequence: { (): __RipSequence | null; (name: null): null; (name: string, options?: { start?: number }): __RipSequence }');
    expect(assertion).toContain('__schemaSetAdapter: (adapter: __RipAdapter) => void');
    expect(assertion).not.toMatch(/\bany\b/);
    const decl = r.code.indexOf('type __RipSchemaIssue = ');
    expect(decl).toBeGreaterThan(-1);
    expect(decl).toBeLessThan(r.code.indexOf('const { __schema, SchemaError, registerCoercer, schema, __schemaSetAdapter }'));
    for (const alias of ['__RipSchemaError', '__RipAdapterResult', '__RipAdapterQuery', '__RipAdapter', '__RipSequence']) {
      expect(r.code).toContain(`\ntype ${alias} = `);
    }
    expect(stripFace(r.code, r.tsRegions)).toBe(compile(src, { runtimeDelivery: 'inline' }).code);
    // A validation-only module delivers the schema runtime alone: its
    // aliases, its assertion, and none of orm's.
    const shape = compile("Point = schema :shape\n  x! integer\n", { runtimeDelivery: 'inline', face: 'ts' }).code;
    expect(shape).toMatch(/^type __RipSchemaIssue = /m);
    expect(shape).not.toContain('__RipAdapter');
    expect(shape).toContain(' as { __schema: (descriptor: unknown) => unknown; SchemaError: {');
  });

  // The component, stdlib, and reactive runtimes type every name a source
  // program calls, read off their modules. The context API reads as the
  // `accept … from` lowering is typed — a component provider, a key it
  // offers, that member's container — through aliases the entry declares
  // ahead of the destructure; the stdlib's open parameters are `unknown`,
  // `zip` keeps its arrays' element types, and `raise` is its two calls;
  // the error handlers take the error alone, as `unknown`. The names only
  // emission spells (`__reconcile`, `__lis`, the owner seam) carry the
  // table's signatures too, so this face and an importing one agree, and a
  // signature naming the base class names its face declaration.
  test('the components, stdlib, and reactive runtimes type their user-callable names, with the context aliases declared ahead', () => {
    const src = "App = component\n  offer open := false\n  render\n    slot\nconsole.log zip([1], ['a']), getContext(App, 'open')\n";
    const r = compile(src, { runtimeDelivery: 'inline', face: 'ts' });
    expect(r.code).toContain("type __RipProvider = abstract new (...args: never[]) => { __offers?: object };\ntype __RipOffers<P extends __RipProvider> = NonNullable<InstanceType<P>['__offers']>;\ntype __RipProviding<P extends __RipProvider> = '__offers' extends keyof InstanceType<P> ? P : never;\ntype __RipListBlock = ");
    // The base class declares under its face name, ahead of the destructure.
    expect(r.code).toMatch(/\ndeclare class __RipComponent \{ constructor\(props\?: Record<string, unknown>\); [^\n]*\nconst \{ __state, /);
    const at = r.code.indexOf(' as { __state:');
    expect(at).toBeGreaterThan(-1);
    const assertion = r.code.slice(at, r.code.indexOf(';\n', at));
    expect(assertion).toContain("setContext: (key: string, value: unknown) => void; getContext: <P extends __RipProvider, K extends keyof __RipOffers<P>>(provider: __RipProviding<P>, key: K) => __RipOffers<P>[K]; hasContext: <P extends __RipProvider>(provider: __RipProviding<P>, key: keyof __RipOffers<P>) => boolean;");
    expect(assertion).toContain('__setErrorHandler: (handler: ((error: unknown) => void) | null) => ((error: unknown) => void) | null; __handleError: (error: unknown) => void; __catchErrors: <F extends (...args: never[]) => unknown>(fn: F) =>');
    expect(assertion).toContain('__Component: typeof __RipComponent;');
    expect(assertion).toContain('__pushComponent: (component: __RipComponent | null) => __RipComponent | null;');
    expect(assertion).toContain('__lis: (arr: readonly number[]) => number[];');
    expect(assertion).toContain('__reconcile: <C, T, O extends unknown[]>(');
    expect(assertion).toContain('__ownerFrame: (options?: { nested?: boolean }) => __RipOwnerFrame;');
    expect(assertion).not.toMatch(/\bany\b/);
    const sat = r.code.indexOf(' as { abort:');
    expect(sat).toBeGreaterThan(-1);
    const stdlib = r.code.slice(sat, r.code.indexOf(';\n', sat));
    expect(stdlib).toContain('assert: (v: unknown, msg?: string) => void; exit: (code?: number) => never; kind: (v: unknown) => string; noop: () => void; p: (...args: unknown[]) => void;');
    expect(stdlib).toContain('raise: { (message: unknown): never; <A>(ctor: new (arg: A) => unknown, arg: A): never };');
    expect(stdlib).toContain('toMatchable: (v: unknown) => string; todo: (msg?: string) => never; warn: (...args: unknown[]) => void; zip: <T extends unknown[][]>(...arrays: T) => { [I in keyof T]: T[I] extends (infer E)[] ? E : never }[] }');
    expect(stdlib).not.toMatch(/\bany\b/);
    expect(stripFace(r.code, r.tsRegions)).toBe(compile(src, { runtimeDelivery: 'inline' }).code);
  });

  // LIVENESS for what the implementation gate cannot see — a parameter
  // narrower than inference, a return inference leaves `any`: `zip`
  // answers one tuple per element of its first array, positionally; a
  // context read refuses a provider that is no component, and a read that
  // names none, before any walk, so the face's refusals are the runtime's;
  // the handler installer hands back the previous handler, and the router
  // passes the error alone.
  test('the stdlib, context, and error-handler signatures are honest to their runtimes', () => {
    expect(zip([1, 2], ['a', 'b'])).toEqual([[1, 'a'], [2, 'b']]);
    expect(() => hasContext(5, 'open')).toThrow(/is not a component/);
    expect(() => getContext('open')).toThrow(/names its provider/);
    const seen = [];
    const handler = (...args) => seen.push(args);
    const prev = __setErrorHandler(handler);
    __handleError('boom');
    expect(__setErrorHandler(prev)).toBe(handler);
    expect(seen).toEqual([['boom']]);
  });

  // The face records each free reference to an injected name with its
  // runtime and the table's verdict on it — what a checker needs to say
  // which values a module received untyped and where it first reads
  // them. A key, a member, a parameter, the declaration keyword, and a
  // schema callable's own parameter all spell the word without reading
  // the injected binding; a use inside a callable body does, through the
  // body's re-emission in the parent.
  test('runtime references record on the face: free uses only, by runtime, with the table verdict', () => {
    const src = [
      "schema.sequence('id', start: 2)",
      'export User = schema :model',
      '  name! string',
      '  tag: (schema) -> schema',
      '  seq: -> schema.sequence()',
      'x = { schema: 1 }',
      'y = x.schema',
      'f = (schema) -> schema',
      "read = (p: unknown) -> getContext(p, 'open')",
      'order = (xs: number[]) -> __lis(xs)',
    ].join('\n') + '\n';
    const r = compile(src, { runtimeDelivery: 'inline', face: 'ts' });
    const refs = r.runtimeRefs.map(([start, end, name, runtime, typed]) => [r.code.slice(start, end), name, runtime, typed]);
    expect(refs).toEqual([
      ['schema', 'schema', 'orm', true],
      ['schema', 'schema', 'orm', true],
      ['getContext', 'getContext', 'components', true],
      ['__lis', '__lis', 'components', true],
    ]);
    expect(r.code.slice(r.runtimeRefs[1][0] - 'return '.length, r.runtimeRefs[1][1] + '.sequence()'.length)).toBe('return schema.sequence()');
    // A program-scope binding of the name takes it out of delivery, so
    // nothing records; the JS face records nothing at all.
    expect(compile("schema = 1\nconsole.log(schema)\n", { runtimeDelivery: 'inline', face: 'ts' }).runtimeRefs).toEqual([]);
    expect(compile(src, { runtimeDelivery: 'inline' }).runtimeRefs).toEqual([]);
  });

  // A runtime name a lowering spells inside a callable (a match's
  // `toMatchable`, a nested schema's `__schema`) is no author's word: it
  // records nothing, as at the top level.
  test('runtime references: a name a callable lowering spells records none', () => {
    const src = [
      's = "a"',
      'top = s =~ /a/',
      'S = schema :shape',
      '  cur! string',
      '  m: -> @cur =~ /a/',
      '  n: ->',
      '    T = schema :shape',
      '      x! string',
      '    T',
    ].join('\n') + '\n';
    const r = compile(src, { runtimeDelivery: 'import', face: 'ts' });
    expect(r.code).toContain('toMatchable');
    expect(r.runtimeRefs.map(([, , name]) => name)).toEqual([]);
  });

  test('runtime references: a nested schema binds its own locals, and a read beside it still records', () => {
    const src = [
      'S = schema :model',
      '  name! string',
      '  greet: (xs) ->',
      '    T = schema :model',
      '      x! string',
      '      m: ->',
      '        SchemaError = 1',
      '    SchemaError',
    ].join('\n') + '\n';
    const r = compile(src, { runtimeDelivery: 'import', face: 'ts' });
    const refs = r.runtimeRefs.filter(([, , name]) => name === 'SchemaError').map(([start, end]) => r.code.slice(start - 'return '.length, end + 1));
    expect(refs).toEqual(['return SchemaError;']);
  });

  test('catch patterns: the minted parameter carries a face-only `any`, in the statement try and the value try alike', () => {
    const stmt = 'try\n  f()\ncatch {message}\n  message\n';
    const value = 'v = try\n  f()\ncatch [first]\n  first\n';
    expect(ts(stmt).code).toContain('} catch (_err: any) {');
    expect(ts(value).code).toContain('} catch (_err: any) {');
    for (const src of [stmt, value]) {
      const r = ts(src);
      expect(stripFace(r.code, r.tsRegions)).toBe(js(src).code);
    }
    // The identifier spelling mints nothing and gains nothing.
    expect(ts('try\n  f()\ncatch e\n  e\n').code).toContain('} catch (e) {');
  });

  test('an annotated catch binding (`catch error: any`) types the parameter on the face alone, in both try forms', () => {
    const stmt = 'try\n  f()\ncatch error: any\n  error.status\n';
    const value = 'v = try\n  f()\ncatch error: unknown\n  error\n';
    expect(ts(stmt).code).toContain('} catch (error: any) {\n  error.status;');
    expect(ts(value).code).toContain('} catch (error: unknown) {');
    expect(js(stmt).code).toContain('} catch (error) {\n  error.status;');
    expect(js(stmt).code).not.toContain('any');
    // The inline handler: the run ends at `then`, which stays the body's.
    const inline = 'w = try h() catch e: unknown then String(e)\n';
    expect(ts(inline).code).toContain('} catch (e: unknown) {');
    expect(js(inline).code).toContain('} catch (e) {');
    for (const src of [stmt, value, inline]) {
      const r = ts(src);
      expect(stripFace(r.code, r.tsRegions)).toBe(js(src).code);
    }
  });

  test('single typed arrow param gains TS-only parens (TS requires them; stripping restores the bare name)', () => {
    const r = ts('g = (v: number) => v\n');
    expect(r.code).toBe('let g = (v: number) => v;' + MARKER);
    expect(js('g = (v: number) => v\n').code).toBe('let g = v => v;');
    expect(stripFace(r.code, r.tsRegions)).toBe(js('g = (v: number) => v\n').code);
  });

  test('return types: def, arrow, parameterless def; async wraps as Promise<T> (TS1064)', () => {
    expect(ts('def f(a: number): string\n  String(a)\n').code)
      .toBe('function f(a: number): string {\n  return String(a);\n}' + MARKER);
    expect(ts('k = (x): number => x + 1\n').code).toBe('let k = (x?): number => (x + 1);' + MARKER);
    expect(ts('def go(a: number): number\n  await a\n').code)
      .toBe('async function go(a: number): Promise<number> {\n  return await a;\n}' + MARKER);
    // A user-spelled Promise passes through unwrapped.
    expect(ts('def go2(a: number): Promise<number>\n  await a\n').code)
      .toBe('async function go2(a: number): Promise<number> {\n  return await a;\n}' + MARKER);
    // An effect's await is the effect's own: the function declaring it returns what it says.
    const watch = ts('def watch(a: number): number\n  ~> await a\n  a\n').code;
    expect(watch).toContain('function watch(a: number): number {');
    expect(watch).not.toContain('async function');
  });

  test('void definitions annotate `: void` (async: Promise<void>) under the voidMarker', () => {
    expect(ts('def save!(x)\n  x\n').code).toBe('function save(x?): void {\n  x;\n  return;\n}' + MARKER);
    // The binding declares in place, so the annotation sits on an
    // INITIALIZED declaration — the span a semantic token and a hover
    // are both read at carries the function value.
    expect(ts('tick! = (x) =>\n  x\n').code).toBe('let tick = (x?): void => {\n  x;\n  return;\n};' + MARKER);
    expect(ts('def flush!(x)\n  await x\n').code)
      .toBe('async function flush(x?): Promise<void> {\n  await x;\n  return;\n}' + MARKER);
  });

  test('a GENERATOR takes neither the void spelling nor the async wrap — on every surface that emits one', () => {
    // Both spellings are GENERATED, and both name something a
    // generator's caller never receives: TS rejects `: void` outright
    // (TS2505), and an async generator hands its values back through
    // the iterator, not a promise. Nothing is emitted instead, which
    // leaves TS the exact iterator to infer.
    expect(ts('def pump!()\n  yield 1\n').code)
      .toBe('function* pump() {\n  yield 1;\n  return;\n}' + MARKER);
    expect(ts('pump! = ->\n  yield 1\n').code)
      .toBe('let pump = function*() {\n  yield 1;\n  return;\n};' + MARKER);
    expect(ts('class A\n  pump!: ->\n    yield 1\n').code)
      .toBe('class A {\n  *pump() {\n    yield 1;\n    return;\n  }\n}' + MARKER);
    expect(ts('o =\n  pump!: ->\n    yield 1\n').code)
      .toBe('let o = {*pump() {\n  yield 1;\n  return;\n}};' + MARKER);
    // An author who wants the iterator spelled writes it, and that
    // text passes through untouched — no Promise wrap around it.
    expect(ts('def drain(s: number): AsyncGenerator<number>\n  yield await s\n').code)
      .toBe('async function* drain(s: number): AsyncGenerator<number> {\n  return yield await s;\n}' + MARKER);
    expect(ts('o =\n  drain: (s: number): AsyncGenerator<number> ->\n    yield await s\n').code)
      .toBe('let o = {async *drain(s: number): AsyncGenerator<number> {\n  return yield await s;\n}};' + MARKER);
    expect(ts('def numbers(): Generator<number>\n  yield 1\n').code)
      .toBe('function* numbers(): Generator<number> {\n  return yield 1;\n}' + MARKER);
  });

  test('structured aliases: one-line, generic, block union, block object', () => {
    expect(ts('type ID = string\nz = 1\n').code).toBe('type ID = string;\nlet z = 1;' + MARKER);
    expect(ts('type Pair<A, B> = [A, B]\nz = 1\n').code).toBe('type Pair<A, B> = [A, B];\nlet z = 1;' + MARKER);
    expect(ts('type R =\n  | Ok\n  | Err\nz = 1\n').code).toBe('type R = Ok | Err;\nlet z = 1;' + MARKER);
    expect(ts('type S =\n  x: number\n  y: string\nz = 1\n').code)
      .toBe('type S = {\n  x: number;\n  y: string;\n};\nlet z = 1;' + MARKER);
    // A type-only export erases from the JS emission (the shipped
    // program has no export statement), so the marker still
    // appends — redundant TS-wise (the exported alias already makes
    // the face a module) but honest about the value-level shape.
    expect(ts('export type Q = number\nz = 1\n').code).toBe('export type Q = number;\nlet z = 1;' + MARKER);
  });

  test('the alias `=` is the only block opener: a type wrapped PAST it rejoins as one alias', () => {
    // What the parser claims as ONE type run — a bracket holding the
    // run open across lines, or a trailing operator continuing it —
    // renders as one alias. Read as block MEMBERS instead, the same
    // wrap classified by its CONTENT and rendered three ways.
    const pin = (src, decl) => {
      expect(ts(src).code).toBe(`${decl}\nlet z = 1;` + MARKER);
      // JS mode erases the declaration; the face adds only type bytes.
      expect(stripFace(ts(src).code, ts(src).tsRegions)).toBe(js(src).code);
    };
    // An intersection with a braced object — the shape a RECURSIVE
    // callable type takes, stating its call signature once by
    // intersecting an existing alias rather than restating it.
    pin('type I = F & {\n  get: F,\n  create: (o?: O) => I\n}\nz = 1\n',
        'type I = F & { get: F, create: (o?: O) => I };');
    // Members separated by the layout newline alone take the brace
    // seam's ';' — the same separator a one-line structural type gets.
    pin('type I = F & {\n  get: F\n  put: F\n}\nz = 1\n', 'type I = F & { get: F; put: F };');
    // The brace need not close the line, nor open it.
    pin('type I = {\n  get: F\n} & F\nz = 1\n', 'type I = { get: F } & F;');
    pin('type I = (F & {\n  get: F\n})\nz = 1\n', 'type I = (F & { get: F });');
    // A trailing operator continues the run with no bracket at all,
    // across as many lines as keep trailing one.
    pin('type I = A &\n  B &\n  C\nz = 1\n', 'type I = A & B & C;');
    pin('type I = F |\n  string\nz = 1\n', 'type I = F | string;');
    // Comments are trivia on every line of the wrap, and take the
    // whitespace that introduced them with them — a dropped comment
    // leaves no seam of its own for the brace separator to fill.
    pin('type I = A & {   # head\n  get: F  # member\n  # whole line\n  put: F\n}\nz = 1\n',
        'type I = A & { get: F; put: F };');
    // The `export` prefix rides the wrap.
    expect(ts('export type I = F & {\n  get: F\n}\nz = 1\n').code)
      .toBe('export type I = F & { get: F };\nlet z = 1;' + MARKER);
    // The declaration consumer renders the same wrap — the two
    // surfaces share one renderer and cannot drift on it.
    expect(compile('export type I = F & {\n  get: F\n}\n').declarations)
      .toBe('export type I = F & { get: F };\n');
    // A header ending AT the '=' still opens a block: the wrap
    // reading takes nothing from the block alias form.
    expect(ts('type I =\n  get: F\n  put: F\nz = 1\n').code)
      .toBe('type I = {\n  get: F;\n  put: F;\n};\nlet z = 1;' + MARKER);
  });

  test('a header comment is trivia, and a string literal in the head is not depth', () => {
    // '#' is not TypeScript. The header lands verbatim in an interface
    // line and in a block alias's head, so the comment is dropped where
    // the header is read, once, rather than per branch.
    expect(ts('type X = # note\n  a: number\nz = 1\n').code)
      .toBe('type X = {\n  a: number;\n};\nlet z = 1;' + MARKER);
    expect(ts('interface P # note\n  x: number\nz = 1\n').code)
      .toBe('interface P {\n  x: number;\n}\nlet z = 1;' + MARKER);
    // A '#' inside a string-literal type is content, not a comment.
    expect(ts('type X = "a#b" | "c"\nz = 1\n').code)
      .toBe('type X = "a#b" | "c";\nlet z = 1;' + MARKER);
    expect(ts('type X = "a#b" | C # real note\nz = 1\n').code)
      .toBe('type X = "a#b" | C;\nlet z = 1;' + MARKER);
    // A BRACKET inside a string-literal type is content too: counted as
    // depth it hides the alias '=', and the declaration then slices
    // against -1 — a truncated, doubled head. Every alias form reads
    // the same '=' through it.
    expect(ts('type X<K extends "a(b"> = number\nz = 1\n').code)
      .toBe('type X<K extends "a(b"> = number;\nlet z = 1;' + MARKER);
    expect(ts('type X<K extends "a(b"> = A & {\n  c: number\n}\nz = 1\n').code)
      .toBe('type X<K extends "a(b"> = A & { c: number };\nlet z = 1;' + MARKER);
    expect(ts('type X<K extends "a(b"> =\n  c: K\nz = 1\n').code)
      .toBe('type X<K extends "a(b"> = {\n  c: K;\n};\nlet z = 1;' + MARKER);
    expect(ts('type X<K extends "a>b"> = A & {\n  c: K\n}\nz = 1\n').code)
      .toBe('type X<K extends "a>b"> = A & { c: K };\nlet z = 1;' + MARKER);
  });

  test('bare-colon members open nested layout blocks: object, union, recursive', () => {
    // The value-level bare-colon nesting, at the type level: a member
    // whose line ends at its ':' takes its type from the indented
    // block beneath it. Member children brace into an inline object.
    expect(ts('type S =\n  a?: string\n  inner?:\n    x?: number\n    y?: string\nz = 1\n').code)
      .toBe('type S = {\n  a?: string;\n  inner?: { x?: number; y?: string };\n};\nlet z = 1;' + MARKER);
    // Sub-blocks nest recursively.
    expect(ts('type T =\n  outer:\n    mid:\n      leaf: number\nz = 1\n').code)
      .toBe('type T = {\n  outer: { mid: { leaf: number } };\n};\nlet z = 1;' + MARKER);
    // `|` variants join into a union annotation (string-literal types
    // display double-quoted, the same normalization as everywhere).
    expect(ts("type U =\n  status?:\n    | 'a'\n    | 'b'\nz = 1\n").code)
      .toBe('type U = {\n  status?: "a" | "b";\n};\nlet z = 1;' + MARKER);
    // A single non-member child rejects: its type belongs on the key's line.
    expect(() => ts('type F =\n  fn?:\n    (e: Event) => void\nz = 1\n')).toThrow(/3:5: a type block holds member rows or '\|' lines/);
    // A bracket-wrapped child stays one member of the sub-block.
    expect(ts('type G =\n  inner:\n    m: Map<K,\n      V>\nz = 1\n').code)
      .toBe('type G = {\n  inner: { m: Map<K, V> };\n};\nlet z = 1;' + MARKER);
    // Comment-only child lines are trivia.
    expect(ts('type C =\n  inner:\n    x: number\n    # note\n    y: string\nz = 1\n').code)
      .toBe('type C = {\n  inner: { x: number; y: string };\n};\nlet z = 1;' + MARKER);
    // Index-signature keys nest the same way.
    expect(ts('type M =\n  [k: string]:\n    x: number\nz = 1\n').code)
      .toBe('type M = {\n  [k: string]: { x: number };\n};\nlet z = 1;' + MARKER);
    // Interface bodies nest identically (the shared member pipeline).
    expect(ts('interface P\n  inner:\n    x: number\nz = 1\n').code)
      .toBe('interface P {\n  inner: { x: number };\n}\nlet z = 1;' + MARKER);
  });

  test('block heads are judged on meaning: bracket wraps, comments, signature and bracketed keys', () => {
    // A bracket-wrapped member consumes its continuation lines before
    // any head reading — the interior lines never open blocks.
    expect(ts('type T =\n  handler: (\n    event:\n    MouseEvent\n  ) => void\nz = 1\n').code)
      .toBe('type T = {\n  handler: ( event: MouseEvent ) => void;\n};\nlet z = 1;' + MARKER);
    // A trailing comment on a bare-colon head is trivia, as at the value level.
    expect(ts('type C =\n  inner: # note\n    x: number\nz = 1\n').code)
      .toBe('type C = {\n  inner: { x: number };\n};\nlet z = 1;' + MARKER);
    // A signature-shaped head opens its block.
    expect(ts('interface P\n  addItem(item: string):\n    a: string\nz = 1\n').code)
      .toBe('interface P {\n  addItem(item: string): { a: string };\n}\nlet z = 1;' + MARKER);
    // An index key with nested brackets opens its block.
    expect(ts('type M =\n  [k: A[B]]:\n    x: number\nz = 1\n').code)
      .toBe('type M = {\n  [k: A[B]]: { x: number };\n};\nlet z = 1;' + MARKER);
  });

  test('a unicode-named type declaration renders, strips, and passes the region-shape spec', () => {
    const src = 'type Ω = number\nω: Ω\nω = 1\n';
    const faced = ts(src);
    expect(faced.code).toBe('type Ω = number;\nlet ω: Ω = 1;' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    for (const [start, end] of faced.tsRegions) {
      const text = faced.code.slice(start, end).trim();
      expect(
        REGION_SHAPES.some((re) => re.test(text)),
        `unicode region failed the shape spec: ${JSON.stringify(text)}`,
      ).toBe(true);
    }
  });

  test('the `x =>` call parse stays a call in both faces (the marker is the only region, strip-equal)', () => {
    // Rip parses `f = x => x * 2` as a CALL of `x` with an arrow
    // argument — not an arrow with param x. Both faces agree, the
    // module marker is the face's ONLY TS-only region, and the
    // strip gate restores the JS bytes.
    const src = 'f = x => x * 2\n';
    const faced = ts(src);
    const jsBytes = 'let f = x(() => (x * 2));';
    expect(faced.code).toBe(jsBytes + MARKER);
    expect(faced.tsRegions).toEqual([[jsBytes.length, faced.code.length]]);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('structured interfaces: members, method shorthand, extends, generics (the delivered M8-B reservation)', () => {
    expect(ts('interface P\n  x: number\n  m(v: number): void\nz = 1\n').code)
      .toBe('interface P {\n  x: number;\n  m(v: number): void;\n}\nlet z = 1;' + MARKER);
    expect(ts('interface P<T extends string> extends Q<T>\n  x: T\nz = 1\n').code)
      .toBe('interface P<T extends string> extends Q<T> {\n  x: T;\n}\nlet z = 1;' + MARKER);
  });

  test('type declarations inside function bodies cluster at the body top (TS hoists types)', () => {
    expect(ts('fn = ->\n  type Local = number\n  v: Local\n  v = 3\n  v\n').code)
      .toBe('let fn = function() {\n  type Local = number;\n  let v: Local = 3;\n  return v;\n};' + MARKER);
  });

  test('overload signatures print adjacent to their implementation (TS2391)', () => {
    expect(ts('def f(a: number): string\ndef f(a: string): string\ndef f(a)\n  String(a)\n').code)
      .toBe('function f(a: number): string;\nfunction f(a: string): string;\nfunction f(a?) {\n  return String(a);\n}' + MARKER);
  });

  test('an overload row carries its type parameters after the name', () => {
    expect(ts('def f<T>(a: T): T\ndef f(a)\n  a\n').code)
      .toBe('function f<T>(a: T): T;\nfunction f(a?) {\n  return a;\n}' + MARKER);
  });

  test('overload rows above an exported implementation are exported with it, ahead of its own export (TS2383)', () => {
    expect(ts('def f(a: number): string\nexport def f(a)\n  String(a)\n').code)
      .toBe('export function f(a: number): string;\nexport function f(a?) {\n  return String(a);\n};');
    expect(ts('def f<T>(a: Promise<T>): Promise<T>\ndef f<T>(a: T): T\nexport def f(a)\n  a\n').code)
      .toBe('export function f<T>(a: Promise<T>): Promise<T>;\nexport function f<T>(a: T): T;\nexport function f(a?) {\n  return a;\n};');
  });

  test('typed class fields, methods, and void methods', () => {
    expect(ts('class A\n  x: number = 5\n  y: string\n  m: (v: number): number -> v\n  save!: (v) ->\n    v\n').code)
      .toBe('class A {\n  x: number = 5;\n  y: string;\n  m(v: number): number {\n    return v;\n  }\n  save(v?): void {\n    v;\n    return;\n  }\n}' + MARKER);
  });

  test('an object-literal method carries its return annotation, exactly as a class method does', () => {
    // The shorthand method is the class member's twin: same pair
    // node, same void marker, same async wrapping — so the return
    // annotation prints on the same terms. Its absence was silent
    // (the JS emission is identical either way), which is what let a
    // declared return type sit inert.
    expect(ts('o =\n  lit: (x: number): string ->\n    x\n').code)
      .toBe('let o = {lit(x: number): string {\n  return x;\n}};' + MARKER);
    // A void method annotates `: void` under the voidMarker role —
    // the pair's `!`, not a recorded returnType.
    expect(ts('o =\n  quiet!: (v) ->\n    v\n').code)
      .toBe('let o = {quiet(v?): void {\n  v;\n  return;\n}};' + MARKER);
    // async wraps both spellings (TS1064), same as every other face.
    expect(ts('o =\n  go: (a: number): number ->\n    await a\n').code)
      .toBe('let o = {async go(a: number): Promise<number> {\n  return await a;\n}};' + MARKER);
    expect(ts('o =\n  flush!: (a) ->\n    await a\n').code)
      .toBe('let o = {async flush(a?): Promise<void> {\n  await a;\n  return;\n}};' + MARKER);
    // An unannotated, non-void method takes no return annotation.
    expect(ts('o =\n  bare: (y) ->\n    y\n').code)
      .toBe('let o = {bare(y?) {\n  return y;\n}};' + MARKER);
  });

  test('a field an instance METHOD assigns is declared, wherever the constructor put it', () => {
    // A constructor that hands its field setup to a helper establishes
    // those fields just as surely as one that inlines them. Scanning the
    // constructor alone left them undeclared, and TypeScript reads a
    // class's properties from its DECLARATIONS — so the assignment and
    // every later read both published TS2339 on a class that runs
    // correctly. This repo's own `Time` fills a dozen cached parts in
    // `_refresh()` and drew 121 diagnostics for it.
    const src = 'class A\n  constructor: ->\n    @refresh()\n  refresh: ->\n    @count = 1\n  read: -> @count\n';
    const helper = ts(src);
    expect(helper.code).toBe(
      'class A {\n  count;\n  constructor() {\n    this.refresh();\n  }\n  refresh() {\n    return (this.count = 1);\n  }\n  read() {\n    return this.count;\n  }\n}' + MARKER);
    // TS-only, like the promoted parameter's: a declaration in the JS
    // twin would REDEFINE the property rather than describe it.
    expect(stripFace(helper.code, helper.tsRegions)).toBe(js(src).code);

    // One declaration per field, and the CONSTRUCTOR's annotation wins:
    // two would read to TypeScript as duplicate identifiers.
    expect(ts('class B\n  constructor: ->\n    @v: string = "s"\n  m: ->\n    @v = "t"\n').code)
      .toBe('class B {\n  v: string;\n  constructor() {\n    this.v = "s";\n  }\n  m() {\n    return (this.v = "t");\n  }\n}' + MARKER);

    // A STATIC method's `this` is the class, so what it assigns is not
    // an instance property — `cache` must not declare, `seen` must.
    expect(ts('class C\n  @make: ->\n    @cache = 1\n  m: ->\n    @seen = 2\n').code)
      .toBe('class C {\n  seen;\n  static make() {\n    return (this.cache = 1);\n  }\n  m() {\n    return (this.seen = 2);\n  }\n}' + MARKER);
  });

  test('a field assigned under a postfix if or unless is declared', () => {
    // The consequent of a postfix conditional is a bare statement list,
    // not a node with a head, so a walk that drops the first element as
    // a head skips the one statement the list holds.
    const src = 'class A\n  constructor: (a) ->\n    @x = 1 if a\n    @y = 2 unless a\n';
    const face = ts(src);
    expect(face.code).toBe('class A {\n  x;\n  y;\n  constructor(a?) {\n    if (a) this.x = 1;\n    if (!a) this.y = 2;\n  }\n}' + MARKER);
    expect(stripFace(face.code, face.tsRegions)).toBe(js(src).code);
  });

  test('a `private` member carries the modifier on the face alone — the JS twin is the unmodified class', () => {
    // The modifier erases exactly as an annotation does: it rides the
    // visibility side-band role, emits TS-only before `static`, and
    // binds to its own member — `b` is private, its neighbors in the
    // same method object are not.
    const src = 'class A\n  a: -> 1\n  private b: (x: number) -> 2\n  c: -> 3\n  private d!: -> @n = 1\n  private @make: -> A.new()\n  private def e(x: number): number\n    x\n  private f: number = 0\n  private g = 1\n  private h: string\n  private @i = 2\n';
    const face = ts(src);
    expect(face.code).toBe('class A {\n  n;\n  a() {\n    return 1;\n  }\n  private b(x: number) {\n    return 2;\n  }\n  c() {\n    return 3;\n  }\n  private d(): void {\n    this.n = 1;\n    return;\n  }\n  private static make() {\n    return new A();\n  }\n  private e(x: number): number {\n    return x;\n  }\n  private f: number = 0;\n  private g = 1;\n  private h: string;\n  private static i = 2;\n}' + MARKER);
    expect(stripFace(face.code, face.tsRegions)).toBe(js(src).code);
    expect(js(src).code).toBe(js(src.replaceAll('private ', '')).code);
    // Each modifier maps EXACT onto its own source bytes.
    const rows = face.mappings.rows.filter((r) => r.role === 'visibility');
    expect(rows).toHaveLength(8);
    for (const r of rows) {
      expect(r.mappingKind).toBe('exact');
      expect(src.slice(r.sourceStart, r.sourceEnd)).toBe('private');
      expect(face.code.slice(r.generatedStart, r.generatedEnd)).toBe('private');
    }
  });

  test('JS arity: a bare trailing parameter is optional — except where something else types it', () => {
    // Calling with fewer arguments is legal in rip as in JavaScript, and
    // `arguments.length` branching on it is idiomatic. Declaring every
    // unannotated parameter REQUIRED made the face enforce an arity rip
    // never promised: this repo's own `resolveUrl = (url, env) ->` drew
    // TS2554 at each one-argument call it was written to accept.
    expect(ts('def g(url, env)\n  url\n').code)
      .toBe('function g(url?, env?) {\n  return url;\n}' + MARKER);
    // A default and a rest are passed OVER — already call-site optional,
    // and stopping at one would leave `a` demanding its argument.
    expect(ts('f = (a, opts = {}) ->\n  a\n').code).toContain('function(a?, opts = {})');
    expect(ts('f = (a, ...rest) ->\n  a\n').code).toContain('function(a?, ...rest)');
    // An ANNOTATED parameter stops the scan: the author said something, and
    // `x?` is theirs to write. It MUST stop, too — TypeScript rejects a
    // required parameter following an optional one.
    expect(ts('f = (a, b: number) ->\n  a\n').code).toContain('function(a, b: number)');
    expect(ts('f = (a: number, b) ->\n  a\n').code).toContain('function(a: number, b?)');

    // NOT where the parameter is already typed from elsewhere: marking a
    // contextual `number` optional widens it to `number | undefined` and
    // publishes TS18048 on correct code. Argument position…
    expect(ts('xs = [1]\nm = xs.map (n) -> n * 2\n').code).toContain('xs.map(function(n) {');
    // …and an annotated binding, which types the parameters from its target.
    expect(ts('d: (n: number) => string = (n) => String(n)\n').code)
      .toContain('let d: (n: number) => string = n => String(n);');

    // TS-only throughout: stripping restores the bare JS spelling, including
    // the parens a lone `x?` needs and JS mode does not write.
    const lone = ts('f = (x) => x\n');
    expect(lone.code).toContain('(x?) => x');
    expect(stripFace(lone.code, lone.tsRegions)).toBe(js('f = (x) => x\n').code);
  });

  test('exported typed declarations annotate the const', () => {
    expect(ts('export x: number = 5\n').code).toBe('export const x: number = 5;');
  });

  test('reactive containers type as the branded { value: T; read(): T } (computed readonly); readonly/effect handles as T', () => {
    const code = ts('count: number := 0\ntotal: number ~= count * 2\nro: string =! "s"\nh: Function ~> console.log(count)\n').code;
    // Annotated reactives also ENFORCE the value, via a face-only
    // explicit TYPE ARGUMENT — which checks the initializer and
    // simultaneously makes the call's return type the annotated
    // container, so a wrong value publishes once rather than twice.
    expect(code).toContain('const count: { value: number; read(): number; touch(): void } = __state<number>(0);');
    expect(code).toContain('const total: { readonly value: number; read(): number } = __computed<number>(() => (count.value * 2));');
    expect(code).toContain('const ro: string = "s";');
    expect(code).toContain('const h: Function = __effect(() => { return console.log(count.value); });');
  });

  test('casts spell into the face as TS-only `(value as T)` (M10-C); stripping restores the bare value', () => {
    const faced = ts('v = data as Widget\n');
    expect(faced.code).toBe('let v = (data as Widget);' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js('v = data as Widget\n').code);
  });

  test('member/call heads through a cast: the TS-only parens carry the accessor binding; JS mode reads through', () => {
    const member = ts('n = (data as Widget).name\n');
    expect(member.code).toBe('let n = (data as Widget).name;' + MARKER);
    expect(stripFace(member.code, member.tsRegions)).toBe('let n = data.name;');
    const call = ts('r = (f as Fn)(1)\n');
    expect(call.code).toBe('let r = (f as Fn)(1);' + MARKER);
    expect(stripFace(call.code, call.tsRegions)).toBe('let r = f(1);');
  });

  test('satisfies spells into the face as TS-only `(value satisfies T)`, the cast\'s shape; stripping restores the bare value', () => {
    const faced = ts('v = data satisfies Widget\n');
    expect(faced.code).toBe('let v = (data satisfies Widget);' + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js('v = data satisfies Widget\n').code);
    const member = ts('n = (data satisfies Widget).name\n');
    expect(member.code).toBe('let n = (data satisfies Widget).name;' + MARKER);
    expect(stripFace(member.code, member.tsRegions)).toBe('let n = data.name;');
    const literal = ts('m = { a: 1 } satisfies Record<string, number>\n');
    expect(literal.code).toBe('let m = (({a: 1}) satisfies Record<string, number>);' + MARKER);
    expect(stripFace(literal.code, literal.tsRegions)).toBe('let m = {a: 1};');
    const chained = ts('c = x as A satisfies B\n');
    expect(chained.code).toBe('let c = ((x as A) satisfies B);' + MARKER);
    expect(stripFace(chained.code, chained.tsRegions)).toBe('let c = x;');
  });

  test('a call of a function named cast or satisfies is a call on the face, never the operator', () => {
    for (const head of ['cast', 'satisfies']) {
      const called = ts(`r = (${head}(a, b)).new(c)\n`);
      expect(called.code).toBe(`let r = new (${head}(a, b))(c);` + MARKER);
      expect(ts(`r = (${head}(a, b)).new()\n`).code).toBe(`let r = new (${head}(a, b))();` + MARKER);
      expect(ts(`r = f ${head}(1, 2)\n`).code).toBe(`let r = f(${head}(1, 2));` + MARKER);
    }
  });

  test('a non-primary cast value takes its own TS-only parens — TS `as` binds tighter than the bare JS bytes', () => {
    // `a && b as boolean` would parse in TS as `a && (b as boolean)`;
    // the face groups the value so the assertion covers what Rip cast.
    const logical = ts('q = (a && b) as boolean\n');
    expect(logical.code).toBe('let q = ((a && b) as boolean);' + MARKER);
    expect(stripFace(logical.code, logical.tsRegions)).toBe('let q = a && b;');
    const chained = ts('c = x as A as B\n');
    expect(chained.code).toBe('let c = ((x as A) as B);' + MARKER);
    expect(stripFace(chained.code, chained.tsRegions)).toBe('let c = x;');
  });

  test('Balance discipline: an unmatched `<` in a claimed type run rejects loudly from the `<`, in both faces', () => {
    // The balance discipline: a `<` claimed as a generic opener must
    // close inside the run. Rejection (not termination-as-comparison)
    // is the decided treatment — TypeScript's own grammar rejects a
    // type REFERENCE followed by an unclosed `<` (TS1005: the parser
    // commits to a type-argument list), the sibling rejects the
    // class-head `<` the same way, and Rip's chained-comparison
    // lowering would give a terminated `<` a meaning TS never has.
    const rejects = (src, at = src.lastIndexOf('<')) => {
      for (const face of [js, ts]) {
        let err = null;
        try { face(src); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(CompileError);
        expect(err.message).toMatch(/unclosed '<' in a type — the generic argument list never closes/);
        expect(err.start).toBe(at);
      }
    };
    rejects('x = a as T < b\n');                    // the cast form
    rejects('x: T < b = 1\n');                      // the annotation twin
    rejects('y = a as Map<string, number> < b\n');  // after a balanced generic
    rejects('f = (p: T < q) -> p\n');               // the param-annotation twin
    rejects('def h(a): T < b\n  a\n');              // the def-return twin (swallowed its own body)
    // A partial close leaves the OUTER `<` as the reported offender
    // (the inner one met the single `>`).
    rejects('x: Map<Map<K, V> = v\n', 'x: Map<Map<K, V> = v\n'.indexOf('<'));
    // The cast message spells the one legal spelling for a comparison
    // of a cast result.
    expect(() => js('x = a as T < b\n')).toThrow(/'\(x as T\) < y'/);
    // An OVER-close (`>>` with one `<` open) fails at the shift
    // token — the actual offender — not at a `<` that met its close.
    for (const src of ['x: Map<K>> 2 = v\n', 'x = a as Map<K>> 2\n']) {
      for (const face of [js, ts]) {
        let err = null;
        try { face(src); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(CompileError);
        expect(err.message).toMatch(/unbalanced '>>' in a type — no open '<' pairs with it/);
        expect(err.start).toBe(src.indexOf('>>'));
      }
    }
  });

  test('Balance boundary: balanced generics, relational/shift enders, and the parenthesized comparison all stay legal', () => {
    const pin = (src, jsBytes, tsBytes) => {
      expect(js(src).code).toBe(jsBytes);
      const faced = ts(src);
      expect(faced.code).toBe(tsBytes + MARKER);
      expect(stripFace(faced.code, faced.tsRegions)).toBe(jsBytes);
    };
    pin('z = a as Map<K, V>\n', 'let z = a;', 'let z = (a as Map<K, V>);');
    pin('c = x as Array<A> as B\n', 'let c = x;', 'let c = ((x as Array<A>) as B);');
    // A comparison of a cast result: the parens end the cast's run.
    pin('w = (a as T) < b\n', 'let w = a < b;', 'let w = (a as T) < b;');
    // `<=` and `<<` are cast stops, never generic openers.
    pin('v = a as T <= b\n', 'let v = a <= b;', 'let v = (a as T) <= b;');
    pin('s = a as T << 2\n', 'let s = a << 2;', 'let s = (a as T) << 2;');
    // The documented ASYMMETRY: a bare `>` never opens a claim, so it
    // ends the cast run and resumes as a comparison — `(a as T) > b`,
    // exactly TS's parse of the same spelling (a `>` cannot start a
    // type-argument list, so tsc terminates the type there too, while
    // the `<` twin rejects in both languages).
    pin('x = a as T > b\n', 'let x = a > b;', 'let x = (a as T) > b;');
    // The unclaimed sibling: `T < b` with no binding `=` fails the
    // complete-type gate, so no run is claimed and the balance
    // discipline never fires — the line keeps its implicit-object
    // reading (the context).
    pin('x: T < b\nx = 1\n', '({x: (T < b)});\nlet x = 1;', '({x: (T < b)});\nlet x = 1;');
  });

  test('the cast annotation row maps EXACT onto its `as T` face bytes; JS mode keeps the cover over the value', () => {
    const faced = ts('v = data as Widget\n');
    const row = faced.mappings.rows.find((m) => m.role === 'annotation');
    expect(faced.code.slice(row.generatedStart, row.generatedEnd)).toBe('as Widget');
    expect(row.mappingKind).toBe('exact');
    const plain = js('v = data as Widget\n');
    const cover = plain.mappings.rows.find((m) => m.role === 'annotation');
    expect(cover.mappingKind).toBe('cover');
    expect(plain.code.slice(cover.generatedStart, cover.generatedEnd)).toBe('data');
  });

  test('the satisfies annotation row maps EXACT onto its `satisfies T` face bytes; JS mode keeps the cover over the value', () => {
    const faced = ts('v = data satisfies Widget\n');
    const row = faced.mappings.rows.find((m) => m.role === 'annotation');
    expect(faced.code.slice(row.generatedStart, row.generatedEnd)).toBe('satisfies Widget');
    expect(row.mappingKind).toBe('exact');
    const plain = js('v = data satisfies Widget\n');
    const cover = plain.mappings.rows.find((m) => m.role === 'annotation');
    expect(cover.mappingKind).toBe('cover');
    expect(plain.code.slice(cover.generatedStart, cover.generatedEnd)).toBe('data');
  });

  test('the JS face is the default and carries no regions', () => {
    const r = compile('x: number = 5\n');
    expect(r.code).toBe('let x = 5;');
    expect(r.tsRegions).toEqual([]);
  });
});

// ── TS directive comments ──────────────────────────────────────
//
// A whole-line `# @ts-expect-error` / `# @ts-ignore` / file-level
// `# @ts-nocheck` comment reaches the TS face as a TS-only
// `// @ts-…` line under PLACE-OR-DECLINE: it places only where its
// suppression is precise — a SINGLE-LINE statement emission (the
// builder probe decides), a SINGLE-NAME hoist line for a bare typed
// forward, a single-line cluster declaration, an overload row, a
// class member row. Everywhere else — multi-line lowered values
// (comprehension/switch IIFEs, block-bodied function values),
// multi-name hoist lines, multi-line alias/interface bodies — it
// DECLINES: no directive bytes emit, the error stays visible, no
// spurious TS2578. The face-cleanliness and TS2578 self-check rows
// live in test/tsface-tsc.test.js.

describe('TS directive comments', () => {
  const pin = (src, tsBytes) => {
    const faced = ts(src);
    expect(faced.code).toBe(tsBytes + MARKER);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    // JS mode never sees a directive byte — comments never emit there.
    expect(js(src).code).not.toContain('@ts-');
    return faced;
  };

  test('the directive precedes the DIAGNOSTIC-BEARING line — the assignment, not the hoist line (the hoist split)', () => {
    pin(
 'count: number = 3\nratio: number = 1.5\n# @ts-expect-error totals mix\nbadTotal: string = count + ratio\n',
 'let count: number = 3;\nlet ratio: number = 1.5;\n// @ts-expect-error totals mix\nlet badTotal: string = count + ratio;',
    );
  });

  test('@ts-ignore takes the same placement', () => {
    pin(
 'x: number = 5\n# @ts-ignore\nx = "s"\n',
 'let x: number = 5;\n// @ts-ignore\nx = "s";',
    );
  });

  test('a directive above a bare typed forward precedes the HOIST line — its only manifestation', () => {
    // The bare `q` read before the write keeps `q` legitimately
    // hoisted (a straight-line forward re-homes inline and the
    // directive would re-anchor to the declaring statement).
    pin(
 '# @ts-expect-error\nq: Missing\nq\nq = 1\n',
 '// @ts-expect-error\nlet q!: Missing;\n\nq;\nq = 1;',
    );
  });

  test('a directive above an inlined forward re-anchors to the declaring statement', () => {
    // When the forward's annotation re-homes inline, the declaring
    // `let` becomes the diagnostic-bearing line — the directive
    // follows it (the same place-or-decline rule).
    pin(
 '# @ts-expect-error\nq: Missing\nq = 1\n',
 '// @ts-expect-error\nlet q: Missing = 1;',
    );
  });

  test('Sibling-run interaction: a multi-name hoist line DECLINES — one directive must not swallow sibling forwards\' errors', () => {
    // The bare `a`/`b` reads keep both forwards legitimately hoisted
    // (straight-line forwards re-home inline, leaving no multi-name
    // hoist line to exercise).
    pin(
 '# @ts-expect-error run head\na: Missing\nb: string\na\nb\na = 1\nb = "s"\n',
 'let a!: Missing, b!: string;\n\na;\nb;\na = 1;\nb = "s";',
    );
    // Any second hoisted name declines the same way — the rule is
    // single-name, not forwards-only. `z` is def-touched and `q` is
    // read before its write, so BOTH stay on the hoist line under
    // Tier 1 declare-in-place (a straight-line pair would inline,
    // leaving no hoist line — and the directive would re-anchor).
    pin(
 '# @ts-expect-error\nq: Missing\nq\nq = 1\nz = 2\ndef useZ()\n  z\n',
 'let q!: Missing, z;\n\nq;\nq = 1;\nz = 2;\nfunction useZ() {\n  return z;\n}',
    );
  });

  test('a directive above a SINGLE-LINE type declaration follows it to the scope-top cluster line', () => {
    pin(
 'z = 1\n# @ts-expect-error\ntype X = Missing\nz = 2\n',
 '// @ts-expect-error\ntype X = Missing;\nlet z = 1;\nz = 2;',
    );
  });

  test('multi-line rendered declarations DECLINE — object-alias and interface bodies own inner lines', () => {
    pin(
 'z = 1\n# @ts-expect-error\ntype S =\n  x: number\n  y: string\nz = 2\n',
 'type S = {\n  x: number;\n  y: string;\n};\nlet z = 1;\nz = 2;',
    );
    pin(
 'z = 1\n# @ts-expect-error\ninterface P\n  x: number\nz = 2\n',
 'interface P {\n  x: number;\n}\nlet z = 1;\nz = 2;',
    );
  });

  test('class members (the review-round HIGH): a directive above a field row places at the member, with class padding', () => {
    pin(
 'class A\n  # @ts-expect-error\n  x: number = "s"\na = A.new()\n',
 'class A {\n  // @ts-expect-error\n  x: number = "s";\n}\nlet a = new A();',
    );
    // The typed bodiless field is a member row too — never the
    // enclosing scope's hoist line.
    pin(
 'class B\n  # @ts-expect-error\n  y: Missing\nb = B.new()\n',
 'class B {\n  // @ts-expect-error\n  y: Missing;\n}\nlet b = new B();',
    );
  });

  test('multi-line lowered values PLACE — the directive governs the statement head line, never silently dropped', () => {
    // Comprehension value: the directive rides above the IIFE head, and
    // above a collection built in place (the broker governs the
    // statement's Rip line either way).
    pin(
 'items = [1, 2]\n# @ts-expect-error\ndoubled = (x * 2 for x in items).slice()\ndoubled = []\n',
 'let items = [1, 2];\n// @ts-expect-error\nlet doubled = (() => {\n  const result = [];\n  for (let x of items) {\n    result.push((x * 2));\n  }\n  return result;\n})().slice();\ndoubled = [];',
    );
    pin(
 'items = [1, 2]\n# @ts-expect-error\ndoubled = (x * 2 for x in items)\ndoubled = []\n',
 'let items = [1, 2];\n// @ts-expect-error\nconst _result = [];\nfor (let x of items) {\n  _result.push((x * 2));\n}\nlet doubled = _result;\ndoubled = [];',
    );
    // Switch-as-value: placed the same way, under @ts-ignore too.
    const sw = ts('k = 1\n# @ts-ignore\nv = switch k\n  when 1 then "a"\n  else "b"\nv = "c"\n');
    expect(sw.code).toContain('// @ts-ignore');
    // Block-bodied function values and class methods place above the
    // head line — the audit's dominant case (an arrow assigned to a
    // typed binding errors on the HEAD line, which the directive
    // governs; an inner-line error stays visible as TS2578,'s
    // behavior, never a silent drop).
    expect(ts('# @ts-expect-error\nf = (x) ->\n  y = x\n  y\nf(1)\n').code).toContain('// @ts-expect-error');
    expect(ts('class C\n  constructor: ->\n    @v = 1\n  # @ts-expect-error\n  m: (v) ->\n    v\nc = C.new()\n').code)
      .toContain('// @ts-expect-error');
  });

  test('a directive above an overload signature follows it to the printed overload row', () => {
    pin(
 'def o(a: number): string\n# @ts-expect-error\ndef o(a: string): string\ndef o(a)\n  String(a)\n',
 'function o(a: number): string;\n// @ts-expect-error\nfunction o(a: string): string;\nfunction o(a?) {\n  return String(a);\n}',
    );
  });

  test('file-level @ts-nocheck emits as the face\'s FIRST line', () => {
    pin(
 '# @ts-nocheck\nx: number = 5\nx = "s"\n',
 '// @ts-nocheck\nlet x: number = 5;\nx = "s";',
    );
  });

  test('inside a def body the directive line takes the body\'s own indentation', () => {
    pin(
 'def f()\n  # @ts-expect-error\n  r: number = "s"\n  r\n',
 'function f() {\n  // @ts-expect-error\n  let r: number = "s";\n  return r;\n}',
    );
  });

  test('a multi-statement source line: the directive governs the FIRST statement\'s face line only (TS next-line rule)', () => {
    pin(
 'n: number\n# @ts-expect-error next line only\nn = "a"; m = 2\n',
 '// @ts-expect-error next line only\nlet n: number = "a";\nlet m = 2;',
    );
  });

  test('boundaries: everything short of a whole-line adjacent known directive stays an ordinary comment', () => {
    // Unknown @ts-* spellings are just comments in Rip: no directive
    // bytes, no directive region — the marker is the only region.
    expect(ts('# @ts-fancy\nx = 1\n').code).toBe('let x = 1;' + MARKER);
    expect(ts('# @ts-fancy\nx = 1\n').tsRegions).toHaveLength(1);
    // A trailing directive comment has no next-line reading.
    expect(ts('x = 1 # @ts-expect-error\ny = 2\n').code).not.toContain('@ts-');
    // A blank line between directive and statement breaks adjacency —
    // TypeScript's own next-line rule.
    expect(ts('# @ts-expect-error\n\nx = 1\n').code).not.toContain('@ts-');
    // A directive with nothing beneath it governs nothing.
    expect(ts('x = 1\n# @ts-expect-error\n').code).not.toContain('@ts-');
    // @ts-nocheck below code is not file-level; TypeScript would
    // ignore it, so the face never emits it.
    expect(ts('x = 1\n# @ts-nocheck\ny = 2\n').code).not.toContain('@ts-');
    // The directive word must end at whitespace or end-of-comment.
    expect(ts('# @ts-expect-error-ish note\nx = 1\n').code).not.toContain('@ts-');
  });

  test('the directive row: cover by construction on the governed statement\'s node, real trivia span', () => {
    const src = 'x: number = 5\n# @ts-expect-error boom\nx = "s"\n';
    const r = ts(src);
    const row = r.mappings.rows.find((m) => m.role === 'tsDirective');
    expect(row).toBeDefined();
    expect(row.mappingKind).toBe('cover');
    expect(src.slice(row.sourceStart, row.sourceEnd)).toBe('# @ts-expect-error boom');
    expect(r.code.slice(row.generatedStart, row.generatedEnd)).toBe('// @ts-expect-error boom');
    // JS mode carries no directive rows — the channel is face-only.
    expect(js(src).mappings.rows.some((m) => m.role === 'tsDirective')).toBe(false);
  });

  test('an inline child-prop directive keeps the strip identity — the per-pair layout is mode-uniform', () => {
    // A directive on one prop line switches the ctor object to ONE
    // PAIR PER LINE so TypeScript's next-line rule governs that pair
    // alone. The layout decision must bind to the SOURCE shape, not
    // the face: JS mode emits the same pair-per-line bytes minus the
    // directive lines, or stripping the face could never restore them.
    const src =
      'export Kid = component\n  @value?: string := ""\n  @label?: string := ""\n  render\n    div\n      = value\n\n'
      + 'export C = component\n  count := 0\n  render\n    Kid\n      # @ts-expect-error bind\n      value <=> count\n      label: 42\n';
    const faced = ts(src);
    // The comment sits above ITS pair only — the undirected sibling
    // stays on an ungoverned line (siblings must not be blinded).
    expect(faced.code).toMatch(/new Kid\(\{\n\s*\/\/ @ts-expect-error bind\n\s*__bind_value__.*,\n\s*label: 42\n\s*\}\)\);/);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    expect(js(src).code).not.toContain('@ts-');

    // The DOM-attribute form rides its own replay line in both modes;
    // pinned here so the two inline forms hold the identity together.
    const dom = 'export C = component\n  render\n    div\n      span\n        # @ts-expect-error inline\n        title: 1\n';
    const domFaced = ts(dom);
    expect(domFaced.code).toMatch(/\/\/ @ts-expect-error inline\n\s*\(this\._el\d+ as __RipEl_span\)\.setAttribute\('title'/);
    expect(stripFace(domFaced.code, domFaced.tsRegions)).toBe(js(dom).code);
  });
});

// ── 4. mapping pins ──────────────────────────────────────────────────

describe('TS-face mapping rows (the same mark protocol)', () => {
  test('a hoist-line annotation is an EXACT row on the annotation role (source bytes match)', () => {
    const src = 'x: number = 5\n';
    const r = ts(src);
    const rows = r.mappings.rows.filter((m) => m.role === 'annotation');
    // Two manifestations: the exact `: number` in the hoist line and
    // the cover over the whole assignment.
    const exact = rows.find((m) => m.mappingKind === 'exact');
    expect(exact).toBeDefined();
    expect(src.slice(exact.sourceStart, exact.sourceEnd)).toBe(': number');
    expect(r.code.slice(exact.generatedStart, exact.generatedEnd)).toBe(': number');
    expect(rows.some((m) => m.mappingKind === 'cover')).toBe(true);
  });

  test("the stash type's `typeof` copy marks the binding the stash export names", () => {
    for (const [src, local] of [['export stash = { n: 1 }\n', 'stash'], ['thing = { n: 1 }\nexport { thing as stash }\n', 'thing']]) {
      const r = ts(src);
      const at = r.code.indexOf(`__RipStash = typeof ${local};`) + '__RipStash = typeof '.length;
      const row = r.mappings.rows.find((m) => m.role === 'identifier' && m.generatedStart === at);
      expect(row).toBeDefined();
      expect([row.sourceStart, row.sourceEnd]).toEqual([src.indexOf(local), src.indexOf(local) + local.length]);
    }
  });

  test('a `style:` key owns an EXACT row on its own bytes, static and reactive', () => {
    for (const value of ["'color: red'", '"color: #{tone}"']) {
      const src = `C = component\n  tone := 'red'\n  render\n    span style: ${value}\n`;
      const r = ts(src);
      const key = src.indexOf('style');
      const exact = r.mappings.rows.find((m) => m.mappingKind === 'exact' && m.sourceStart === key);
      expect(exact).toBeDefined();
      expect(r.code.slice(exact.generatedStart, exact.generatedEnd)).toBe('style');
    }
  });

  test('a typed param annotation is an EXACT row; the param name stays exact too', () => {
    const src = 'f = (a: string) -> a\n';
    const r = ts(src);
    const exact = r.mappings.rows.find((m) => m.role === 'annotation' && m.mappingKind === 'exact');
    expect(exact).toBeDefined();
    expect(r.code.slice(exact.generatedStart, exact.generatedEnd)).toBe(': string');
  });

  test('a return-type annotation re-marks the returnType role', () => {
    const src = 'def f(a: number): string\n  String(a)\n';
    const r = ts(src);
    const rows = r.mappings.rows.filter((m) => m.role === 'returnType');
    const exact = rows.find((m) => m.mappingKind === 'exact');
    expect(exact).toBeDefined();
    expect(r.code.slice(exact.generatedStart, exact.generatedEnd)).toBe(': string');
  });

  test('a rendered type declaration owns real-width rows in the face (zero-width in JS mode)', () => {
    const src = 'type ID = string\nz = 1\n';
    const faced = ts(src);
    const rendered = faced.mappings.rows.filter((m) => m.role === 'declaration' && m.generatedEnd > m.generatedStart);
    expect(rendered).toHaveLength(1);
    expect(faced.code.slice(rendered[0].generatedStart, rendered[0].generatedEnd)).toBe('type ID = string;');
    // JS mode: the honest zero-width record, as always.
    const plain = js(src);
    for (const m of plain.mappings.rows.filter((r2) => r2.role === 'declaration')) {
      expect(m.generatedStart).toBe(m.generatedEnd);
    }
  });

  test('an overload row maps its type parameters onto the printed signature', () => {
    const src = 'def f<T>(a: T): T\ndef f(a)\n  a\n';
    const r = ts(src);
    const row = r.mappings.rows.find(
      (m) => m.role === 'typeParams' && r.code.slice(m.generatedStart, m.generatedEnd) === '<T>',
    );
    expect(row).toBeDefined();
    expect(src.slice(row.sourceStart, row.sourceEnd)).toBe('<T>');
  });

  test('an overload row maps its def-sig roles onto the printed signature', () => {
    const src = 'def f(a: number): string\ndef f(a)\n  String(a)\n';
    const r = ts(src);
    const sigRows = r.mappings.rows.filter((m) => m.role === 'name' && m.generatedEnd > m.generatedStart);
    // Two name manifestations: the overload row's and the function's.
    expect(sigRows.length).toBe(2);
    const overloadSelf = r.mappings.rows.find(
      (m) => m.role === '$self' && r.code.slice(m.generatedStart, m.generatedEnd) === 'function f(a: number): string;',
    );
    expect(overloadSelf).toBeDefined();
    expect(src.slice(overloadSelf.sourceStart, overloadSelf.sourceEnd)).toBe('def f(a: number): string');
  });

  test('reverse queries resolve TS-face positions (bestAtGenerated inside an annotation)', () => {
    const src = 'x: number = 5\n';
    const r = ts(src);
    const at = r.code.indexOf(': number') + 3; // inside `number` in the hoist line
    const row = r.mappings.bestAtGenerated(at);
    expect(row).not.toBeNull();
    // The type NAME carries its own exact row inside the annotation's cover,
    // so the innermost row at a position inside `number` is `number` itself —
    // the answer a hover there should give, not the whole `: number` span.
    expect(src.slice(row.sourceStart, row.sourceEnd)).toBe('number');
  });

  // An imported name has no declaration here, so a generated copy of it
  // marks its first USE below the import. A use is a word the program
  // reads: the bytes of a string, a regex, or a comment are never one,
  // and the specifier string is behind the statement the search starts
  // after — a module path that spells the name must not become a span.
  test('an imported name\'s copies never map into a string; a schema member maps to its own field on every companion line', () => {
    const src = [
      "import { eid } from './lib/eid.rip'",
      '',
      'export Thing = schema :model',
      "  eid! string @unique -> it.eid or eid('t')",
      '  name string',
      '',
    ].join('\n');
    const r = ts(src, { path: '/ws/repro.rip' });
    const strings = r.tokens.filter((t) => t.kind === 'STRING').map((t) => [t.start, t.end]);
    expect(strings).toContainEqual([src.indexOf("'./lib"), src.indexOf("rip'") + 4]);
    const insideString = (at) => strings.some(([s, e]) => at > s && at < e);
    for (const m of r.mappings.rows) {
      if (m.mappingKind === 'exact') expect(insideString(m.sourceStart)).toBe(false);
    }
    // The `eid` member of the Create companion, not only the Data one,
    // maps to the field declaration.
    const field = src.indexOf('eid!');
    for (const head of ['export type ThingData = {', 'export type ThingCreate = {']) {
      const member = r.code.indexOf('eid', r.code.indexOf(head));
      const row = r.mappings.rows.find((m) => m.mappingKind === 'exact' && m.generatedStart === member);
      expect(row).toBeDefined();
      expect([row.sourceStart, row.sourceEnd]).toEqual([field, field + 3]);
    }
  });

  // A derivation's companion restates its source's fields, so each
  // member is one more copy of the field it was folded from; a column
  // the fold synthesizes has no source and stays unmapped.
  test('a derivation\'s members map to the fields they copy, and its type words to their uses', () => {
    const src = [
      'Item = schema :shape',
      '  sku! string',
      '',
      'Order = schema :model',
      '  total! integer',
      '  items! Item[]',
      '',
      "Brief = Order.pick('id', 'total', 'items').partial()",
      '',
    ].join('\n');
    const r = ts(src);
    const line = r.code.indexOf('type Brief = {');
    expect(r.code.slice(line, r.code.indexOf('\n', line))).toBe('type Brief = { id?: number | null; total?: number | null; items?: Item[] | null };');
    const sourceOf = (word) => {
      const at = r.code.indexOf(word, line);
      return r.mappings.rows.find((m) => m.mappingKind === 'exact' && m.generatedStart === at && m.generatedEnd === at + word.length)?.sourceStart;
    };
    expect(sourceOf('total')).toBe(src.indexOf('total!'));
    expect(sourceOf('items')).toBe(src.indexOf('items!'));
    expect(sourceOf('Item')).toBe(src.indexOf('Item[]'));
    expect(sourceOf('id')).toBeUndefined();
  });

  test('an imported name\'s first use skips a comment and a string that spell it', () => {
    const src = [
      "import { Item } from './x.rip'",
      '# Item in a comment',
      "s = 'Item'",
      'f = (x: Item[]) -> x',
      'Row = component',
      '  @item: Item',
      '  render',
      '    div',
      '',
    ].join('\n');
    const r = ts(src);
    const comment = [src.indexOf('# Item'), src.indexOf('\ns = ')];
    const string = [src.indexOf("'Item'"), src.indexOf("'Item'") + 6];
    const copies = r.mappings.rows.filter((m) => m.mappingKind === 'exact' && src.slice(m.sourceStart, m.sourceEnd) === 'Item');
    expect(copies.length).toBeGreaterThan(2);
    for (const m of copies) {
      expect(m.sourceStart >= comment[0] && m.sourceStart < comment[1]).toBe(false);
      expect(m.sourceStart > string[0] && m.sourceStart < string[1]).toBe(false);
    }
    // The props surface copies the prop's annotation word; each copy
    // marks the first use, the parameter annotation on line 4.
    const use = src.indexOf('Item[]');
    expect(copies.filter((m) => m.sourceStart === use).length).toBeGreaterThan(1);
  });

  // A relation directive's target is a USE of the target schema, as a
  // mixin target is: the accessor's return type copies it in the alias
  // text, and that copy marks the word on the directive line, so a
  // definition from there lands on an identifier the checker resolves
  // rather than inside the descriptor's string.
  test('a relation target maps the accessor\'s return-type copy to the directive line, bare and optional', () => {
    const src = [
      'export Partner = schema :model',
      '  name string',
      '',
      'export Order = schema :model',
      '  total number',
      '',
      'export User = schema :model',
      '  name string',
      '  @belongsTo Partner?',
      '  @hasMany Order',
      '',
    ].join('\n');
    const r = ts(src, { path: '/ws/rel.rip' });
    for (const [directive, name, type] of [['@belongsTo Partner', 'Partner', 'Promise<Partner | null>'], ['@hasMany Order', 'Order', 'Promise<Order[]>']]) {
      const use = src.indexOf(directive) + directive.length - name.length;
      const rows = r.mappings.rows.filter((m) => m.mappingKind === 'exact' && m.sourceStart === use && m.sourceEnd === use + name.length);
      const accessor = r.code.indexOf(type, r.code.indexOf('export type User = UserData'));
      expect(accessor).toBeGreaterThan(0);
      const reference = rows.filter((m) => m.generatedStart === accessor + 'Promise<'.length);
      expect(reference).toHaveLength(1);
      expect(r.code.slice(reference[0].generatedStart, reference[0].generatedEnd)).toBe(name);
      // The descriptor's `target:` string stays a row of its own.
      expect(rows.length).toBeGreaterThan(1);
      // Hover at the directive reads the target's declaration through
      // the reference, as a mixin target does.
      expect(r.intrinsics.filter((i) => i.kind === 'schema' && i.start === use)).toEqual([
        { start: use, end: use + name.length, kind: 'schema', label: null, name, gen: accessor + 'Promise<'.length },
      ]);
    }
  });
});

// ── 4b. the component face ───────────────────────────────────
// Component classes carry TS-only member declares for every member
// kind, the props-surface constructor, the typed _init signature, the
// slot-namespace index signature, and the companion interface —
// src/ts/components.js renders the story for this face and the
// .d.ts alike.

describe('the component face (M12-E): TS-only member declares, the props ctor, the companion interface', () => {
  const FIXTURE = [
 'Counter = component',
 '  count := 0',
 '  @label',
 '  @opt?',
 '  @max?: number',
 '  @title: string',
 '  @step: number := 1',
 '  total: number ~= count * 2',
 '  limit: number =! 100',
 '  note = "n"',
 '  accept theme from Theme',
 '  bump = (n: number): number -> count += n',
 '  mounted = -> console.log "hi"',
 'Theme = component',
 '  offer theme := "dark"',
 '',
  ].join('\n');

  test('a component named through a member path: the accept indexes the provider through it, the host is referenced through it, and every tag records its site', () => {
    const src = [
      "import * as Ns from './ns.rip'",
      'Root = component',
      '  offer open := false',
      '  render',
      '    slot',
      'Part = component extends Ns.Root',
      '  accept open from Ns.Root',
      '  render',
      '    Ns.Root',
      '      Root',
      '',
    ].join('\n');
    const r = ts(src);
    expect(r.code).toContain("declare open: NonNullable<InstanceType<typeof Ns.Root>['__offers']>['open'];");
    expect(r.code).toContain('private static __ripHost() { return new Ns.Root(null!); }');
    const uses = r.componentUses.map((u) => [src.slice(u.start, u.end), u.name]);
    expect(uses).toEqual([['Ns.Root', 'Ns.Root'], ['Root', 'Root']]);
    expect(compile(src, { runtimeDelivery: 'none' }).componentUses).toEqual([]);
  });

  test('every member kind declares: state/prop containers, computed readonly, readonly/plain/accept raw', () => {
    const code = ts(FIXTURE).code;
    expect(code).toContain('declare count: { value: number; read(): number; touch(): void };');       // unannotated state: literal initializers infer syntactically 
    expect(code).toContain('declare label: { value: any; read(): any; touch?(): void };');          // bare prop
    expect(code).toContain('declare opt: { value: any; read(): any; touch?(): void };');            // optional bare prop
    expect(code).toContain('declare max: { value: number | undefined; read(): number | undefined; touch?(): void };'); // @max?: number — the value may be absent
    expect(code).toContain('declare title: { value: string; read(): string; touch?(): void };');       // required typed prop
    expect(code).toContain('declare step: { value: number; read(): number; touch?(): void };');        // typed defaulted prop
    expect(code).toContain('declare total: { readonly value: number; read(): number };'); // computed
    expect(code).toContain('declare readonly limit: number;'); // =! members declare readonly                   // readonly: the raw value
    expect(code).toContain('declare note: string;');                   // plain field: literal initializer infers 
    expect(code).toContain("declare theme: NonNullable<InstanceType<typeof Theme>['__offers']>['theme'];"); // accept: the provider's own offered member, read off the value so an alias provides too
    expect(code).toContain('declare children?: __RipChildren;');       // the projection slot (slot reads this.children), typed as what the runtime delivers
    expect(code).toContain('[key: `_${string}`]: any;');               // the minted/runtime slot namespace
  });

  test("an offer's annotation types the member, the record of what is offered, and the accept that reads it", () => {
    const code = ts([
      "type Side = 'left' | 'right'",
      'Root = component',
      '  offer depth: number := 0',
      "  offer @side: Side := 'left'",
      'Part = component',
      '  accept side from Root',
      '',
    ].join('\n')).code;
    expect(code).toContain('declare depth: { value: number; read(): number; touch(): void };');
    expect(code).toContain('declare side: { value: Side; read(): Side; touch?(): void };');
    expect(code).toContain('declare __offers: { depth: { value: number; read(): number; touch(): void }; side: { value: Side; read(): Side; touch?(): void } };');
    expect(code).toContain("declare side: NonNullable<InstanceType<typeof Root>['__offers']>['side'];");
    // A component that offers nothing still declares the record, empty.
    expect(code).toContain('declare __offers: {};');
  });

  test("a generic provider's record carries its parameter, and an accept from it reads at the constraint", () => {
    const code = ts([
      'Select<T extends { id: number }> = component',
      '  offer @options: T[] := []',
      'Row = component',
      '  accept options from Select',
      '',
    ].join('\n')).code;
    expect(code).toContain('declare __offers: { options: { value: T[]; read(): T[]; touch?(): void } };');
    expect(code).toContain("declare options: NonNullable<InstanceType<typeof Select>['__offers']>['options'];");
  });

  test('methods and hooks are REAL class methods with annotations — never declares', () => {
    const code = ts(FIXTURE).code;
    expect(code).toContain('bump(n: number): number {');
    expect(code).not.toContain('declare bump');
    expect(code).not.toContain('declare mounted');
  });

  test('the props ctor: optional entries with container unions and bind slots; the REQUIRED prop is an arm', () => {
    const code = ts(FIXTURE).code;
    // The void slot: an optional no-default prop widens, and its bind
    // slot carries the same width.
    expect(code).toContain('max?: number | { value: number | undefined; read(): number | undefined; touch?(): void }');
    expect(code).toContain('__bind_max__?: { value: number | undefined; read(): number | undefined; touch?(): void }');
    expect(code).toContain('label?: any');
    expect(code).toContain('children?: __RipChildren');
    // @title: string (annotated, no marker, no default) is REQUIRED —
    // passable as the plain slot or the `<=>` container slot.
    expect(code).toContain('& ({ title: string | { value: string; read(): string; touch?(): void } } | { __bind_title__: { value: string; read(): string; touch?(): void } })');
    // A required prop makes the ctor's props param required.
    expect(code).toContain('constructor(props: {');
    expect(code).toContain(') { super(props); }');
  });

  test('_init carries the same props annotation (TS-only)', () => {
    const code = ts(FIXTURE).code;
    const init = code.slice(code.indexOf('_init(__given'));
    expect(init.slice(0, 200)).toContain('_init(__given: {');
  });

  test('an all-optional props surface takes `props?:`', () => {
    const code = ts('Chip = component\n  @label := "c"\n').code;
    expect(code).toContain('constructor(props?: {');
    // Optional props keep the static mount mirror CALLABLE. The class
    // declares it because the inlined base types as `any` and carries no
    // statics — without the declare, a hoisted binding's class
    // expression is not assignable to its own published type. The
    // precise return reaches use sites through that published type.
    expect(code).toContain('declare static mount: (target?: globalThis.Node | string) => InstanceType<typeof this>;');
    expect(code).not.toContain('declare static mount: never');
  });

  test('a forward-referenced component declares its published constructor type on the hoist line', () => {
    // Split from its class expression by a use above it, the declaration
    // has no initializer left to infer from — the evolving `let` serves
    // only same-function reads. The component's own published surface
    // answers instead: the SAME members the shipped `.d.ts` declares, so
    // a consumer and the declaring module cannot read one differently.
    const src = 'mk = -> Chip.new()\nChip = component\n  @label := "c"\n';
    const faced = ts(src);
    expect(faced.code).toContain(
      'let Chip!: { new (props?: { label?: string | { value: string; read(): string; touch?(): void }; __bind_label__?: { value: string; read(): string; touch?(): void }; children?: __RipChildren }): Chip; mount(target?: globalThis.Node | string): Chip; };',
    );
    // Whole-line TS syntax: stripping restores the bare hoist.
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    expect(js(src).code).toContain('let Chip;');
  });

  test('a REQUIRED prop narrows the inherited static mount to never (F2)', () => {
    // Static mount constructs with NO props — offering it under a
    // required prop would be tsc-clean while the runtime yields a
    // required container holding undefined. Requiredness is a
    // type-story fact (annotations erase, ), so the gate is a
    // face/dts fact, never a runtime throw. `never` (not a
    // self-explaining literal type) because the override must stay
    // assignable to the REAL base's static side in the editor —
    // only bottom is both assignable and uncallable.
    const code = ts(FIXTURE).code;
    expect(code).toContain('declare static mount: never;');
  });

  test('the companion interface: the instance surface under the binding name (value/type pairing)', () => {
    const code = ts(FIXTURE).code;
    expect(code).toContain('interface Counter {');
    expect(code).toContain('  mount(target?: globalThis.Node | string): Counter;');
    expect(code).toContain('  unmount(options?: { removeDOM?: boolean }): void;');
    expect(code).toContain('  unmount(options?: { removeDOM?: boolean }): void;');
    expect(code).not.toContain('emit(');
    expect(code).toContain('  __host?: {};');
    expect(code).toContain('  bump(n: number): number;');
    // An exported component exports its companion.
    expect(ts('export Chip = component\n  @label: string\n').code).toContain('export interface Chip {');
  });

  test('extends: the tag attribute surface + string index in the props type, the rest declare', () => {
    const code = ts('Deck = component extends section\n  name := "n"\n  render\n    section.deck\n      = name\n').code;
    // The rest view names the per-tag passthrough alias the module declares once.
    expect(code).toContain('declare rest: { readonly value: __RipRest_section; read(): __RipRest_section; touch(): void };');
    expect(code).toContain('type __RipRest_section = { ');
    // Intrinsic attrs type through the tag's DOM interface with an
    // extends-Record guard. Each answers to ONE spelling — its own —
    // and the camelCased DOM property is where its type is read from,
    // never a second key.
    expect(code).toContain(`id?: HTMLElementTagNameMap["section"] extends Record<'id', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string`);
    expect(code).toContain(`tabindex?: HTMLElementTagNameMap["section"] extends Record<'tabIndex', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string`);
    expect(code).not.toContain('tabIndex?:');
    // `class` takes the element road's own admission, both spellings — no DOM
    // property is named `class`, and the runtime applies it through __clsx.
    expect(code).toContain('class?: __RipClassValue | __RipClassValue[]');
    expect(code).toContain('className?: __RipClassValue | __RipClassValue[]');
    // Undeclared rest props ride the data-/aria- templates — no string
    // catch-all, so a misspelled declared prop draws the
    // excess-property did-you-mean instead of falling through.
    expect(code).toContain('[key: `data-${string}`]: any; [key: `aria-${string}`]: any');
    expect(code).not.toContain('[key: string]: any');
  });

  test('render scaffold quiets TS-only: swap/reconcile state types any, handler calls cast', () => {
    const src = [
 'Roster = component',
 '  items := [1]',
 '  vis := true',
 '  onClick = -> vis = !vis',
 '  render',
 '    div',
 '      button @click: onClick',
 '      if vis',
 '        p "on"',
 '      ul',
 '        for item in items',
 '          li key: item',
 '            = item',
 '',
    ].join('\n');
    const faced = ts(src);
    expect(faced.code).toContain('let currentBlock: any = null;');
    expect(faced.code).toContain('let showing: any = null;');
    expect(faced.code).toContain('const __s: any = { blocks: [], keys: [] };');
    // A bare member-name handler on a KNOWN event checks against the
    // event's real function type, host element included — no longer a
    // quieting `as any` (custom events keep that: no claim to check).
    expect(faced.code).toContain(`(this.onClick as (e: HTMLElementEventMap['click'] & { target: HTMLElementTagNameMap['button']; currentTarget: HTMLElementTagNameMap['button'] }) => unknown)(e)`);
    expect(faced.code).toContain('(this as any)._first = ');
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('every render loop types its item through its iterable thunk, a name iterable like a call', () => {
    // One road: the thunk is a face-only method whose return type is the
    // iterable's, and `typeof ctx.<thunk>` is an entity name the header
    // and the keyFn can both spell, each through its own name for the
    // instance. The thunk, both annotations, and the outer-argument
    // threading are echoes, and the whole spelling strips.
    const src = [
      'Roster = component',
      '  items := [1]',
      '  render',
      '    ul',
      '      for item in items',
      '        li key: item',
      '          = item',
      '      for other in items.map((x) -> x * 2)',
      '        li other',
      '',
    ].join('\n');
    const faced = ts(src);
    const itemType = (self, thunk) => `NonNullable<ReturnType<typeof ${self}.${thunk}>> extends readonly (infer __E)[] ? __E : any`;
    expect(faced.code).toContain('  create_block_0_iter(ctx: this) { return ctx.items.value; }\n');
    expect(faced.code).toContain(`create_block_0(ctx: this, item: ${itemType('ctx', 'create_block_0_iter')}, i: number) {`);
    expect(faced.code).toContain(`(item: ${itemType('this', 'create_block_0_iter')}, i: number) => `);
    expect(faced.code).toContain('  create_block_1_iter(ctx: this) { return ctx.items.value.map(x => (x * 2)); }\n');
    expect(faced.code).toContain(`create_block_1(ctx: this, other: ${itemType('ctx', 'create_block_1_iter')}, i: number) {`);
    const echoes = faced.echoSpans.map(([a, b]) => faced.code.slice(a, b).trim());
    expect(echoes.filter((s) => s.startsWith('create_block_') && s.includes('_iter('))).toHaveLength(2);
    expect(echoes.filter((s) => s.startsWith(': NonNullable<ReturnType<'))).toHaveLength(3);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('a shorthand handler pair types its method against the element host', () => {
    // `{@click}` is `@click: @click`: it registers the `click` method as
    // the handler, and an object holding only shorthand pairs is the
    // literal, never an `<object>` element that would clear the host.
    const src = [
      'C = component',
      '  click: (e) -> e',
      '  render',
      '    button {@click}',
      '',
    ].join('\n');
    const faced = ts(src);
    expect(faced.code).toContain(`click(e: HTMLElementEventMap['click'] & { target: HTMLElementTagNameMap['button']; currentTarget: HTMLElementTagNameMap['button'] })`);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('a named handler under a render `switch` keeps the enclosing HTML host', () => {
    // The statement node shares its head word with the SVG `switch` tag;
    // the scan tells the shapes apart, so the arm's element types against
    // the HTML map — the map the element is created from. The tag spelling
    // itself never reaches the scan: inside render the parser reads the
    // word as the statement.
    const src = [
      'C = component',
      "  status := 'open'",
      '  hit = (e) -> 1',
      '  render',
      '    div',
      '      switch status',
      "        when 'open'",
      "          a href: '/x', @click: @hit",
      '',
    ].join('\n');
    const faced = ts(src);
    expect(faced.code).toContain(`hit(e: HTMLElementEventMap['click'] & { target: HTMLElementTagNameMap['a']; currentTarget: HTMLElementTagNameMap['a'] })`);
    expect(faced.code).not.toContain('SVGElementTagNameMap');
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test("a named handler's host resolves through every element-head spelling", () => {
    // The scan reads the head the way the render walk does: a bare
    // string (`input#one`), a dot chain (`input.field`, `.cls`), a call
    // whose head is a chain, and the dynamic-class call — so the method's
    // param claims the element the handler is on, never the enclosing one.
    const cases = [
      ['input.field @input: @handle', 'input'],
      ['input.field', 'input', '  @input: @handle'],
      ["input.field 'txt', @input: @handle", 'input'],
      ['input#one @input: @handle', 'input'],
      ["input.('x') @input: @handle", 'input'],
      ["input.field.(active and 'x') @input: @handle", 'input'],
      ['.cls @click: @handle', 'div'],
      [".(active and 'x') @click: @handle", 'div'],
      ['div.a#x.b @click: @handle', 'div'],
    ];
    for (const [line, tag, ...rest] of cases) {
      const src = [
        'C = component',
        '  active := true',
        '  handle = (e) -> 1',
        '  render',
        '    form',
        `      ${line}`,
        ...rest.map((l) => `      ${l}`),
        '',
      ].join('\n');
      const faced = ts(src);
      const host = `HTMLElementTagNameMap['${tag}']`;
      const event = src.includes('@input') ? 'input' : 'click';
      expect(faced.code, line).toContain(`handle(e: HTMLElementEventMap['${event}'] & { target: ${host}; currentTarget: ${host} })`);
      expect(faced.code, line).not.toContain("HTMLElementTagNameMap['form']; currentTarget");
      expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    }
  });

  test('kinds inside a component resolve by scope: locals and params shadow members, module cells keep their kind', () => {
    // One binding answers one way (RULINGS.md): a `for` variable or a
    // parameter that spells a member's name is a local, so it carries no
    // member kind; a module-scope cell read from inside a component is
    // still that cell, so it carries the module's kind.
    const rows = (src) => ts(src).kinds.map((k) => `${k.start}:${src.slice(k.start, k.end)}:${k.label}`);
    const loop = 'C = component\n  count := 0\n  xs := [1]\n  bump = ->\n    for count in xs\n      count + 1\n';
    expect(rows(loop)).toEqual(['16:count:state', '29:xs:state', '68:xs:state']);
    const param = 'C = component\n  count := 0\n  bump = (count) -> count + 1\n';
    expect(rows(param)).toEqual(['16:count:state', '37:count:state']);
    const moduleCell = 'count := 0\nC = component\n  bump = -> count + 1\n';
    expect(rows(moduleCell)).toEqual(['0:count:state', '37:count:state']);
    // A member read keeps its member kind; a member's name shadows a
    // module binding of the same spelling.
    const member = 'count := 0\nC = component\n  count = 1\n  bump = -> count + 1\n';
    expect(rows(member)).toEqual(['0:count:state']);
  });

  test('a provided name notes its kind at the chain root from every body position, a call\'s callee included', () => {
    // `@stash` / `@router` are read like members but declared by the runtime
    // (RULINGS.md, Components): the read's own bytes carry the provision's
    // label wherever the chain sits — a computed, a method body, and the
    // callee of a call, which the chain driver enters as a call node.
    // Source order: the emitter notes a method body's read after the members'.
    const rows = (src) => ts(src).kinds.filter((k) => k.label === 'stash' || k.label === 'router').sort((a, b) => a.start - b.start).map((k) => `${k.start}:${src.slice(k.start, k.end)}:${k.label}`);
    const src = 'C = component\n  a ~= @router.query.q\n  mounted: -> @router.onNavigate(-> 1)\n  b: -> @stash.x?.y()\n';
    expect(rows(src)).toEqual(['22:router:router', '52:router:router', '85:stash:stash']);
  });

  test('a served `key:` / `<=>` record points at a wrap member typed as the whole expression', () => {
    // A call- or index-ended expression ends on `)`/`]`, and the name
    // before it types a part; the record points at the TS-only wrap's
    // member, whose type is the expression's. JS bytes unchanged.
    const src = [
      'C = component',
      "  items: { id: number, ids: string[] }[] := [{ id: 1, ids: ['a'] }]",
      "  nums: string[] := ['1']",
      '  render',
      '    ul',
      '      for item in items',
      '        li key: String(item.id)',
      '          = item.id',
      '      for it in items',
      '        li key: it.ids[0]',
      '          = it.id',
      '    input',
      '      value <=> nums[0]',
      '',
    ].join('\n');
    const faced = ts(src);
    const served = faced.intrinsics.filter((r) => r.kind === 'key' || r.kind === 'bind');
    expect(served.map((r) => `${r.kind}:${src.slice(r.start, r.end)}`)).toEqual(['key:key', 'key:key', 'bind:value']);
    for (const r of served) {
      const name = r.kind === 'key' ? '__key' : '__bind';
      expect(faced.code.slice(r.gen, r.gen + name.length)).toBe(name);
      expect(faced.code[r.gen - 1]).toBe(' ');
    }
    expect(faced.code).toContain('({ __key: String(item.id) }).__key');
    expect(faced.code).toContain('({ __key: it.ids[0] }).__key');
    expect(faced.code).toContain("({ __bind: this.nums.value[0] }).__bind ?? '';");
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('nested class merges: each classkey row lands on its own element\'s className write', () => {
    const src = [
      'C = component',
      '  lit := true',
      '  render',
      "    div.a class: {x: lit}",
      "      span.b class: {y: lit}",
      '',
    ].join('\n');
    const faced = ts(src);
    const keys = faced.intrinsics.filter((r) => r.kind === 'classkey');
    // One row per merging pair — a flat slot attributed the inner
    // pair's span to the outer write and recorded nothing for the
    // outer's own pair.
    expect(keys.map((r) => src.slice(r.start, r.end))).toEqual(['class', 'class']);
    const gens = keys.map((r) => r.gen);
    expect(new Set(gens).size).toBe(2);
    for (const r of keys) {
      expect(faced.code.slice(r.gen, r.gen + 'className'.length)).toBe('className');
    }
    // The inner element's effect emits during the outer's children
    // walk, so its write comes first; the outer pair's key must point
    // at the LATER write, its own.
    const [outerKey, innerKey] = keys[0].start < keys[1].start ? [keys[0], keys[1]] : [keys[1], keys[0]];
    expect(outerKey.gen).toBeGreaterThan(innerKey.gen);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('a dynamic-class element writes className through the tag\'s typed receiver, as a selector element does', () => {
    const src = [
      'C = component',
      '  lit := true',
      '  render',
      "    div.a class: {x: lit}",
      "    div.('a', lit && 'b') class: {y: lit}",
      '',
    ].join('\n');
    const faced = ts(src);
    expect(faced.code).toContain("(this._el1 as __RipEl_div).className = __clsx('a', ");
    expect(faced.code).toContain("(this._el2 as __RipEl_div).className = __clsx(\"a\", ");
    expect(faced.code).toContain('interface __RipEl_div {');
    // Each merged pair's classkey record names the key as written and
    // lands on its own element's typed write.
    const keys = faced.intrinsics.filter((r) => r.kind === 'classkey');
    expect(keys.map((r) => r.name)).toEqual(['class', 'class']);
    for (const r of keys) {
      expect(faced.code.slice(r.gen, r.gen + 'className'.length)).toBe('className');
      expect(faced.code.slice(r.gen - ' as __RipEl_div).'.length, r.gen)).toBe(' as __RipEl_div).');
    }
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('strip identity holds for the component fixture under both runtime deliveries', () => {
    for (const runtimeDelivery of ['none', 'inline']) {
      const faced = compile(FIXTURE, { runtimeDelivery, face: 'ts' });
      const plain = compile(FIXTURE, { runtimeDelivery });
      expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
      expect(plain.tsRegions).toEqual([]);
      // JS mode carries none of the face bytes (the inline runtime
      // body has its own `constructor(`/prose — the pins stay
      // face-shaped).
      expect(plain.code).not.toContain('declare count');
      expect(plain.code).not.toContain('constructor(props?:');
      expect(plain.code).not.toContain('interface Counter');
    }
  });

  test('mapping: a member annotation re-marks EXACT on the declare line; the marker manifests in the props type', () => {
    const r = ts('Chip = component\n  @max?: number\n');
    const annRows = r.mappings.rows.filter((m) => m.role === 'annotation' && m.mappingKind === 'exact');
    expect(annRows.length).toBeGreaterThanOrEqual(1);
    for (const m of annRows) {
      expect(r.code.slice(m.generatedStart, m.generatedEnd)).toBe(': number');
      expect('Chip = component\n  @max?: number\n'.slice(m.sourceStart, m.sourceEnd)).toBe(': number');
    }
    // The optionalMarker role (the side-band `?` span) manifests
    // as the props-surface `?`.
    const opt = r.mappings.rows.filter((m) => m.role === 'optionalMarker' && m.generatedEnd > m.generatedStart);
    expect(opt.length).toBeGreaterThanOrEqual(1);
    for (const m of opt) {
      expect(r.code.slice(m.generatedStart, m.generatedEnd)).toBe('?');
    }
  });

  test('a declared @children prop owns the key — no duplicate `children?:` entry in any artifact (the GPT addendum, F1)', () => {
    const src = 'Child = component\n  @children: string\n  render\n    div "x"\nconsole.log Child\n';
    const faced = ts(src);
    const ctorLine = faced.code.split('\n').find((l) => l.includes('constructor('));
    // The declared prop's entry (+ its bind slot and required arm)
    // carries the name; the projection-channel fallback suppresses —
    // a duplicate key is TS2300 on every artifact.
    expect(ctorLine).toContain('children?: string | { value: string; read(): string; touch?(): void }');
    expect(ctorLine).not.toContain('children?: __RipChildren');
    expect(faced.code.split('\n').filter((l) => l.includes('declare children')).length).toBe(1);
    expect(faced.code).toContain('declare children: { value: string; read(): string; touch?(): void };');
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
  });

  test('extends an SVG tag: the props surface carries the SVG attribute set (the GPT addendum, F3)', () => {
    const code = ts('Chart = component extends svg\n  n := 1\n  render\n    svg viewBox: "0 0 10 10"\n      = n\n').code;
    expect(code).toContain('viewBox?: any');
    expect(code).toContain("'fill-opacity'?: any"); // hyphenated SVG names quote
    expect(code).toContain('stroke?: any');
    // HTML tags stay HTML-only.
    expect(ts('Btn = component extends button\n  render\n    button "x"\n').code).not.toContain('viewBox');
  });

  test('a boolean-shorthand prop key records an EXACT face row from its derived span (the GPT addendum, F4)', () => {
    const src = 'Chip = component\n  @label := "c"\n  @width := 1\n  render\n    span "s"\nApp = component\n  render\n    div\n      Chip label: "x", w\nconsole.log App\n';
    const r = ts(src);
    const at = src.indexOf(', w') + 2;
    const row = r.mappings.directAtSource(at);
    expect(row).not.toBeNull();
    expect(row.role).toBe('shorthandProp');
    expect(row.mappingKind).toBe('exact');
    expect(r.code.slice(row.generatedStart, row.generatedEnd)).toBe('w');
    // JS mode records no shorthand rows (face-only — the corpus map
    // artifacts stay untouched); bytes are identical either way.
    expect(js(src).mappings.rows.filter((m) => m.role === 'shorthandProp')).toEqual([]);
    expect(stripFace(r.code, r.tsRegions)).toBe(js(src).code);
  });

  test('member-held nested components carry their own declares; no companion (no module binding)', () => {
    const src = 'Outer = component\n  inner = component\n    n := 1\n  render\n    div "x"\n';
    const code = ts(src).code;
    expect(code).toContain('declare inner: any;');
    expect(code).toContain('declare n: { value: number; read(): number; touch(): void };');
    expect(code).not.toContain('interface inner');
  });
});

// ── 5. negative — loud, positioned rejections ────────────────────────

describe('TS-face negatives', () => {
  test('an unknown face rejects at the API boundary', () => {
    expect(() => compile('x = 1', { face: 'wat' })).toThrow(/unknown face 'wat'/);
  });

  test('a malformed block-alias body rejects POSITIONED on every face (the types entry, rule 1)', () => {
    const src = 'z = 1\ntype B =\n  | Ok\n  x: number\nw = 2\n';
    for (const face of [js, ts]) {
      let err = null;
      try {
        face(src);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CompileError);
      // At the member line mixed into the union's `|` lines.
      expect(err.message).toMatch(/4:3: Unexpected 'x' — expected \|/);
    }
  });

  test('an empty member annotation rejects loudly, and `: type` is not the block opener', () => {
    const rejects = (src, re) => {
      let err = null;
      try { ts(src); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CompileError);
      expect(err.message).toMatch(re);
    };
    // A bare ':' with nothing beneath it has no type at all.
    rejects('type T =\n  inner?:\nz = 1\n', /2:10: Unexpected 'dedent'/);
    rejects('type T =\n  a: number\n  inner?:\nz = 1\n', /3:10: Unexpected 'dedent'/);
    rejects('interface P\n  inner?:\nz = 1\n', /2:10: Unexpected 'dedent'/);
    // The block opener is the bare ':' — an annotation spelled `type` is not a keyword.
    rejects('type T =\n  inner?: type\n    x: number\nz = 1\n', /2:11: a member's block opens from its bare ':' — drop the 'type' keyword/);
    // A sub-block reads like a block body: mixed shapes reject.
    rejects('type T =\n  inner?:\n    x: number\n    | Err\nz = 1\n', /4:5: Unexpected '\|'/);
    // A line that already carries a type takes no block: the members would
    // flatten into the parent and the line would emit a dangling operator.
    rejects('type T =\n  inner?: number | false |\n    limit?: number\nz = 1\n', /3:10: Unexpected '\?:'/);
    rejects('type T =\n  inner?: Fetcher &\n    limit?: number\nz = 1\n', /3:10: Unexpected '\?:'/);
    // The SAME judgment at the top level: an alias head that already
    // carries a type takes no block either; the wrapped line's member
    // colon is where no type expression puts one.
    rejects('type T = Fetcher &\n  limit?: number\nz = 1\n', /2:8: Unexpected '\?:'/);
    rejects('type T = number | false |\n  limit?: number\nz = 1\n', /2:8: Unexpected '\?:'/);
    // On one line the stray member colon rejects at itself.
    rejects('type T = a: number\nz = 1\n', /1:11: 'a: number' is a member, and an alias takes a type — brace it as '\{ a: number \}'/);
    // Inside BRACES the indentation is layout: a bare colon there
    // carries no type, and the member below it is no type either.
    rejects('type T = A & {\n  inner:\n    a: number\n}\nz = 1\n', /3:6: Unexpected ':'/);
    rejects('type T = A & {\n  inner?:\n}\nz = 1\n', /3:1: Unexpected '}'/);
  });

  test('the wrapped alias reads every member shape — the untyped-colon guard has no false positives', () => {
    // Index and call signatures, method shorthand, quoted keys, nested
    // function types, a conditional's else, an empty object, generic
    // arguments, a string literal CONTAINING a colon, and a labeled
    // tuple all carry types and pass.
    const src = 'type X = A & {\n  [k: string]: number\n  (): void\n  m(v: number): void\n' +
                '  "a-b": string\n  fn: (a: { b: number }) => { c: string }\n' +
                '  cond: T extends U ? A : B\n  empty: {}\n  arr: Array<{ x: number }>\n' +
                '  lit: "a: b"\n  tup: [x: string, y: number]\n}\nz = 1\n';
    expect(ts(src).code).toBe(
      'type X = A & { [k: string]: number; (): void; m(v: number): void; "a-b": string; ' +
      'fn: (a: { b: number }) => { c: string }; cond: T extends U ? A : B; empty: {}; ' +
      'arr: Array<{ x: number }>; lit: "a: b"; tup: [x: string, y: number] };\nlet z = 1;' + MARKER);
  });

  test("every `: type` block spelling rejects at its block — none flattens silently", () => {
    const rejects = (src, re) => {
      let err = null;
      try { ts(src); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CompileError);
      expect(err.message).toMatch(re);
    };
    rejects('interface P\n  m(x: number): type\n    label: string\nz = 1\n', /2:17: a member's block opens from its bare ':' — drop the 'type' keyword/);
    rejects('type T =\n  inner: type # note\n    x: number\nz = 1\n', /2:10: a member's block opens from its bare ':' — drop the 'type' keyword/);
    rejects('type M =\n  [k: A[B]]: type\n    x: number\nz = 1\n', /2:14: a member's block opens from its bare ':' — drop the 'type' keyword/);
  });

  test('a non-array rest annotation passes through the face — the checker flags it ON SOURCE (TS2370), unlike the shipped dts which rejects', () => {
    const r = ts('f = (...xs: number) -> xs\n');
    expect(r.code).toContain('...xs: number');
    expect(() => js('f = (...xs: number) -> xs\n').declarations).toThrow(/rest parameter's annotation/);
  });

  test('boolean word aliases render as TypeScript literal types', () => {
    expect(ts('f = (x: yes, y: no) -> x\ntype Flags = yes | no\n').code)
      .toContain('function(x: true, y: false)');
    expect(ts('type Flags = yes | no\n').code).toContain('type Flags = true | false;');
    expect(js('f = (x: yes) -> x\n').declarations).toContain('declare function f(x: true)');
  });

  // The minted behavior VALUE names (`__X__behavior`, `__X__computed`)
  // are face-only but not invisible: a user module binding of the same
  // spelling would redeclare the const in the TS face while the JS runs
  // fine. The emitter rejects the collision loudly and positioned, the
  // same rule buildSchemaTypeStory applies to minted type names.
  test('a user binding of a minted behavior-const name rejects loudly in the TS face', () => {
    const schemaSrc = '__Event__behavior = 5\nEvent = schema :model\n  name! string\n  shout: -> @name\n';
    const compSrc = '__Badge__computed = 7\nBadge = component\n  x := 1\n  sum ~= @x + 1\n  render\n    div "#{@sum}"\n';
    expect(() => ts(schemaSrc)).toThrow(/module binds '__Event__behavior'.*rename the binding/);
    expect(() => ts(compSrc)).toThrow(/module binds '__Badge__computed'.*rename the binding/);
    expect(() => ts('def __Event__behavior()\n  1\n' + schemaSrc.slice(schemaSrc.indexOf('Event ='))))
      .toThrow(/module binds '__Event__behavior'.*rename the binding/);
    expect(() => ts('class __Badge__computed\n' + compSrc.slice(compSrc.indexOf('Badge ='))))
      .toThrow(/module binds '__Badge__computed'.*rename the binding/);
    // JS mode emits no behavior const — no collision exists, both run.
    expect(js(schemaSrc).code).toContain('__Event__behavior = 5');
    expect(js(compSrc).code).toContain('__Badge__computed = 7');
    // The spelling is reserved only where a behavior const actually
    // prints: beside a schema with no callables it is an ordinary name.
    expect(ts('__Plain__behavior = 5\nPlain = schema\n  name! string\n').code)
      .toContain('__Plain__behavior = 5');
  });
});

// ── Types-gaps wave: type declarations in LOWERED value bodies ──────
//
// The / remainder recorded expression-lowered type
// declarations as pure erasure. This wave closes the reachable
// surface: lowered bodies WITH statement slots (try/switch/if IIFEs,
// accumulator loop bodies, catch-pattern handlers) render their
// type/interface declarations as TS-only cluster lines inside the
// lowering; the one genuinely SLOTLESS position — a ternary-lowered
// value-if branch — flushes its declarations to the enclosing
// statement list (pendingTypeDecls; TS hoists type declarations, so
// the displaced line still governs the arm's uses).
describe('types-gaps wave: type declarations in lowered value bodies reach the face', () => {
  const stripIsTwin = (src) => {
    const faced = ts(src);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
    return faced;
  };

  test('try-IIFE body: the alias renders inside the IIFE; strip is the twin', () => {
    const faced = stripIsTwin('x = try\n  type T = number\n  v = 1 as T\n  v\ncatch e\n  0\n');
    expect(faced.code).toContain('type T = number;\n  v = (1 as T);');
  });

  test('switch-IIFE case body clusters the alias under its case line', () => {
    const faced = stripIsTwin('q = 1\nx = switch q\n  when 1\n    type T = number\n    5\n  else 0\n');
    expect(faced.code).toContain('case 1:\n    type T = number;');
  });

  test('value-if IIFE branch (non-simple) renders the alias in its branch', () => {
    const faced = stripIsTwin('c = true\nx = if c\n  type T = number\n  String(1)\n  1\nelse\n  0\n');
    expect(faced.code).toContain('if (c) {\n  type T = number;');
  });

  test('comprehension/accumulator loop body renders the alias inside the loop', () => {
    const faced = stripIsTwin('r = for i in [1, 2]\n  type T = number\n  i as T\n');
    expect(faced.code).toContain('for (let i of [1, 2]) {\n  type T = number;');
  });

  test('catch-pattern handler renders the alias after the destructure line', () => {
    const faced = stripIsTwin('x = try\n  1\ncatch {message}\n  type E = string\n  message as E\n');
    expect(faced.code).toContain('({message} = _err);\n  type E = string;');
  });

  test('SLOTLESS: a ternary-lowered branch flushes its alias to the enclosing list (hoisted, TS-legal)', () => {
    const src = 'c = true\nx = if c\n  type T = number\n  1\nelse\n  0\n';
    const faced = stripIsTwin(src);
    // The ternary shape is untouched (byte parity with the stripped
    // twin demands it); the alias lands after the statement.
    expect(faced.code).toContain('x = c ? 1 : 0;\ntype T = number;');
    // JS mode never sees the declaration.
    expect(js(src).code).not.toContain('type T');
  });

  test('SLOTLESS at program end: the flush supplies its own newline, TS-only', () => {
    const src = 'c = true\nx = if c\n  type T = number\n  1\nelse\n  0';
    const faced = stripIsTwin(src);
    expect(faced.code).toContain('x = c ? 1 : 0;\ntype T = number;');
  });

  test('a lowered-body declaration owns real-width rows in the face, zero-width in JS mode', () => {
    const src = 'x = try\n  type T = number\n  1\ncatch e\n  0\n';
    const faced = ts(src);
    const rendered = faced.mappings.rows.filter((m) => m.role === 'declaration' && m.generatedEnd > m.generatedStart);
    expect(rendered).toHaveLength(1);
    expect(faced.code.slice(rendered[0].generatedStart, rendered[0].generatedEnd)).toBe('type T = number;');
    for (const m of js(src).mappings.rows.filter((r2) => r2.role === 'declaration')) {
      expect(m.generatedStart).toBe(m.generatedEnd);
    }
  });

  test('deliberate erasures stand: module-level @x: T = v keeps pure erasure in both faces', () => {
    const src = '@x: number = 5\n';
    const faced = stripIsTwin(src);
    expect(faced.code).toBe('this.x = 5;' + MARKER);
  });
});

// ── typed prototype members (`X::m: T = v`) ─────────────────────────

describe('typed prototype members', () => {
  // The typed write and its untyped twin ship the same JS: stripping
  // the face restores the twin's bytes exactly.
  const stripEqualsUntyped = (typed, untyped) => {
    const faced = ts(typed);
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js(untyped).code);
    return faced;
  };

  test('outside head: the annotation manifests as a `declare global` augmentation line', () => {
    const faced = stripEqualsUntyped('String::cap: () => string = -> "x"\n', 'String::cap = -> "x"\n');
    expect(faced.code).toBe(
      'declare global { interface String { cap: () => string } }\n' +
      'String.prototype.cap = function() {\n  return "x";\n};' + MARKER);
  });

  test('module class-declaration head: a same-module interface merges with the class', () => {
    const faced = stripEqualsUntyped('class Box\nBox::m: () => number = -> 1\n', 'class Box\nBox::m = -> 1\n');
    expect(faced.code).toContain('interface Box { m: () => number }\n');
    expect(faced.code).not.toContain('declare global');
  });

  test('expression-form class head: the annotation rejects — nothing merges with a let binding', () => {
    expect(() => ts('A = class\nA::m: () => number = -> 1\n'))
      .toThrow(/not a class declaration/);
    // The UNANNOTATED write stays legal anywhere.
    stripEqualsUntyped('A = class\nA::m = -> 1\n', 'A = class\nA::m = -> 1\n');
  });

  test('a nested annotated write rejects — augmentations are module-top-level TS', () => {
    for (const src of [
      'setup = ->\n  String::deep: () => string = -> "d"\n',
      'if c\n  String::deep: () => string = -> "d"\n',
    ]) {
      expect(() => ts(src)).toThrow(/module top-level statement/);
    }
    // The UNANNOTATED nested write stays legal.
    stripEqualsUntyped('if c\n  String::deep = -> "d"\n', 'if c\n  String::deep = -> "d"\n');
  });
});

// The generic globals repeat their parameter list in the
// augmentation — and the member's annotation may NAME the parameter.
describe('typed prototype members on generic globals', () => {
  test('Array repeats <T>, and the annotation can reference it', () => {
    const faced = ts('Array::second: () => T = -> @[1]\n');
    expect(faced.code).toContain('declare global { interface Array<T> { second: () => T } }\n');
    expect(stripFace(faced.code, faced.tsRegions)).toBe(js('Array::second = -> @[1]\n').code);
  });

  test('Map repeats <K, V>', () => {
    const faced = ts('Map::firstKey: () => K = -> @keys().next().value\n');
    expect(faced.code).toContain('declare global { interface Map<K, V> { firstKey: () => K } }\n');
  });
});

// The soak form: `a?::b` reads `a?.prototype.b`. No augmentation ever
// emits for it (an augmentation declares the member EXISTS — a
// conditional write cannot carry that), and the annotated spelling
// rejects shaped.
describe('soak prototype access', () => {
  test('reads and writes strip to their untyped twins; no augmentation anywhere', () => {
    for (const src of ['x = A?::m\n', 'A?::m = 9\n']) {
      const faced = ts(src);
      expect(stripFace(faced.code, faced.tsRegions)).toBe(js(src).code);
      expect(faced.code).not.toContain('interface');
    }
  });

  test('the annotated soak write rejects with the fix named', () => {
    expect(() => ts('String?::cap: () => string = -> "x"\n'))
      .toThrow(/soak form cannot carry the annotation/);
  });
});

// A top-level `globalThis.NAME ??= expr` DECLARES the global (the
// spelling says "install unless someone already did" — DSL vocabulary,
// stamp's sh/ok/run). The type rides a module-level alias because inside
// `declare global` the bare name resolves to the global being declared
// (TS2502, driven against real tsc). Plain `=` and non-top-level `??=`
// deliberately declare nothing: overwrites (fetch mocks) and lifecycle
// installs (an app's guarded __ripStash, deleted on destroy) are not
// vocabulary.
// `augments`: whether a face declares into a scope its whole program
// shares, which every file sees without importing it — the pin pass
// probes such a face alone (probeBatches).
describe('augments', () => {
  test('a global install, a global prototype member and a validator registration augment', () => {
    for (const src of [
      'sh = (cmd: string): string -> cmd\nglobalThis.sh ??= sh\n',
      'String::cap: () => string = -> "x"\n',
      "import { registerValidator } from 'rip/validate'\nemail = (v: string): string -> v\nregisterValidator 'email', email\n",
    ]) expect(ts(src).augments).toBe(true);
  });

  test('a module-local interface merge and a plain module do not', () => {
    for (const src of ['class Box\nBox::m: () => number = -> 1\n', 'export x = 1\n']) expect(ts(src).augments).toBe(false);
  });
});

describe('globalThis ??= declares the global', () => {
  test('top-level ??= emits the declare-global block, typed through the alias', () => {
    const src = 'sh = (cmd: string): string -> cmd\nglobalThis.sh ??= sh\nexport ping = 1\n';
    const r = ts(src);
    expect(r.code).toContain('type __ripGlobal_sh = typeof sh;');
    expect(r.code).toContain('declare global {\n  var sh: __ripGlobal_sh;\n}');
    expect(r.globalDecls).toEqual(['sh']);
    expect(stripFace(r.code, r.tsRegions)).toBe(js(src).code);
  });

  test('non-identifier initializers declare `any`; `=` and nested `??=` declare nothing', () => {
    const src = 'globalThis.seed ??= null\nglobalThis.late = 1\nf = -> globalThis.inner ??= 2\nconsole.log f\n';
    const r = ts(src);
    expect(r.code).toContain('var seed: any;');
    expect(r.code).not.toContain('var late');
    expect(r.code).not.toContain('var inner');
    expect(r.globalDecls).toEqual(['seed']);
    expect(stripFace(r.code, r.tsRegions)).toBe(js(src).code);
  });

  test('a non-ASCII global name declares like any other', () => {
    const r = ts('globalThis.größe ??= 1\n');
    expect(r.code).toContain('var größe: any;');
    expect(r.globalDecls).toEqual(['größe']);
  });
});

describe('branch narrowing: a block\'s effects open with the assertion that narrows the chain its branch tested, on the face only', () => {
  const source = [
    'C = component',
    '  @store: any',
    '  session ~= @stash.session',
    '  render',
    '    if session.user and @store.flag',
    '      span session.user.email',
    '      span @store.flag.x',
    '      span @store.other.y',
    '      button @click: (-> session.user.z), "k"',
    '      if session.user.address',
    '        em session.user.address.city',
    '    else',
    '      span session.user.email',
    '',
  ].join('\n');
  const opts = { path: 'narrow-fixture.rip', appStashSpec: './stash.rip' };

  test('the tested chains and each `and` operand narrow, the else branch asserts the negation; other chains and handler bodies stay bare', () => {
    for (const runtimeDelivery of ['none', 'inline', 'import']) {
      const faced = ts(source, { ...opts, runtimeDelivery });
      const plain = js(source, { ...opts, runtimeDelivery });
      expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
      for (const [start, end] of faced.tsRegions) {
        const text = faced.code.slice(start, end).trim();
        expect(REGION_SHAPES.some((re) => re.test(text)), `unrecognized TS-only region shape: ${JSON.stringify(text)}`).toBe(true);
      }
      const guard = '__ripNarrow(ctx.session.value.user); __ripNarrow(ctx.store.value.flag); ';
      expect(faced.code).toContain(`__effect(() => { ${guard}_t0.data = __ripText(ctx.session.value.user.email); })`);
      expect(faced.code).toContain(`__effect(() => { ${guard}_t1.data = __ripText(ctx.store.value.flag.x); })`);
      expect(faced.code).toContain(`__effect(() => { ${guard}_t2.data = __ripText(ctx.store.value.other.y); })`);
      expect(faced.code).toContain('(() => ctx.session.value.user.z)');
      expect(faced.code).toContain(`${guard.trim()}\n              const show = !!(ctx.session.value.user.address);`);
      expect(faced.code).toContain(`__effect(() => { ${guard}__ripNarrow(ctx.session.value.user.address); _t4.data = __ripText(ctx.session.value.user.address.city); })`);
      expect(faced.code).toContain('__effect(() => { __ripNarrow(!(ctx.session.value.user && ctx.store.value.flag)); _t5.data = __ripText(ctx.session.value.user.email); })');
      expect(faced.code).toContain('declare function __ripNarrow(c: unknown): asserts c;');
      expect(plain.code).not.toContain('__ripNarrow');
    }
  });

  test('a bare member condition, bare or by existence, narrows its reads and wraps the container it passes to a child', () => {
    const src = [
      'C = component',
      '  page: { item: any } := { item: null }',
      '  found ~= page.item',
      '  render',
      '    if found',
      '      span found.html',
      '      Child item: found, other: page',
      '    if @found',
      '      Child item: found',
      '    if found?',
      '      Child item: found',
      '    Child item: found',
      'Child = component',
      '  @item: any',
      '  @other: any',
      '  render',
      '    span item.html',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-bare.rip' });
    const plain = js(src, { path: 'narrow-bare.rip' });
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    expect(faced.code).toContain('__effect(() => { __ripNarrow(ctx.found.value); _t0.data = __ripText(ctx.found.value.html); })');
    // The wrap is the branch's: the same pass outside any branch stays bare.
    expect(faced.code).toContain('new Child({ item: __ripNarrowed(ctx.found), other: ctx.page })');
    expect(faced.code.match(/new Child\(\{ item: __ripNarrowed\(ctx\.found\) \}\)/g)).toHaveLength(2);
    expect(faced.code).toContain('new Child({ item: this.found })');
    expect(faced.code).toContain("declare function __ripNarrowed<T extends { value: unknown }>(c: T): { readonly value: NonNullable<T['value']>; read(): NonNullable<T['value']> };");
    expect(plain.code).not.toContain('__ripNarrow');
    // The narrowed-span record: the read and the pass under the branch,
    // never the condition itself or the unbranched pass.
    const lineOf = (d) => src.slice(0, d.start).split('\n').length;
    const at = new Set(faced.narrowedDecls.map((d) => `${lineOf(d)}:${src.slice(d.start, d.end)}`));
    expect([...at].sort()).toEqual(['11:found', '6:found', '7:found', '9:found']);
    expect(plain.narrowedDecls).toEqual([]);
  });

  test('a call, an index, or a comparison the checker does not narrow on proves nothing', () => {
    const src = [
      'C = component',
      '  @store: any',
      '  rows := []',
      '  render',
      '    if @store.get()',
      '      span @store.get().x',
      '    if @store.items[0]',
      '      span @store.items[0].x',
      '    if @store.n > 3',
      '      span @store.n',
      '    if @store.a == @store.b',
      '      span @store.a',
      '    if this',
      '      span @store.x',
      '    for row in rows',
      "      switch row.kind",
      "        when /^x/ then span row.name",
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-neg.rip' });
    expect(faced.code).not.toContain('__ripNarrow');
  });

  // A loop variable is a factory parameter: a row re-binds through p(),
  // which disposes the row's frame and re-tests every branch before an
  // arm exists again, so a claim about it holds in each arm exactly as a
  // member's does.
  test('a guarded member path on a loop variable narrows the arm: c(), the effects, and the child prop expression', () => {
    const src = [
      'Timer = component',
      '  @duration: number',
      '  render',
      "    div \"#{duration}\"",
      'C = component',
      '  @steps: { name: string, timer?: number }[]',
      '  render',
      '    for step in steps',
      '      if step.timer then Timer duration: step.timer',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-loop-path.rip' });
    const plain = js(src, { path: 'narrow-loop-path.rip' });
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    expect(faced.code).toContain('const show = !!(step.timer);');
    // The construction thunk is a function body of its own, so the face
    // re-asserts there what c() asserts.
    expect(faced.code).toContain("      c() {\n        __ripNarrow(step.timer);\n        [_inst2, _el3] = __mountChild(ctx, 'Timer', () => { __ripNarrow(step.timer); return new Timer({ duration: step.timer }); }, _factoryChildren);");
    expect(faced.code).toContain("__effect(() => { __ripNarrow(step.timer); if (_inst2) _inst2._updateProp('duration', step.timer); });");
    expect(plain.code).not.toContain('__ripNarrow');
  });

  test('a switch on a discriminant asserts each arm\'s test — an `or` of them for a test list — at the top of the arm\'s c() and effects; the default asserts every test\'s negation', () => {
    const src = [
      "type A = { kind: 'a', x: number }",
      "type B = { kind: 'b', y: string }",
      "type D = { kind: 'c' | 'd', z: boolean }",
      'type Item = A | B | D',
      'CardA = component',
      '  @item: A',
      '  render',
      '    div "#{item.x}"',
      'CardB = component',
      '  @item: B',
      '  render',
      '    div item.y',
      'List = component',
      '  @items: Item[]',
      '  render',
      '    for it in items',
      '      switch it.kind',
      "        when 'a' then CardA item: it",
      "        when 'b' then CardB item: it",
      "        when 'c', 'd' then span \"#{it.z}\"",
      '        else span "other"',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-switch.rip' });
    const plain = js(src, { path: 'narrow-switch.rip' });
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    expect(faced.code).toContain('c() {\n        __ripNarrow((it.kind === "a"));\n');
    expect(faced.code).toContain("__mountChild(ctx, 'CardA', () => { __ripNarrow((it.kind === \"a\")); return new CardA({ item: it }); }, _factoryChildren);");
    expect(faced.code).toContain('__effect(() => { __ripNarrow((it.kind === "a")); if (_inst2) _inst2._updateProp(\'item\', it); });');
    expect(faced.code).toContain('c() {\n        __ripNarrow((it.kind === "b"));\n');
    expect(faced.code).toContain('__effect(() => { __ripNarrow((it.kind === "b")); if (_inst5) _inst5._updateProp(\'item\', it); });');
    expect(faced.code).toContain('c() {\n        __ripNarrow(((it.kind === "c") || (it.kind === "d")));\n');
    expect(faced.code).toContain('__effect(() => { __ripNarrow(((it.kind === "c") || (it.kind === "d"))); _t0.data = __ripText(`${it.z}`); });');
    // The default arm alone holds every test's negation, an `or` list's
    // one per test; no link or middle arm repeats an earlier one.
    expect(faced.code).toContain('c() {\n        __ripNarrow(!(it.kind === "a")); __ripNarrow(!(it.kind === "b")); __ripNarrow(!(it.kind === "c")); __ripNarrow(!(it.kind === "d"));\n');
    expect(faced.code.match(/__ripNarrow\(!/g)).toHaveLength(4);
    // Three arms, each asserting its test in c() and in its one effect, and
    // the two component arms in their construction thunks.
    expect(faced.code.match(/__ripNarrow\(\(/g)).toHaveLength(8);
    expect(plain.code).not.toContain('__ripNarrow');
  });

  test('a guarded cell read inside a child prop EXPRESSION narrows in c() beside the bare pass\'s container wrap', () => {
    const src = [
      'Child = component',
      '  @kit: { workflow: string }',
      '  @workflow: string',
      '  render',
      '    div workflow',
      'C = component',
      '  @name: string',
      '  kit: { workflow: string } | null := null',
      '  render',
      "    if kit then Child kit: kit, workflow: \"#{kit.workflow}:#{name}\"",
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-expr.rip' });
    const plain = js(src, { path: 'narrow-expr.rip' });
    expect(stripFace(faced.code, faced.tsRegions)).toBe(plain.code);
    expect(faced.code).toContain('c() {\n        __ripNarrow(ctx.kit.value);\n');
    expect(faced.code).toContain('() => { __ripNarrow(ctx.kit.value); return new Child({ kit: __ripNarrowed(ctx.kit), workflow: `${ctx.kit.value.workflow}:${ctx.name.value}` }); }, _factoryChildren);');
    expect(faced.code).toContain('__effect(() => { __ripNarrow(ctx.kit.value); if (_inst1) _inst1._updateProp(\'workflow\', `${ctx.kit.value.workflow}:${ctx.name.value}`); });');
    // Both reads of `kit` under the branch record as narrowed: the pass
    // and the expression's.
    const lineOf = (d) => src.slice(0, d.start).split('\n').length;
    const at = faced.narrowedDecls.map((d) => `${lineOf(d)}:${src.slice(d.start, d.end)}`).sort();
    expect(at).toEqual(['10:kit', '10:kit', '10:kit']);
    expect(plain.code).not.toContain('__ripNarrow');
  });

  test('a loop variable claim drops where an inner loop rebinds or renames its root, and holds where the name passes through', () => {
    const src = [
      'C = component',
      '  @rows: { current: { email: string } | null, subs: { name: string }[] }[]',
      '  render',
      '    for row in rows',
      '      if row.current',
      '        span row.current.email',
      '        for sub in row.subs',
      '          li "#{sub.name} #{row.current.email}"',
      '        for row in row.subs',
      '          li row.name',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-loop-shadow.rip' });
    expect(faced.code).toContain('__effect(() => { __ripNarrow(row.current); _t0.data = __ripText(row.current.email); })');
    expect(faced.code).toContain('__ripNarrow(row.current); _t1.data = __ripText(`${sub.name} ${row.current.email}`);');
    expect(faced.code).toContain('__effect(() => { _t2.data = __ripText(row.name); })');
    expect(faced.code).not.toContain('__ripNarrow(row_.current)');
  });
  test('a loop variable that rebinds the chain\'s root drops the chain for the row record only', () => {
    const src = [
      'C = component',
      '  session: any := null',
      '  rows := []',
      '  render',
      '    if session.user',
      '      span session.user.name',
      '      for session in rows',
      '        li session.name',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-shadow-loop.rip' });
    expect(faced.code).toContain('__effect(() => { __ripNarrow(ctx.session.value.user); _t0.data = __ripText(ctx.session.value.user.name); })');
    expect(faced.code).toContain('__ripNarrow(ctx.session.value.user); __reconcile(');
    expect(faced.code).toContain('__effect(() => { _t1.data = __ripText(session.name); })');
    expect(faced.code).not.toContain('__ripNarrow(session.user)');
  });

  test('a render local that rebinds the chain\'s root shadows the member for its whole record, so no guard is emitted there', () => {
    const src = [
      'C = component',
      '  session: any := null',
      '  rows := []',
      '  render',
      '    if session.user',
      '      session = rows[0]',
      '      em session.name',
      '',
    ].join('\n');
    const faced = ts(src, { path: 'narrow-shadow-local.rip' });
    expect(faced.code).toContain('session = ctx.rows.value[0];');
    expect(faced.code).not.toContain('__ripNarrow');
  });
});

test('the TS face keeps an operator ternary\'s assignment in its branch and hoists the postfix spelling\'s', () => {
  const code = ts('x: number = 0\na = true\ny = a ? x = 1 : 2\nw = 1 if a else 2\n').code;
  expect(code).toContain('let y = a ? (x = 1) : 2;');
  expect(code).toContain('w = (a ? 1 : 2);');
});

// The context and each face keep ONE object shape through any program:
// every field the walk sets is declared by its class's constructor. A
// field added mid-emission forks the shape per program, and the shared
// lowerings' property reads, which both faces run, go megamorphic. The
// expected shape is a freshly constructed object's, never a snapshot of
// the compile's own: tsHead runs once per compile, after setup and before
// the program, so a snapshot there would absorb a field setup added.
const watchCompiles = (run) => {
  const seen = [];
  const originals = [JsFace, TsFace].map((F) => [F, Object.getOwnPropertyDescriptor(F.prototype, 'tsHead').value]);
  for (const [F, original] of originals) {
    F.prototype.tsHead = function (cx, ...rest) {
      seen.push({ cx, face: cx.face });
      return original.call(this, cx, ...rest);
    };
  }
  try { run(); } finally {
    for (const [F, original] of originals) F.prototype.tsHead = original;
  }
  return seen;
};

test('the context and every face end a program with the shape their constructors gave them', () => {
  const programs = [
    'x = 1\n__DATA__\nhi\n',
    'class A\n  def id<T>(x: T): T\n    x\nArray::second: () => number = -> @[1]\n',
    'import type { T } from "./t.rip"\nexport type { U } from "./u.rip"\nf = (a: T) -> a\n',
    'P = schema :shape\n  name! string\n  greet: (x: number) -> "#{@name}#{x}"\n',
    'Card = component\n  @label: string := "x"\n  open := false\n  el := null\n  render\n    if open\n      span ref: el, "#{@label}"\n    switch @label\n      when "a" then b "A"\n    for item in [1, 2]\n      i item\n',
  ];
  const seen = watchCompiles(() => { for (const src of programs) { js(src); ts(src); } });
  expect(seen.length).toBe(programs.length * 2);
  const cxShape = Object.keys(new Context(null, null, null));
  const faceShape = { js: Object.keys(new JsFace()), ts: Object.keys(new TsFace()) };
  expect(cxShape.length).toBeGreaterThan(20);
  for (const { cx, face } of seen) {
    expect(Object.keys(cx)).toEqual(cxShape);
    expect(Object.keys(face)).toEqual(faceShape[face instanceof TsFace ? 'ts' : 'js']);
  }
});

// The shared lowerings reach the face through hooks alone: no shared
// module imports face.js (emitter.js constructs a face and does nothing
// else with the module), and none reaches a member or field only TsFace
// has. A JS compile survives such a reach only while some hook happens to
// return null before it; this scan of the shared modules' sources
// catches it, and rejects an alias of the face, which would hide a reach.
test('the shared emit modules reach no face-only member', () => {
  const faceOnly = new Set();
  for (const k of Object.getOwnPropertyNames(TsFace.prototype)) if (!(k in JsFace.prototype)) faceOnly.add(k);
  const jsFields = new Set(Object.keys(new JsFace()));
  for (const k of Object.keys(new TsFace())) if (!jsFields.has(k)) faceOnly.add(k);
  expect(faceOnly.size).toBeGreaterThan(20);
  const dir = join(import.meta.dir, '../../src/emit');
  // analyze.js and mapping.js are other classes: they hold no context.
  const shared = readdirSync(dir).filter((f) => f.endsWith('.js') && !['face.js', 'analyze.js', 'mapping.js'].includes(f));
  expect(shared.length).toBeGreaterThan(20);
  const reached = [];
  for (const file of shared) {
    readFileSync(join(dir, file), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*\/\//.test(line)) return;
      if (/from '\.\/face\.js'/.test(line) && !(file === 'emitter.js' && /^import \{ TsFace \} from/.test(line))) reached.push(`${file}:${i + 1} imports face.js`);
      // An alias of the face (`const f = cx.face; f.pins`, `{ pins } = cx.face`)
      // would hide a face-only reach from the member scan below.
      if (/\b(?:cx|sub)\.face\b(?![\w$]|\??\.[A-Za-z_$])/.test(line) || /\{[^}]*\bface\b[^}]*\}\s*=\s*(?:cx|sub)\b/.test(line)) reached.push(`${file}:${i + 1} aliases the face`);
      for (const [name] of line.matchAll(/(?<=\b(?:cx|sub|face|this)\.)[A-Za-z_$][\w$]*/g)) {
        if (faceOnly.has(name)) reached.push(`${file}:${i + 1} ${name}`);
      }
    });
  }
  expect(reached).toEqual([]);
});
