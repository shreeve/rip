// In-memory .d.ts generation (the canonical pipeline). compile()
// returns `declarations` — generated
// from the RECORDED annotation spans in the side tables, lazily on
// first access, never written
// to disk by the compiler. The zero-cost gate extends: a file with no
// types yields the trivial (empty) declaration, and requesting
// declarations never changes what the compile produced.
//
// src/ts/dts.js is the reference for declaration SHAPES. The `declare`
// prefix on module bindings is the settled convention; the bare
// `let x: T` form serves a checker's merge pass.
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { compile, CompileError } from '../../src/compiler.js';

const dts = (src) => compile(src).declarations;

// ── The declaration surface, row by row ──────────────────────────────
const ROWS = [
  // typed declarations → declare let (the delivery shapes)
  ['x: number = 5', 'declare let x: number;\nexport {};\n'],
  // module edges: the declaration artifact describes the same module
  // surface as the emitted JS — referenced imports retain, the
  // default export is real, re-export lists and star re-exports pass
  // through, unreferenced and side-effect imports drop, and an
  // untyped name's export specifier drops (no declaration to name)
  ['import { User } from "./model.js"\nexport current: User = User.new()', "import { User } from './model.js';\nexport declare let current: User;\n"],
  ['x: number = 5\nexport default x', 'declare let x: number;\nexport default x;\n'],
  ['export { User } from "./model.js"', "export { User } from './model.js';\n"],
  ['export * from "./model.js"', "export * from './model.js';\n"],
  ['import Def, { a, b as c } from "./m.js"\nx: typeof Def = Def', "import Def, { a, b as c } from './m.js';\ndeclare let x: typeof Def;\n"],
  ['import * as NS from "./m.js"\nv: NS.T = w', "import * as NS from './m.js';\ndeclare let v: NS.T;\n"],
  ['import { Unused } from "./m.js"\nx: number = 1', 'declare let x: number;\nexport {};\n'],
  ['import "./side.js"\nx: number = 1', 'declare let x: number;\nexport {};\n'],
  ['a: number = 1\nexport { a }', 'declare let a: number;\nexport { a };\n'],
  ['a: number = 1\nb = 2\nexport { a, b }', 'declare let a: number;\nexport { a };\n'],
  ['b = 1\nexport { b }', ''],
  ['export default -> 42', ''],
  ['export x: number = 5', 'export declare let x: number;\n'],
  ['flags: {a: number, b?: string} = {a: 1}', 'declare let flags: {a: number, b?: string};\nexport {};\n'],
  ['pick: (n: number) => number = (n: number) -> n + 1', 'declare let pick: (n: number) => number;\nexport {};\n'],
  ['y: "lit" = v', 'declare let y: "lit";\nexport {};\n'],
  // bare typed forward declarations
  ['r: number\nr = 5', 'declare let r: number;\nexport {};\n'],
  // a sibling RUN of bare forwards declares every member
  ['a: number\nb: string\na = 1\nb = "s"', 'declare let a: number;\ndeclare let b: string;\nexport {};\n'],
  // typed prototype members: an outside head declares the global
  // augmentation (the module patches the global, so its declaration
  // says so); a module-declared head declares nothing extra (the
  // face's same-module interface is the merge target); an untyped
  // write declares nothing
  ['String::cap: () => string = -> "x"', 'declare global { interface String { cap: () => string } }\nexport {};\n'],
  ['class Box\n  v: number\nBox::m: () => number = -> 1', 'declare class Box {\n  v: number;\n}\nexport {};\n'],
  ['A::m = -> 1', ''],
  // generic globals repeat their parameter list in the augmentation
  ['Array::second: () => T = -> @[1]', 'declare global { interface Array<T> { second: () => T } }\nexport {};\n'],
  // typed defs → declare function; defaulted params turn optional
  ['def clamp(v: number, lo: number = 0, hi: number = limit): number\n  v', 'declare function clamp(v: number, lo?: number, hi?: number): number;\nexport {};\n'],
  ['export def area(w: number, h: number): number\n  w * h', 'export declare function area(w: number, h: number): number;\n'],
  ['def g: number\n  5', 'declare function g(): number;\nexport {};\n'],
  // missing annotations render EXPLICIT any (implicit any is a tsc
  // error in declaration files)
  ['def f(a, b: number)\n  a', 'declare function f(a: any, b: number): any;\nexport {};\n'],
  // a rest parameter's annotation is the WHOLE rest type — every
  // array-shaped spelling passes through verbatim (the non-array
  // spelling rejects; see the negative block)
  ['scale = (factor: number, ...rest: number[]) -> factor + rest.length', 'declare function scale(factor: number, ...rest: number[]): any;\nexport {};\n'],
  ['def g(...xs: [number, string])\n  xs', 'declare function g(...xs: [number, string]): any;\nexport {};\n'],
  ['f = (...xs: Array<number>) -> xs', 'declare function f(...xs: Array<number>): any;\nexport {};\n'],
  ['f = (...xs: ReadonlyArray<string>) -> xs', 'declare function f(...xs: ReadonlyArray<string>): any;\nexport {};\n'],
  // typed arrow assignments; pattern params re-render without defaults
  ['double = (x: number): number -> x * 2', 'declare function double(x: number): number;\nexport {};\n'],
  ['pair = ({a, b}: Opts = {a: 2, b: 3}) -> a * b', 'declare function pair({a, b}?: Opts): any;\nexport {};\n'],
  ['f = ([a, b]: Pair) -> a', 'declare function f([a, b]: Pair): any;\nexport {};\n'],
  // an untyped pattern param beside a typed one re-renders with its
  // inner default dropped (TS1039: no initializers in ambient
  // contexts) and a reconstructed explicit-any structural type
  ['f = ({a, b = 1}, n: number) -> a', 'declare function f({a, b}: {a: any, b?: any}, n: number): any;\nexport {};\n'],
  ['f = ({a, b = 1}) -> a', ''],
  // the void-marker family declares `: void`
  ['def save!(x: number)\n  x', 'declare function save(x: number): void;\nexport {};\n'],
  ['def tick!\n  1', 'declare function tick(): void;\nexport {};\n'],
  ['save! = (x) -> x', 'declare function save(x?: any): void;\nexport {};\n'],
  ['export save! = (x: number) -> x', 'export declare function save(x: number): void;\n'],
  // ASYNC wraps as Promise<T>, exactly as the face spells it: a caller
  // awaits what the annotation names, and a declaration carries no
  // `async` keyword to imply the wrap. Unwrapped, the .d.ts told a
  // consumer a number came back where a Promise does — a lie that
  // type-checks and fails at runtime.
  ['def go(a: number): number\n  await a', 'declare function go(a: number): Promise<number>;\nexport {};\n'],
  ['go! = (a: number) ->\n  await a', 'declare function go(a: number): Promise<void>;\nexport {};\n'],
  ['export class K\n  load: (a: number): number ->\n    await a', 'export declare class K {\n  load(a: number): Promise<number>;\n}\n'],
  // an effect's body awaits in the effect's own function, so the
  // function declaring it returns what it says
  ['def watch(a: number): number\n  ~> await a\n  a', 'declare function watch(a: number): number;\nexport {};\n'],
  ['watch! = (a: number) ->\n  stop ~> await a\n  stop', 'declare function watch(a: number): void;\nexport {};\n'],
  // an author who already spelled the Promise keeps their spelling
  ['def already(a: number): Promise<number>\n  await a', 'declare function already(a: number): Promise<number>;\nexport {};\n'],
  // a void GENERATOR returns its iterator, so the void spelling would
  // misdeclare it — a consumer told `void` cannot call `.next()` on
  // what it gets back. It stays DECLARED (`any`, matching the face and
  // the component companion): dropping the return type here would drop
  // the whole declaration for a paramless def, and a vanished export is
  // worse than a wide one.
  ['def pump!()\n  yield 1', 'declare function pump(): any;\nexport {};\n'],
  ['pump! = ->\n  yield 1', 'declare function pump(): any;\nexport {};\n'],
  ['export class A\n  step!: ->\n    yield 1', 'export declare class A {\n  step(): any;\n}\n'],
  // the author-spelled iterator still wins, exactly as any annotation does
  ['def numbers(): Generator<number>\n  yield 1', 'declare function numbers(): Generator<number>;\nexport {};\n'],
  // an explicit return type on a void def wins (the rule; the marker
  // still suppresses the implicit return at runtime)
  ['def typed!(x): Number\n  bump(x)', 'declare function typed(x?: any): Number;\nexport {};\n'],
  // bodiless overload signatures
  ['def f(a: number): string\ndef f(a)\n  a', 'declare function f(a: number): string;\nexport {};\n'],
  ['def f<T>(a: T): T\ndef f(a)\n  a', 'declare function f<T>(a: T): T;\nexport {};\n'],
  // rows above an exported implementation export with it: a merged
  // declaration is all exported or all local
  ['def f(a: number): string\nexport def f(a)\n  String(a)', 'export declare function f(a: number): string;\n'],
  [
    'def f<T>(a: Promise<T>): Promise<T>\ndef f<T>(a: T): T\nexport def f(a)\n  a',
    'export declare function f<T>(a: Promise<T>): Promise<T>;\nexport declare function f<T>(a: T): T;\n',
  ],
  [
    'def f(a: number): string\ndef f(a: string): string\ndef f(a)\n  String(a)',
    'declare function f(a: number): string;\ndeclare function f(a: string): string;\nexport {};\n',
  ],
  // type aliases and interfaces re-emit as TS declarations
  ['type ID = string\nx = 5', 'type ID = string;\nexport {};\n'],
  ['type Pair<A, B> = [A, B]\nz = 1', 'type Pair<A, B> = [A, B];\nexport {};\n'],
  ['export type ID = string\nz = 1', 'export type ID = string;\n'],
  ['type R =\n  | Ok\n  | Err\nz = 1', 'type R = Ok | Err;\nexport {};\n'],
  ['type R =\n  | Ok\n  # note between variants\n  | Err\nz = 1', 'type R = Ok | Err;\nexport {};\n'],
  ['type Shape =\n  kind: string\n  size: number\nz = 1', 'type Shape = {\n  kind: string;\n  size: number;\n};\nexport {};\n'],
  ['type T =\n  Map<K,\n  V>\ny = 2', 'type T = Map<K, V>;\nexport {};\n'],
  // a type WRAPPED past the alias '=' — a bracket holding the run
  // open, or a trailing operator continuing it — rejoins as one
  // alias; only a header ending AT the '=' opens a member block
  ['type I = F & {\n  get: F,\n  create: (o?: O) => I\n}\nz = 1', 'type I = F & { get: F, create: (o?: O) => I };\nexport {};\n'],
  ['type I = F & {\n  get: F\n  put: F\n}\nz = 1', 'type I = F & { get: F; put: F };\nexport {};\n'],
  ['type I = {\n  get: F\n} & F\nz = 1', 'type I = { get: F } & F;\nexport {};\n'],
  ['type I = A &\n  B &\n  C\nz = 1', 'type I = A & B & C;\nexport {};\n'],
  // the block-body OBJECT-MEMBER grammar: index signatures, call
  // signatures, quoted/numeric keys, readonly modifiers — each a
  // recognized member shape, braced like the interface path
  ['type M =\n  [key: string]: number\nz = 1', 'type M = {\n  [key: string]: number;\n};\nexport {};\n'],
  // bare-colon members take their type from the indented block beneath
  ['type S =\n  inner?:\n    x?: number\n    y?: string\nz = 1', 'type S = {\n  inner?: { x?: number; y?: string };\n};\nexport {};\n'],
  ['interface N\n  inner:\n    x: number\nz = 1', 'interface N {\n  inner: { x: number };\n}\nexport {};\n'],
  ['type C =\n  (x: number): string\nz = 1', 'type C = {\n  (x: number): string;\n};\nexport {};\n'],
  ['type Q =\n  "a-b": string\n  0: boolean\nz = 1', 'type Q = {\n  "a-b": string;\n  0: boolean;\n};\nexport {};\n'],
  // Single-quoted keys normalize to double (the TS display convention,
  // same rule as string-literal types — the Q row above shows the
  // double-quoted spelling passing through unchanged).
  ["type Q2 =\n  'k-2': number\nz = 1", 'type Q2 = {\n  "k-2": number;\n};\nexport {};\n'],
  ['type R2 =\n  readonly x: number\n  readonly [k: string]: number\nz = 1', 'type R2 = {\n  readonly x: number;\n  readonly [k: string]: number;\n};\nexport {};\n'],
  // union with a plain LEADING variant; wrapped parenthesized and
  // tuple types stay single wrapped types (their missing member
  // colon is what keeps them out of the object classification)
  ['type U2 =\n  Map<K, V>\n  | Other\nz = 1', 'type U2 = Map<K, V> | Other;\nexport {};\n'],
  ['type W2 =\n  (A | B)\nz = 1', 'type W2 = (A | B);\nexport {};\n'],
  ['type T2 =\n  [A, B]\nz = 1', 'type T2 = [A, B];\nexport {};\n'],
  // an index-signature KEY may nest its own brackets — the balanced
  // scan recognizes the member (the anchored regex once let it fall
  // through SINGLE and ship unbraced)
  ['type T =\n  [k: A[B]]: number\nz = 1', 'type T = {\n  [k: A[B]]: number;\n};\nexport {};\n'],
  // lexer-normalized union spellings re-space at the declaration
  // boundary (the token compaction eats the space before a top-level
  // bar); annotation spans keep the user's spelling as ever
  ['f = (a: number[] | string[]) -> a', 'declare function f(a: number[] | string[]): any;\nexport {};\n'],
  ['def f(a: T): A[] | B[]\ndef f(a)\n  a', 'declare function f(a: T): A[] | B[];\nexport {};\n'],
  ['f = (...xs: number[] | string[]) -> xs', 'declare function f(...xs: number[] | string[]): any;\nexport {};\n'],
  ['interface Point\n  x: number\n  y: number\nz = 1', 'interface Point {\n  x: number;\n  y: number;\n}\nexport {};\n'],
  ['interface Named extends Point\n  name: string\nz = 1', 'interface Named extends Point {\n  name: string;\n}\nexport {};\n'],
  ['export interface P\n  x: number\nz = 1', 'export interface P {\n  x: number;\n}\n'],
  ['interface P\n  m(x: number): void\nz = 1', 'interface P {\n  m(x: number): void;\n}\nexport {};\n'],
  ['interface P\n  x: Map<K,\n  V>\ny = 2', 'interface P {\n  x: Map<K, V>;\n}\nexport {};\n'],
  // classes: typed fields (instance, static, bodiless), typed methods,
  // void methods, typed constructors; untyped members stay out
  ['class Widget\n  width: number\n  height: string', 'declare class Widget {\n  width: number;\n  height: string;\n}\nexport {};\n'],
  ['class A\n  x: number = 5', 'declare class A {\n  x: number;\n}\nexport {};\n'],
  ['class A\n  @x: number = 2', 'declare class A {\n  static x: number;\n}\nexport {};\n'],
  ['class A\n  @x: number', 'declare class A {\n  static x: number;\n}\nexport {};\n'],
  ['class A\n  m: (x: number): string -> "s"', 'declare class A {\n  m(x: number): string;\n}\nexport {};\n'],
  // class defs and accessors declare like the pair forms they read as
  ['class A\n  def m(x: number): string\n    "s"\n  def @g<T>(x: T): T[]\n    [x]\n  def h!()\n    log 1', 'declare class A {\n  m(x: number): string;\n  static g<T>(x: T): T[];\n  h(): void;\n}\nexport {};\n'],
  ['class A\n  get x: (): number -> 1\n  set x: (v: number) -> 1\n  get @n: (): string -> "n"\n  get y: -> 1', 'declare class A {\n  get x(): number;\n  set x(v: number);\n  static get n(): string;\n}\nexport {};\n'],
  ['class A\n  save!: (x: number) ->\n    x', 'declare class A {\n  save(x: number): void;\n}\nexport {};\n'],
  // A constructor-body `@field = value` declares in the .d.ts exactly
  // as the TS face declares it (the emitter's own ctorAtFields walker,
  // not a copy): a consumer type-checks against this declaration, and
  // a property the face and the runtime really have must not publish
  // TS2339 cross-module. The declaration pipeline has no constructor
  // body to infer from, so an unannotated field's honest spelling is
  // `any`; the author's annotation is carried when present.
  ['class A\n  constructor: (a: number) ->\n    @a = a', 'declare class A {\n  a: any;\n  constructor(a: number);\n}\nexport {};\n'],
  ['class C\n  constructor: () ->\n    @count: number = 0', 'declare class C {\n  count: number;\n}\nexport {};\n'],
  // A bound arrow's assignment declares too — its `this` is the
  // instance's (the walker's boundary doctrine rides in with it).
  ['class S\n  constructor: (name: string) ->\n    @label = name\n    @sync = =>\n      @dirty = false',
    'declare class S {\n  label: any;\n  sync: any;\n  dirty: any;\n  constructor(name: string);\n}\nexport {};\n'],
  // The annotation rides whichever assignment carries it: an arrow's
  // earlier unannotated write must not cost a later annotated direct
  // assignment its type — in the .d.ts exactly as in the face.
  ['class U\n  constructor: () ->\n    @go = =>\n      @n = 1\n    @n: number = 2',
    'declare class U {\n  go: any;\n  n: number;\n}\nexport {};\n'],
  // An UNTYPED promotion declares its field as well — the face
  // declares it bare and lets constructor inference type it; the
  // declaration file cannot, so `any`.
  ['class A\n  constructor: (@tag) ->', 'declare class A {\n  tag: any;\n}\nexport {};\n'],
  // A promoted parameter declares the field it implies, ONCE — and the
  // body's own declaration counts wherever it sits. Scanning only what
  // has been pushed so far sees a declaration BEFORE the constructor and
  // misses one after it, which ships a duplicate identifier.
  ['class A\n  constructor: (@tag: string) ->\n  tag: string', 'declare class A {\n  constructor(tag: string);\n  tag: string;\n}\nexport {};\n'],
  ['class A\n  tag: string\n  constructor: (@tag: string) ->', 'declare class A {\n  tag: string;\n  constructor(tag: string);\n}\nexport {};\n'],
  ['class A extends B\n  x: number = 5', 'declare class A extends B {\n  x: number;\n}\nexport {};\n'],
  ['export class W\n  w: number = 1', 'export declare class W {\n  w: number;\n}\n'],
  ['class A\n  x: number = 5\n  m: -> @x', 'declare class A {\n  x: number;\n}\nexport {};\n'],
  // module-scope typed bindings inside control flow or function bodies
  // a private member declares by its name alone, as TypeScript's own
  // emit spells it — typed or not, static or not
  ['export class A\n  private helper: (x: number) -> x\n  private @make: -> A.new()\n  private count: number = 0\n  private name: string\n  private plain = 1\n  pub: (x: number): number -> @helper x', 'export declare class A {\n  private helper;\n  private static make;\n  private count;\n  private name;\n  private plain;\n  pub(x: number): number;\n}\n'],
  // do NOT declare (a d.ts is a module boundary)
  ['f = ->\n  r: number = g()\n  r', ''],
  ['if c\n  x: number = 5\n  x', ''],
  // casts are expression-level and never declare
  ['y = x as MyType', ''],
  // untyped everything: the trivial declaration
  ['x = 5\ny = -> 1\nclass Plain\n  m: -> 1', ''],
  ['', ''],
];


