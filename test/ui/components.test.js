//  acceptance: component declarations, the
// member model, and the static render DSL.
//
//   - the grammar/lexer surface: COMPONENT/RENDER keywords, the
//     context-sensitive offer/accept classification, the render-block
//     scan context and rewrite pass
//   - the member model: declaration spellings lowering into _init(__given)
//     in the order, member unwrap (the (1) component-scope twin),
//     lifecycle hooks, owner-frame effects
//   - the parse-time defect layer: #121 (uncategorized body
//     statements), #122 (duplicate render), #123 (duplicate members),
//     #127 (offer shapes), plus the new loud classes (#140 bound
//     effects, non-function hooks)
//   - the static render DSL with the #124 fork implementation;
//     dynamic constructs and composition reject loudly
//   - sexpr spot checks where the corpus
//     stream tier cannot carry the source; the LINE-level byte tier
//     (whole-file parity is structurally unavailable — static __props
//     and method indentation); paired-behavioral over the recording
//     DOM (both compilers' output mounted, DOM streams compared)
//   - delivery: the component structural trigger, mode parity,
//     zero-cost
import { test, expect, describe } from 'bun:test';
import parser from '../../src/parser.js';
import { makeParserLexer, tokenize } from '../../src/lexer.js';
import { emit } from '../../src/emit/emitter.js';
import { compile as fullCompile } from '../../src/compiler.js';
import { decodeMappings } from '../../src/sourcemap.js';
import { installRecordingDOM, serialize } from '../support/recording-dom.js';
import * as reactiveRuntime from '../../src/runtime/reactive.js';
import * as componentRuntime from '../../src/runtime/components.js';

parser.lexer = makeParserLexer();
installRecordingDOM();
const RT = { ...reactiveRuntime, ...componentRuntime };

const compile = (src, opts = {}) => {
  const r = parser.parse(src);
  expect(r.diagnostics).toEqual([]);
  return emit(r, { source: src, ...opts });
};

const parseFails = (src) => {
  const r = parser.parse(src);
  expect(r.sexpr).toBeNull();
  expect(r.diagnostics).not.toHaveLength(0);
};

// Every emitter rejection must be POSITIONED (carry a real span).
const emitFails = (src, pattern) => {
  const r = parser.parse(src);
  expect(r.diagnostics).toEqual([]);
  let err = null;
  try {
    emit(r, { source: src });
  } catch (e) {
    err = e;
  }
  expect(err).not.toBeNull();
  expect(err.message).toMatch(pattern);
  expect(typeof err.start).toBe('number');
  expect(err.end).toBeGreaterThanOrEqual(err.start);
  return err;
};

// Rewrite-pass rejections throw from tokenize carrying offset spans
// (the lexer convention — compile() positions them path:line:col).
const lexFails = (src, pattern) => {
  let err = null;
  try {
    tokenize(src);
  } catch (e) {
    err = e;
  }
  expect(err).not.toBeNull();
  expect(err.message).toMatch(pattern);
  expect(typeof err.start).toBe('number');
  expect(err.end).toBeGreaterThanOrEqual(err.start);
  return err;
};

const kinds = (src) => tokenize(src).tokens.map((t) => t.kind);

// Tier 1 declare-in-place is a SANCTIONED divergence from: the compiler
// declares straight-line locals at their first write. unplaced()
// erases declaration placement from BOTH sides — hoist lines drop,
// in-place declarations become bare assignments — so these
// tests keep pinning the feature bytes they exist for.
const unplaced = (code) => code
  .replace(/^[ \t]*let [A-Za-z_$][\w$]*(, [A-Za-z_$][\w$]*)*;\n\n?/gm, '')
  .replace(/^([ \t]*)let ([A-Za-z_$][\w$]*)( = )/gm, '$1$2$3');

// ════════════════════════════════════════════════════════════════════
// The grammar/lexer surface
// ════════════════════════════════════════════════════════════════════

describe('the component surface: keywords and context', () => {
  test('`component` and `render` are keywords; property/key positions stay legal', () => {
    expect(compile('x.render()').code).toBe('x.render();');
    expect(compile('x.component').code).toBe('x.component;');
    expect(compile('o = { render: 1, component: 2 }').code).toBe('let o = {render: 1, component: 2};');
  });

  test('offer/accept classify as keywords ONLY inside component bodies', () => {
    // Outside: plain identifiers, the bare-call reading.
    expect(kinds('offer theme')).toEqual(['IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_END']);
    expect(kinds('accept locale')).toEqual(['IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_END']);
    // Inside a component body: real tokens.
    const inside = kinds('C = component\n  offer theme := 1\n  accept locale\n  render\n    div "x"');
    expect(inside).toContain('OFFER');
    expect(inside).toContain('ACCEPT');
    // Inside the extends form too (its opening line carries COMPONENT).
    expect(kinds('C = component extends button\n  offer theme := 1\n  render\n    button "x"')).toContain('OFFER');
  });

  test('offer inside a nested block of a component parses only as a body line (grammar rejects elsewhere)', () => {
    parseFails('C = component\n  save = ->\n    offer theme := 1\n  render\n    div "x"');
  });

  test('an earlier CLOSED component never poisons later code — offer/accept stay identifiers outside every component body', () => {
    // A component frame closes with its block, so an earlier component
    // must not turn ordinary identifiers into keywords for the rest of
    // the file.
    const componentFirst = 'A = component\n  x := 1\n  render\n    div "a"\n\nhandleRequest = (req) ->\n  accept = req.headers.accept\n';
    expect(compile(componentFirst).code).toContain('(accept = req.headers.accept);');
    // Param and function-body positions after a component.
    expect(compile('A = component\n  x := 1\n  render\n    div "a"\n\nnegotiate = (offer) ->\n  offer + 1\n').code)
      .toContain('negotiate = function(offer)');
    // Class methods after a component.
    expect(compile('A = component\n  x := 1\n  render\n    div "a"\n\nclass Broker\n  take: (accept) ->\n    accept\n').code)
      .toContain('take(accept)');
    // Module level after a component: the bare-call reading.
    expect(compile('A = component\n  x := 1\n  render\n    div "a"\naccept "plain"\n').code)
      .toContain('accept("plain");');
    // ORDER-INDEPENDENCE: the same program compiles with the function
    // above or below the component, to the same function bytes.
    const functionFirst = 'handleRequest = (req) ->\n  accept = req.headers.accept\n\nA = component\n  x := 1\n  render\n    div "a"\n';
    const fnBytes = (code) => code.match(/handleRequest = function[\s\S]*?\n\};/)[0];
    expect(fnBytes(compile(componentFirst).code)).toBe(fnBytes(compile(functionFirst).code));
    // Inside a LATER component in the same file they are still keywords.
    const twoComponents = 'A = component\n  x := 1\n  render\n    div "a"\n\nB = component\n  offer theme := 1\n  render\n    div "b"\n';
    expect(compile(twoComponents).code).toContain("setContext('theme', this.theme);");
  });

  test('the offer/accept sexpr is \'s exact shape', () => {
    const r = parser.parse('C = component\n  offer theme := 1\n  accept locale\n  render\n    div "x"');
    expect(r.diagnostics).toEqual([]);
    const body = r.sexpr[2][3][3]; // program → assign → component → block
    expect(JSON.stringify(body[2])).toBe('["offer",{},["state",{},["name",{},"theme"],["num",{},"1"]]]');
    expect(JSON.stringify(body[3])).toBe('["accept",{},["name",{},"locale"],["none",{}]]');
  });

  test('render scan context: tight #word is id syntax, spaced # word stays a comment', () => {
    const { code } = compile('C = component\n  render\n    div#main "x"\n');
    expect(code).toContain("this._el0.id = 'main';");
    // A line-start tight #word mints an implicit div with that id.
    const idLine = compile('C = component\n  render\n    #main\n      "kid"\n').code;
    expect(idLine).toContain("this._el0.id = 'main';");
    // Spaced # is a comment — inside render bodies too.
    const commented = compile('C = component\n  render\n    div "x" # a note\n').code;
    expect(commented).toContain('createTextNode("x")');
    expect(commented).not.toContain('a note');
  });

  test('render scan context: hyphenated class chains are ONE class name', () => {
    const { code } = compile('C = component\n  render\n    .counter-display "x"\n');
    expect(code).toContain("this._el0.className = 'counter-display';");
  });

  test('a #id merged into a CLASS segment splits back out ', () => {
    const { code } = compile('C = component\n  render\n    div.card#main "x"\n');
    expect(code).toContain("this._el0.id = 'main';");
    expect(code).toContain("this._el0.className = 'card';");
  });

  test('a line-leading dot inside render is a new element, never a chain continuation', () => {
    const { code } = compile('C = component\n  render\n    .card\n      "kid"\n');
    expect(code).toContain("document.createElement('div')");
    expect(code).toContain("this._el0.className = 'card';");
  });

  test('the event-modifier spelling rejects, showing the handler form', () => {
    lexFails('C = component\n  save = -> 1\n  render\n    button @click.prevent: @save\n', /event modifiers are not supported.*preventDefault/s);
  });

  test('`<=>` lexes as ONE token and rewrites to the `__bind_x__:` pair inside render; elsewhere it stays a loud parse rejection', () => {
    // Outside render the BIND token survives the rewrite — no grammar
    // home, so it rejects at parse.
    expect(kinds('a <=> b')).toContain('BIND');
    parseFails('a <=> b');
    // Inside render the rewrite renames the attribute key in place.
    const toks = tokenize('C = component\n  name := ""\n  render\n    input value <=> name\n').tokens;
    expect(toks.some((t) => t.value === '__bind_value__')).toBe(true);
    expect(toks.some((t) => t.kind === 'BIND')).toBe(false);
    // A non-pair left neighbor keeps the BIND token — loud at parse.
    parseFails('C = component\n  name := ""\n  render\n    input "v" <=> name\n');
  });

  test('a component body requires an INDENT block; the bare keyword rejects at parse', () => {
    parseFails('Card = component');
    parseFails('x = render');
  });

  test('the header scan is line-bounded: a `;`-separated statement after a component header line never credits it', () => {
    // `B = component` must sit alone on its header line (the grammar
    // wants INDENT next); a `;`-joined statement whose own block
    // follows is a DIFFERENT header — its offer/accept stay
    // identifiers.
    const src = 'x = 1; helper = (accept) ->\n  accept + 1\n';
    expect(compile(src).code).toContain('helper = function(accept)');
  });

  test('`offer` inside a component METHOD is a parse rejection ', () => {
    parseFails('C = component\n  save = ->\n    offer 1\n  render\n    div "x"');
  });
});

describe('typed and optional props', () => {
  test('`@size: number` is a REQUIRED typed prop — \'s lowering, the annotation recorded for M12-E', () => {
    const { code } = compile('C = component\n  @size: number\n  render\n    div "x"\n');
    expect(code).toContain("static __props = ['size'];");
    expect(code).toContain('this.size = __state(__given.__bind_size__ ?? __given.size);');
  });

  test('`@size: number = 5` is a typed plain PUBLIC field; `@size: number := 5` a typed state prop', () => {
    expect(compile('C = component\n  @size: number = 5\n  render\n    div "x"\n').code)
      .toContain('this.size = __given.size ?? 5;');
    expect(compile('C = component\n  @size: number := 5\n  render\n    div "x"\n').code)
      .toContain('this.size = __state(__given.__bind_size__ ?? __given.size ?? 5);');
  });

  test('a PRIVATE bare typed line has no member reading and rejects ', () => {
    emitFails('C = component\n  size: number\n  render\n    div "x"\n', /matches no category/);
  });

  test('`@name? := "anon"` — an optional prop WITH a default: \'s exact lowering, the marker recorded side-band', () => {
    const src = 'C = component\n  @name? := "anon"\n  render\n    div "x"\n';
    const { code } = compile(src);
    expect(code).toContain('this.name = __state(__given.__bind_name__ ?? __given.name ?? "anon");');
    expect(code).toContain("static __props = ['name'];");
    // The marker's span reaches RoleStore (the side-band role —
    //  type story reads it).
    const r = parser.parse(src);
    const out = emit(r, { source: src });
    const decl = r.sexpr[2][3][3][2];
    const id = out.stores.idOf(decl);
    const role = out.stores.role(id, 'optionalMarker');
    expect(role).not.toBeNull();
    expect(src.slice(role.sourceStart, role.sourceEnd)).toBe('?');
  });

  test('the OPT_MARKER lexing never disturbs the postfix existence check', () => {
    expect(compile('x = 1\ny = x?\n').code).toContain('y = x != null;');
    expect(compile('x = 1\nif x?\n  f()\n').code).toContain('if (x != null) {');
    // Comparison and arrow continuations keep the existence reading.
    expect(compile('x = 1\nz = x? == true\n').code).toContain('z = (x != null) === true;');
    // A declaration-operator continuation mints the marker instead —
    // `empty? = 1` is the optional-marked plain assignment (
    // parity: the marker is metadata there too).
    expect(compile('empty? = 1').code).toContain('empty = 1;');
  });

  test('the optional marker rides every member operator: `? =`, `? ~=`, `? =!` lower as the unmarked forms , marker recorded', () => {
    expect(compile('C = component\n  @name? = 1\n  render\n    div "x"\n').code)
      .toContain('this.name = __given.name ?? 1;');
    expect(compile('C = component\n  @name? =! 1\n  render\n    div "x"\n').code)
      .toContain('this.name = __given.name ?? 1;');
    expect(compile('C = component\n  x := 1\n  @big? ~= x * 2\n  render\n    div "x"\n').code)
      .toContain('this.big = __computed(() => (this.x.value * 2));');
    // The marker's span records on each declaration node.
    const src = 'C = component\n  @name? =! 1\n  render\n    div "x"\n';
    const r = parser.parse(src);
    const out = emit(r, { source: src });
    const decl = r.sexpr[2][3][3][2];
    const role = out.stores.role(out.stores.idOf(decl), 'optionalMarker');
    expect(role).not.toBeNull();
    expect(src.slice(role.sourceStart, role.sourceEnd)).toBe('?');
  });

  test('the three-way combination `@name?: T <op> v` — marker + annotation + operator, every -legal cell, both spellings', () => {
    // The optional marker admits a TYPE annotation before the
    // operator; each cell lowers exactly like its untyped optional
    //.
    expect(compile('C = component\n  @name?: string := "anon"\n  render\n    div "x"\n').code)
      .toContain('this.name = __state(__given.__bind_name__ ?? __given.name ?? "anon");');
    // The spaced spelling is the same program.
    expect(compile('C = component\n  @name? : string := "anon"\n  render\n    div "x"\n').code)
      .toContain('this.name = __state(__given.__bind_name__ ?? __given.name ?? "anon");');
    expect(compile('C = component\n  @name?: string = "anon"\n  render\n    div "x"\n').code)
      .toContain('this.name = __given.name ?? "anon";');
    expect(compile('C = component\n  x := 1\n  @big?: number ~= x * 2\n  render\n    div "x"\n').code)
      .toContain('this.big = __computed(() => (this.x.value * 2));');
    expect(compile('C = component\n  @max?: number =! 10\n  render\n    div "x"\n').code)
      .toContain('this.max = __given.max ?? 10;');
    // Bodiless: an optional TYPED prop.
    expect(compile('C = component\n  @label?: string\n  render\n    div "x"\n').code)
      .toContain('this.label = __state(__given.__bind_label__ ?? __given.label);');
  });

  test('the three-way combination records BOTH side-band roles — optionalMarker and annotation (M12-E reads the pair)', () => {
    const src = 'C = component\n  @name?: string := "anon"\n  render\n    div "x"\n';
    const r = parser.parse(src);
    const out = emit(r, { source: src });
    const decl = r.sexpr[2][3][3][2];
    const id = out.stores.idOf(decl);
    const marker = out.stores.role(id, 'optionalMarker');
    expect(marker).not.toBeNull();
    expect(src.slice(marker.sourceStart, marker.sourceEnd)).toBe('?');
    const annotation = out.stores.role(id, 'annotation');
    expect(annotation).not.toBeNull();
    expect(src.slice(annotation.sourceStart, annotation.sourceEnd)).toBe(': string');
    // Sexpr stays the unmarked/untyped shape.
    expect(JSON.stringify(decl)).toBe('["state",{},[".",{},"this",["name",{},"name"]],["string",{},"\\"anon\\""]]');
  });

  test('the widened `?:` minting never disturbs existence-adjacent shapes', () => {
    // Postfix existence with a following comparison/ternary spelling.
    expect(compile('x = 1\ny = x?\n').code).toContain('y = x != null;');
    expect(compile('x = 1\nz = x? == true\n').code).toContain('z = (x != null) === true;');
    // A tight `?` before a colon in a VALUE position has no
    // declaration reading — loud either way (was loud before).
    parseFails('x = 1\ny = x? : 2');
    // Spaced ternaries are untouched.
    expect(compile('a = 1\nb = if a then 2 else 3\n').code).toContain('b = a ? 2 : 3;');
  });

  test('`@items: Array<number>` lowers as a required typed prop — generic type text is legal here', () => {
    expect(compile('C = component\n  @items: Array<number>\n  render\n    div "x"\n').code)
      .toContain('this.items = __state(__given.__bind_items__ ?? __given.items);');
  });
});

// ════════════════════════════════════════════════════════════════════
// The member model
// ════════════════════════════════════════════════════════════════════