describe('declarations: the typed surface, row by row', () => {
  for (const [src, expected] of ROWS) {
    test(JSON.stringify(src), () => {
      expect(dts(src)).toBe(expected);
    });
  }
});

// Object.prototype's names are legal TS member names. The type-text
// normalizer rewrites rip's boolean words (`yes`/`no`/`on`/`off`)
// through a table indexed by USER identifier text, and a prototype
// member annotation looks its head up the same way — so a table that
// inherits from Object.prototype answers `constructor`/`toString`/… with
// the inherited function, which prints as its source text (`function
// Object() { [native code] }`) in BOTH artifacts. Exact member spelling,
// face and declaration, in every position that reads a user name out
// of type text.
describe('members named after Object.prototype keep their spelling in both artifacts', () => {
  const face = (src) => compile(src, { path: 'proto.rip', face: 'ts' }).code;
  const CASES = [
    // the inline alias body (a mixed intersection, the shape HMR-aware code declares)
    ['type A = Record<string, any> & { constructor: Function & { __hmrId?: string } }\nx: A = {}',
      'type A = Record<string, any> & { constructor: Function & { __hmrId?: string } };'],
    // the block alias body, the accessor-shaped names included
    ['type B =\n  hasOwnProperty: number\n  toString: string\n  valueOf: boolean\n  __proto__: any\nz = 1',
      'type B = {\n  hasOwnProperty: number;\n  toString: string;\n  valueOf: boolean;\n  __proto__: any;\n};'],
    // the interface body
    ['interface C\n  constructor: Function\n  isPrototypeOf: boolean\nz = 1',
      'interface C {\n  constructor: Function;\n  isPrototypeOf: boolean;\n}'],
    // annotation spans: a binding's type, a signature's param and return
    ['y: { toString: string; constructor: any } = v', 'y: { toString: string; constructor: any }'],
    ['def f(o: { valueOf: number }): { constructor: Function }\n  o', 'f(o: { valueOf: number }): { constructor: Function }'],
    // a prototype-member annotation whose HEAD is a prototype name (the
    // generic-params table): the augmentation names the head bare
    ['constructor::second: () => number = -> 1', 'declare global { interface constructor { second: () => number } }'],
  ];
  for (const [src, expected] of CASES) {
    test(JSON.stringify(src), () => {
      expect(face(src)).toContain(expected);
      expect(compile(src).declarations).toContain(expected);
    });
  }
});