describe('the member model: _init lowering and member unwrap', () => {
  const SRC = `Counter = component
  count := 0
  @label
  @opt?
  @step := 1
  limit =! 100
  note = "plain"
  total ~= count * 2
  onClick = (e) ->
    count += step
  beforeMount = ->
    console.log note
  ~> console.log count
  offer theme := "dark"
  accept locale from Locale
  render
    div "x"
Locale = component
  offer locale := "en"
  render
    div "x"
`;

  test('the core seven-spelling lowering: source-order init, offers next, effects last, static __props', () => {
    const { code } = compile(SRC);
    expect(code).toContain("static __props = ['label', 'opt', 'step'];");
    const init = code.slice(code.indexOf('_init(__given) {'), code.indexOf('onClick(e)'));
    const lines = init.split('\n').map((l) => l.trim()).filter((l) => l && l !== '}' && !l.startsWith('_init'));
    // Value members initialize in SOURCE ORDER (a plain member reads a
    // state declared above it; traces log as written); offers register
    // after the values; effects start last.
    expect(lines).toEqual([
 'this.count = __state(0);',
 'this.label = __state(__given.__bind_label__ ?? __given.label);',
 'this.opt = __state(__given.__bind_opt__ ?? __given.opt);',
 'this.step = __state(__given.__bind_step__ ?? __given.step ?? 1);',
 'this.limit = 100;',
 'this.note = "plain";',
 'this.total = __computed(() => (this.count.value * 2));',
 'this.theme = __state("dark");',
      "this.locale = getContext(Locale, 'locale');",
      "setContext('theme', this.theme);",
 '__effect(() => { return console.log(this.count.value); });',
    ]);
  });

  test('member reads/writes rewrite: reactive → this.x.value, plain → this.x; methods emit as class methods', () => {
    const { code } = compile(SRC);
    expect(code).toContain('onClick(e) {\n    return (this.count.value += this.step.value);\n  }');
    expect(code).toContain('beforeMount() {\n    return console.log(this.note);\n  }');
  });

  test('this-member chains unwrap at the member link (`@user.name` → this.user.value.name)', () => {
    const { code } = compile('C = component\n  user := { name: "a" }\n  greet = ->\n    @user.name\n  render\n    div "x"');
    expect(code).toContain('return this.user.value.name;');
  });

  test('locals and params shadow members; members shadow module reactive names', () => {
    const { code } = compile(`mcount := 1
C = component
  count := 0
  probe = (count) ->
    count + 1
  local = ->
    x = count
    mcount = 4
    x
  render
    div "x"
`);
    // The param shadows the member.
    expect(code).toContain('probe(count) {\n    return (count + 1);\n  }');
    // A member read assigns into a fresh local; a module reactive name
    // writes its container's .value.
    expect(code).toContain('x = this.count.value;');
    expect(code).toContain('mcount.value = 4;');
  });

  test('object shorthand expands member reads ({count} → {count: this.count.value})', () => {
    const { code } = compile('C = component\n  count := 0\n  snap = ->\n    { count }\n  render\n    div "x"');
    expect(code).toContain('return {count: this.count.value};');
  });

  test('thin arrows force FAT inside component bodies (\'s rule — `this` stays the instance)', () => {
    const { code } = compile('C = component\n  count := 0\n  make = ->\n    -> count\n  render\n    div "x"');
    expect(code).toContain('return (() => this.count.value);');
    expect(code).not.toContain('function()');
  });

  test('a generator thin arrow inside a component rejects (no generator arrows in JS)', () => {
    emitFails('C = component\n  make = ->\n    g = ->\n      yield 1\n    g\n  render\n    div "x"',
      /generator arrow cannot sit inside a component body/);
  });

  test('a multi-statement computed block is its own scope (hoists, implicit return)', () => {
    const { code } = compile('C = component\n  a := 1\n  big ~=\n    b = a * 10\n    b + 1\n  render\n    div "x"');
    expect(code).toContain('this.big = __computed(() => {\n      let b = this.a.value * 10;\n      return (b + 1);\n    });');
  });

  test('colon-method groups categorize (`save: (e) ->` spelling), hooks included', () => {
    const { code } = compile('C = component\n  x := 1\n  double: (v) ->\n    v * 2\n  mounted: ->\n    console.log @double(x)\n  render\n    div "x"');
    expect(code).toContain('double(v)');
    expect(code).toContain('mounted()');
    expect(code).toContain('this.double(this.x.value)');
  });

  test('void methods (`save! = ->`, `fn!: ->`) suppress the implicit return', () => {
    const { code } = compile('C = component\n  count := 0\n  bump! = ->\n    count += 1\n  render\n    div "x"');
    expect(code).toContain('bump() {\n    this.count.value += 1;\n    return;\n  }');
  });

  test('async methods and awaiting effects carry async', () => {
    const { code } = compile('C = component\n  load = ->\n    await fetch("/x")\n  ~> await fetch("/y")\n  render\n    div "x"');
    expect(code).toContain('async load()');
    expect(code).toContain('__effect(async () => { return await fetch("/y"); });');
  });

  test('an effect returns its tail as the cleanup only when the tail produces one — the same rule in a component and at module level', () => {
    // A call (its result is the handle), a function or a read returns;
    // a statement tail — an assignment, an if — returns nothing.
    const comp = compile('C = component\n  ~> setup()\n  render\n    div "x"').code;
    expect(comp).toContain('__effect(() => { return setup(); });');
    expect(compile('~> setup()').code).toContain('__effect(() => { return setup(); });');
    expect(compile('w = {}\n~> w.h = -> 1').code).toContain('__effect(() => { (w.h = function() {');
    expect(compile('w = {}\nC = component\n  ~> w.h = -> 1\n  render\n    div "x"').code).toContain('__effect(() => { (w.h = () => 1); });');
  });

  test('a component with no render emits no _create/_setup; `render null` returns null', () => {
    const bare = compile('C = component\n  count := 0\n').code;
    expect(bare).not.toContain('_create');
    const nul = compile('C = component\n  render null\n').code;
    expect(nul).toContain('_create() {\n    return null;\n  }');
  });

  test('the declaration name threads into data-part through assignment and export', () => {
    expect(compile('Card = component\n  render\n    div "x"\n').code)
      .toContain("setAttribute('data-part', 'Card')");
    expect(compile('export Card = component\n  render\n    div "x"\n').code)
      .toContain("setAttribute('data-part', 'Card')");
  });

  test('a statement-position anonymous component groups (valid JS at statement start)', () => {
    const { code } = compile('component\n  count := 0\n');
    expect(code).toMatch(/^\(class extends __Component \{/);
    expect(() => new Function(code)).not.toThrow();
  });
});

// ════════════════════════════════════════════════════════════════════
// The parse-time defect layer — positioned negatives
// ════════════════════════════════════════════════════════════════════

describe('the defect layer: every silent  class rejects loudly, positioned', () => {
  test('#121: a body statement matching no category rejects ', () => {
    emitFails('C = component\n  console.log "probe"\n  render\n    div "x"', /matches no category/s);
    // PRIMITIVE body lines (no NodeStore row) position from their
    // neighbors' recorded spans — the caret lands on the offending
    // line, never the component head.
    const src = 'C = component\n  x := 1\n  "note"\n  render\n    div "x"';
    const err = emitFails(src, /matches no category/);
    expect(src.slice(err.start, err.end)).toBe('"note"');
    const err2 = emitFails('C = component\n  42\n  render\n    div "x"', /matches no category/);
    expect('C = component\n  42\n  render\n    div "x"'.slice(err2.start, err2.end)).toBe('42');
    emitFails('C = component\n  if true\n    console.log "x"\n  render\n    div "x"', /matches no category/);
    emitFails('C = component\n  import "./x.js"\n  render\n    div "x"', /matches no category/);
    // Type declarations have no member reading either.
    emitFails('C = component\n  type T = number\n  render\n    div "x"', /matches no category/);
  });

  test('#122: a duplicate render block rejects, positioned at the second', () => {
    const err = emitFails('C = component\n  render\n    div "first"\n  render\n    span "second"',
      /duplicate render block/s);
    const src = 'C = component\n  render\n    div "first"\n  render\n    span "second"';
    expect(src.slice(err.start, err.end)).toContain('span "second"');
  });

  test('#123: duplicate member names reject across ALL kinds', () => {
    emitFails('C = component\n  count := 0\n  count ~= 5\n  render\n    div "x"', /duplicate component member 'count'/s);
    emitFails('C = component\n  save = -> 1\n  save := 0\n  render\n    div "x"', /duplicate component member 'save'/);
    emitFails('Root = component\n  offer x := 1\n  render\n    div "x"\nC = component\n  x := 0\n  accept x from Root\n  render\n    div "x"', /duplicate component member 'x'/);
    emitFails('C = component\n  @flag\n  flag = 1\n  render\n    div "x"', /duplicate component member 'flag'/);
    emitFails('C = component\n  mounted = -> 1\n  mounted = -> 2\n  render\n    div "x"', /duplicate component member 'mounted'/);
  });

  test('runtime-owned instance fields reject across member kinds while helper names stay legal', () => {
    for (const name of ['_state', '_frame', '_parent', '_children', '_root', '_nodes', '_boundCache']) {
      emitFails(`C = component\n  ${name} := 1\n  render null`, /collides with component runtime state/);
    }
    emitFails('C = component\n  _root <~ @stash.root\n  render null', /collides with component runtime state/);
    expect(compile('C = component\n  _style = -> "ok"\n  render null').code)
      .toContain('_style()');
  });

  test('the generated-lifecycle namespace: a member named _init/_create/_setup/create_block_N rejects', () => {
    // A same-named member would become a DUPLICATE class method — JS
    // keeps the last, silently replacing the generated machinery.
    emitFails('C = component\n  _init = -> 1\n  render\n    div "x"', /member '_init' collides with the generated lifecycle machinery/);
    emitFails('C = component\n  _create = -> 1\n  render\n    div "x"', /member '_create' collides/);
    emitFails('C = component\n  _setup := 0\n  render\n    div "x"', /member '_setup' collides/);
    emitFails('C = component\n  create_block_0 = -> 1\n  render\n    div "x"', /member 'create_block_0' collides/);
  });

  test("the runtime API namespace: a member named mount/unmount rejects in BOTH modes (the GPT addendum, F2)", () => {
    // Such a member silently shadowed the prototype API in JS mode
    // (the machinery calls mount/unmount on every instance —
    // the unmount cascade would invoke the user's member), and the
    // typed artifacts declared the name twice (TS2300/TS2416 over
    // the whole component). The runtime already rejected declared
    // PROPS of these names at construction; the compile rejection
    // closes the private-member half of the same hazard.
    // `_bound` is the method-as-value read every component emits.
    for (const name of ['mount', 'unmount', '_bound']) {
      emitFails(`C = component\n  ${name} := 1\n  render\n    div "x"`, /collides with the component runtime API/);
      emitFails(`C = component\n  ${name} = (x) -> x\n  render\n    div "x"`, /collides with the component runtime API/);
      // The face path rejects identically (JS mode is emitFails above).
      expect(() => compile(`C = component\n  ${name} := 1\n  render\n    div "x"`, { runtimeDelivery: 'none', face: 'ts' }))
        .toThrow(/collides with the component runtime API/);
    }
  });

  test('a component name bound TWICE at module scope rejects)', () => {
    // Main compiled the rebinding silently (the second class wins;
    // instances of the first keep the old identity) and the typed
    // artifacts would merge two same-named companion interfaces —
    // loud beats both, in BOTH modes.
    const src = 'X = component\n  n := 1\nX = component\n  m := 2\nconsole.log X';
    emitFails(src, /component 'X' is bound more than once at module scope/);
    expect(() => compile(src, { runtimeDelivery: 'none', face: 'ts' })).toThrow(/bound more than once at module scope/);
    // Distinct FUNCTION scopes never collide — their bindings never
    // reach the module surface.
    expect(() => compile('f = ->\n  C = component\n    n := 1\n  C\ng = ->\n  C = component\n    m := 2\n  C\nconsole.log f, g', { runtimeDelivery: 'none' })).not.toThrow();
    // Export + plain rebinding rejects one step earlier and for a
    // wider reason: an exported binding lowers to `export const`, so
    // the second statement is a write to a const whatever its value
    // is — the component-name rule never gets to speak.
    emitFails('export X = component\n  n := 1\nX = component\n  m := 2', /cannot assign to exported 'X'/);
  });

  test("a user-SPELLED __bind_ key rejects — the compiler's two-way channel has ONE spelling (`<=>`)", () => {
    emitFails('C = component\n  sel := ""\n  render\n    input type: "text", __bind_value__: sel',
      /'__bind_…__:' is the compiler's two-way-binding channel/);
    emitFails('Chip = component\n  @size := 1\n  render\n    span "s"\nC = component\n  n := 2\n  render\n    div\n      Chip __bind_size__: n',
      /'__bind_…__:' is the compiler's two-way-binding channel/);
    // The `<=>` spelling itself still compiles — the MINTED key's
    // recorded span spells the user's own word (`size`), so the
    // span discrimination never catches the rewrite: the child bind
    // emits the `__bind_size__:` ctor key, the element bind its
    // listener pair.
    expect(compile('Chip = component\n  @size := 1\n  render\n    span "s"\nC = component\n  n := 2\n  render\n    div\n      Chip size <=> n', { runtimeDelivery: 'none' }).code)
      .toContain('__bind_size__: this.n');
    expect(compile('C = component\n  sel := ""\n  render\n    input type: "text", value <=> sel', { runtimeDelivery: 'none' }).code)
      .toContain("addEventListener('input'");
  });

  test('#127: offer of a non-declaration rejects ', () => {
    emitFails('C = component\n  offer console.log("hi")\n  render\n    div "x"', /offer takes a state declaration/s);
    emitFails('C = component\n  offer 42\n  render\n    div "x"', /offer takes a state declaration/);
  });

  test('#140: a bound effect in a component body rejects ', () => {
    emitFails('C = component\n  h ~> console.log 1\n  render\n    div "x"', /bound effect.*no component-body reading/s);
  });

  test('a lifecycle hook with a non-function value rejects ', () => {
    emitFails('C = component\n  mounted = 5\n  render\n    div "x"', /lifecycle hook 'mounted' takes a function value/);
  });

  test('load is a lifecycle hook: a non-function value rejects', () => {
    emitFails('C = component\n  load = 5\n  render\n    div "x"', /lifecycle hook 'load' takes a function value/);
  });

  test("load's unannotated params type as the route's params and query", () => {
    const { code } = compile('C = component\n  load: (params, query) -> query.tab\n  render\n    div "x"', { runtimeDelivery: 'none', face: 'ts' });
    expect(code).toContain('load(params: Record<string, string>, query: Record<string, string>)');
  });

  test('member declarations with pattern targets reject', () => {
    emitFails('C = component\n  [a, b] := pair()\n  render\n    div "x"', /takes a plain name or '@name'/);
    emitFails('C = component\n  [c, d] = pair()\n  render\n    div "x"', /matches no category/);
  });

  test('a state initializer cannot await (construction is synchronous)', () => {
    emitFails('C = component\n  data := await load()\n  render\n    div "x"', /state initializer cannot await/);
  });

  test('`component extends <Component>`: rest spreads into the first class-scope construction of the host, which binds as the instance', () => {
    const code = compile('Base = component extends div\n  render\n    div\n      slot\nSub = component extends Base\n  @tone := "a"\n  render\n    Base data-tone: tone\n      slot\n').code;
    expect(code).toContain("static __extends = 'Base';");
    // The bare reactive member passes its container (the sharing contract), after the spread.
    expect(code).toContain('new Base({ ...this._rest, "data-tone": this.tone, children: this.children })');
    // The host binds as the instance rest writes route through, owning the keys its line passes.
    expect(code).toContain('children: this.children }), null, undefined, ["data-tone"]);');
    // No explicit props and no projection: the spread is the whole object.
    const bare = compile('Base = component extends div\n  render\n    div\n      slot\nSub = component extends Base\n  render\n    Base\n').code;
    expect(bare).toContain('new Base({ ...this._rest })');
    expect(bare).toContain('new Base({ ...this._rest }), null, undefined, []);');
    // An imported host binds the same way.
    const imported = compile("import { Base } from './base.rip'\nSub = component extends Base\n  render\n    Base\n      slot\n").code;
    expect(imported).toContain("static __extends = 'Base';");
  });

  test('`component extends` takes an HTML tag or a component this module binds — anything else rejects', () => {
    emitFails('Sub = component extends Nope\n  render\n    div "s"\n', /takes an HTML tag or a component bound in this module.*'Nope' is neither/s);
    emitFails('Sub = component extends Sub\n  render\n    Sub\n', /cannot extend itself/);
  });

  test('`component extends <Component>` whose render never constructs the host at CLASS SCOPE rejects — rest props would land nowhere', () => {
    emitFails('Base = component\n  render\n    div "b"\nSub = component extends Base\n  render\n    div "s"\n',
      /never constructs a 'Base' at class scope/);
    emitFails('Base = component\n  render\n    div "b"\nSub = component extends Base\n  vis := true\n  render\n    div\n      if vis\n        Base\n',
      /never constructs a 'Base' at class scope/);
  });

  test('`component extends <tag>` whose render never creates the tag at CLASS SCOPE rejects — rest props would land nowhere ()', () => {
    emitFails('C = component extends button\n  render\n    div "x"', /never creates a '<button>' element at class scope/);
    // ... including through factories only (the old runtime binds class scope only).
    emitFails('C = component extends button\n  vis := true\n  render\n    div\n      if vis\n        button "x"',
      /never creates a '<button>' element at class scope/);
    // A NESTED class-scope element binds (the rule — first match at
    // any depth, not just the render root).
    const { code } = compile('C = component extends button\n  render\n    div\n      p\n        button "deep"\n');
    expect(code).toContain('this._inheritedEl = this._el2;');
  });

  test('an extends component cannot declare a member named `rest` — the rest view owns the name', () => {
    emitFails('C = component extends button\n  rest := 1\n  render\n    button "x"', /cannot declare a member named 'rest'/);
  });

  test('an extends component reaches the rest view only as `@rest` — bare `rest` is provided, not declared', () => {
    // A read in render, a read in a method, and a write: every bare
    // spelling rejects, positioned, and names the sigil form.
    emitFails('C = component extends button\n  render\n    button title: rest.class', /spell it `@rest`/);
    emitFails('C = component extends button\n  go: -> p rest.class\n  render\n    button "x"', /spell it `@rest`/);
    emitFails('C = component extends button\n  go: -> rest = 1\n  render\n    button "x"', /spell it `@rest`/);
    // A local the author binds as `rest` is their own name: it shadows
    // the view and stays bare.
    const { code } = compile('C = component extends button\n  go: (rest) -> p rest\n  render\n    button "x"\n');
    expect(code).toContain('p(rest)');
    // Outside `extends` there is no view to reach: bare `rest` is an
    // ordinary free name, untouched.
    const plain = compile('C = component\n  go: -> p rest\n  render\n    div "x"\n');
    expect(plain.code).toContain('p(rest)');
  });

  test('the rest view is never assigned — every write shape through `@rest` rejects, positioned', () => {
    const H = 'C = component extends button\n  go: -> ';
    const T = '\n  render\n    button "x"';
    // The member itself, chains rooted at it (dot, index, optional),
    // compound and update forms, and a destructuring pattern that
    // reaches it: one rule, one message.
    for (const w of ['@rest = {}', "@rest.title = 't'", '@rest.a.b = 1', "@rest['title'] = 1", "@rest?.title = 't'",
      "@rest.title += 't'", '@rest.count++', "@rest.title ?= 't'", '[@rest.title] = [1]']) {
      emitFails(H + w + T, /never assigned/);
    }
    // Reads stay open, and a NON-extends component's own `rest` member
    // is an ordinary member: the rule keys on the synthesized view.
    const { code } = compile('C = component extends button\n  render\n    button title: @rest.title\n');
    expect(code).toContain('this.rest.value.title');
    const own = compile('C = component\n  rest := {}\n  go: -> @rest.x = 1\n  render\n    div "x"\n');
    expect(own.code).toContain('this.rest.value.x = 1');
  });

  test('render/offer/accept outside a component body reject with \'s rule', () => {
    emitFails('render\n  div.card\n    "x"', /render blocks can only be used inside a component/);
    emitFails('x = render div "hi"', /render blocks can only be used inside a component/);
  });
});

// ════════════════════════════════════════════════════════════════════
// The static render DSL
// ════════════════════════════════════════════════════════════════════

describe('the static render DSL: emission pins', () => {
  test('elements, ids, classes, attributes, hyphenated keys, text', () => {
    const { code } = compile(`P = component
  active := true
  render
    .card
      div#main "id kid"
      p class: "static"
      section data-open: true, data-my-thing: "x"
      article data-lucide: "search"
      div style: "color: red", innerHTML: "<b>x</b>"
      = active
      "literal"
`);
    expect(code).toContain("document.createElement('div')");
    expect(code).toContain("this._el1.id = 'main';");
    expect(code).toContain('this._el2.className = "static";');
    expect(code).toContain(`this._el3.setAttribute('data-open', true);`);
    expect(code).toContain(`this._el3.setAttribute('data-my-thing', "x");`);
    expect(code).toContain(`this._el4.setAttribute('data-lucide', "search");`);
    expect(code).toContain(`{ const __v = "color: red"; __style(this._el5, __v); }`);
    expect(code).toContain('this._el5.innerHTML = "<b>x</b>";');
    expect(code).toContain('__effect(() => { this._t1.data = this.active.value ?? \'\'; });');
    expect(code).toContain('createTextNode("literal")');
    expect(code).toContain("this._el0.className = 'card';");
  });

  test('the __clsx dynamic-class surface: line-start, tag-tail, class: values, selector merges', () => {
    const { code } = compile(`P = component
  active := true
  render
    .('grid', active && 'on')
    div.('x')
    div.base.('extra')
    p class: active && "cls"
`);
    expect(code).toContain(`__effect(() => { this._el1.className = __clsx("grid", (this.active.value && "on")); });`);
    expect(code).toContain(`__effect(() => { this._el2.className = __clsx("x"); });`);
    expect(code).toContain(`__effect(() => { this._el3.className = __clsx('base', "extra"); });`);
    expect(code).toContain(`__effect(() => { this._el4.className = __clsx((this.active.value && "cls")); });`);
  });

  test('boolean attributes fork: reactive → toggleAttribute effect; static → guarded setAttribute', () => {
    const { code } = compile('P = component\n  busy := false\n  render\n    button disabled: busy\n    input readonly: true, type: "text"\n');
    expect(code).toContain("__effect(() => { this._el1.toggleAttribute('disabled', !!this.busy.value); });");
    expect(code).toContain("if (true) this._el2.setAttribute('readonly', '');");
    expect(code).toContain(`this._el2.setAttribute('type', "text");`);
  });

  test('value/checked with reactive deps push as properties (one-way); a nullish value is the empty field', () => {
    const { code } = compile('P = component\n  name := ""\n  render\n    input type: "text", value: name\n');
    expect(code).toContain("__effect(() => { this._el0.value = this.name.value ?? ''; });");
  });

  test('a string or template value takes no empty-field fallback: it is never nullish, and `??` after one is TS2869', () => {
    const { code } = compile('P = component\n  zoom := 2\n  render\n    input type: "range", value: "#{zoom}"\n');
    expect(code).toContain('__effect(() => { this._el0.value = `${this.zoom.value}`; });');
    expect(code).not.toContain("?? ''");
  });

  test('a bare identifier that resolves to nothing sets the attribute it names', () => {
    // Legal idioms stay legal.
    expect(compile('P = component\n  render\n    form novalidate\n').code)
      .toContain(`setAttribute('novalidate', '')`);
    expect(compile('P = component\n  render\n    div hidden\n').code)
      .toContain(`setAttribute('hidden', '')`);
    expect(compile('P = component\n  render\n    input required\n').code)
      .toContain(`setAttribute('required', '')`);
    // The arm is TOTAL: whatever the word spells, the readings above it
    // having declined, it is the attribute it names. Emission asks
    // nothing about the vocabulary — that is the typed surface's
    // question (test/spawn/cli/check.test.js pins the diagnostic and
    // its wording) — because the untyped road answers no other name
    // question either: both lines below compile, and the FIRST is the
    // one that breaks at runtime.
    expect(compile('P = component\n  render\n    div\n      = someUndefinedName\n').code)
      .toContain('someUndefinedName');
    expect(compile('P = component\n  render\n    span countt\n').code)
      .toContain(`setAttribute('countt', '')`);
  });

  test('a bare word on its own line under an element is an attribute of that element, whatever it spells', () => {
    // The own-line road is the inline road's: the readings above the
    // attribute arm (an in-scope value, a tag, a component) declined,
    // so the word is the attribute it names — never a child element
    // built out of it.
    const { code } = compile('P = component\n  render\n    button\n      disabled\n      "Save"\n');
    expect(code).toContain(`this._el0.setAttribute('disabled', '')`);
    expect(code).not.toContain(`createElement('disabled')`);
    expect(code).toContain('createTextNode("Save")');
    expect(compile('P = component\n  render\n    form\n      novalidate\n').code)
      .toContain(`setAttribute('novalidate', '')`);
    // (`loop` alone is unreachable — the keyword claims the line at
    // parse; it takes the colon form.)
    const video = compile('P = component\n  render\n    video\n      muted\n      autoplay\n').code;
    expect(video).toContain(`setAttribute('muted', '')`);
    expect(video).toContain(`setAttribute('autoplay', '')`);
    // The arm is TOTAL here too. A word outside the vocabulary — a
    // misspelling, or a DOM property's camelCase — is the attribute it
    // spells and the typed surface's to reject (test/spawn/cli/
    // check.test.js pins the diagnostic and its wording); it is never
    // an element, which no face could see and which changes the DOM
    // tree. A non-hyphen word outside the tag tables names no custom
    // element either — the platform requires the hyphen.
    const camel = compile('P = component\n  render\n    button\n      readOnly\n      "Save"\n').code;
    expect(camel).toContain(`setAttribute('readOnly', '')`);
    expect(camel).not.toContain(`createElement('readOnly')`);
    const el = compile('P = component\n  render\n    div\n      spacer\n').code;
    expect(el).toContain(`setAttribute('spacer', '')`);
    expect(el).not.toContain(`createElement('spacer')`);
    // A tag word keeps its element reading (the tag reading sits above
    // the attribute arm on both roads — `title` is a tag before it is
    // a global attribute), and so does a component name.
    expect(compile('P = component\n  render\n    div\n      title\n').code)
      .toContain(`createElement('title')`);
    expect(compile('P = component\n  render\n    div\n      hr\n').code)
      .toContain(`createElement('hr')`);
    // An in-scope value shadows the attribute reading — the same
    // precedence the inline shorthand carries (a member named `open`
    // stays a live text read).
    const shadowed = compile('P = component\n  open := true\n  render\n    div\n      open\n').code;
    expect(shadowed).toContain('this._t0.data = this.open.value ?? \'\';');
    expect(shadowed).not.toContain(`setAttribute('open'`);
    // The colon form is untouched by the bare rule (static and
    // reactive lowerings pinned in the boolean-attributes fork above).
    expect(compile('P = component\n  render\n    button disabled: true\n').code)
      .toContain(`if (true) this._el0.setAttribute('disabled', '')`);
    // The TypeScript face lowers identically — the receiver
    // cast rides tsOnly regions (the strip gate holds byte identity),
    // and the NAME answers through the tag's typed surface.
    expect(compile('P = component\n  render\n    button\n      disabled\n', { face: 'ts' }).code)
      .toContain(`(this._el0 as __RipEl_button).setAttribute('disabled', '')`);
    // The ts face records the unknown name at the author's own bytes,
    // so the surface's complaint lands on the word — one word repeated
    // under two elements resolves to its OWN occurrence each time.
    const src = 'P = component\n  render\n    div\n      input\n        readOnly\n      input\n        readOnly\n';
    const rows = fullCompile(src, { face: 'ts', runtimeDelivery: 'none' }).intrinsics.filter((r) => r.kind === 'unknown-attr');
    expect(rows.map((r) => [src.slice(r.start, r.end), r.tag])).toEqual([['readOnly', 'input'], ['readOnly', 'input']]);
    expect(rows[0].start).toBeLessThan(rows[1].start);
    expect(rows[0].message).toBe("'readOnly' is not a known attribute of <input> — did you mean 'readonly'?");
  });

  test('a bare attribute word is a typed position: the ts face maps the word onto the emitted name and records the rows the pair road keeps', () => {
    // The bare word is a boolean-attribute position exactly as `name: true`
    // is, so the editor must answer at it: the word's span claims the
    // emitted name literal (the position the editor maps through), and
    // an attribute row carries the type the road admits — presence,
    // outright, for a boolean name; the instantiated call's value type for
    // any other. A name outside the vocabulary keeps its re-wording row
    // BEHIND the attribute row, so the word hovers as the pair road's
    // rejected key does and the diagnostic reads the re-wording.
    const src = 'P = component\n  render\n    video\n      controls: true\n      playsinline\n    input\n      name\n    input\n      readOnly\n';
    const out = fullCompile(src, { face: 'ts', runtimeDelivery: 'none', sourceMap: true });
    // The bytes on both faces: the bare line carries no value, so no
    // `satisfies` rides — the name alone checks, against the tag's union.
    expect(out.code).toContain("if (true satisfies boolean | undefined) (this._el1 as __RipEl_video).setAttribute('controls', '');");
    expect(out.code).toContain("(this._el1 as __RipEl_video).setAttribute('playsinline', '');");
    expect(out.code).toContain("(this._el3 as __RipEl_input).setAttribute('readOnly', '');");
    const js = fullCompile(src, { runtimeDelivery: 'none' }).code;
    expect(js).toContain("this._el1.setAttribute('playsinline', '');");
    expect(js).toContain("this._el3.setAttribute('readOnly', '');");
    const rows = out.intrinsics.filter((r) => r.kind === 'attr' || r.kind === 'unknown-attr');
    expect(rows.map((r) => [r.kind, src.slice(r.start, r.end), r.type ?? null])).toEqual([
      ['attr', 'controls', 'boolean | undefined'],
      ['attr', 'playsinline', 'boolean | undefined'],
      ['attr', 'name', null],
      ['attr', 'readOnly', null],
      ['unknown-attr', 'readOnly', null],
    ]);
    // A row without a type points at the instantiated call the editor
    // reads the value type off.
    for (const r of rows.filter((r) => r.kind === 'attr' && r.type === undefined)) {
      expect(out.code.slice(r.gen, r.gen + 'setAttribute'.length)).toBe('setAttribute');
    }
    expect(rows[4].message).toBe("'readOnly' is not a known attribute of <input> — did you mean 'readonly'?");
    // The mapping: each generated name literal maps to its own bare word
    // (the exact row stands inside the quotes, as a pair key's does).
    const gen = out.code.split('\n');
    const named = decodeMappings(out.map.mappings).filter((m) => m.nameIndex != null)
      .map((m) => [gen[m.genLine].slice(m.genCol), m.srcLine, m.srcCol]);
    const landing = (text) => {
      const hits = named.filter(([g]) => g.startsWith(text));
      expect(hits).toHaveLength(1);
      return hits[0].slice(1);
    };
    expect(landing("playsinline'")).toEqual([4, 6]);
    expect(landing("name'")).toEqual([6, 6]);
    expect(landing("readOnly'")).toEqual([8, 6]);
    // The JS face claims nothing: the records and the map are the ts face's.
    expect(fullCompile(src, { runtimeDelivery: 'none' }).intrinsics.filter((r) => r.kind === 'attr')).toEqual([]);
    // The pair road's boolean key keeps the same two rows for a boolean
    // name the tag does not take, under both of its lowerings.
    const pair = 'P = component\n  live := true\n  render\n    span\n      span disabled: true\n      span disabled: @live\n';
    const pairRows = fullCompile(pair, { face: 'ts', runtimeDelivery: 'none' }).intrinsics
      .filter((r) => r.kind === 'attr' || r.kind === 'unknown-attr');
    expect(pairRows.map((r) => [r.kind, r.start, r.type ?? r.message])).toEqual([
      ['attr', pair.indexOf('disabled'), 'boolean | undefined'],
      ['unknown-attr', pair.indexOf('disabled'), "'disabled' is not a known attribute of <span> — HTML attribute names are the spec's own, lowercase; `data-`/`aria-` names take any suffix"],
      ['attr', pair.lastIndexOf('disabled'), 'boolean | undefined'],
      ['unknown-attr', pair.lastIndexOf('disabled'), "'disabled' is not a known attribute of <span> — HTML attribute names are the spec's own, lowercase; `data-`/`aria-` names take any suffix"],
    ]);
  });

  test('a listener is `@event: handler`: a bare `@event` rejects at the `@`, naming that form; explicit bindings stay unvalidated', () => {
    for (const src of [
      'P = component\n  onClick = -> 1\n  render\n    button @click\n',
      'P = component\n  onClick = -> 1\n  render\n    button @click, "go"\n',
      'P = component\n  onClick = -> 1\n  render\n    button @click "go"\n',
      'P = component\n  render\n    button @clack\n',
      'P = component\n  onEscape = -> 1\n  render\n    div @escape\n',
      'C = component\n  count := 0\n  onClick = -> 1\n  render\n    button\n      @click = count\n',
    ]) {
      const err = lexFails(src, /needs a handler — write `@\w+: handler` for a listener/);
      expect(src[err.start]).toBe('@');
    }
    // Explicit custom event names are legal DOM — compile parity (a
    // typo'd name is a dead listener; editor intelligence owns it).
    expect(compile('P = component\n  save = -> 1\n  render\n    button @clik: @save\n').code)
      .toContain("this._el0.addEventListener('clik', (e) => __batch(() => (this.save)(e)));");
    // A bare member identifier as the handler dispatches directly.
    expect(compile('P = component\n  save = -> 1\n  render\n    button @click: save\n').code)
      .toContain("this._el0.addEventListener('click', (e) => __batch(() => this.save(e)));");
  });

  test('an explicit listener sits beside inline text, attributes, an indented child and `= expr` text', () => {
    const handler = "addEventListener('click', (e) => __batch(() => this.onClick(e)))";
    const one = (src) => compile(src, { runtimeDelivery: 'none' }).code;
    const inline = one('C = component\n  onClick = -> 1\n  render\n    button @click: onClick, "go"\n');
    expect(inline).toContain(handler);
    expect(inline).toContain('createTextNode("go")');
    const two = one('C = component\n  onClick = -> 1\n  onFocus = -> 2\n  render\n    button @click: onClick, @focus: onFocus, "go"\n');
    expect(two).toContain("addEventListener('focus'");
    const attr = one('C = component\n  onClick = -> 1\n  count := 0\n  render\n    button @click: onClick, disabled: count > 5\n');
    expect(attr).toContain(handler);
    expect(attr).toContain("toggleAttribute('disabled'");
    const child = one('C = component\n  onClick = -> 1\n  render\n    button @click: onClick\n      "go"\n');
    expect(child).toContain(handler);
    expect(child).toContain('createTextNode("go")');
    const text = one('C = component\n  count := 0\n  onClick = -> 1\n  render\n    button @click: onClick\n      = count\n');
    expect(text).toContain(handler);
    expect(text).toContain('__effect(() => { this._t0.data = this.count.value ?? \'\'; });');
  });

  test('`@prop` at an element-argument position takes the listener rejection, which names the `= @prop` text form; a member chain there stays text', () => {
    lexFails('P = component\n  msg := "x"\n  render\n    div\n      @msg\n', /`@msg` needs a handler.*`= @msg`/s);
    emitFails('P = component\n  msg := "x"\n  render\n    @msg\n', /bare `@msg` is not rendered as text/);
    expect(compile('P = component\n  user := {name: "a"}\n  render\n    p @user.name\n').code)
      .toContain('this.user.value.name');
  });

  test('text children: reactive members bind live; plain members write once; a module binding renders text on its own line and as an argument', () => {
    const { code } = compile('lbl = "static"\nP = component\n  count := 0\n  note = "n"\n  render\n    div\n      count\n      note\n      lbl\n');
    expect(code).toContain('__effect(() => { this._t0.data = this.count.value ?? \'\'; });');
    expect(code).toContain('this._t1 = document.createTextNode(this.note ?? \'\');');
    expect(code).toContain('this._t2 = document.createTextNode(lbl ?? \'\');');
    expect(code).not.toContain("createElement('lbl')");
    const arg = compile('lbl = "static"\nP = component\n  render\n    em lbl\n').code;
    expect(arg).toContain('this._t0 = document.createTextNode(lbl ?? \'\');');
  });

  test('`= expr` with an indented continuation rejects — never a silent discard', () => {
    const src = 'T = component\n  items := [1, 2]\n  render\n    div\n      = @items\n        .map (v) -> v * 2\n';
    lexFails(src, /the `= expr` text form takes ONE expression/s);
  });

  test('a member chain in an attribute value keeps the subtraction reading — never a rewritten property name', () => {
    const { code } = compile('T = component\n  box := { w: 10 }\n  render\n    div width: @box.w-pad\n');
    expect(code).toContain("const __v = (this.box.value.w - pad);");
    // Class-SELECTOR chains keep the hyphen consumption: tag-rooted
    // and bare line-start dots.
    const cls = compile('T = component\n  render\n    .counter-display "a"\n    span.badge.big-x "c"\n').code;
    expect(cls).toContain("className = 'counter-display'");
    expect(cls).toContain("className = 'badge big-x'");
    // Capitalized roots are value chains too: `Math.max-1` subtracts.
    expect(compile('T = component\n  render\n    div width: Math.max-1\n').code)
      .toContain("const __v = (Math.max - 1);");
  });

  test('a parameterized chain continuation under an element rejects — never minted nonsense DOM', () => {
    emitFails('C = component\n  items := [1]\n  render\n    div items\n      .map (v) -> v\n',
      /parameterized function is not a render child/s);
  });

  test('a nested component declaration is a plain field whose data-part takes the MEMBER name', () => {
    const { code } = compile('A = component\n  B = component\n    y := 1\n    render\n      span "inner"\n  render\n    div "outer"\n');
    expect(code).toContain('this.B = class extends __Component {');
    // The inner render's data-part prints the MEMBER's name —
    // threads names through plain assignment only and prints the
    // ENCLOSING component's (the quirk, graduated at ).
    const inner = code.slice(code.indexOf('this.B ='), code.indexOf('div'));
    expect(inner).toContain("setAttribute('data-part', 'B')");
    expect(inner).not.toContain("setAttribute('data-part', 'A')");
  });

  test('a tight `#word` line meant as a comment becomes an id element — cataloged; the comment spelling is spaced `# word`', () => {
    // Both compilers ship the same absurd-but-legal call chain; the
    // catalog carries the class, the spaced spelling stays a comment.
    const { code } = compile('T = component\n  render\n    div\n      #note this was a comment\n');
    expect(code).toContain("this._el1.id = 'note';");
    expect(code).toContain("document.createTextNode(this(was(a(comment))) ?? '')");
  });

  test('module-level reactive names bind LIVE in render ', () => {
    const { code } = compile('mcount := 5\nP = component\n  render\n    div\n      = mcount + 1\n');
    expect(code).toContain('__effect(() => { this._t0.data = (mcount.value + 1) ?? \'\'; });');
  });

  test('multi-root renders capture their top-level nodes for unmount', () => {
    const { code } = compile('P = component\n  render\n    div "a"\n    span "b"\n');
    expect(code).toContain('this._nodes = [...this._frag0.childNodes];');
  });

  test('SVG elements create through the namespace and set class via setAttribute', () => {
    const { code } = compile('P = component\n  render\n    svg viewBox: "0 0 10 10"\n      circle cx: "5"\n');
    expect(code).toContain("document.createElementNS('http://www.w3.org/2000/svg', 'svg')");
    expect(code).toContain("document.createElementNS('http://www.w3.org/2000/svg', 'circle')");
  });

  test('absence-producing values keep their guarded attribute forms', () => {
    const { code } = compile('P = component\n  vis := true\n  render\n    div title: vis or undefined\n    div lang: "x" or undefined\n');
    expect(code).toContain("__effect(() => { { const __v = (this.vis.value || undefined); __v == null ? this._el1.removeAttribute('title') : this._el1.setAttribute('title', __v); } });");
    expect(code).toContain(`{ const __v = ("x" || undefined); if (__v != null) this._el2.setAttribute('lang', __v); }`);
  });

  test('unknown lowercase words: a BARE line names no element and rejects; with args it is a CALL rendered as text', () => {
    emitFails('P = component\n  render\n    widget\n', /'widget' names no element, component or value in scope/);
    expect(compile('P = component\n  render\n    widget "x"\n').code)
      .toContain(`document.createTextNode(widget("x") ?? '')`);
  });
});

describe('the reserved-name mechanism: minted scaffold names never capture user variables', () => {
  const LOOP = (v) => `L = component
  items := [1, 2]
  hits = []
  render
    ul
      for ${v} in items
        li @click: ((x) => @hits.push(${v}))
          if ${v} > 1
            b
              = ${v}
          else
            em
              = ${v}
`;
  test('the scaffold-name sweep: every minted name as a loop variable compiles and Function-validates', () => {
    for (const v of ['ctx', 'o', 'fr', 'anchor', 'currentBlock', 'showing', 'show', 'want', 'leaving', 'e', 'target', 'detaching', 's', 'b_']) {
      const { code } = compile(LOOP(v), { runtimeDelivery: 'none' });
      expect(() => new Function(code)).not.toThrow();
    }
  });

  test('the F1 cells: `o`/`fr`/`ctx` loop variables — the factory scaffold renames itself, the user names keep their rows', () => {
    // The p() re-bind params mint AROUND the scaffold: `o`'s re-bind
    // dodges the owner token, `fr`'s dodges the patch frame.
    const o = compile(LOOP('o'), { runtimeDelivery: 'none' }).code;
    expect(o).toContain('p(ctx, __o_, __i)');
    expect(o).toContain('o = __o_;');
    expect(o).toMatch(/const __o = __pushOwner/);
    const fr = compile(LOOP('fr'), { runtimeDelivery: 'none' }).code;
    expect(fr).toContain('p(ctx, __fr_, __i)');
    expect(fr).toContain('fr = __fr_;');
    expect(fr).toMatch(/let __fr;\n/);
    const ctx = compile(LOOP('ctx'), { runtimeDelivery: 'none' }).code;
    expect(ctx).toContain('create_block_0(ctx_, ctx, i)');
    expect(ctx).toContain('ctx_.hits.push(ctx)');
  });

  test('the swap scaffold dodges loop variables its condition reads (`anchor`/`show`/`want` — a collision would render the wrong branch or throw TDZ)', () => {
    const a = compile(LOOP('anchor'), { runtimeDelivery: 'none' }).code;
    expect(a).toMatch(/const anchor_ = _anchor\d+;/);
    expect(a).toContain('const show = !!((anchor > 1));');
    const s = compile(LOOP('show'), { runtimeDelivery: 'none' }).code;
    expect(s).toContain('const show_ = !!((show > 1));');
  });

  test('the minted listener param dodges a handler-read `e` ', () => {
    const { code } = compile('L = component\n  items := [1]\n  hits = []\n  render\n    ul\n      for e in items\n        li @click: ((x) => @hits.push(e))\n          = e\n', { runtimeDelivery: 'none' });
    expect(code).toContain("addEventListener('click', (e_) => __batch(() => (x => ctx.hits.push(e))(e_)))");
  });

  test('double-underscore names are the compiler/runtime namespace inside render: loop vars and locals reject positioned', () => {
    emitFails('L = component\n  items := [1]\n  render\n    for __x in items\n      li\n        = __x\n',
      /render loop variable '__x'/s);
    emitFails('T = component\n  render\n    __y = 1\n    div\n      = __y\n',
      /render local '__y'/s);
  });
});

describe('cross-scope local reads reject in EVERY attribute position', () => {
  const wrap = (line) => `T = component
  vis := true
  render
    total = 1
    div
      = total
      if vis
        ${line}
`;
  test.each([
    ['static attribute', 'span title: total, "x"'],
    ['reactive-shaped attribute', 'span title: total + vis, "x"'],
    ['boolean attribute', 'button disabled: total'],
    ['class: value', 'span class: total, "x"'],
    ['dynamic-class expression', 'span.("on", total)'],
    ['event handler body', 'button @click: ((x) => f(total))'],
    ['bind chain', 'input value <=> box[total].x'],
    ['absence-producing value', 'span lang: total or undefined'],
  ])('%s', (_name, line) => {
    emitFails(wrap(line), /render local.*ENCLOSING render scope|render local 'total' is not visible here/);
  });
});

// The  boundary graduated: child components, slot, extends, and
// the composition surface land below (the composition suites). No
// language surface stays parked for  — it owns the face/.d.ts/
// editor story only, so this file carries no -named rejections.

// ════════════════════════════════════════════════════════════════════
// The dynamic render layer
// ════════════════════════════════════════════════════════════════════

describe('conditionals: anchor + branch factories + one swap effect', () => {
  test('if/else compiles to factory methods, an anchor comment, and the swap block', () => {
    const { code } = compile('T = component\n  vis := true\n  render\n    div\n      if vis\n        span "yes"\n      else\n        b "no"\n');
    expect(code).toContain("this._anchor1 = document.createComment('if');");
    expect(code).toContain('const show = !!(this.vis.value);');
    expect(code).toContain("const want = show ? 'then' : 'else';");
    expect(code).toContain('if (want === showing) return;');
    expect(code).toContain("__transition(leaving._first, leaving._t, 'leave', () => leaving.d(true));");
    expect(code).toContain('currentBlock = this.create_block_0(this);');
    expect(code).toContain('currentBlock = this.create_block_1(this);');
    expect(code).toContain('if (anchor.parentNode) currentBlock.m(anchor.parentNode, anchor.nextSibling);');
    expect(code).toContain('__ownerFrame().add(() => { if (currentBlock) { currentBlock.d(true); currentBlock = null; } });');
    // The branch factories are class methods returning the handle.
    expect(code).toContain('create_block_0(ctx) {');
    expect(code).toContain('this._first = _el2;');
    expect(code).toContain('if (detaching) __detach(_el2);');
    // No else → want falls to null.
    expect(compile('T = component\n  vis := true\n  render\n    div\n      if vis\n        span "y"\n').code)
      .toContain("const want = show ? 'then' : null;");
    expect(() => new Function(code)).not.toThrow();
  });

  test('else-if chains recurse: the else branch factory holds the nested conditional', () => {
    const { code } = compile('T = component\n  n := 1\n  render\n    div\n      if n == 1\n        span "one"\n      else if n == 2\n        span "two"\n      else\n        span "many"\n');
    // Four factories: then, else (chain), inner then, inner else.
    expect(code.match(/create_block_\d+\(ctx\) \{/g).length).toBe(4);
    expect(code).toContain('const show = !!((ctx.n.value === 2));');
    // The nested swap runs inside the chain factory's p() under its frame.
    expect(code).toContain('const __o = __pushOwner(__fr = __ownerFrame());');
    expect(() => new Function(code)).not.toThrow();
  });

  test('unless, inline-then, and postfix conditionals all take the factory path ', () => {
    expect(compile('T = component\n  vis := true\n  render\n    div\n      unless vis\n        span "no"\n').code)
      .toContain('const show = !!(!this.vis.value);');
    expect(compile('T = component\n  vis := true\n  render\n    div\n      if vis then span "y" else b "n"\n').code)
      .toContain("document.createElement('span')");
    const postfix = compile('T = component\n  vis := true\n  render\n    div\n      span "a" if vis\n').code;
    expect(postfix).toContain("document.createElement('span')");
    expect(postfix).toContain("document.createComment('if')");
  });

  test('switch folds to the if-chain (\'s transformation): === tests, OR-joined lists, else → the final branch', () => {
    const { code } = compile('T = component\n  n := 1\n  render\n    div\n      switch n\n        when 1\n          span "one"\n        when 2, 3\n          span "few"\n        else\n          span "many"\n');
    expect(code).toContain('const show = !!((this.n.value === 1));');
    expect(code).toContain('const show = !!(((ctx.n.value === 2) || (ctx.n.value === 3)));');
    expect(code.match(/create_block_\d+\(ctx\) \{/g).length).toBe(4);
    expect(() => new Function(code)).not.toThrow();
  });

  test('`= expr` with an expression-if stays TEXT (never a block factory)', () => {
    const { code } = compile('T = component\n  vis := true\n  render\n    div\n      = if vis then "y" else "n"\n');
    expect(code).toContain(`__effect(() => { this._t0.data = (this.vis.value ? "y" : "n") ?? ''; });`);
    expect(code).not.toContain('create_block');
  });

  test('a class-scope condition reading a render local rejects (locals live in _create;  ships a mount ReferenceError)', () => {
    emitFails('T = component\n  vis := true\n  render\n    flag = 1\n    div\n      = flag\n      if flag > 0\n        span "x"\n',
      /render local cannot appear in a LIVE binding or a dynamic block head/);
  });
});

describe('loops: __reconcile with WORKING keys (#126 compile half)', () => {
  test('a keyed loop extracts the key into a keyFn and NEVER emits it as an attribute', () => {
    const { code } = compile('L = component\n  items := [{id: 1, name: "a"}]\n  render\n    ul\n      for item in items\n        li key: item.id\n          = item.name\n');
    expect(code).toContain('__reconcile(this._anchor1, __s, this.items.value, this, this.create_block_0, (item, i) => item.id);');
    expect(code).not.toContain("setAttribute('key'");
    expect(code).toContain('create_block_0(ctx, item, i) {');
    expect(code).toContain('__effect(() => { _t0.data = item.name ?? \'\'; });');
    expect(code).toContain('__ownerFrame().add(() => { for (const __b of __s.blocks) { try { __b.d(true); } catch {} } __s.blocks = []; __s.keys = []; __s.items = []; });');
    expect(() => new Function(code)).not.toThrow();
  });

  test('the indented-attribute `key:` spelling extracts too ', () => {
    const { code } = compile('L = component\n  items := [{id: 1}]\n  render\n    ul\n      for item in items\n        li\n          key: item.id\n          = item.id\n');
    expect(code).toContain('(item, i) => item.id');
    expect(code).not.toContain("setAttribute('key'");
  });

  test('an unkeyed loop passes null (identity keying — the M12-A runtime default)', () => {
    const { code } = compile('L = component\n  items := ["a"]\n  render\n    ul\n      for item in items\n        li\n          = item\n');
    expect(code).toContain('this.create_block_0, null);');
  });

  test('p() re-binds the factory params so create-phase listeners track the CURRENT row ', () => {
    const { code } = compile('L = component\n  items := [{id: 1}]\n  hits = []\n  render\n    ul\n      for item in items\n        li key: item.id, @click: ((e) => @hits.push(item.id))\n          = item.id\n');
    expect(code).toContain('p(ctx, __item, __i) {');
    expect(code).toContain('item = __item; i = __i;');
    // The minted listener param dodges the handler's own `e` (the
    // #161 mechanism — the user arrow keeps its name).
    expect(code).toContain("addEventListener('click', (e_) => __batch(() => (e => ctx.hits.push(item.id))(e_)))");
  });

  test('a static row block carries _s and an empty p() (the reconciler skips patching it)', () => {
    const { code } = compile('L = component\n  render\n    ul\n      for item in [1, 2]\n        li "static"\n');
    expect(code).toContain('_s: true,');
    expect(code).toMatch(/p\(\) \{\n\s*\},/);
  });

  test('item AND index reads are live over a reactive collection ; loop vars shadow members', () => {
    const { code } = compile('L = component\n  items := ["a"]\n  render\n    ul\n      for item, idx in items\n        li\n          = idx\n          span item\n');
    expect(code).toContain('__effect(() => { _t0.data = idx ?? \'\'; });');
    expect(code).toContain('__effect(() => { _t1.data = item ?? \'\'; });');
  });

  test('the auto-picked index dodges every name the body spells — an `<i>` element line survives (\'s auto `i` swallows it)', () => {
    const { code } = compile('L = component\n  items := [1]\n  render\n    ul\n      for item in items\n        li\n          i "italic"\n');
    expect(code).toContain('create_block_0(ctx, item, j) {');
    expect(code).toContain("document.createElement('i')");
  });

  test('nested loops bind OWN vars first, then the threaded outer names — the runtime ABI (`factory(ctx, item, i, ...outer)`, \'s order)', () => {
    const { code } = compile('T = component\n  rows := [[1]]\n  render\n    div\n      for row in rows\n        for cell in row\n          span\n            = cell\n');
    // The GPT round's blocker: outer-first parameters bound nested
    // rows CROSSWISE (the inner item arrived in the outer-row slot).
    expect(code).toContain('create_block_1(ctx, cell, j, row, i) {');
    expect(code).toContain('p(ctx, __cell, __j, __row, __i) {');
    expect(code).toContain('cell = __cell; j = __j; row = __row; i = __i;');
    expect(code).toContain('__reconcile(_anchor2, __s, row, ctx, ctx.create_block_1, null, row, i);');
    expect(() => new Function(code)).not.toThrow();
  });

  test('ranges drive loops through the standard range lowering', () => {
    const { code } = compile('T = component\n  n := 3\n  render\n    ul\n      for v in [1..n]\n        li\n          = v\n');
    expect(code).toContain('__reconcile(this._anchor1, __s, ');
    expect(() => new Function(code)).not.toThrow();
  });

  test('positioned rejections: guards, steps, for-of, async loops, while/comprehension, destructuring vars', () => {
    emitFails('T = component\n  items := [1, 2]\n  render\n    ul\n      for item in items when item > 1\n        li\n          = item\n',
      /`when` guard has no render reading/s);
    emitFails('T = component\n  items := [1, 2]\n  render\n    ul\n      for item in items by 2\n        li\n          = item\n',
      /`by` step has no render reading/s);
    emitFails('T = component\n  obj := {a: 1}\n  render\n    ul\n      for k, v of obj\n        li\n          = k\n',
      /`for … of` \(object iteration\) has no reconcile reading/s);
    emitFails('T = component\n  n := 3\n  render\n    div\n      while n > 0\n        span "x"\n',
      /only `for … in` drives list rendering/s);
    emitFails('T = component\n  items := [1]\n  render\n    div\n      (x * 2 for x in items)\n',
      /only `for … in` drives list rendering/);
    emitFails('T = component\n  pairs := [[1, 2]]\n  render\n    ul\n      for [a, b] in pairs\n        li\n          = a\n',
      /destructuring loop variables have no factory-parameter reading/);
  });

  test('a `key:` reading a BODY render local rejects — the keyFn lives in loop-header scope ', () => {
    emitFails('L = component\n  items := [{id: 1}]\n  render\n    ul\n      for item in items\n        k = item.id\n        li key: k\n          = item.id\n',
      /`key:` expression must be evaluable in the loop HEADER scope/);
  });

  test('a `key:` that never reads the row rejects — row-independent keys cannot identify rows (`key: missing.id`, constant keys)', () => {
    emitFails('L = component\n  items := [{id: 1}]\n  render\n    ul\n      for item in items\n        li key: missing.id\n          = item.id\n',
      /loop key must derive from the row/s);
    emitFails('L = component\n  items := [1, 1]\n  render\n    ul\n      for item in items\n        li key: "same"\n          = item\n',
      /loop key must derive from the row/);
    // Row-derived keys stay legal in every spelling — item chains,
    // index reads, calls over the item.
    expect(() => compile('L = component\n  items := [{id: 1}]\n  render\n    ul\n      for item, idx in items\n        li key: idx\n          = item.id\n')).not.toThrow();
    expect(() => compile('L = component\n  items := [{id: 1}]\n  render\n    ul\n      for item in items\n        li key: String(item.id)\n          = item.id\n')).not.toThrow();
  });

  test('the dead-local counter never counts attribute KEYS or property names as reads (the GPT round\'s F4)', () => {
    // `div x: "attr"` spells `x` only as a pair KEY — the local is
    // still dead and rejects.
    emitFails('T = component\n  render\n    x = 1\n    div x: "attr"\n', /render local 'x' is never read/);
    emitFails('T = component\n  obj = {}\n  render\n    y = 1\n    div\n      = @thing.y\n', /render local 'y' is never read|matches no category/);
    // A real VALUE read still counts.
    expect(() => compile('T = component\n  render\n    x = 1\n    div title: x, "t"\n')).not.toThrow();
  });

  test('`key:` anywhere except the loop-body root element rejects, positioned ', () => {
    emitFails('P = component\n  render\n    div key: 1\n', /`key:` identifies loop rows/s);
    emitFails('P = component\n  items := [1]\n  render\n    for item in items\n      li\n        span key: item\n          = item\n',
      /`key:` identifies loop rows/);
  });
});

describe('render locals: \'s scope rules plus the structural loudness edges', () => {
  test('locals declare with `=`, mutate with compound forms, and read as text after a head', () => {
    const { code } = compile('T = component\n  items := [1, 2]\n  render\n    total = items.length\n    total += 1\n    div\n      = total\n');
    expect(code).toContain('let total;');
    expect(code).toContain('total = this.items.value.length;');
    expect(code).toContain('total += 1;');
    expect(code).toContain("createTextNode(total ?? '')");
    // A local named like a tag: after a head it is the line's text; alone
    // on its line the word spells the element, so the binding rejects.
    const arg = compile('T = component\n  render\n    code = 42\n    span code\n').code;
    expect(arg).toContain('code = 42;');
    expect(arg).toContain("createTextNode(code ?? '')");
    expect(arg).not.toContain("createElement('code')");
    emitFails('T = component\n  render\n    code = 42\n    span\n      code\n', /`code` is a binding; write `= code` for its value/);
  });

  test('factory scopes hoist their locals into the factory `let` (fresh scope per block)', () => {
    const { code } = compile('T = component\n  vis := true\n  render\n    div\n      if vis\n        halved = 4 / 2\n        span\n          = halved\n');
    expect(code).toMatch(/let halved, _el\d+, _t\d+;|let _el\d+, halved, _t\d+;/);
    expect(code).toContain('halved = 4 / 2;');
  });

  test('a DEAD local rejects — the `li = item` intent-collision renders NOTHING in  ()', () => {
    emitFails('T = component\n  items := [1]\n  render\n    ul\n      for item in items\n        li = item\n',
      /render local 'li' is never read/s);
    emitFails('T = component\n  render\n    div = 5\n', /render local 'div' is never read/);
  });

  test('a local read across a factory boundary rejects (each block is its own function;  mints markup or a ReferenceError)', () => {
    emitFails('T = component\n  vis := true\n  render\n    total = 1\n    div\n      = total\n      if vis\n        span\n          = total\n',
      /render local.*ENCLOSING render scope|render local 'total' is not visible here/);
  });

  test('compound assignment to an undeclared name rejects; re-declaring a loop variable rejects', () => {
    emitFails('T = component\n  render\n    x += 2\n    div\n      = x\n', /compound assignment to 'x'/);
    emitFails('T = component\n  items := [1]\n  render\n    for item in items\n      item = 5\n      span\n        = item\n',
      /'item' is a loop variable/);
  });

  test('member/chain writes at child positions reject (no render reading)', () => {
    emitFails('T = component\n  box = {}\n  render\n    div\n      box.x = 5\n', /assignment at a render child position/);
  });

  test('a handler that assigns a render local or a loop variable writes the binding of its block', () => {
    // The local is a `let` of _create or of the row's factory, and the
    // loop variables are the factory's parameters: a handler declaring
    // its own local over one would read it undefined.
    const source = 'log = []\nApp = component\n  items := [3, 17]\n  render\n    section\n' +
      '      label = "n"\n      button @click: (-> label = label + "!"; log.push label), label\n' +
      '      for item, i in items\n        tag = "t"\n' +
      '        button @click: (-> item = item + 100; tag = tag + i; log.push item, tag), "#{item}#{tag}"\n';
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App, log } = new Function(...names, `${code}\nreturn { App, log };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    try {
      app.mount(target);
      const buttons = [];
      const collect = (node) => {
        for (const child of node.childNodes) {
          if (child._listeners?.has('click')) buttons.push(child);
          collect(child);
        }
      };
      collect(target);
      expect(buttons).toHaveLength(3);
      for (const b of [buttons[0], buttons[0], buttons[1], buttons[1], buttons[2]]) {
        b.dispatchEvent({ type: 'click', target: b, bubbles: false });
      }
      expect(log).toEqual(['n!', 'n!!', 103, 't0', 203, 't00', 117, 't1']);
    } finally {
      app.unmount();
    }
  });
});

describe('a word ending a render line: bound is a value, unbound is an element that takes no block', () => {
  const mounted = (source) => {
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    try {
      app.mount(target);
      return serialize(target);
    } finally {
      app.unmount();
    }
  };

  test('a loop variable, a member, a local and a module reactive name each leave the block to the line\'s element', () => {
    expect(mounted('q := "quote"\nApp = component\n  rows := ["x", "y"]\n  b := "bold"\n  render\n    section\n' +
      '      for p, i in rows\n        div p\n          span "child"\n        div i\n          span "index"\n' +
      '      div b\n        span "member"\n      code = "local"\n      div code\n        span "local"\n' +
      '      div q\n        span "module"\n')).toBe(
      '<main><section data-part="App">' +
      '<div>x<span>child</span></div><div>0<span>index</span></div>' +
      '<div>y<span>child</span></div><div>1<span>index</span></div><!--for-->' +
      '<div>bold<span>member</span></div><div>local<span>local</span></div><div>quote<span>module</span></div>' +
      '</section></main>');
  });

  test('the word is a value wherever it stands on the line: an attribute value, after a text child', () => {
    expect(mounted('App = component\n  rows := ["x"]\n  render\n    section\n      for i in rows\n' +
      '        span title: i\n          em "pair"\n        span "lit", i\n          em "list"\n')).toBe(
      '<main><section data-part="App"><span title="x"><em>pair</em></span><span>litx<em>list</em></span><!--for--></section></main>');
  });

  test('every member spelling binds its name: a prop, a typed state, an offer, a method', () => {
    for (const member of ['@s := "v"', '@s: string := "v"', 's: string := "v"', 'offer s := "v"', 's =! "v"', 's = "v"']) {
      expect(mounted(`App = component\n  ${member}\n  render\n    div s\n      em "kid"\n`)).toBe(
        '<main><div data-part="App">v<em>kid</em></div></main>');
    }
    const { code } = compile('App = component\n  render\n    div s\n      em "kid"\n  s: -> "v"\n');
    expect(code).not.toContain("createElement('s')");
  });

  test('an unbound tag word is an element on its own line, and after a head it rejects, as before a block', () => {
    expect(mounted('App = component\n  render\n    ul\n      li\n        span\n      li title: "t"\n        a\n')).toBe(
      '<main><ul data-part="App"><li><span></span></li><li title="t"><a></a></li></ul></main>');
    emitFails('App = component\n  render\n    ul\n      li span\n', /'span' names nothing here, and `span` after the head is the line's text/);
    emitFails('App = component\n  render\n    ul\n      li title: "t", a\n', /'a' names nothing here/);
    emitFails('App = component\n  render\n    ul\n      li span\n        b "kid"\n', /belongs to the head of its line, not to `span`/);
    emitFails('App = component\n  render\n    ul\n      li title: "t", a\n        "link"\n', /belongs to the head of its line, not to `a`/);
  });

  test('a name binds from its declaration on, and only as a render name', () => {
    // Above its declaration the word alone on its line is still the element.
    expect(mounted('App = component\n  render\n    ul\n      li\n        code\n      code = 1\n      li code\n')).toBe(
      '<main><ul data-part="App"><li><code></code></li><li>1</li></ul></main>');
    // A loop variable ends with its loop.
    expect(mounted('App = component\n  rows := ["x"]\n  render\n    ul\n      for p in rows\n        li p\n      li\n        p\n')).toBe(
      '<main><ul data-part="App"><li>x</li><!--for--><li><p></p></li></ul></main>');
    // A local of one arm is no name in the next; one declared in an
    // element's block lasts to the end of its factory.
    expect(mounted('App = component\n  kind := "b"\n  render\n    ul\n      switch kind\n        when "a"\n          em = 2\n          li em\n' +
      '        else\n          li\n            em\n')).toBe(
      '<main><ul data-part="App"><!--if--><li><em></em></li></ul></main>');
    expect(mounted('App = component\n  render\n    ul\n      li\n        code = 1\n      li code\n        b "kid"\n')).toBe(
      '<main><ul data-part="App"><li></li><li>1<b>kid</b></li></ul></main>');
    // A function body inside render declares JavaScript locals, never render names.
    expect(mounted('App = component\n  render\n    ul\n      button @click: ->\n        code = 1\n        code\n      li\n        code\n')).toBe(
      '<main><ul data-part="App"><button></button><li><code></code></li></ul></main>');
  });

  test('a local read from a nested block rejects with or without a block beneath the line', () => {
    const head = 'App = component\n  ok := true\n  render\n    code = 1\n    if ok\n';
    emitFails(`${head}      div code\n`, /render local 'code' is not visible here/);
    emitFails(`${head}      div code\n        b "kid"\n`, /render local 'code' is not visible here/);
  });
});

describe('two-way binding: the `<=>` matrix and its loudness fork', () => {
  test('the binding matrix: text/number/checkbox/textarea/select — \'s event/accessor cells byte-shaped', () => {
    const { code } = compile([
 'F = component',
 '  name := ""',
 '  qty := 0',
 '  done := false',
 '  bio := ""',
 '  pick := "a"',
 '  render',
 '    input type: "text", value <=> name',
 '    input type: "number", value <=> qty',
 '    input type: "range", value <=> qty',
 '    input type: "checkbox", checked <=> done',
 '    textarea value <=> bio',
 '    select value <=> pick',
 '      option value: "a"',
 '',
    ].join('\n'));
    expect(code).toContain("this._el1.addEventListener('input', (e) => { this.name.value = e.target.value; });");
    expect(code).toContain("this._el2.addEventListener('input', (e) => { this.qty.value = e.target.valueAsNumber; });");
    expect(code).toContain("this._el3.addEventListener('input', (e) => { this.qty.value = e.target.valueAsNumber; });");
    expect(code).toContain("this._el4.addEventListener('change', (e) => { this.done.value = e.target.checked; });");
    expect(code).toContain("this._el5.addEventListener('input', (e) => { this.bio.value = e.target.value; });");
    expect(code).toContain("this._el6.addEventListener('input', (e) => { this.pick.value = e.target.value; });");
    expect(code).toContain("__effect(() => { this._el1.value = this.name.value ?? ''; });");
    expect(code).toContain('__effect(() => { this._el4.checked = this.done.value; });');
    expect(() => new Function(code)).not.toThrow();
  });

  test('a chain target gets the root container touch (\'s rule); module reactive roots take it too', () => {
    const { code } = compile('F = component\n  history := [{tg: 1}]\n  render\n    input value <=> history[0].tg\n');
    expect(code).toContain("addEventListener('input', (e) => { this.history.value[0].tg = e.target.value; this.history.touch?.(); });");
    const mod = compile('mstate := [{x: 1}]\nF = component\n  render\n    input value <=> mstate[0].x\n').code;
    expect(mod).toContain("addEventListener('input', (e) => { mstate.value[0].x = e.target.value; mstate.touch?.(); });");
  });

  test('`value <=> @name` (the member spelled with @) is a supported spelling', () => {
    const { code } = compile('F = component\n  name := ""\n  render\n    input value <=> @name\n');
    expect(code).toContain("addEventListener('input', (e) => { this.name.value = e.target.value; });");
  });

  test('a bind inside a loop writes the row (no container to touch); the block never goes static', () => {
    const { code } = compile('F = component\n  rows := [{v: "a"}]\n  render\n    for row in rows\n      input value <=> row.v\n');
    expect(code).toContain("addEventListener('input', (e) => { row.v = e.target.value; });");
    expect(code).not.toContain('_s: true');
  });

  test('positioned rejections: non-assignable targets, plain members, undeclared names, locals/loop vars, optional links ', () => {
    emitFails('F = component\n  count := 0\n  render\n    input value <=> count + 1\n',
      /needs an assignable target/s);
    emitFails('F = component\n  note = "x"\n  render\n    input value <=> note\n',
      /plain \(`=`\) member/s);
    emitFails('F = component\n  render\n    input value <=> nothing\n',
      /not declared/s);
    emitFails('F = component\n  items := [1]\n  render\n    for item in items\n      input value <=> item\n',
      /cannot target a .*loop variable/);
    emitFails('F = component\n  box := {v: 1}\n  render\n    input value <=> box?.v\n',
      /cannot carry optional links/);
    emitFails('F = component\n  total ~= 1\n  render\n    input value <=> total\n',
      /computed \('~='\) member — a derived value has no writable/);
  });
});

describe('refs: `ref:` captures the live element into a writable state cell', () => {
  test('a static ref writes in _create and clears through _refCleanups (\'s exact lines)', () => {
    const { code } = compile('T = component\n  el := null\n  render\n    div ref: el\n      "x"\n');
    expect(code).toContain('this.el.value = this._el0;');
    expect(code).toContain('(this._refCleanups ??= []).push(() => __detachRef(this.el, this._el0));');
  });

  test('a dynamic ref writes in m() after insertion and clears in d(detaching), batched; the swap/reconcile wraps in __batch', () => {
    const cond = compile('T = component\n  vis := true\n  el := null\n  render\n    div\n      if vis\n        span ref: el, "x"\n').code;
    expect(cond).toContain('ctx.el.value = _el2;');
    expect(cond).toContain('if (detaching) __batch(() => {');
    expect(cond).toContain('__detachRef(ctx.el, _el2);');
    expect(cond).toContain('__batch(() => {');
    const loop = compile('T = component\n  items := [1]\n  el := null\n  render\n    for item in items\n      span ref: el\n        = item\n').code;
    expect(loop).toContain('__batch(() => __reconcile(');
    expect(() => new Function(cond)).not.toThrow();
  });

  test('ref targets validate: computed/readonly/unknown members and non-identifier values reject with \'s messages', () => {
    emitFails('T = component\n  c ~= 1\n  render\n    div ref: c\n', /not a writable state cell.*declare it with ':='/s);
    emitFails('T = component\n  k =! 1\n  render\n    div ref: k\n', /not a writable state cell/);
    emitFails('T = component\n  render\n    div ref: missing\n', /must be a state cell declared with ':='/);
    emitFails('T = component\n  el := null\n  render\n    div ref: "el"\n', /ref: expects a state cell/);
  });
});

describe('transitions: loud or working, never inert ', () => {
  test('a transition on a conditional branch root sets the block handle; the swap animates enter and leave', () => {
    const { code } = compile('T = component\n  vis := true\n  render\n    div\n      if vis\n        span ~fade\n          "hi"\n      else\n        b ~slide\n          "no"\n');
    expect(code).toContain('this._t = "fade";');
    expect(code).toContain('this._t = "slide";');
    expect(code).toContain("__transition(currentBlock._first, currentBlock._t, 'enter', undefined);");
    expect(code).toContain("__transition(leaving._first, leaving._t, 'leave', () => leaving.d(true));");
  });

  test('a branch inside a child component\'s children opens its own transition slot', () => {
    const { code } = compile('Card = component\n  render\n    section\n      slot\nT = component\n  vis := true\n  inner := true\n' +
      '  render\n    if vis\n      Card\n        if inner\n          div ~fade\n            "a"\n');
    expect(code).toContain('this._t = "fade";');
  });

  test('same-line content after a transition directive separates ', () => {
    const { code } = compile('T = component\n  vis := true\n  render\n    div\n      if vis\n        span ~fade "hi"\n');
    expect(code).toContain('this._t = "fade";');
    expect(code).toContain('createTextNode("hi")');
  });

  test('positioned rejections: static elements, loop bodies, nested positions, non-first roots ', () => {
    emitFails('P = component\n  render\n    div ~fade\n      "x"\n', /transition.*static element/s);
    emitFails('P = component\n  items := [1]\n  render\n    for item in items\n      li ~fade\n        = item\n',
      /loop body/s);
    emitFails('P = component\n  vis := true\n  render\n    if vis\n      div\n        span ~fade\n          "deep"\n',
      /nested position/s);
    emitFails('P = component\n  vis := true\n  render\n    if vis\n      div "first"\n      span ~fade "second"\n',
      /nested position|FIRST top-level element/);
  });
});

// ════════════════════════════════════════════════════════════════════
// Composition: child components, children/slot, extends
// ════════════════════════════════════════════════════════════════════

const KID = 'Kid = component\n  @label := "k"\n  render\n    div\n      = @label\n';

describe('child components: the instantiation protocol', () => {
  test('class mode: \'s protocol lines — placeholders, _children registration, the once-latched lifecycle over the owner seam', () => {
    const { code } = compile(`${KID}App = component
  render
    div
      Kid label: "x"
`);
    // One runtime call per half: the create half constructs under the
    // parent and settles the instance slot and the node at the site; the
    // setup half runs once from _setup. Placeholders, _children
    // registration, and the failure report are the runtime's.
    expect(code).toContain(`[this._inst1, this._el2] = __mountChild(this, 'Kid', () => new Kid({ label: "x" }));`);
    expect(code).toContain('this._el0.appendChild(this._el2);');
    expect(code).toContain("  _setup() {\n    this._el2 = __setupChild(this._inst1, this._el2, 'Kid');\n");
    expect(() => new Function(code)).not.toThrow();
  });

  test('factory mode: the minted kids array — construction in c(), the latch in p(), unmount in d() BEFORE the frame dies', () => {
    const { code } = compile(`${KID}App = component
  vis := true
  items := [1, 2]
  render
    div
      if vis
        Kid label: "in-cond"
      for item in items
        Kid label: "row"
`);
    expect(code).toContain('let _factoryChildren = [];');
    expect(code).toContain(`[_inst2, _el3] = __mountChild(ctx, 'Kid', () => new Kid({ label: "in-cond" }), _factoryChildren);`);
    expect(code).toContain(
 'for (const __c of _factoryChildren) { try { __c.unmount?.({removeDOM: detaching}); } catch (__e) { ' +
      "console.error('[Rip] factory child unmount error:', __e); } }");
    expect(code).toContain('_factoryChildren = [];');
    expect(code).toMatch(/p\(ctx\) \{\n\s+if \(__fr\) __fr\.dispose\(\);[\s\S]*?_el3 = __setupChild\(_inst2, _el3, 'Kid', this\);/);
    expect(code).not.toMatch(/_s: true[\s\S]*?_factoryChildren\.push/);
    // d() unmounts kids FIRST, then disposes the frame.
    expect(code).toMatch(/d\(detaching\) \{\n\s+for \(const __c of _factoryChildren\)[\s\S]{0,220}__fr\.dispose\(\)/);
    expect(() => new Function(code)).not.toThrow();
  });

  test('a child NESTED inside a row element never hijacks the block\'s _first — the list grows across a whole-array replacement', () => {
    // The refetch shape: every row object is a NEW reference, so
    // identity keying recreates every block and the reconciler mounts
    // them against each other's _first. A nested child's _mountSetup
    // latch must NOT overwrite _first with an interior node — that
    // node is no child of the list parent, and the next insertBefore
    // rejects.
    const source = `${KID}App = component
  items := [{id: 1, text: "one"}]
  render
    ul
      for item in items
        li
          Kid label: item.text
          span item.text
`;
    const { code } = compile(source, { runtimeDelivery: 'none' });
    // The latch must not reassign _first here: the Kid sits INSIDE
    // the li, and the block's first node stays the li itself.
    expect(code).toMatch(/(_el\d+) = __setupChild\(_inst\d+, \1, 'Kid'\);/);
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    try {
      app.mount(target);
      expect(serialize(target)).toBe(
        '<main><ul data-part="App"><li><div data-part="Kid">one</div><span>one</span></li><!--for--></ul></main>',
      );
      app.items.value = [{ id: 1, text: 'one' }, { id: 2, text: 'two' }];
      expect(serialize(target)).toBe(
        '<main><ul data-part="App"><li><div data-part="Kid">one</div><span>one</span></li><li><div data-part="Kid">two</div><span>two</span></li><!--for--></ul></main>',
      );
    } finally {
      app.unmount();
    }
  });

  test('a block inside a per-row component\'s projection receives that component — a nested loop, a nested branch, and both at depth', () => {
    // The receiver of a projection is a component member on the class
    // path (`ctx._inst0`), but a component constructed per row is a
    // LOCAL of its row's factory. A factory walked inside that
    // projection is a sibling method, so the receiver threads in after
    // the loop names, and each row's blocks open ITS row's component.
    const WRAP = 'Wrap = component\n  render\n    div\n      slot\n';
    const mountApp = (body) => {
      const { code } = compile(`${WRAP}App = component\n  @on := true\n  render\n${body}`, { runtimeDelivery: 'none' });
      expect(() => new Function(code)).not.toThrow();
      const names = Object.keys(RT);
      const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
      const target = document.createElement('main');
      const app = new App({});
      app.mount(target);
      return { app, target, code };
    };
    const W = (inner) => `<div data-part="Wrap">${inner}</div>`;

    const loop = mountApp(`    Wrap
      for r in [1, 2]
        Wrap
          for c in [1, 2]
            Wrap
              "#{r}.#{c}"
`);
    try {
      expect(loop.code).toContain('ctx.create_block_1, null, r, i, _inst3)');
      expect(loop.code).toContain('create_block_1(ctx, c, j, r, i, _inst3) {');
      expect(loop.code).toContain('_inst3 = ___inst3;');
      expect(serialize(loop.target)).toBe(`<main>${W(
        `${W(`${W('1.1')}${W('1.2')}<!--for-->`)}${W(`${W('2.1')}${W('2.2')}<!--for-->`)}<!--for-->`)}</main>`);
    } finally {
      loop.app.unmount();
    }

    const branch = mountApp(`    Wrap
      for r in [1, 2]
        Wrap
          if @on
            Wrap
              "row #{r}"
`);
    try {
      expect(branch.code).toContain('ctx.create_block_1(ctx, r, i, _inst3)');
      expect(serialize(branch.target)).toContain(W('row 1'));
      expect(serialize(branch.target)).toContain(W('row 2'));
      branch.app.on.value = false;
      expect(serialize(branch.target)).not.toContain('row 1');
      branch.app.on.value = true;
      expect(serialize(branch.target)).toContain(W('row 2'));
    } finally {
      branch.app.unmount();
    }

    // Both branches of a conditional are called with one argument list:
    // a receiver only the ELSE branch needs still reaches both.
    const either = mountApp(`    Wrap
      for r in [1, 2]
        Wrap
          if @on
            "plain #{r}"
          else
            Wrap
              "boxed #{r}"
`);
    try {
      expect(either.code).toContain('create_block_1(ctx, r, i, _inst3) {');
      expect(either.code).toContain('create_block_2(ctx, r, i, _inst3) {');
      expect(serialize(either.target)).toContain('plain 2');
      either.app.on.value = false;
      expect(serialize(either.target)).toContain(W('boxed 1'));
      expect(serialize(either.target)).toContain(W('boxed 2'));
    } finally {
      either.app.unmount();
    }

    // A block that constructs no child inside the projection takes no
    // receiver: its header is the loop names alone.
    const plain = mountApp(`    Wrap
      for r in [1, 2]
        Wrap
          if @on
            "text #{r}"
`);
    try {
      expect(plain.code).toContain('create_block_1(ctx, r, i) {');
    } finally {
      plain.app.unmount();
    }

    // Depth: the branch threads the row's component on to the loop
    // inside it, and that loop's own per-row component becomes the
    // receiver of the innermost loop.
    const deep = mountApp(`    Wrap
      for r in [1, 2]
        Wrap
          if @on
            for c in ['a', 'b']
              Wrap
                for d in [7]
                  Wrap
                    "#{r}#{c}#{d}"
`);
    try {
      for (const leaf of ['1a7', '1b7', '2a7', '2b7']) expect(serialize(deep.target)).toContain(W(leaf));
    } finally {
      deep.app.unmount();
    }
  });

  test('a child whose construction throws while holding projected blocks is contained at its construct site: the report is its own error, and the mount stands', () => {
    const source = `Kid = component
  render
    b "kid"
Wrap = component
  render
    div
      slot
Broken = component
  render
    div title: missing
      slot
App = component
  items := ['a']
  show := true
  name := 'n'
  render
    div
      Wrap title: nosuchname
        for item, i in items
          span key: i, "#{item}"
        if show
          em "shown"
        span "#{name}"
      Broken
        Kid
        for item, i in items
          span key: i, "#{item}"
      strong "kept"
`;
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    const prior = console.error;
    const reported = [];
    console.error = (label, error) => reported.push([label, error]);
    try {
      app.mount(target);
      const stood = '<main><div data-part="App"><!--rip:child-error: Wrap--><!--rip:child-error: Broken--><strong>kept</strong></div></main>';
      expect(serialize(target)).toBe(stood);
      app.items.value = ['a', 'b'];
      app.show.value = false;
      app.name.value = 'm';
      expect(serialize(target)).toBe(stood);
      app.unmount();
    } finally {
      console.error = prior;
    }
    expect(reported.map(([label, error]) => [label, error?.constructor, error?.message])).toEqual([
      ['[Rip] Wrap construction failed:', ReferenceError, 'nosuchname is not defined'],
      ['[Rip] Broken construction failed:', ReferenceError, 'missing is not defined'],
    ]);
  });

  test('a child whose _init a boundary contained holds no projected blocks: the mount stands on the init placeholder', () => {
    const source = `caught = []
Bad = component
  x := nosuchname
  render
    div
      slot
App = component
  items := ['a']
  onError = (failure) -> caught.push failure
  render
    div
      Bad
        for item, i in items
          span key: i, "#{item}"
`;
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App, caught } = new Function(...names, `${code}\nreturn { App, caught };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    const prior = console.error;
    const printed = [];
    console.error = (...args) => printed.push(args);
    try {
      app.mount(target);
    } finally {
      console.error = prior;
    }
    try {
      expect(printed).toEqual([]);
      expect(caught).toHaveLength(1);
      expect(caught[0].error).toBeInstanceOf(ReferenceError);
      expect(serialize(target)).toBe('<main><div data-part="App"><!--rip:child-init-failed: Bad--></div></main>');
      app.items.value = ['a', 'b'];
      expect(serialize(target)).toBe('<main><div data-part="App"><!--rip:child-init-failed: Bad--></div></main>');
    } finally {
      app.unmount();
    }
  });

  test('failed factory children transfer ownership to their placeholders across keyed moves, removal, and branch replacement', () => {
    const source = `failedRoots = []
Bad = component
  mounted = ->
    failedRoots.push @_root
    throw Error.new("setup boom")
  render
    i "failed"
Good = component
  render
    strong "good"
App = component
  items := [{id: "a"}, {id: "b"}]
  show := true
  onError = -> null
  render
    div
      if show
        Bad
      else
        Good
      for item in items
        Bad key: item.id
`;
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App, failedRoots } = new Function(
      ...names,
      `${code}\nreturn { App, failedRoots };`,
    )(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    const prior = console.error;
    console.error = () => {};
    try {
      app.mount(target);
      const root = app._root;
      const branchPlaceholder = root.childNodes[1];
      const rowA = root.childNodes[2];
      const rowB = root.childNodes[3];
      expect(serialize(target)).toBe(
        '<main><div data-part="App"><!--if--><!--rip:child-error: Bad--><!--rip:child-error: Bad--><!--rip:child-error: Bad--><!--for--></div></main>',
      );

      app.items.value = [{ id: 'b' }, { id: 'a' }];
      expect(root.childNodes).toEqual([root.childNodes[0], branchPlaceholder, rowB, rowA, root.childNodes[4]]);

      app.items.value = [{ id: 'b' }];
      expect(root.childNodes).toEqual([root.childNodes[0], branchPlaceholder, rowB, root.childNodes[3]]);
      expect(rowA.parentNode).toBeNull();

      app.show.value = false;
      expect(branchPlaceholder.parentNode).toBeNull();
      expect(serialize(target)).toBe(
        '<main><div data-part="App"><!--if--><strong data-part="Good">good</strong><!--rip:child-error: Bad--><!--for--></div></main>',
      );
      for (const failedRoot of failedRoots) expect(failedRoot.parentNode).toBeNull();

      app.items.value = [];
      expect(rowB.parentNode).toBeNull();
      expect(serialize(target)).toBe(
        '<main><div data-part="App"><!--if--><strong data-part="Good">good</strong><!--for--></div></main>',
      );
    } finally {
      console.error = prior;
      app.unmount();
    }
  });

  test('the constructor reference resolves: module binding bare, member through the instance (#149 graduated), loop variable bare (dynamic components)', () => {
    const member = compile('A = component\n  Badge = component\n    render\n      span "b"\n  render\n    div\n      Badge\n').code;
    expect(member).toContain('() => new this.Badge({}));');
    const loopVar = compile('A = component\n  kinds := []\n  render\n    div\n      for Widget in kinds\n        Widget label: "w"\n').code;
    expect(loopVar).toContain('() => new Widget({ label: "w" }), _factoryChildren);');
    const reactive = compile('A = component\n  Face := null\n  render\n    div\n      Face\n').code;
    expect(reactive).toContain('() => new this.Face.value({}));');
  });

  test('an unresolvable component name rejects positioned — the compile-knowable half ', () => {
    const err = emitFails('App = component\n  render\n    div\n      Buttonz label: "x"\n',
      /component 'Buttonz' is not defined in this module/s);
    expect(err.start).toBeGreaterThan(0);
    // An import binds the name — no rejection.
    const { code } = compile("import { Kid } from './kid.js'\nApp = component\n  render\n    div\n      Kid label: \"x\"\n");
    expect(code).toContain('() => new Kid({ label: "x" }));');
  });

  test('the construction-failure identity threads the MEMBER name for nested declarations ', () => {
    const { code } = compile('A = component\n  Badge = component\n    render\n      span "b"\n  render\n    div\n      Badge\n');
    expect(code).toContain("__mountChild(this, 'Badge', () => new this.Badge({}));");
    expect(code).toContain("__setupChild(this._inst1, this._el2, 'Badge');");
  });

  test('a child component as a render root returns its element; the parent data-part never lands on the child\'s DOM', () => {
    const { code } = compile(`${KID}App = component
  render
    Kid label: "root"
`);
    expect(code).toContain('return this._el1;');
    // App renders ONLY the child — no element of App's own exists to
    // carry data-part 'App' (the child's render carries 'Kid').
    expect(code).not.toContain("'data-part', 'App'");
  });

  test('the construction thunk binds nothing, so a prop reads a module-level __ name unshadowed', () => {
    const { code } = compile('__prev = 9\nKid = component\n  @label := "k"\n  render\n    div "k"\nApp = component\n  render\n    div\n      Kid label: __prev\n');
    expect(code).toContain("__mountChild(this, 'Kid', () => new Kid({ label: __prev }));");
    expect(() => new Function(code)).not.toThrow();
  });

  test('the projection parameter mints against every name the construct spells, and a nested one against the outer', () => {
    const { code } = compile('__host = 9\nBox = component\n  render\n    div\n      slot\nApp = component\n  render\n    Box\n      Box\n        span "#{__host}"\n');
    expect(code).toContain("__mountChild(this, 'Box', () => new Box({}), null, undefined, null, (__host_) => {\n" +
      "      [this._inst2, this._el3] = __mountChild(this, 'Box', () => new Box({}), null, __host_, null, (__host__) => {\n");
    expect(code).toContain("document.createTextNode(__host ?? '')");
  });
});

describe('child components: props — the pinned contract', () => {
  test('a bare reactive member passes its CONTAINER (no cell); expressions snapshot through a __prop cell', () => {
    const { code } = compile(`${KID}App = component
  name := "n"
  render
    div
      Kid label: name
      Kid label: (name + "!")
`);
    expect(code).toContain('() => new Kid({ label: this.name }));');
    // ONE cell — the expression's, evaluated once; the container pass has none.
    expect(code).toContain('() => new Kid({ label: __prop(\'label\', () => (this.name.value + "!")) }));');
    expect(code.match(/__prop\(/g)).toHaveLength(1);
    expect(code).not.toContain('_updateProp');
  });

  test('a chain rooted at a plain member or a module binding is live in both spellings; a render local or static loop row stays a snapshot', () => {
    // `save.pending` and `@save.pending` emit the same read, and a
    // module binding's chain is the same shape one level up: any of
    // them may end in a signal-backed getter (a mutation's `pending`,
    // a router's `navigating`). A render local lives in _create and a
    // static loop row in its block, so their chains keep the snapshot.
    const { code } = compile(`${KID}mod = { pending: false }
App = component
  save = { pending: false }
  rows = [{ pending: false }]
  render
    div
      Kid label: save.pending
      Kid label: @save.pending
      Kid label: mod.pending
      loc = save
      Kid label: loc.pending
      for r in rows
        Kid label: r.pending
`);
    expect(code.match(/__prop\('label', \(\) => this\.save\.pending\)/g)).toHaveLength(2);
    expect(code).toContain("__prop('label', () => mod.pending)");
    expect(code).toContain('label: loc.pending');
    expect(code).toContain('label: r.pending');
  });

  test('a component-method call is live in both spellings, as a prop and as text; a module function call stays a snapshot', () => {
    // `fieldError(…)` and `@fieldError(…)` emit the same `this.fieldError(…)`
    // read, and the method may read reactive state.
    const { code } = compile(`${KID}helper = (k) -> k
App = component
  errors := {}
  fieldError: (k) -> errors[k]
  render
    div
      Kid label: fieldError("a")
      Kid label: @fieldError("a")
      Kid label: helper("a")
      p fieldError("a")
`);
    expect(code.match(/__prop\('label', \(\) => this\.fieldError\("a"\)\)/g)).toHaveLength(2);
    expect(code).toContain('label: helper("a")');
    expect(code).toMatch(/__effect\(\(\) => \{ this\._t\d+\.data = this\.fieldError\("a"\) \?\? ''; \}\);/);
  });

  test('a function-literal prop takes no cell; a callback INVOKED while the prop evaluates still does', () => {
    // A closure's reads run when the child CALLS it, so the prop's value
    // cannot change: the cell would track nothing (the body never runs
    // inside it) and re-push an identical closure. `.map`'s callback is
    // invoked while the prop is evaluated, so its read is a real
    // dependency — the boundary is the function's VALUE position, never
    // its body.
    const { code } = compile(`${KID}App = component
  name := "n"
  list = ["q"]
  render
    div
      Kid label: (-> name)
      Kid label: (list.map((x) -> name))
`);
    expect(code.match(/__prop\(/g)).toHaveLength(1);
    expect(code).toContain("__prop('label', () => this.list.map(x => this.name.value))");
  });

  test('a bare MODULE-level reactive name shares its container too — the rule one level up ', () => {
    const { code } = compile(`mname := "m"\n${KID}App = component
  render
    div
      Kid label: mname
`);
    expect(code).toContain('() => new Kid({ label: mname }));');
    expect(code).not.toContain('_updateProp');
  });

  test('a loop-variable prop over a reactive collection is a cell p() re-arms — reused keyed blocks re-prop their children (#168;  is stale)', () => {
    const { code } = compile(`${KID}App = component
  items := [{id: 1, t: "a"}]
  render
    div
      for item in items
        Kid key: item.id, label: item.t
`);
    expect(code).toContain("() => new Kid({ label: __prop('label', () => item.t) }), _factoryChildren);");
    expect(code).toMatch(/p\(ctx, __item, __i\) \{[^]*_el3 = __setupChild\(_inst2, _el3, 'Kid', this\);/);
    // The key extracted into the keyFn — never a constructor prop.
    expect(code).toContain('(item, i) => item.id);');
    expect(code).not.toContain('key: item.id }');
  });

  test('computed members pass their container (\'s reactiveMembers rule); readonly and plain members snapshot', () => {
    const { code } = compile(`${KID}App = component
  count := 1
  total ~= count * 2
  limit =! 9
  note = "plain"
  render
    div
      Kid label: total
      Kid label: limit
      Kid label: note
`);
    expect(code).toContain('() => new Kid({ label: this.total }));');
    expect(code).toContain('() => new Kid({ label: this.limit }));');
    expect(code).toContain('() => new Kid({ label: this.note }));');
  });

  test('`label <=> name` passes the container under the __bind_ key (the `<=>`-as-sugar contract); @name spells the same member', () => {
    const a = compile(`${KID}App = component
  name := "n"
  render
    Kid label <=> name
`).code;
    expect(a).toContain('() => new Kid({ __bind_label__: this.name }));');
    expect(a).not.toContain('_updateProp');
    const b = compile(`${KID}App = component
  name := "n"
  render
    Kid label <=> @name
`).code;
    expect(b).toContain('() => new Kid({ __bind_label__: this.name }));');
  });

  test('`<=>` on a child rejects the statically-dead containers: plain members, undeclared names ', () => {
    emitFails(`${KID}App = component
  note = "p"
  render
    Kid label <=> note
`, /'note' is a plain member.*declare it with ':='/s);
    emitFails(`${KID}App = component
  render
    Kid label <=> nowhere
`, /'nowhere' is not declared/);
    emitFails(`${KID}App = component
  note = "p"
  render
    Kid label <=> @note
`, /'@note' is not a reactive member/);
  });

  test('a loop-variable `<=>` RHS passes through raw (row data may hold a container — statically unknowable, \'s reading)', () => {
    const { code } = compile(`${KID}App = component
  cells := []
  render
    div
      for cell in cells
        Kid label <=> cell
`);
    expect(code).toContain('() => new Kid({ __bind_label__: cell }), _factoryChildren);');
  });

  test('boolean-prop shorthand: a bare word resolving to nothing is `word: true` (inline and indented; \'s scope rule)', () => {
    const { code } = compile(`${KID}App = component
  render
    Kid outline, label: "x"
      compact
`);
    expect(code).toContain('() => new Kid({ outline: true, label: "x", compact: true }));');
  });

  test('quoted and data- keys ride as quoted object keys; a reactive one\'s cell names the UNQUOTED prop', () => {
    const { code } = compile(`${KID}App = component
  n := 1
  render
    Kid "data-x": n + 1
`);
    expect(code).toContain('() => new Kid({ "data-x": __prop(\'data-x\', () => (this.n.value + 1)) }));');
  });

  test('positioned rejections: `ref:`, transitions, and non-loop-root `key:` on a child component ', () => {
    emitFails(`${KID}App = component
  el := null
  render
    Kid ref: el
`, /`ref:` captures ELEMENTS/s);
    emitFails(`${KID}App = component
  vis := true
  render
    div
      if vis
        Kid ~fade
`, /transition directive has no child-component reading/s);
    emitFails(`${KID}App = component
  render
    Kid key: 1
`, /`key:` identifies loop rows/s);
  });

  test('a spread argument rejects positioned at the spread, on a child component and on a tag', () => {
    const at = (src, pattern) => {
      const err = emitFails(src, pattern);
      expect(src.slice(err.start, err.end)).toMatch(/^\.\.\./);
    };
    at(`${KID}App = component extends div
  render
    div
      Kid ...@rest
`, /spread has no reading on a child component.*component extends Kid/s);
    at(`${KID}App = component extends div
  render
    div
      Kid label: 'a', ...@rest
`, /spread has no reading on a child component/);
    at(`App = component extends div
  render
    div
      span ...@rest
`, /spread has no render reading/);
    at(`App = component
  items := [1, 2]
  render
    span ...items
`, /spread has no render reading/);
    at(`App = component
  render
    span title: 'a', ...@rest
`, /spread has no render reading/);
    at(`App = component
  render
    span ...[1, 2]
`, /spread has no render reading/);
    expect(lexFails(`App = component
  items := [1, 2]
  render
    = ...items
`, /spread has no render reading/).start).toBe(49);
    // A spread INSIDE an expression is that expression's own.
    expect(() => compile('App = component\n  items := [1, 2]\n  render\n    = Math.max(...items)\n    span title: [...items].join(\',\')\n')).not.toThrow();
  });

  test('a cross-scope render local read in a prop value rejects (the F2 class holds on component positions)', () => {
    emitFails(`${KID}App = component
  vis := true
  render
    x = 5
    div
      if vis
        Kid label: x
`, /reads a render local of an ENCLOSING render scope/);
  });

  // `do (t) -> t` passes the enclosing `t` in as its argument: a read of
  // the render local, however its parameter spells the same name.
  test('an immediately invoked arrow reads its parameters\' names where it stands', () => {
    emitFails(`App = component
  shown := true
  render
    div
      t = 'local'
      if shown
        span (do (t) -> t)
`, /reads a render local of an ENCLOSING render scope/);
  });

  test('duplicate prop keys reject positioned — one key, one writer ', () => {
    // The plain duplicate.
    emitFails(`${KID}App = component
  render
    Kid label: "a", label: "b"
`, /duplicate prop 'label'/s);
    // Quoted and unquoted spellings are ONE JS property.
    emitFails(`${KID}App = component
  render
    Kid label: "a", "label": "b"
`, /duplicate prop 'label'/);
    // A bind and a plain prop of one name write the same member.
    emitFails(`${KID}App = component
  name := "n"
  render
    Kid label: "a", label <=> name
`, /duplicate prop 'label'/);
    // Boolean shorthand collides with an explicit pair.
    emitFails(`${KID}App = component
  render
    Kid compact, compact: 1
`, /duplicate prop 'compact'/);
    // The decisive extends cell (F1): the first key's updater effect
    // and the second's rest application would be TWO live writers.
    emitFails(`Btn = component extends button
  render
    button "b"
App = component
  a := "A"
  b := "B"
  render
    Btn title: (a + "!"), title: b
`, /duplicate prop 'title'/);
    // Split half: the old runtime emits the duplicate keys verbatim.
    const dup = 'Kid = component\n  @label := "k"\n  render\n    div "k"\nApp = component\n  render\n    Kid label: "a", label: "b"\n';
  });

  test('explicit `children:` beside element-body content rejects naming the spellings; alone it passes through (\'s reading)', () => {
    emitFails(`Card = component
  render
    div
      slot
App = component
  render
    Card children: "explicit"
      p "body"
`, /receives `children` TWICE/s);
    emitFails(`Card = component
  render
    div
      slot
App = component
  render
    Card children: "explicit", "inline"
`, /receives `children` TWICE/);
    const { code } = compile('Card = component\n  render\n    div\n      slot\nApp = component\n  render\n    Card children: "explicit"\n');
    expect(code).toContain('() => new Card({ children: "explicit" }));');
  });

  test('a bare TEMPLATE-TAG word naming a value is that value, a text child', () => {
    // Module-bound (hoisted and exported spellings): the binding wins.
    for (const decl of ['div = "TEXT"', 'export div = "TEXT"']) {
      const { code } = compile(`${decl}\nCard = component\n  render\n    section\n      slot\nApp = component\n  render\n    Card div\n`);
      expect(code).toContain("document.createTextNode(div ?? '')");
      expect(code).not.toContain('div: true');
    }
    // Render locals and loop variables keep the shadow-to-text rule.
    const loopVar = compile('Card = component\n  render\n    section\n      slot\nApp = component\n  items := ["x"]\n  render\n    section\n      for div in items\n        Card div\n').code;
    expect(loopVar).toContain('_t0 = document.createTextNode(');
    expect(loopVar).not.toContain('div: true');
    // A module-bound NON-tag word is a text child too (the in-scope
    // rule; the unbound spelling stays boolean shorthand).
    const bound = compile('export compact = "c"\nCard = component\n  render\n    section\n      slot\nApp = component\n  render\n    Card compact\n').code;
    expect(bound).toContain("document.createTextNode(compact ?? '')");
    expect(bound).not.toContain('compact: true');
  });

  test('a class-scope render local in a REACTIVE prop value rides the cell (its closure is created in _create, beside the local)', () => {
    const { code } = compile(`${KID}App = component
  n := 1
  render
    x = 5
    Kid label: x + n
`);
    expect(code).toContain("() => new Kid({ label: __prop('label', () => (x + this.n.value)) }));");
  });
});

describe('child components: children and slot', () => {
  test('indented children build under the child and land through _setChildren; several ride a fragment', () => {
    const { code } = compile(`Card = component
  render
    div.card
      slot
App = component
  render
    Card
      p "hello"
      p "world"
`);
    expect(code).toContain("[this._inst0, this._el1] = __mountChild(this, 'Card', () => new Card({}), null, undefined, null, (__host) => {\n" +
      '      this._frag2 = document.createDocumentFragment();\n');
    expect(code).toContain('      this._frag2.appendChild(this._el3);\n');
    expect(code).toContain('      this._frag2.appendChild(this._el4);\n      return this._frag2;\n    });\n');
    expect(code).not.toContain('children:');
  });

  test('a single child passes directly (\'s shape); inline text children keep their shape, reactive binds live', () => {
    const single = compile('Card = component\n  render\n    div\n      slot\nApp = component\n  render\n    Card "just text"\n').code;
    expect(single).toContain('this._t0 = document.createTextNode("just text");');
    expect(single).toContain('() => new Card({}), null, undefined, null, (__host) => {');
    expect(single).toContain('return this._t0;');
    const live = compile('Card = component\n  render\n    div\n      slot\nApp = component\n  v := 1\n  render\n    Card v\n').code;
    expect(live).toContain("this._t0 = document.createTextNode('');");
    expect(live).toContain('__effect(() => { this._t0.data = this.v.value ?? \'\'; });');
    expect(live).toContain('return this._t0;');
  });

  test('mixed inline text + indented children merge into ONE fragment ', () => {
    const { code } = compile('Card = component\n  render\n    div\n      slot\nApp = component\n  render\n    Card "inline"\n      p "block"\n');
    expect(code.match(/return this\._frag\d+;/g)).toEqual(['return this._frag2;']);
    expect(code).toContain('document.createDocumentFragment();');
    expect(code).toContain('createTextNode("inline")');
    expect(code).toContain("createElement('p')");
  });

  test('two inline text args both render ', () => {
    const { code } = compile('Card = component\n  render\n    div\n      slot\nApp = component\n  v := 1\n  w := 2\n  render\n    Card v, w\n');
    expect(code).toContain('__effect(() => { this._t0.data = this.v.value ?? \'\'; });');
    expect(code).toContain('__effect(() => { this._t1.data = this.w.value ?? \'\'; });');
    expect(code.match(/return this\._frag\d+;/g)).toEqual(['return this._frag2;']);
  });

  test('a bare TEMPLATE-TAG word under a child component is a PROP, and the props type judges it', () => {
    // Resolving to nothing, it is boolean-prop shorthand like any other
    // bare word, after the head or on its own line. The reading is not
    // silent: an undeclared prop is TS2353 against the component's own
    // props type, at the word, which names the prop and the type the
    // emitter could only call ambiguous — and does so for an IMPORTED
    // component too, where the emitter can see no props at all.
    for (const use of ['Card div', 'Card\n      div']) {
      const { code } = compile(`Card = component\n  render\n    div\n      slot\nApp = component\n  render\n    ${use}\n`);
      expect(code).toContain('div: true');
    }
  });

  test('props, events, and children mix in the indented body (\'s split)', () => {
    const { code } = compile(`Card = component extends div
  @title := "t"
  render
    div
      slot
App = component
  onClick = (e) ->
    e
  render
    Card title: "t"
      compact
      p "child"
      @click: @onClick
`);
    expect(code).toContain('() => new Card({ title: "t", compact: true }), null, undefined, null, (__host) => {');
    expect(code).toContain('return this._el2;');
    expect(code).toContain("addEventListener('click'");
  });

  test('nested child components inside children blocks recurse (a component child of a component)', () => {
    const { code } = compile(`${KID}Card = component
  render
    div
      slot
App = component
  render
    Card
      Kid label: "nested"
`);
    // The nested child constructs inside the projection, under the
    // receiver the projection is handed.
    expect(code).toContain("__mountChild(this, 'Card', () => new Card({}), null, undefined, null, (__host) => {\n" +
      "      [this._inst2, this._el3] = __mountChild(this, 'Kid', () => new Kid({ label: \"nested\" }), null, __host);\n" +
      '      return this._el3;\n    });\n');
  });

  test('the slot line: a class slot inserts its children once; a branch slot holds them through ctx', () => {
    const cls = compile('Card = component\n  render\n    div\n      slot\n').code;
    expect(cls).toContain(
      "this._slot1 = this.children instanceof Node ? this.children : (this.children != null ? " +
      "document.createTextNode(String(this.children)) : document.createComment(''));");
    const fac = compile('Card = component\n  vis := true\n  render\n    div\n      if vis\n        slot\n').code;
    expect(fac).toContain('_slot2 = __heldSlot(ctx.children);');
  });

  test('slot is structurally single: a second slot, a loop-row slot, and slot arguments reject positioned ', () => {
    emitFails('Card = component\n  render\n    div\n      slot\n      slot\n', /second `slot` in one render/s);
    emitFails('Card = component\n  items := [1]\n  render\n    div\n      for item in items\n        slot\n',
      /`slot` inside a loop row/s);
    emitFails('Card = component\n  render\n    div\n      slot "fallback"\n', /`slot` takes no arguments/s);
  });

  test('a slot under an if folds and unfolds several root children: the same nodes leave and return', () => {
    const { code } = compile(`SideBox = component
  @open := true
  render
    section
      if open
        slot
App = component
  shown := true
  render
    SideBox open: shown
      p "one"
      span "two"
`, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    app.mount(target);
    const open = serialize(target);
    expect(open).toContain('<p>one</p><span>two</span>');
    const section = target.childNodes[0];
    const elements = () => section.childNodes.filter((n) => n.nodeType === 1);
    const [p, span] = elements();
    expect([p.tagName, span.tagName]).toEqual(['p', 'span']);

    app.shown.value = false;
    expect(serialize(target)).not.toContain('<p>one</p>');
    expect(serialize(target)).not.toContain('<span>two</span>');

    app.shown.value = true;
    expect(serialize(target)).toBe(open);
    // the same nodes come back, so their state (a typed value, a scroll) survives
    const [p2, span2] = elements();
    expect(p2).toBe(p);
    expect(span2).toBe(span);

    app.shown.value = false;
    expect(serialize(target)).not.toContain('<p>one</p>');
    app.unmount();
  });

  // Slotted children whose top level is itself a conditional place their
  // branch after mount, beside the branch's anchor; the held slot carries
  // whatever its run holds when it folds, wherever the branch has moved.
  const heldBranch = (children, open, before = '') => {
    const { code } = compile(`${before}Box = component
  @open := true
  render
    section
      if open
        slot
App = component
  shown := ${open}
  ready := false
  items := ['a']
  render
    Box open: shown
${children}`, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    app.mount(target);
    return { app, html: () => serialize(target) };
  };
  const LONE_IF = "      if ready\n        p 'loaded'\n      else\n        span 'loading'\n";

  for (const open of [true, false]) {
    test(`a slot under an if holds a root-level conditional, open ${open} at mount: the branch shows, swaps while folded, and leaves nothing behind`, () => {
      const { app, html } = heldBranch(LONE_IF, open);
      if (!open) {
        expect(html()).not.toContain('loading');
        app.shown.value = true;
      }
      expect(html()).toContain('<span>loading</span>');

      app.shown.value = false;
      expect(html()).not.toContain('loading');
      app.ready.value = true;
      expect(html()).not.toContain('loaded');

      app.shown.value = true;
      expect(html()).toContain('<p>loaded</p>');
      expect(html()).not.toContain('loading');

      app.shown.value = false;
      expect(html()).toBe('<main><section data-part="Box"><!--if--></section></main>');
      app.unmount();
    });
  }

  test('a slot under an if holds a root-level loop: rows replaced while folded return as the new rows, and fold whole', () => {
    const { app, html } = heldBranch("      for item in items\n        b item\n", true);
    expect(html()).toContain('<b>a</b>');
    app.shown.value = false;
    app.items.value = ['b', 'c'];
    expect(html()).toBe('<main><section data-part="Box"><!--if--></section></main>');
    app.shown.value = true;
    expect(html()).toContain('<b>b</b><b>c</b>');
    expect(html()).not.toContain('<b>a</b>');
    app.items.value = ['c', 'd'];
    app.shown.value = false;
    expect(html()).toBe('<main><section data-part="Box"><!--if--></section></main>');
    app.unmount();
  });

  test('a slot under an if holds a child component rooted at a conditional: its branch shows and swaps while folded', () => {
    const { app, html } = heldBranch('      Tree ready: ready\n', false, `Tree = component
  @ready := false
  render
    if ready
      p 'loaded'
    else
      span 'loading'
`);
    app.shown.value = true;
    expect(html()).toContain('<span>loading</span>');
    app.shown.value = false;
    app.ready.value = true;
    app.shown.value = true;
    expect(html()).toContain('<p>loaded</p>');
    expect(html()).not.toContain('loading');
    app.shown.value = false;
    expect(html()).toBe('<main><section data-part="Box"><!--if--></section></main>');
    app.unmount();
  });

  test('a slot under an if holds a conditional among other roots: a branch swapped while shown folds with the rest', () => {
    const { app, html } = heldBranch("      h1 'title'\n" + LONE_IF + "      em 'end'\n", true);
    expect(html()).toMatch(/<h1>title<\/h1>.*<span>loading<\/span>.*<em>end<\/em>/);
    app.ready.value = true;
    expect(html()).toMatch(/<h1>title<\/h1>.*<p>loaded<\/p>.*<em>end<\/em>/);

    app.shown.value = false;
    expect(html()).toBe('<main><section data-part="Box"><!--if--></section></main>');
    app.shown.value = true;
    expect(html()).toMatch(/<h1>title<\/h1>.*<p>loaded<\/p>.*<em>end<\/em>/);
    expect(html()).not.toContain('loading');
    app.unmount();
  });
});

describe('child components: events — `@event:` is a DOM listener on the child\'s host', () => {
  const HOSTED = 'Kid = component extends button\n  @label := "k"\n  render\n    button\n      = @label\n';

  test('an explicit `@click:` binding listens on the element the child inherits (\'s exact line); a bare directive rejects', () => {
    const { code } = compile(`${HOSTED}App = component
  onClick = (e) ->
    e
  render
    Kid @click: @onClick
`);
    expect(code).toContain(
      "if (this._inst0) __hostOf(this._inst0, 'click').addEventListener('click', (e) => __batch(() => (this.onClick)(e)));");
    lexFails(`${KID}App = component
  onSave = (e) ->
    e
  render
    Kid @save
`, /`@save` needs a handler/);
  });

  test('a custom name on a hosted child listens on its host as it would on a native element, the handler untyped', () => {
    const { code } = compile(`${HOSTED}App = component
  onSave = (e) ->
    e
  render
    Kid @save: @onSave
`, { runtimeDelivery: 'none', face: 'ts' });
    expect(code).toContain("(__hostOf(this._inst0, 'save') as NonNullable<InstanceType<typeof Kid>['__host']>['el']).addEventListener(");
    expect(code).toContain("as any)");
  });

  test('the listener param mints against the handler\'s reads ', () => {
    const { code } = compile(`${HOSTED}App = component
  e := 1
  render
    Kid @click: (=> e + 1)
`);
    expect(code).toMatch(/addEventListener\('click', \(e_\) => __batch\(\(\) => \(.*\)\(e_\)\)\)/);
  });

  test('the face: a child declares its host as a record, and a listener claims the handler\'s target as it', () => {
    const ts = (src) => compile(src, { runtimeDelivery: 'none', face: 'ts' }).code;
    const hosted = ts(`${HOSTED}Part = component extends Kid
  render
    Kid
Bare = component
  render
    div "b"
App = component
  render
    Kid @click: (e) -> e
`);
    expect(hosted).toContain("declare __host: { el: HTMLElementTagNameMap['button'] };");
    expect(hosted).toContain("declare __host: InstanceType<typeof Kid>['__host'];");
    expect(hosted).toContain('declare __host: {};');
    expect(hosted).toContain("(__hostOf(this._inst0, 'click') as NonNullable<InstanceType<typeof Kid>['__host']>['el']).addEventListener(");
    expect(hosted).toContain(
      "as (e: HTMLElementEventMap['click'] & { target: Extract<NonNullable<InstanceType<typeof Kid>['__host']>, { el: unknown }>['el']; " +
      "currentTarget: Extract<NonNullable<InstanceType<typeof Kid>['__host']>, { el: unknown }>['el'] }) => unknown)");
  });

  test('`@emit` names no member; a declared `emit` is the author\'s own; BARE `emit` stays a bare call', () => {
    emitFails('Kid = component\n  fire = ->\n    @emit "save", 1\n  render\n    div "k"\n',
      /`@emit` is not a component member — a child notifies its parent through a callback prop: declare `@onSaved\?: \(\) => void` and call `onSaved\?\(\)`/);
    const own = compile('Kid = component\n  emit = (n) -> n\n  fire = ->\n    @emit 1\n  render\n    div "k"\n').code;
    expect(own).toContain('return this.emit(1);');
    const bare = compile('Kid = component\n  fire = ->\n    emit "save", 1\n  render\n    div "k"\n').code;
    expect(bare).toContain('return emit("save", 1);');
  });
});

describe('`extends <tag>`: the rest-forwarding surface', () => {
  test('static __extends + the inherited-target binding lines (\'s order: create, inherited, data-part)', () => {
    const { code } = compile('Btn = component extends button\n  @label := "b"\n  render\n    button\n      = @label\n');
    expect(code).toContain("static __extends = 'button';");
    const created = code.indexOf("this._el0 = this._asChild ? this._adoptChild() : document.createElement('button');");
    const bound = code.indexOf('this._inheritedEl = this._el0;');
    const applied = code.indexOf('this._applyRestToInheritedEl();');
    const part = code.indexOf("setAttribute('data-part', 'Btn')");
    expect(created).toBeGreaterThan(-1);
    expect(bound).toBeGreaterThan(created);
    expect(applied).toBeGreaterThan(bound);
    expect(part).toBeGreaterThan(applied);
    // The rest machinery itself is the runtime's — never re-emitted.
    expect(code).not.toContain('_setRestProp(key, value) {');
  });

  test('only the FIRST class-scope element of the tag binds (\'s rule)', () => {
    const { code } = compile('Btn = component extends button\n  render\n    div\n      button "one"\n      button "two"\n');
    expect(code.match(/this\._inheritedEl =/g)).toHaveLength(1);
    expect(code).toContain('this._inheritedEl = this._el1;');
  });

  test("a key the element's own line sets is the line's: recorded before rest applies", () => {
    const own = (src) => {
      const { code } = compile(src);
      const m = code.match(/this\._inheritedOwn = new Set\(\[(.*?)\]\);/);
      if (m === null) return null;
      expect(code.indexOf(m[0])).toBeLessThan(code.indexOf('this._applyRestToInheritedEl();'));
      expect(code.indexOf(m[0])).toBeGreaterThan(code.indexOf('this._inheritedEl ='));
      return JSON.parse(`[${m[1]}]`).sort();
    };
    // Pairs on the line and in the body; a quoted key is its own spelling.
    expect(own("Btn = component extends button\n  render\n    button type: 'button', \"aria-label\": 'x'\n      title: 't'\n      slot\n")).toEqual(['aria-label', 'title', 'type']);
    // The selector spells `class` and `id`; `class` and `className` are one attribute.
    expect(own("Btn = component extends button\n  render\n    button#go.primary\n      slot\n")).toEqual(['class', 'className', 'id']);
    expect(own("Btn = component extends button\n  lit := true\n  render\n    button.('a', lit and 'b')\n      slot\n")).toEqual(['class', 'className']);
    // Listeners, `ref:`, and a bind are not keys: the line's and the caller's both apply.
    expect(own("Field = component extends input\n  el := null\n  text := ''\n  render\n    input ref: el, value <=> text, @input: (-> null)\n")).toBeNull();
    // Only the inherited element's line counts.
    expect(own("Btn = component extends button\n  render\n    div title: 'outer'\n      button\n        span lang: 'en'\n")).toBeNull();
  });

  test('a rest key the line sets never reaches the element, fixed or updated; the others still do', () => {
    const source = `Btn = component extends button
  render
    button type: 'button'
      slot
App = component
  kind := 'submit'
  render
    div
      Btn type: (kind + ''), title: (kind + '!'), 'go'
`;
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    try {
      app.mount(target);
      expect(serialize(target)).toBe('<main><div data-part="App"><button title="submit!" data-part="Btn" type="button">go</button></div></main>');
      app.kind.value = 'reset';
      expect(serialize(target)).toBe('<main><div data-part="App"><button title="reset!" data-part="Btn" type="button">go</button></div></main>');
    } finally {
      app.unmount();
    }
  });

  test('`@rest.disabled` reads through the reactive rest view', () => {
    const { code } = compile('Btn = component extends button\n  render\n    button\n      = @rest.disabled\n');
    expect(code).toContain('this.rest.value.disabled');
  });
});


describe('member initialization order is observable source order', () => {
  test('a state above a plain member initializes first; the plain member reads it', () => {
    const src = [
      'trace = []',
      'mark = (n, v) ->',
      '  trace.push n',
      '  v',
      'C = component',
      '  a := mark "state", 1',
      '  b = mark "plain", a + 1',
    ].join('\n');
    const { code } = compile(src, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { trace, x } = new Function(...names, `${code}\nreturn { trace, x: new C() };`)(
      ...names.map((name) => RT[name]),
    );
    expect([trace, x.b]).toEqual([['state', 'plain'], 2]);
  });
});

// A component tag may be a member path (`Menu.Trigger`): the leaf is a
// component name, the root resolves as a bare tag's name does, and a
// lowercase leaf is a member read.
describe('component tags through a member path', () => {
  const NS = [
    'Root = component',
    '  offer @open := true',
    '  render',
    '    slot',
    'Item = component extends button',
    '  accept open from Root',
    '  render',
    '    button @click: (-> open = false)',
    '      slot',
    'helper = -> "h"',
    'Menu = { Root, Item, helper }',
    'UI = { Menu }',
  ].join('\n');
  const page = (render) => `${NS}\nPage = component\n  flag := true\n  render\n${render}`;

  test('a member tag with inline attributes and a text child constructs through the member, named by its path', () => {
    const { code } = compile(page("    Menu.Root open <=> flag\n      Menu.Item class: 'btn', 'close'\n"));
    expect(code).toContain('new Menu.Root({ __bind_open__: this.flag');
    expect(code).toContain('new Menu.Item({ class: "btn" })');
    expect(code).toContain("__mountChild(this, 'Menu.Item', ");
    expect(code).toContain("__setupChild(this._inst2, this._el3, 'Menu.Item');");
    expect(code).not.toContain('.data = Menu.Item(');
  });

  test('a bare member line, indented attributes with children, and a deeper path all construct', () => {
    const bare = compile(page('    div\n      Menu.Item\n')).code;
    expect(bare).toContain('new Menu.Item({})');
    const indented = compile(page("    Menu.Root\n      Menu.Item\n        class: 'btn'\n        span 'close'\n")).code;
    expect(indented).toContain('new Menu.Item({ class: "btn" })');
    expect(indented).toContain(", null, __host, null, (__host_) => {");
    const deep = compile(page("    UI.Menu.Item 'x'\n")).code;
    expect(deep).toContain('new UI.Menu.Item({');
    expect(deep).toContain("__mountChild(this, 'UI.Menu.Item', ");
  });

  test('a lowercase leaf is a member read: text, not a construction', () => {
    const { code } = compile(page('    div\n      Menu.helper\n'));
    expect(code).toContain('this._t0.data = Menu.helper ?? \'\';');
    expect(code).not.toContain('new Menu.helper');
  });

  test('the member tag mounts: the bind reaches the root, the projection lands under it, and an accept through the member reads the root', () => {
    const { code } = compile(page("    Menu.Root open <=> flag\n      Menu.Item class: 'btn', 'close'\n"), { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { Page, Menu } = new Function(...names, `${code}\nreturn { Page, Menu };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new Page({});
    try {
      app.mount(target);
      const root = app._children.find((c) => c instanceof Menu.Root);
      const item = app._children.find((c) => c instanceof Menu.Item);
      expect(root).toBeDefined();
      expect(item).toBeDefined();
      expect(root.open).toBe(app.flag);
      expect(item.open).toBe(root.open);
      expect(item._parent).toBe(root);
      const button = target.childNodes.find((n) => n.tagName === 'button');
      expect(button).toBeDefined();
      expect(serialize(target)).toContain('btn');
      button.dispatchEvent({ type: 'click', target: button, bubbles: false });
      expect(app.flag.value).toBe(false);
    } finally {
      app.unmount();
    }
  });

  // A host or a provider named through a path roots at an import: the
  // declaration file spells their types through it.
  const LIB = "import * as Lib from './lib.rip'\n";

  test('`component extends <Member>`: the host is named by its path, and the first class-scope construction of it takes rest', () => {
    const { code } = compile(`${LIB}Wrap = component extends Lib.Item\n  render\n    Lib.Item data-wrap: 'y'\n      slot\n`);
    expect(code).toContain("static __extends = 'Lib.Item';");
    expect(code).toContain('new Lib.Item({ ...this._rest, "data-wrap": "y", children: this.children })');
    expect(code).toContain('children: this.children }), null, undefined, ["data-wrap"]);');
    emitFails(`${LIB}Wrap = component extends Lib.Item\n  render\n    div "x"\n`, /never constructs a 'Lib\.Item' at class scope/);
  });

  test('`accept … from <Member>` reads the provider through the member', () => {
    const { code } = compile(`${LIB}Part = component\n  accept open from Lib.Root\n  render\n    span\n`);
    expect(code).toContain("this.open = getContext(Lib.Root, 'open');");
  });

  test('a host or a provider named through a path rooted at a binding of the module rejects: the declaration file could not spell it', () => {
    emitFails(`${NS}\nWrap = component extends Menu.Item\n  render\n    Menu.Item\n`, /'component extends Menu\.Item' roots at 'Menu', a binding of this module/);
    emitFails(`${NS}\nPart = component\n  accept open from Menu.Root\n  render\n    span\n`, /accept reads from 'Menu\.Root', which roots at 'Menu', a binding of this module/);
  });

  test('a class static holding a component constructs through the static, never a text call', () => {
    const src = [
      'Trigger = component extends button',
      '  render',
      '    button',
      '      slot',
      'Menu = component',
      '  render',
      '    slot',
      'Menu.Trigger = Trigger',
      'Page = component',
      '  render',
      '    div',
      "      Menu.Trigger class: 'btn', 'Open'",
    ].join('\n');
    const { code } = compile(src);
    expect(code).toContain('new Menu.Trigger({ class: "btn" })');
    expect(code).not.toContain('.data = Menu.Trigger(');
  });

  test('an unbound root, and a leaf that is no component name, reject at each of the three positions', () => {
    emitFails("Page = component\n  render\n    Nope.Trigger class: 'x'\n", /component 'Nope\.Trigger' is not defined in this module/);
    emitFails('Wrap = component extends Nope.Item\n  render\n    div\n', /'Nope\.Item' is neither/);
    emitFails('Part = component\n  accept open from Nope.Root\n  render\n    span\n', /'Nope\.Root' is not one/);
    emitFails(`${LIB}Part = component\n  accept open from Lib.helper\n  render\n    span\n`, /'Lib\.helper' is not one/);
  });
});

// The template gate (docs/TEMPLATES-PLAN.md phase 3): a template
// rewrite applies only in a template position. A handler body (an
// arrow after `@ev:`, `(e)` or `=`), the rest of a line after such an
// arrow, an `= expr` text body and a bracket group are code; an arrow
// right after an element (`div ->`, `div title: 't', ->`) opens its
// children, which are template. An inline `render div "x"` ends with
// its line.
describe('the template gate', () => {
  const js = (src) => fullCompile(src, { runtimeDelivery: 'none' }).code;

  test('a hyphen inside `= expr` text reads as it does in code, never as a joined key', () => {
    // A tight hyphen in a ternary branch is subtraction, as outside a
    // template — never the string "a-b".
    const tight = js('Foo = component\n  a := 1\n  b := 2\n  ok := true\n  render\n    div\n      = ok ? a-b : a\n');
    expect(tight).toContain('this.ok.value ? (this.a.value - this.b.value) : this.a.value');
    expect(tight).not.toContain('"a-b"');
    const code = js('Foo = component\n  a := 1\n  b := 2\n  ok := true\n  render\n    div\n      = ok ? (a-b) : a\n');
    expect(code).toContain('this.a.value - this.b.value');
    expect(code).not.toContain('"a-b"');
  });

  test('an inline render ends with its line: a later method reads `@click` as a member', () => {
    const code = js('Foo = component\n  render div "x"\n  onClick: -> 1\n  helper: ->\n    d = 3\n    p @click\n');
    expect(code).toContain('p(this.click)');
  });

  test('a handler body is code: `log @click` is a call, `~mask` is bitwise not', () => {
    const one = js('Foo = component\n  onClick: -> 1\n  render\n    button @click: ->\n      log @click\n      x = 1\n    span "y"\n');
    expect(one).toContain('log(this.click)');
    const two = js('Foo = component\n  mask := 3\n  render\n    button @click: ->\n      y = ~mask\n      console.log y\n    span "t"\n');
    expect(two).toContain('y = ~this.mask.value');
    expect(two).not.toContain('__transition__');
    const oneLine = js('Foo = component\n  mask := 3\n  render\n    button @click: (-> y = ~mask), "t"\n');
    expect(oneLine).toContain('~this.mask.value');
    expect(oneLine).not.toContain('__transition__');
  });

  test('a pair value is code: `title: ~mask` is bitwise not; an element argument `~fade` is a transition', () => {
    const code = js('Foo = component\n  mask := 3\n  shown := true\n  render\n    div\n      span title: ~mask, "t"\n      if shown\n        p ~fade, "x"\n');
    expect(code).toContain('~this.mask.value');
    expect(code).toContain('__transition');
  });

  test('`div ->` children are template: text, transitions and listeners keep their meaning there', () => {
    const block = js('Foo = component\n  go: -> 1\n  n := 1\n  shown := true\n  render\n    div ->\n      = n\n      button @click: go, "b"\n      if shown\n        p ~fade, "x"\n');
    expect(block).toContain("this.n.value ?? ''");
    expect(block).toContain("addEventListener('click'");
    expect(block).toContain('__transition');
    lexFails('Foo = component\n  onClick: -> 1\n  render\n    div ->\n      button @click\n', /`@click` needs a handler/);
    const attrs = js('Foo = component\n  render\n    div title: "t", ->\n      span "after attrs"\n');
    expect(attrs).toContain("setAttribute('title', \"t\")");
    expect(attrs).toContain('createTextNode("after attrs")');
    const oneLine = js('Foo = component\n  render\n    div -> span "one"\n');
    expect(oneLine).toContain("createElement('span')");
  });

  test('an element after `then`/`else` on an inline branch is in template position', () => {
    const head = 'A = component\n  @x: boolean = true\n  go: -> 1\n  render\n    div\n      ';
    expect(js(head + 'if @x then button @a-b: go\n')).toContain("addEventListener('a-b'");
    const custom = js(head + 'if @x then sl-input @sl-change: go\n');
    expect(custom).toContain("createElement('sl-input')");
    expect(custom).toContain("addEventListener('sl-change'");
    expect(js(head + 'if @x then span "a" else button @c-d: go\n')).toContain("addEventListener('c-d'");
    lexFails(head + 'if @x then button @x-y\n', /`@x-y` needs a handler/);
    lexFails(head + "if @x then button @'a-b': go\n", /written unquoted/);
  });

  test('event-name and modifier rejections name what was written', () => {
    const at = (line) => 'A = component\n  go: -> 1\n  render\n    ' + line + '\n';
    lexFails(at('button @click.once: go'), /event modifiers are not supported — handle it in the listener: `@click: \(e\) -> …`/);
    lexFails(at('button @click.stop: go'), /e\.stopPropagation\(\)/);
    lexFails(at('button @a-1: go'), /words joined by tight hyphens/);
    lexFails(at('button @x - y: go'), /words joined by tight hyphens/);
    const bare = lexFails(at('button @x-y'), /`@x-y` needs a handler — write `@x-y: handler` for a listener$/m);
    expect(bare.message).not.toContain('= @x');
  });

  test('`then`/`else` in a value or text is code: a tight `a-b` there is subtraction', () => {
    const head = 'Foo = component\n  ok := true\n  a := 5\n  b := 2\n  render\n    div\n      ';
    expect(js(head + '= if ok then a-b else a\n')).toContain('(this.a.value - this.b.value)');
    expect(js(head + 'span title: if ok then a-b else a\n')).toContain('(this.a.value - this.b.value)');
    expect(js(head + 'x = if ok then a-b else 0\n      p x\n')).toContain('this.a.value - this.b.value');
  });

  test('an inline render with a block under it keeps the whole block as template', () => {
    const code = js('Foo = component\n  n := 1\n  ok := true\n  render div\n    span "a"\n    = n\n    .card "c"\n    if ok\n      p ~fade, "x"\n  helper: -> log @click\n');
    expect(code).toContain("this.n.value ?? ''");
    expect(code).toContain("className = 'card'");
    expect(code).toContain('__transition');
    expect(code).not.toContain('String(~fade)');
    expect(code).toContain('log(this.click)');
  });

  test("an element's own argument list is template position, like its paren-less arguments", () => {
    const code = js('Foo = component\n  name := "a"\n  shown := true\n  render\n    input(value <=> name)\n    if shown\n      p(~fade, "x")\n');
    expect(code).toContain('this.name.value = e.target.value');
    expect(code).toContain('__transition');
    expect(code).not.toContain('String(~fade)');
    // A line-start call of a word that names no element is text.
    const text = js('Foo = component\n  dir := "/a"\n  render\n    p\n      basename(@dir) + "/"\n');
    expect(text).toContain('basename(this.dir.value) + "/"');
  });

  test('an arrow ending a handler value is a function argument: its body is code', () => {
    const head = 'Foo = component\n  mask := 3\n  go: -> 1\n  render\n    ';
    for (const call of ['debounce ->', 'debounce =>', 'wrap go, ->']) {
      const code = js(head + 'button @click: ' + call + '\n      log ~mask\n    span "s"\n');
      expect(code).toContain('log(~this.mask.value)');
      expect(code).not.toContain('__transition__');
    }
  });

  test('`@click.prevent` with no `:` on a non-member rejects as a modifier', () => {
    emitFails('A = component\n  render\n    button @click.prevent\n', /event modifiers are not supported — handle it in the listener: `@click: \(e\) -> e\.preventDefault\(\); …`/);
    const chain = js('A = component\n  click := {prevent: 1}\n  render\n    p @click.prevent\n');
    expect(chain).toContain('this.click.value.prevent');
  });

  test('a render local is code through its whole value: blocks and `else` lines included', () => {
    const head = 'Foo = component\n  ok := true\n  a := 5\n  b := 2\n  render\n    ';
    const tail = '\n    p x\n';
    for (const value of ['x = if ok\n      1\n    else a-b', 'x = unless ok\n      1\n    else a-b',
                         'x =\n      if ok then a-b else 0', 'x = if ok\n      a-b\n    else 0']) {
      const code = js(head + value + tail);
      expect(code).toContain('this.a.value - this.b.value');
      expect(code).not.toMatch(/[^.]a-b/);
    }
    // The next line at the local's indent is template again.
    const after = js(head + 'x = if ok then 1 else 2\n    if ok then sl-icon "i"' + tail);
    expect(after).toContain("createElement('sl-icon')");
  });

  test("an element's argument list spanning lines is template position", () => {
    const code = js('Foo = component\n  ok := true\n  render\n    div\n      if ok\n        p(\n          title: "t"\n          ~fade\n        )\n');
    expect(code).toContain('__transition');
    expect(code).not.toContain('String(~fade)');
  });

  test('values spanning lines are code: brackets, `key:` blocks and a value `if`\'s `else` line', () => {
    const head = 'Bar = component\n  render span "b"\nFoo = component\n  ok := true\n  n := 1\n  a := 5\n  b := 2\n  render\n    div\n      ';
    for (const body of [
      'div title: (if ok\n        1\n      else a-b)',
      'div title: [if ok\n        1\n      else a-b]',
      'Bar title: (\n        if ok then a-b else 0\n      )',
      'p f(\n        if ok then a-b else 0\n      )',
      'div title: (switch n\n        when 1 then a-b\n        else 0)',
      'Bar\n        title:\n          if ok then a-b else 0',
      'div\n        title:\n          if ok then a-b else 0',
      'Bar\n        title: if ok\n          1\n        else a-b',
    ]) {
      const code = js(head + body + '\n');
      expect(code).toContain('this.a.value - this.b.value');
      expect(code).not.toMatch(/[^.\w]a-b/);
    }
  });

  test('a hyphen run the lexer joined at a value block\'s start rejects instead of emitting it raw', () => {
    const head = 'Foo = component\n  ok := true\n  a := 5\n  b := 2\n  render\n    div\n      ';
    lexFails(head + 'x = if ok\n        1\n      else\n        a-b\n      p x\n', /`a-b` here is a value, not an element — write it with spaces \(`a - b`\) for subtraction/);
    lexFails(head + 'x = try\n        JSON.parse "1"\n      catch\n        a-b\n      p x\n', /`a-b` here is a value/);
  });

  test('a lone `.` line with children is an implicit div', () => {
    const code = js('Foo = component\n  render\n    div\n      .\n        span "inside"\n');
    expect(code).toContain("createElement('span')");
    expect(code.match(/createElement\('div'\)/g).length).toBe(2);
  });
});

describe('ternaries in templates', () => {
  test('a ternary branch ending in subtraction reads the members, tight hyphen included', () => {
    for (const value of ['ok ? a - b : 0', 'ok ? a-b : 0']) {
      const code = fullCompile(`Q = component\n  ok := true\n  a := 5\n  b := 3\n  render\n    p title: ${value}\n    div\n      = ${value}\n`, { runtimeDelivery: 'none' }).code;
      expect(code.match(/this\.ok\.value \? \(this\.a\.value - this\.b\.value\) : 0/g).length).toBe(2);
      expect(code).not.toContain('"a-b"');
    }
  });
});

describe('selector shorthands', () => {
  const js = (src) => fullCompile(src, { runtimeDelivery: 'none' }).code;
  const at = (line) => `Foo = component\n  name := 'n'\n  render\n    div\n      ${line}\n`;

  test('a plain class or id works: names with digits after a hyphen, a custom element, one id anywhere in the chain', () => {
    expect(js(at('div.p-4 "x"'))).toContain("className = 'p-4'");
    expect(js(at('.p-4 "x"'))).toContain("className = 'p-4'");
    const nested = js(at('div.col-span-2\n        span "c"'));
    expect(nested).toContain("className = 'col-span-2'");
    expect(nested).toContain("createElement('span')");
    const chain = js(at('div.card#a.big "x"'));
    expect(chain).toContain("id = 'a'");
    expect(chain).toContain("className = 'card big'");
    expect(js(at('div#main.card "x"'))).toContain("id = 'main'");
    expect(js(at('sl-icon#ic "i"'))).toContain("id = 'ic'");
    expect(js(at('#main "x"'))).toContain("id = 'main'");
  });

  test('an id glues after a class with several digit runs, and the text stays', () => {
    for (const [line, cls] of [['div.p-4-2#x "y"', 'p-4-2'], ['div.p-4-2-8#x "y"', 'p-4-2-8'], ['.p-4-2#x "y"', 'p-4-2'], ['div.w-1-2.h-3-4#x "y"', 'w-1-2 h-3-4'], ['div.a-1-2.b#x "y"', 'a-1-2 b']]) {
      const code = js(at(line));
      expect(code).toContain("id = 'x'");
      expect(code).toContain('createTextNode("y")');
      expect(code).toContain(`className = '${cls}'`);
    }
  });

  test('an id is a name from the one identifier vocabulary, non-ASCII letters included', () => {
    const code = js(at('p#café "v"'));
    expect(code).toContain("id = 'café'");
    expect(code).toContain('createTextNode("v")');
  });

  test("anything a shorthand can't hold rejects, naming the attribute spelling", () => {
    lexFails(at('div.w-1/2 "x"'), /a class shorthand is letters, digits, `-` and `_` — write `class: 'w-1\/2'`/);
    lexFails(at('div.hover:bg-red "x"'), /write `class: 'hover:bg-red'`/);
    lexFails(at('div.w-[10px] "x"'), /write `class: 'w-\[10px\]'`/);
    lexFails(at('div.mt-2.5 "x"'), /write `class: 'mt-2.5'`/);
    lexFails(at('b#1 "hello"'), /an id shorthand is a name starting with a letter — write `id: '1'`/);
    lexFails(at('div#a#b "x"'), /an element has one id/);
    lexFails(at('div.card#a.big#b "x"'), /an element has one id/);
  });

  test('a `#word` glued to a value rejects; spaced, it is a comment', () => {
    lexFails(at('span title: name#t'), /`#t` is no element id here: an id follows the HTML tag or `\.class` that starts its line \(otherwise write `id: 't'`\), and a comment needs a space before `#`/);
    const comment = js(at('p "x" # a note'));
    expect(comment).toContain('createTextNode("x")');
    expect(comment).not.toContain('note');
  });

  test('a bare `.` line takes an id too', () => {
    const one = js(at('.card#main "x"'));
    expect(one).toContain("id = 'main'");
    expect(one).toContain("className = 'card'");
    expect(js(at('.a.b#x "x"'))).toContain("className = 'a b'");
  });

  test('the rules hold only for the selector heading its line: a chain in a value reads as code', () => {
    // Loop variables spelled like tags, in values: member access and
    // arithmetic, exactly as outside a template.
    const loop = (body) => js(`Foo = component\n  items := [{w: 3, parts: [1, 2], title: 't'}]\n  ok := true\n  render\n    div\n      for a in items\n        ${body}\n`);
    expect(loop('span title: a.w-1.toFixed(2)')).toContain('a.w - (1).toFixed(2)');
    expect(loop('span title: a.parts[1]')).toContain('a.parts[1]');
    expect(loop('p ok ? a.title:"none"')).toContain('a.title : "none"');
    expect(js(`Foo = component\n  items := [{w: 4}]\n  render\n    div\n      for label in items\n        p title: label.w/2\n`)).toContain('label.w / 2');
  });

  test('a dangling hyphen, a bad character after an id, and a digit-led class reject', () => {
    lexFails(at('div.a- "x"'), /write `class: 'a-'`/);
    lexFails(at('.a- "x"'), /write `class: 'a-'`/);
    lexFails(at('div#a- "x"'), /write `id: 'a-'`/);
    lexFails(at('div#a/b "x"'), /write `id: 'a\/b'`/);
    lexFails(at('div#a[0] "x"'), /write `id: 'a\[0\]'`/);
    lexFails(at('div.2xl "x"'), /write `class: '2xl'`/);
    lexFails(at('.2xl "x"'), /write `class: '2xl'`/);
    lexFails(at('div#{name} "x"'), /a computed id is written as the attribute — `id: …`/);
  });

  test("an id on anything but an HTML tag or `.class` heading its line rejects; a selector is no key", () => {
    lexFails(at('Card#x'), /`#x` is no element id here/);
    lexFails(`Foo = component\n  item := {name: 'x'}\n  render\n    div\n      item.name#x\n`, /`#x` is no element id here/);
    lexFails(at('div.card: "x"'), /an element's `\.class` takes no `:`/);
    // A spaced `. key: value` is a bare-dot element with an attribute.
    expect(js(at('. role: "note"'))).toContain("setAttribute('role', \"note\")");
  });

  test('a bound name heading a line spells its element: a value there is `= …`', () => {
    const loop = (body) => `Foo = component\n  items := [{w: 3, title: 't', parts: [1, 2]}]\n  render\n    div\n      for a in items\n        ${body}\n`;
    expect(js(loop('= a.w-1.toFixed(2)'))).toContain('a.w - (1).toFixed(2)');
    expect(js(loop('= a.parts[1]'))).toContain('_t0.data = a.parts[1] ?? \'\'');
    expect(js(loop('= a.w/2'))).toContain('a.w / 2');
    lexFails(loop('a.parts[1]'), /a class shorthand is letters, digits/);
    expect(js(loop('a.w / 2'))).toContain('a.w / 2');
    expect(js(loop('p a.title'))).toContain('_t0.data = a.title ?? \'\'');
    emitFails(loop('a.title'), /`a` is a binding; write `= a.title` for its value/);
    // A loop variable named like a tag, on its own line under an element.
    const layout = `Foo = component\n  templates := [{path: 'x'}]\n  render\n    for template in templates\n      a\n        href: "/x"\n        `;
    emitFails(layout + 'template.path\n', /`template` is a binding; write `= template.path` for its value/);
    expect(js(layout + '= template.path\n')).toContain('template.path');
    // A member, a value block, an import: still code.
    const member = `Foo = component\n  label := {w: 3, parts: [1]}\n  ok := true\n  render\n    div\n`;
    expect(js(member + '      span\n        title:\n          label.w-1.toFixed(2)\n')).toContain('this.label.value.w - (1).toFixed(2)');
    expect(js(member + '      x = if ok\n        label.w-1.toFixed(2)\n      else 0\n      p x\n')).toContain('this.label.value.w - (1).toFixed(2)');
    expect(js(`import { label } from './x.js'\nFoo = component\n  render\n    div\n      = label.parts[1]\n`)).toContain('label.parts[1]');
  });

  test('an id after a digit class is kept, with what follows it', () => {
    const code = js(at('div.card.p-4#x.m-2 "y"'));
    expect(code).toContain("id = 'x'");
    expect(code).toContain("className = 'card p-4 m-2'");
    expect(code).toContain('createTextNode("y")');
    expect(js(at('.p-4#x "y"'))).toContain("id = 'x'");
    lexFails(at('div#a.p-4#b "y"'), /an element has one id/);
  });

  test('a class never joins across a line break or onto its text', () => {
    lexFails(at('div.a-\n  span "x"'), /write `class: 'a-'`/);
    lexFails(at('div.p-4"x"'), /a space goes between an element's selector and its text/);
    lexFails(at('div#a"x"'), /a space goes between an element's selector and its text/);
    lexFails(at('p"x"'), /a space goes between an element's selector and its text/);
    // A tagged template elsewhere keeps its reading.
    expect(js(at('p sql"x"'))).toContain('sql`x`');
  });

  test("an attribute's `if` block is code: a digit after a hyphen there is subtraction", () => {
    const code = js(`{label} = {label: {w: 3}}\nFoo = component\n  ok := true\n  render\n    div\n      span title: if ok\n        label.w-1.toFixed(2)\n      else\n        "x"\n`);
    expect(code).toContain('label.w - (1).toFixed(2)');
  });

  test('an id glued to a digit run off a selector rejects; a value block after an operator is code', () => {
    lexFails(`Foo = component\n  items := [{w: 3}]\n  render\n    div\n      for a in items\n        = a.w-4#x\n`, /`#x` is no element id here/);
    expect(js(`Foo = component\n  ok := true\n  render\n    div\n      span title: "p" + if ok\n        label.w-1.toFixed(2)\n      else\n        "n"\n`)).toContain('label.w - (1).toFixed(2)');
    lexFails(at('div.p-4#x.p-6#z "y"'), /an element has one id/);
    // A `key:` before a branch makes its block a value's, however nested.
    const valued = (line) => js(`make = (label) ->\n  component\n    ok := true\n    render\n      div\n        span title: ${line}\n          label.w-1.toFixed(2)\n        else\n          "n"\n`);
    expect(valued('if ok then "a" else if ok')).toContain('label.w - (1).toFixed(2)');
    expect(valued('if ok then if ok')).toContain('label.w - (1).toFixed(2)');
  });

  test('a joined digit class read as a value rejects, never reaching the JavaScript', () => {
    // A branch among an implicit call's arguments, which the gate takes for
    // markup: the emitter catches the class read as a property.
    const src = `fmt = (a, b) -> b\nmk = (label) ->\n  component\n    ok := true\n    render\n      div\n        span fmt "x", if ok\n          label.w-1.toFixed(2)\n        else\n          "n"\n`;
    emitFails(src, /`\.w-1` is read as a value here, where `-` is subtraction — write it with spaces \(`w - 1`\)/);
  });

  test('a line-start id rejects what an id cannot hold', () => {
    lexFails(at('#a- "x"'), /write `id: 'a-'`/);
    lexFails(at('#a/b "x"'), /write `id: 'a\/b'`/);
    lexFails(at('#a[0] "x"'), /write `id: 'a\[0\]'`/);
  });

  test('code inside a template reads `.` and `#` as code does', () => {
    expect(js(at('button @click: -> console.log a#b'))).toContain('console.log(a)');
    expect(js(at('button @click: -> x = p.w-1'))).toContain('p.w - 1');
  });
});

describe('component methods keep their instance when passed as values', () => {
  const run = (source, act) => {
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const target = document.createElement('main');
    const app = new App({});
    try {
      app.mount(target);
      return act(app, target);
    } finally {
      app.unmount();
    }
  };

  test('a method mapped over a list reads its own members', () => {
    const html = run(`App = component
  prefix := '#'
  names := ['a', 'b']
  format = (n) => "\${prefix}\${n}"
  render
    ul
      for x in names.map(format)
        li x
`, (app, target) => serialize(target));
    expect(html).toContain('#a');
    expect(html).toContain('#b');
  });

  test('a method passed to a child as a callback prop runs on its own instance', () => {
    const got = run(`Kid = component
  @onPress?: (() => string) | null := null
  render
    span "k"
App = component
  prefix := '#'
  save: -> "saved \${prefix}"
  render
    div
      Kid onPress: save
`, (app) => app._children[0].onPress.value());
    expect(got).toBe('saved #');
  });

  test('a method read twice is the same function; a call stays a plain call', () => {
    const { code } = compile(`App = component
  go: -> 1
  pair: -> [go, go]
  call: -> go()
  render
    p "x"
`, { runtimeDelivery: 'none' });
    expect(code).toContain('return [this._bound("go"), this._bound("go")];');
    expect(code).toContain('return this.go();');
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    const app = new App({});
    const [a, b] = app.pair();
    expect(a).toBe(b);
    expect(a()).toBe(1);
  });

  const instance = (source) => {
    const { code } = compile(source, { runtimeDelivery: 'none' });
    const names = Object.keys(RT);
    const { App } = new Function(...names, `${code}\nreturn { App };`)(...names.map((name) => RT[name]));
    return { code, app: new App({}) };
  };

  test('delete removes the method itself, not its bound read', () => {
    const { code, app } = instance(`App = component
  go: (a) -> a
  override: ->
    @go = (a) -> 'over'
    r1 = @go(1)
    delete @go
    [r1, @go(1)]
  render
    p "x"
`);
    expect(code).toContain('delete this.go');
    expect(app.override()).toEqual(['over', 1]);
  });

  test('a member access on a method reads the method in both spellings', () => {
    const { code, app } = instance(`App = component
  go: (a, b) -> a + b
  bare: -> [go.length, go.name, go.call(null, 1, 2)]
  at: -> [@go.length, @go.name, @go.call(null, 1, 2)]
  render
    p "x"
`);
    expect(code).not.toContain('_bound');
    expect(app.bare()).toEqual([2, 'go', 3]);
    expect(app.at()).toEqual([2, 'go', 3]);
  });
});

describe('render scanner: ids, classes, and line shapes', () => {
  const js = (src) => fullCompile(src, { runtimeDelivery: 'none' }).code;
  const at = (line) => `Foo = component\n  name := 'n'\n  render\n    div\n      ${line}\n`;

  test('ids take hyphenated names with letters or digits after each hyphen', () => {
    expect(js(at('p#a-b "v"'))).toContain("id = 'a-b'");
    expect(js(at('#a-b-c "x"'))).toContain("id = 'a-b-c'");
    expect(js(at('span#a-1 "x"'))).toContain("id = 'a-1'");
  });

  test('a colon glued inside an id rejects, naming the attribute spelling', () => {
    lexFails(at('div#x:y "x"'), /write `id: 'x:y'`/);
    lexFails(at('#x:y "x"'), /write `id: 'x:y'`/);
  });

  test('a spaced or bare `#` after a digit class is a comment', () => {
    const spaced = js(at('div.p-4 #x'));
    expect(spaced).toContain("className = 'p-4'");
    expect(spaced).not.toContain("id = ");
    const bare = js(at('div.p-4#'));
    expect(bare).toContain("className = 'p-4'");
    expect(bare).not.toContain("id = ");
  });

  test('a nested `.class#id` line under an element with an id is its own element', () => {
    const code = js(at('div#a\n        .card#b "x"'));
    expect(code).toContain("id = 'a'");
    expect(code).toContain("id = 'b'");
  });

  test('a `#id` line opens an element after a dedent and at the root child level', () => {
    expect(js(at('div\n        span "a"\n      #main "b"'))).toContain("id = 'main'");
    expect(js(`Foo = component\n  render\n    div\n      p "a"\n    #side "b"\n`)).toContain("id = 'side'");
  });

  test('a render block may end the file without a newline', () => {
    expect(js(`Foo = component\n  render\n    div\n      #ab`)).toContain("id = 'ab'");
    expect(js(`Foo = component\n  render\n    div\n      .card-x`)).toContain("className = 'card-x'");
  });

  test('a trailing `#` that ends the file is a comment', () => {
    expect(js(`Foo = component\n  render\n    div\n      div.card#`)).toContain("className = 'card'");
    expect(js(`Foo = component\n  render\n    div\n      div#`)).not.toContain('id = ');
  });

  test('a handler body is code only while it lasts', () => {
    const handler = (line) => at(`button\n        @click: ->\n          z = 1\n        ${line}`);
    expect(js(handler('div#q "x"'))).toContain("id = 'q'");
    lexFails(handler('span title: name#t'), /`#t` is no element id here/);
  });

  test('`#id` right after render on its own line is an element', () => {
    expect(js(`Foo = component\n  render #main "x"\n`)).toContain("id = 'main'");
  });

  test('ids glue inside a component passed as an argument', () => {
    const code = js(`x = f(component\n  render\n    div\n      div#m "b"\n      div.p-4#q "c"\n)\n`);
    expect(code).toContain("id = 'm'");
    expect(code).toContain("id = 'q'");
  });

  test('a line back at the render statement\'s indent has left the render block', () => {
    expect(() => js(`Foo = component\n  render\n    div "a"\n  x-y := 1\n`)).toThrow(/a component body line must be a member declaration/);
  });

  test('else glued to a digit is else and a number', () => {
    expect(js(at('if name\n        p "a"\n      else-1'))).toContain("(-1) ?? ''");
  });

  test('digit runs after a name or event shorthand never become classes', () => {
    expect(() => js(at('p name.2xl "x"'))).toThrow(/5:13: Unexpected '\.2'/);
    expect(() => js(`Foo = component\n  w := 1\n  render\n    div\n      span @w-4#x\n`)).toThrow(/5:12: an event name after `@`/);
  });

  test('only a hyphenated digit run continues a class chain', () => {
    lexFails(at('div.a*4.b#x "y"'), /`#x` is no element id here/);
  });

  test('a class starting with a digit, and text glued to a selector, reject', () => {
    lexFails(at('.2xl "x"'), /write `class: '2xl'`/);
    lexFails(at('.card"x"'), /a space goes between an element's selector and its text/);
  });

  // A component whose render body is the given lines, with a callable
  // state `n` and two plain states `a` and `b` for subtraction readings.
  const inBody = (lines) => js(`Foo = component\n  n := {a: (x) -> x}\n  a := 1\n  b := 1\n  render\n${lines.split('\n').map((l) => `    ${l}`).join('\n')}\n`);
  const element = "createElement('x-icon')";
  const minus = 'this.a.value - this.b.value';

  test('a custom element nests under an element after its handler line', () => {
    expect(inBody('button @click: -> n\n  x-icon')).toContain(element);
  });

  test('an inline else heads a custom element after a block holding a handler', () => {
    expect(inBody('div\n  if n\n    p @click: -> n\n  else x-icon "i"')).toContain(element);
  });

  test('a block under a compound assignment or a trailing comma continues the value', () => {
    expect(inBody('div\n  m = 1\n  m +=\n    a-b\n  span m')).toContain(`m += ${minus}`);
    expect(inBody('div "a",\n  a-b')).toContain(`(${minus})`);
  });

  test('a custom element may open a render block, on its line or the next', () => {
    expect(js('Foo = component\n  render\n    x-icon\n')).toContain(element);
    expect(js('Foo = component\n  render x-icon\n')).toContain(element);
    expect(() => js('Foo = component\n  render .card x-icon "i"\n')).toThrow(/'x-icon' names nothing here, and `x-icon "i"` after the head/);
  });

  test('a render block outside a component rejects', () => {
    expect(() => js('render\n  x-icon')).toThrow(/render blocks can only be used inside a component/);
  });

  // After the head a tag word is the line's text, so the joined word is named whole.
  test('a custom element after a class chain or a bare class line is one word', () => {
    const joined = /'x-icon' names nothing here, and `x-icon "i"` after the head/;
    expect(() => inBody('div.a.b x-icon "i"')).toThrow(joined);
    expect(() => inBody('div\n  .card x-icon "i"')).toThrow(joined);
    expect(() => inBody('div\n  p\n  .card x-icon "i"')).toThrow(joined);
  });

  test('a hyphenated word after an operator or a member chain is subtraction', () => {
    expect(inBody('div !a-b')).toContain(`!${minus}`);
    expect(inBody('div n.a a-b')).toContain(`this.n.value.a(${minus})`);
    expect(inBody('div @n.a a-b')).toContain(`this.n.value.a(${minus})`);
  });

  test('a class name may end in a keyword-spelled part', () => {
    const cls = "className = 'fade-in'";
    expect(js('Foo = component\n  render\n    .fade-in "b"\n')).toContain(cls);
    expect(js('Foo = component\n  render\n    div\n      .fade-in "b"\n')).toContain(cls);
    expect(js('Foo = component\n  render\n    div\n      p "a"\n      .fade-in "b"\n')).toContain(cls);
  });

  test('a bare class on the render line joins its hyphens', () => {
    expect(js('Foo = component\n  render .card-x "b"\n')).toContain("className = 'card-x'");
  });

  test('a member chain in a text value keeps subtraction', () => {
    const body = (line) => js(`Foo = component\n  n := {a: {b: 5}}\n  c := 1\n  box := {w: 4}\n  pad := 1\n  render\n    div\n      p "x"\n      ${line}\n`);
    expect(body('p @box.w-pad')).toContain('this.box.value.w - this.pad.value');
    expect(body('p n.a.b-c')).toContain('this.n.value.a.b - this.c.value');
    expect(body('p "a-b".length-c')).toContain('"a-b".length - this.c.value');
  });

  test('a handler body ends at its dedent and lasts across its own nested blocks', () => {
    const body = (lines) => js(`Foo = component\n  n := 1\n  a := 1\n  b := 1\n  render\n    div\n      button @click: ->\n${lines}\n`);
    expect(body('        n = 2\n      x-icon')).toContain("createElement('x-icon')");
    expect(body('        n = 2\n      span\n        x-icon')).toContain("createElement('x-icon')");
    expect(body('        if n\n          n = 2\n        a-b')).toContain('return (this.a.value - this.b.value)');
  });

  test('a glued `#` in a handler body is a comment', () => {
    expect(inBody('div\n  button @click: ->\n    a = b#note\n    a\n  p "x"')).toContain("createElement('p')");
  });

  test('a code arrow reaches only the rest of its own line', () => {
    expect(inBody('div\n  button @click: -> n\n  div#main "x"')).toContain("id = 'main'");
    expect(inBody('div\n  button @click: -> n\n    span#q "y"')).toContain("id = 'q'");
    expect(inBody('div\n  if n\n    p @click: -> n\n  else span#q "x"')).toContain("id = 'q'");
  });

  test('an id glues only to the tag or class chain that heads its line', () => {
    const no = /`#[xy]` is no element id here/;
    lexFails(`Foo = component\n  render\n    div\n      span @x#y "t"\n`, no);
    lexFails(`Foo = component\n  render\n    div - 2 .b#x "t"\n`, no);
    lexFails(`Foo = component\n  render\n    div.a + b#x "t"\n`, no);
    lexFails(`Foo = component\n  render\n    div span#x "t"\n`, no);
  });

  test('a bare class line takes an id on the render line and after a sibling', () => {
    expect(js('Foo = component\n  render .card#x "t"\n')).toContain("id = 'x'");
    expect(inBody('div\n  p "a"\n  .card#x "t"')).toContain("id = 'x'");
  });

  test('a custom element name takes digits before and between its hyphens', () => {
    expect(inBody('x1-icon')).toContain("createElement('x1-icon')");
    expect(inBody('my-el2-x')).toContain("createElement('my-el2-x')");
  });

  test('a malformed selector shorthand rejects at its `.` or `#`', () => {
    expect(() => inBody('div.2xl "t"')).toThrow(/6:8: a class shorthand/);
    expect(() => inBody('div#{n} "t"')).toThrow(/6:8: a computed id/);
    expect(() => inBody('div#9 "t"')).toThrow(/6:8: an id shorthand/);
  });

  test('a `.` alone on its line is an implicit div', () => {
    const code = js('Foo = component\n  render\n    div\n      p "a"\n      .\n      span "b"\n');
    expect(code).toContain("this._el2 = document.createElement('div')");
    expect(code).toContain("this._el3 = document.createElement('span')");
  });

  test('a bracket that closes a handler block re-reads the next line by depth', () => {
    expect(inBody('div\n  button @click: (->\n    a)\n  x-icon')).toContain(element);
    expect(inBody('div\n  button @click: ->\n    n.a(->\n      a)\n    a-b')).toContain(minus);
  });
});