// The boolean words (`yes`/`no`/`on`/`off`) lower to `true`/`false`
// in TYPE position only. A member key, a parameter or index-signature
// name, a mapped-type or predicate name, and a qualified segment are
// NAMES — the value side keeps them verbatim (`{ yes: 1 }` is a legal
// key), so the type side must too, or a correct program draws a
// TS2353 against its own literal. The conditional type's true branch
// is the one colon-headed type position and still lowers.
describe('boolean words keep their spelling in name positions, lower in type positions', () => {
  const face = (src) => compile(src, { path: 'words.rip', face: 'ts' }).code;
  const CASES = [
    ['type Prefs =\n  yes: number\n  no: string\nx: Prefs = { yes: 1, no: "a" }',
      'type Prefs = {\n  yes: number;\n  no: string;\n};'],
    ['type F = { on?: boolean; readonly off: string; a: yes | no }\nz = 1',
      'type F = { on?: boolean; readonly off: string; a: true | false };'],
    ['interface Cfg\n  on: boolean\n  off?: string\nz = 1', 'interface Cfg {\n  on: boolean;\n  off?: string;\n}'],
    ['type Q = { a: Colors.on; b: (yes: number) => void }\nz = 1', 'type Q = { a: Colors.on; b: (yes: number) => void };'],
    ['type C = T extends U ? yes : no\nz = 1', 'type C = T extends U ? true : false;'],
    ['y: { yes: number } = { yes: 1 }', 'y: { yes: number }'],
    ['def f(o: { off: number }): { yes: string }\n  o', 'f(o: { off: number }): { yes: string }'],
  ];
  for (const [src, expected] of CASES) {
    test(JSON.stringify(src), () => {
      expect(face(src)).toContain(expected);
      expect(compile(src).declarations).toContain(expected);
    });
  }
});

describe('the compile() surface', () => {
  test('declarations is lazy and memoized; reading it changes nothing else', () => {
    const r = compile('x: number = 5');
    const codeBefore = r.code;
    expect(r.declarations).toBe('declare let x: number;\nexport {};\n');
    expect(r.declarations).toBe(r.declarations);
    expect(r.code).toBe(codeBefore);
  });

  test('zero-cost: an untyped file yields the trivial declaration', () => {
    expect(compile('f = (a) -> a + 1\nf(2)').declarations).toBe('');
  });

  test('declaration-emission rejections surface as CompileError on access, not at compile()', () => {
    const r = compile('class A extends (mix B)\n  x: number = 5', { path: 'm.rip' });
    expect(r.code).toContain('class A extends');
    expect(() => r.declarations).toThrow(CompileError);
    expect(() => r.declarations).toThrow(/extends an expression/);
  });

  test('the expansion parameter has no declaration form — loud', () => {
    const r = compile('f = (a: number, ..., last) -> last');
    expect(() => r.declarations).toThrow(/expansion parameter/);
  });

  test('a non-array rest annotation has no declaration form — loud with the accepted shapes named', () => {
    for (const src of ['f = (...xs: number) -> xs', 'def g(...xs: string)\n  xs']) {
      const r = compile(src);
      expect(() => r.declarations).toThrow(/rest parameter's annotation types the whole rest array/);
    }
  });

  test('a rest UNION is array-shaped only when EVERY arm is', () => {
    const bad = compile('f = (...xs: Array<number> | null) -> xs');
    expect(() => bad.declarations).toThrow(/needs an array type/);
    expect(compile('f = (...xs: number[] | string[]) -> xs').declarations)
      .toBe('declare function f(...xs: number[] | string[]): any;\nexport {};\n');
  });

  test('a block alias body mixing member and non-member lines rejects — never a space-join', () => {
    const r = compile('type Mixed =\n  kind: string\n  Wat\nz = 1');
    expect(() => r.declarations).toThrow(/unrecognized member 'Wat'/);
  });

  test('the offender diagnostic names the actual line — a variant mixed into an object body included', () => {
    const r = compile('type Bad =\n  kind: string\n  | Ok\nz = 1');
    expect(() => r.declarations).toThrow(/unrecognized member '\| Ok'/);
  });

  test('SINGLE is for types, never failed members: a lone member-shaped line that fails the grammar rejects', () => {
    const r = compile('type T =\n  ...k: number\nz = 1');
    expect(() => r.declarations).toThrow(/unrecognized member '\.\.\.k: number'/);
  });

  test('a lone wrapped type keeps the escape: a conditional\'s colon is no member colon', () => {
    // A lone wrapped TYPE keeps the escape: conditional-type colons
    // pair with their '?' and are no member colon.
    expect(compile('type C2 =\n  T extends U ? A : B\nz = 1').declarations)
      .toBe('type C2 = T extends U ? A : B;\nexport {};\n');
  });
});

describe('corpus declarations, pinned whole', () => {
  const corpus = (name) => readFileSync(join(import.meta.dir, '../corpus', name), 'utf8');

  test('types.rip', () => {
    expect(compile(corpus('types.rip')).declarations).toBe(
      'type Opts = {a: number, b: number};\n' +
      'declare let limit: number;\n' +
      'declare let appName: string;\n' +
      'declare let ratio: number;\n' +
      'declare let flags: {a: number, b?: string};\n' +
      'declare let pick: (n: number) => number;\n' +
      'declare function clamp(v: number, lo?: number, hi?: number): number;\n' +
      'declare function scale(factor: number, ...rest: number[]): any;\n' +
      'declare function pair({a, b}?: Opts): any;\n' +
      'declare function double(x: number): number;\n' +
      'declare let total: number;\n' +
      'declare let list: number[];\n' +
      'declare let sum: number;\n' +
      'export {};\n'
    );
  });

  test('typedecls.rip', () => {
    expect(compile(corpus('typedecls.rip')).declarations).toBe(
      'type ID = string;\n' +
      'type Pair<A, B> = [A, B];\n' +
      'type Handler = (e: Event) => void;\n' +
      'type Ok = {value: number};\n' +
      'type Err = {error: string};\n' +
      'type Result = Ok | Err;\n' +
      'type Shape = {\n  kind: string;\n  size: number;\n};\n' +
      'interface Point {\n  x: number;\n  y: number;\n}\n' +
      'interface Named extends Point {\n  name: string;\n}\n' +
      'declare class Widget {\n  width: number;\n  height: string;\n}\n' +
      'declare function area(w: number, h: number): number;\n' +
      'export {};\n'
    );
  });
});

describe('mapping: the source spans declarations consume round-trip (declaration text itself needs no mapping)', () => {
  test('the annotation span behind `declare let x: number` resolves through bestAtSource as a cover row', () => {
    const src = 'x: number = 5';
    const r = compile(src);
    expect(r.declarations).toBe('declare let x: number;\nexport {};\n');
    // Offset 4 sits inside `: number` — the exact span the declaration
    // text passed through.
    const row = r.mappings.bestAtSource(4);
    expect(row).not.toBeNull();
    expect(row.role).toBe('annotation');
    expect(row.mappingKind).toBe('cover');
    expect(r.code.slice(row.generatedStart, row.generatedEnd)).toBe('x = 5');
    // The declaration is a generated artifact: no mapping row points
    // INTO it, and none needs to — the consumed span above is the
    // round-trip that matters.
  });

  test('an overload signature erases to a zero-width cover and still declares', () => {
    const src = 'def f(a: number): string\ndef f(a)\n  a';
    const r = compile(src);
    expect(r.declarations).toBe('declare function f(a: number): string;\nexport {};\n');
    const row = r.mappings.bestAtSource(4); // inside the signature line
    expect(row).not.toBeNull();
    expect(row.mappingKind).toBe('cover');
    expect(row.generatedStart).toBe(row.generatedEnd); // emits NOTHING
  });
});

describe('coherence: declarations never change the compile', () => {
  test('typed/stripped twins still emit identical JS when declarations are read', () => {
    const typed = compile('x: number = 5');
    const plain = compile('x = 5');
    expect(typed.declarations).not.toBe('');
    expect(plain.declarations).toBe('');
    expect(typed.code).toBe(plain.code);
  });
});

describe('component declarations: the class shape, the props surface, the extends story', () => {
  test('a component binding declares its companion interface + the constructor type', () => {
    const d = compile([
      'Theme = component',
      '  offer theme := "dark"',
      'Counter = component',
      '  count := 0',
      '  @title: string',
      '  @max?: number',
      '  total: number ~= count * 2',
      '  limit: number =! 100',
      '  accept theme from Theme',
      '  bump = (n: number): number -> count += n',
      '  mounted = -> 1',
      '',
    ].join('\n')).declarations;
    expect(d).toContain('interface Counter {');
    expect(d).toContain('  count: { value: number; read(): number; touch(): void };');
    expect(d).toContain('  title: { value: string; read(): string; touch?(): void };');
    expect(d).toContain('  max: { value: number | undefined; read(): number | undefined; touch?(): void };');
    expect(d).toContain('  total: { readonly value: number; read(): number };');
    expect(d).toContain('  readonly limit: number;');   // =! members surface readonly
    expect(d).toContain("  theme: NonNullable<InstanceType<typeof Theme>['__offers']>['theme'];");   // an accept is the provider's own offered member
    expect(d).toContain('interface Theme {\n  theme: { value: string; read(): string; touch(): void };');
    expect(d).toContain('  bump(n: number): number;');
    expect(d).toContain('  mounted(): any;');
    expect(d).toContain('  mount(target?: globalThis.Node | string): Counter;');
    expect(d).toContain('  unmount(options?: { removeDOM?: boolean }): void;');
    expect(d).toContain('  __host?: {};');
    expect(d).not.toContain('emit(');
    expect(d).toContain('declare let Counter: {');
    // The required prop's union arm and the bind slot.
    expect(d).toContain('& ({ title: string | { value: string; read(): string; touch?(): void } } | { __bind_title__: { value: string; read(): string; touch?(): void } })');
    // `max` is an optional prop with no default: the void slot widens the
    // instance container AND the bind seam it feeds — the two must agree.
    expect(d).toContain('__bind_max__?: { value: number | undefined; read(): number | undefined; touch?(): void }');
    // A REQUIRED prop suppresses the static mount mirror (the
    // runtime's static mount constructs with NO props — offering it
    // would be tsc-clean with a required container holding
    // undefined); the INSTANCE mount stays.
    expect(d).toContain('  mount(target?: globalThis.Node | string): Counter;\n  unmount');
    expect(d).not.toContain('  mount(target?: globalThis.Node | string): Counter;\n};');
    // The module-marker interplay: no emitted line self-scopes, so the
    // non-exported artifact carries the marker.
    expect(d.endsWith('export {};\n')).toBe(true);
  });

  test('an exported component exports interface and binding — self-scoped, no marker', () => {
    const d = compile('export Chip = component\n  @label := "c"\n').declarations;
    expect(d).toContain('export interface Chip {');
    expect(d).toContain('export declare let Chip: {');
    expect(d).toContain('new (props?: {');
    // All-optional props: the static mount mirror IS offered.
    expect(d).toContain('  mount(target?: globalThis.Node | string): Chip;\n};');
    expect(d.endsWith('export {};\n')).toBe(false);
  });

  test('the container brand: props and members carry the runtime detection shape, and a plain literal cannot satisfy it', () => {
    // The type story spells `read(): T` — the runtime's own container
    // predicate (`typeof x.read === 'function'`) — so anything the
    // type accepts is exactly what the runtime treats as a container
    // (a plain `{ value: 5 }` would DOUBLE-WRAP). The tsc rejection
    // cells live in dts-tsc/tsface-tsc.
    const d = compile('Chip = component\n  @size: number := 1\n').declarations;
    expect(d).toContain('size: { value: number; read(): number; touch?(): void };');
    expect(d).toContain('size?: number | { value: number; read(): number; touch?(): void }');
    expect(d).toContain('__bind_size__?: { value: number; read(): number; touch?(): void }');
  });

  test('a member default spells `typeof` at a declared, imported, or global root; a module-private root ships `any`', () => {
    const d = compile([
      "import { Store } from './store'",
      'seed = 3',
      '{ lid } = seed',
      'export Cfg: { n: number } = { n: 1 }',
      'Tag = component',
      '  @a := seed',
      '  @b := lid',
      '  @c := Cfg.n',
      '  @d := Store.new()',
      '  @e := Math.PI',
      '',
    ].join('\n')).declarations;
    expect(d).toContain('a: { value: any; read(): any; touch?(): void };');
    expect(d).toContain('b: { value: any; read(): any; touch?(): void };');
    expect(d).toContain('c: { value: typeof Cfg.n; read(): typeof Cfg.n; touch?(): void };');
    expect(d).toContain('d: { value: InstanceType<typeof Store>; read(): InstanceType<typeof Store>; touch?(): void };');
    expect(d).toContain('e: { value: typeof Math.PI; read(): typeof Math.PI; touch?(): void };');
    expect(d).toContain("import { Store } from './store';");
  });

  test('extends: the attribute surface for the extended tag, the index signature, the rest view', () => {
    const d = compile('Btn = component extends button\n  @label := "go"\n  render\n    button\n      = @label\n').declarations;
    // The rest view holds the passthrough object itself, spelled inline in a
    // declaration file — DOM-typed per attribute, never a catch-all.
    expect(d).toContain(`rest: { readonly value: { accesskey?: HTMLElementTagNameMap["button"] extends Record<'accessKey', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string;`);
    expect(d).not.toContain('Record<string, any>');
    expect(d).toContain(`disabled?: HTMLElementTagNameMap["button"] extends Record<'disabled', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : boolean`); // a boolean attribute falls back to boolean
    expect(d).toContain(`itemscope?: HTMLElementTagNameMap["button"] extends Record<'itemscope', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : boolean`);
    expect(d).toContain(`type?: HTMLElementTagNameMap["button"] extends Record<'type', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string`); // per-tag, DOM-typed
    expect(d).toContain(`formaction?: HTMLElementTagNameMap["button"] extends Record<'formAction', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string`); // camelCased DOM twin
    expect(d).toContain(`id?: HTMLElementTagNameMap["button"] extends Record<'id', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string`); // global attr, DOM-typed
    expect(d).toContain('[key: `data-${string}`]: any; [key: `aria-${string}`]: any');   // rest admits the template keys, never a catch-all
    // A caller passes an undeclared key its value or a container of it; the
    // rest view above holds the value alone.
    expect(d).toContain(`type?: (HTMLElementTagNameMap["button"] extends Record<'type', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : string) extends infer __V ? __V | { value: __V | undefined; read(): __V | undefined; touch?(): void } : never`);
    expect(d).toContain(`disabled?: (HTMLElementTagNameMap["button"] extends Record<'disabled', infer T> ? (T extends string | number | boolean | null | undefined ? T : string) : boolean) extends infer __V ? __V | { value: __V | undefined; read(): __V | undefined; touch?(): void } : never`);
    expect(d.match(/rest: \{ readonly value: \{([^]*?)\[key:/)[1]).not.toContain('infer __V');
  });

  test("extends: a key the host line sets leaves the props surface, unless the body reads it back through `@rest`; class and style merge and stay", () => {
    const d = compile("Btn = component extends button\n  render\n    button#go.primary type: 'button'\n      title: 't'\n      style: { color: 'red' }\n      @click: (-> null)\n      slot\n").declarations;
    const ctorOf = (text, name) => { const at = text.indexOf('new (props?:'); return text.slice(at, text.indexOf(`): ${name}`, at)); };
    const hasKey = (text, key) => new RegExp(`[ ;{]${key}\\?:`).test(text);
    const props = ctorOf(d, 'Btn');
    for (const key of ['type', 'title', 'id']) expect(hasKey(props, key)).toBe(false);
    for (const key of ['disabled', 'class', 'className', 'style']) expect(hasKey(props, key)).toBe(true);
    // A literal line style takes its keys off the caller's object and admits no string.
    expect(props).toContain("style?: (Omit<({ [K in Exclude<keyof CSSStyleProperties, keyof CSSStyleDeclarationBase>]?:");
    expect(props).toMatch(/style\?: \(Omit<\([^]*?\), 'color'>\) extends infer __V/);
    expect(props).not.toMatch(/'color'>\) \| string/);
    // A computed line style keeps the whole vocabulary: its keys are the runtime's to check.
    const computed = compile("Btn = component extends button\n  place := { top: '1px' }\n  render\n    button style: place\n      slot\n").declarations;
    expect(ctorOf(computed, 'Btn')).toMatch(/style\?: \(\([^]*?\) \| string\) extends infer __V/);
    // A body that reads `@rest.style` owns the merge, so the surface subtracts nothing.
    const manual = compile("Btn = component extends button\n  own := { color: 'red' }\n  render\n    button style: (@rest.style ?? own)\n      slot\n").declarations;
    expect(ctorOf(manual, 'Btn')).not.toContain('Omit<');
    // A `{ style } = @rest` pattern is a read; an object beside `@rest` in
    // a call or an array is not.
    const pattern = compile("Btn = component extends button\n  m: -> { style } = @rest\n  render\n    button style: { color: 'red' }\n      slot\n").declarations;
    expect(ctorOf(pattern, 'Btn')).not.toContain('Omit<');
    const beside = compile("f = (a, b) -> a\nBtn = component extends button\n  m: -> f { style: 1 }, @rest\n  n: -> [{ style: 1 }, @rest]\n  render\n    button style: { color: 'red' }\n      slot\n").declarations;
    expect(ctorOf(beside, 'Btn')).toMatch(/style\?: \(Omit<\([^]*?\), 'color'>\) extends infer __V/);
    // The rest view keeps every attribute: the line reads through it.
    expect(hasKey(d.match(/rest: \{ readonly value: \{([^]*?)\[key:/)[1], 'type')).toBe(true);
    const read = compile("Titled = component extends h2\n  id =! @rest.id ?? 'm'\n  render\n    h2 id: id\n      slot\n").declarations;
    expect(hasKey(ctorOf(read, 'Titled'), 'id')).toBe(true);
    // A branch or loop body never binds the host, so its keys are nobody's.
    const deep = compile("Btn = component extends button\n  vis := true\n  render\n    div\n      if vis\n        button type: 'submit'\n      button title: 't'\n").declarations;
    const deepProps = ctorOf(deep, 'Btn');
    expect(hasKey(deepProps, 'type')).toBe(true);
    expect(hasKey(deepProps, 'title')).toBe(false);
    // A component host constructed inside an element body binds too.
    const hosted = compile("Btn = component extends button\n  render\n    button\n      slot\nWrap = component extends Btn\n  render\n    div\n      Btn title: 't'\n        slot\n").declarations;
    expect(hosted).toContain("Omit<__P, 'children' | 'title' | `__bind_${string}__`>");
    // A wrapper's line passing class or style keeps both on its surface; a
    // literal line style subtracts its keys and admits no string.
    const styled = compile("Btn = component extends button\n  render\n    button\n      slot\nWrap = component extends Btn\n  render\n    Btn class: 'w', style: { margin: '1px' }, title: 't'\n      slot\n").declarations;
    expect(styled).toContain("Omit<__P, 'children' | 'title' | 'style' | `__bind_${string}__`> : never) : never) & { style?: (Omit<(");
    expect(styled).toMatch(/, 'margin'>\) extends infer __V \? __V \| \{ value: __V \| undefined; read\(\): __V \| undefined; touch\?\(\): void \} : never \}/);
    expect(styled).not.toContain("'class' | ");
    const manualWrap = compile("Btn = component extends button\n  render\n    button\n      slot\nWrap = component extends Btn\n  render\n    Btn class: [@rest.class, 'w'], style: (@rest.style ?? { margin: '1px' })\n      slot\n").declarations;
    expect(manualWrap).toContain("Omit<__P, 'children' | `__bind_${string}__`>");
  });

  test('extends a component: the props surface is the host\'s less the declared keys, and the rest view holds that object read through', () => {
    const d = compile("import { Popup } from './popup.rip'\nSheet = component extends Popup\n  @side := 'left'\n  render\n    Popup data-side: @side\n      slot\n").declarations;
    const omitted = "(NonNullable<ConstructorParameters<typeof Popup>[0]> extends infer __P ? (__P extends unknown ? Omit<__P, 'children' | 'data-side' | 'side' | `__bind_${string}__`> : never) : never)";
    // The parameter is required under a component host (the host may
    // carry a required prop this surface cannot name).
    expect(d).toContain(`new (props: { side?: string`);
    expect(d).toContain(`children?: globalThis.Node | string | number | boolean | null } & ${omitted}): Sheet;`);
    // The view reads a held container through, as the runtime's does.
    const view = `{ [K in keyof (${omitted})]: (${omitted})[K] extends infer __V ? (__V extends { read(): infer __R } ? __R : __V) : never }`;
    expect(d).toContain(`rest: { readonly value: ${view}; read(): ${view}; touch(): void };`);
    expect(d).not.toContain('HTMLElementTagNameMap["Popup"]');
    expect(d).toContain("import { Popup } from './popup.rip';");
  });

  test('a component with no annotations still declares — the props surface is structural (prop-name completions)', () => {
    const d = compile('Tag = component\n  @kind\n').declarations;
    expect(d).toContain('interface Tag {');
    expect(d).toContain('kind?: any');
    // An async method spells its Promise; a void method spells void.
    const d2 = compile('W = component\n  go = -> await 1\n  save! = -> 1\n').declarations;
    expect(d2).toContain('go(): Promise<any>;');
    expect(d2).toContain('save(): void;');
    // A method declaring an awaiting effect is not the one that awaits.
    const d3 = compile('W = component\n  watch = ->\n    stop ~> await 1\n    stop\n').declarations;
    expect(d3).toContain('watch(): any;');
  });

  test('a declared @children prop owns the key in the .d.ts too', () => {
    const d = compile('export Child = component\n  @children: string\n  render\n    div "x"\n').declarations;
    expect(d).toContain('children: { value: string; read(): string; touch?(): void };');
    expect(d).not.toContain('children?: any');
    // Exactly three manifestations: the interface member, the ctor's
    // optional entry, the required arm's plain slot (`__bind_children__`
    // keys don't match the shape) — no fallback duplicate anywhere.
    expect((d.match(/children\??:/g) || []).length).toBe(3);
  });

  test('extends an SVG tag carries the SVG attribute surface', () => {
    const d = compile('Chart = component extends svg\n  n := 1\n  render\n    svg viewBox: "0 0 10 10"\n      = n\n').declarations;
    expect(d).toContain('viewBox?: any');
    expect(d).toContain("'stroke-width'?: any");
  });

  test('a declaration file that names a DOM global opens with the dom lib reference; one that names none has no directive', () => {
    const card = compile('export Card = component\n  @title := "x"\n  render\n    div\n      = @title\n').declarations;
    expect(card.split('\n')[0]).toBe('/// <reference lib="dom" />');
    expect(card).toContain('children?: globalThis.Node | string | number | boolean | null;');
    const push = compile('export Push = component extends button\n  @label := "x"\n  render\n    button\n      = @label\n').declarations;
    expect(push.split('\n')[0]).toBe('/// <reference lib="dom" />');
    // Every component names `Element` through its `mount`, so every
    // component file carries the reference; it follows the names the
    // file uses, so a schema-only or function-only module stays
    // directive-free.
    expect(compile('export Own = component\n  @children: string\n').declarations.split('\n')[0]).toBe('/// <reference lib="dom" />');
    expect(compile('export S = schema :input\n  email! email\n').declarations).not.toContain('<reference');
    expect(compile('export def f(a: number): string\n  String(a)\n').declarations).not.toContain('<reference');
  });

  test('non-binding components declare nothing (a d.ts is a module boundary)', () => {
    expect(compile('f = ->\n  C = component\n    n := 1\n  C\n').declarations).toBe('');
  });
});

describe('nested array types render in declarations', () => {
  test('T[][] reaches the .d.ts in declaration, alias, interface, and signature positions', () => {
    const src = 'type Grid = string[][]\ninterface I\n  rows: number[][]\ndef f(m: string[][]): number[][]\n  m\ng: Grid = []\nw: number[][]\nw = []';
    const d = compile(src).declarations;
    expect(d).toContain('type Grid = string[][];');
    expect(d).toContain('rows: number[][];');
    expect(d).toContain('declare function f(m: string[][]): number[][];');
    expect(d).toContain('declare let g: Grid;');
    expect(d).toContain('declare let w: number[][];');
  });
});

// An import's attributes clause reaches the declaration: a JSON import
// without it does not resolve under NodeNext.
test('import attributes ride the declaration', () => {
  const src = "import data from './d.json' with { type: 'json' }\nx: typeof data = data\n";
  expect(dts(src)).toBe(`import data from './d.json' with { type: "json" };\ndeclare let x: typeof data;\n`);
  expect(dts("export * as ns from './m.js'")).toBe("export * as ns from './m.js';\n");
  expect(dts("export * as default from './m.js'")).toBe("export * as default from './m.js';\n");
});

// The TS face keeps a setter's one parameter required (TS1051).
test('a setter parameter is required in the TS face', () => {
  expect(compile('class T\n  set v: (n) -> @_v = n', { face: 'ts' }).code).toContain('set v(n) {');
});
