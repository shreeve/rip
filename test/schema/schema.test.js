// The Schema DSL: kinds :input/:shape/:mixin/:enum/:union/:model — the
// persistence spellings (:model directives, attrs, scopes, hooks,
// `on:`) are :model-only, and malformed spellings reject at parse
// time, positioned. Also the FIRST feature runtime through the
// delivery machinery: injected import on toolchain paths,
// inlined-once standalone output, the duplicate-runtime sentinel,
// scope-aware suppression, and the zero-cost gate as a TEST for the
// injection machinery. (The persistence runtime's own delivery
// batteries live in runtime-orm.test.js beside this file.)
import { describe, test, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'fs';
import parser from '../../src/parser.js';
import { makeParserLexer, tokenize, SCHEMA_OPENERS, SCHEMA_BARE_OPENERS } from '../../src/lexer.js';
import { emit } from '../../src/emit/emitter.js';
import { stripFace } from '../../src/emit/face.js';
import { compile as fullCompile, classifyCompleteness } from '../../src/compiler.js';
import { Mappings } from '../../src/stores.js';
import { Parser, parser as shipped, ruleNames } from '../../src/parser.js';
import { Generator } from '../../src/grammar/solar.rip';
import grammar from '../../src/grammar/grammar.rip';

parser.lexer = makeParserLexer();

const compile = (src, opts = {}) => {
  const r = parser.parse(src);
  expect(r.diagnostics).toEqual([]);
  const out = emit(r, { source: src, ...opts });
  return { ...out, mappings: new Mappings(out.mappings), stores: out.stores, sexpr: r.sexpr };
};

// A schema's whole verdict: the scanner, the SchemaBody grammar, and the
// reader that fills the descriptor once the parse accepts. A rejection is
// thrown positioned or recorded as the parse's diagnostic.
const parseSchema = (src) => {
  const r = parser.parse(src);
  if (r.diagnostics.length) throw new Error(r.diagnostics[0].message);
  return r;
};
const schemaFails = (src, pattern) => expect(() => parseSchema(src)).toThrow(pattern);
const emitFails = (src, pattern) => {
  const r = parser.parse(src);
  expect(r.diagnostics).toEqual([]);
  expect(() => emit(r, { source: src })).toThrow(pattern);
};

// The runtime module, imported ONCE for eval-tier tests (its sentinel
// permits exactly one copy per process; the standalone-copy tests run
// in subprocesses).
const rt = await import('../../src/runtime/schema.js');
const { __schema, SchemaError, SchemaRegistry, registerCoercer } = rt;

// Compile with delivery 'none' and evaluate against the imported
// runtime — the binding-passing form.
const run = (src, tail) => {
  const { code } = compile(src);
  return new Function('__schema', 'SchemaError', 'registerCoercer', `${code}\n${tail}`)(__schema, SchemaError, registerCoercer);
};

beforeEach(() => SchemaRegistry.reset());

// ════════════════════════════════════════════════════════════════════
// The compiled schemas VALIDATE through the runtime
// ════════════════════════════════════════════════════════════════════

describe('schema runtime: the validation pipeline', () => {
  test('parse/safe/ok on an input schema', () => {
    const out = run(
      'S = schema\n  email!    email\n  password! string, 8..100',
      `return [
        S.ok({email: "a@b.co", password: "longenough"}),
        S.ok({email: "nope", password: "longenough"}),
        S.safe({password: "x"}).errors.map((e) => e.error),
        S.parse({email: "a@b.co", password: "longenough"}).email,
      ];`,
    );
    expect(out).toEqual([true, false, ['required', 'min'], 'a@b.co']);
  });

  test('defaults, ranges, and regex constraints', () => {
    const out = run(
      'S = schema\n  n! integer, [5]\n  s? string, 2..4, /^[a-z]+$/',
      `return [S.parse({}).n, S.ok({s: "toolong"}), S.ok({s: "UP"}), S.ok({s: "ok"})];`,
    );
    expect(out).toEqual([5, false, false, true]);
  });

  test('~type coercion is strict (coerce, then validate)', () => {
    const out = run(
      'S = schema\n  n! ~integer\n  b? ~boolean',
      `return [
        S.parse({n: "42"}).n,
        S.parse({n: 7, b: "true"}).b,
        S.safe({n: "12.5"}).errors[0].error,
        S.safe({n: "nan"}).errors[0].error,
      ];`,
    );
    expect(out).toEqual([42, true, 'coerce', 'coerce']);
  });

  test('~:name coercion resolves through the registry; missing registration is loud', () => {
    // A fixture-local name: 'money' belongs to rip/validate, whose
    // entry registers the real vocabulary into this same process table
    // when browser-graph tests evaluate it.
    registerCoercer('usd_pin', (v) => {
      const n = Number(String(v).replace(/[$,]/g, ''));
      return Number.isFinite(n) ? Math.round(n * 100) : null;
    });
    const out = run(
      'S = schema\n  price! ~:usd_pin',
      `return [S.parse({price: "$12.34"}).price, S.safe({price: "x"}).errors[0].error];`,
    );
    expect(out).toEqual([1234, 'coerce']);
    expect(() => run('T = schema\n  q! ~:nosuch', 'return T.parse({q: "1"});'))
      .toThrow(/no coercer registered for '~:nosuch'/);
  });

  test('coercer registration rejects foreign duplicates and non-synchronous functions', () => {
    registerCoercer('dupe_pin', (v) => v);
    // Identical re-registration (a reboot re-evaluating the same module)
    // is idempotent — the schema-name registry's policy, applied here.
    expect(typeof registerCoercer('dupe_pin', (v) => v)).toBe('function');
    // A DIFFERENT definition is a genuine foreign claim and rejects.
    expect(() => registerCoercer('dupe_pin', (v) => String(v))).toThrow(/'~:dupe_pin' is already registered/);
    expect(() => registerCoercer('dupe_pin', (v) => v, { raw: true })).toThrow(/'~:dupe_pin' is already registered/);
    expect(() => registerCoercer('async_pin', async (v) => v)).toThrow(/must be a plain synchronous function/);
    expect(() => registerCoercer('gen_pin', function* (v) { yield v; })).toThrow(/must be a plain synchronous function/);
  });

  test('transforms see the whole raw input as `it`', () => {
    const out = run(
      'S = schema :shape\n  full! string, -> it.first + " " + it.last',
      `return S.parse({first: "Ada", last: "L"}).full;`,
    );
    expect(out).toBe('Ada L');
  });

  test('methods, computed getters, and eager-derived fields', () => {
    const out = run(
      'S = schema :shape\n  street! string\n  full: ~> @street + "!"\n  shout: -> @street.toUpperCase()\n  len: !> @street.length',
      `const i = S.parse({street: "elm"});
       return [i.full, i.shout(), i.len, Object.keys(i).sort()];`,
    );
    expect(out).toEqual(['elm!', 'ELM', 3, ['len', 'street']]);
  });

  test(':enum kind validates and materializes members', () => {
    const out = run(
      'R = schema :enum\n  :pending 0\n  :active 1',
      `return [R.parse("pending"), R.parse(1), R.ok("nope"), R.safe("zz").errors[0].error];`,
    );
    expect(out).toEqual([0, 1, false, 'enum']);
  });

  test(':union dispatches on the discriminator', () => {
    const out = run(
      'Click = schema :shape\n  kind! "click"\n  x! integer\nScroll = schema :shape\n  kind! "scroll"\n  dy! integer\nEvent = schema :union\n  @on :kind\n  Click\n  Scroll',
      `return [
        Event.parse({kind: "click", x: 1}).x,
        Event.parse({kind: "scroll", dy: 2}).dy,
        Event.safe({kind: "wat"}).errors[0].message,
        Event.ok(null),
      ];`,
    );
    expect(out).toEqual([1, 2, 'expected one of click | scroll', false]);
  });

  test('@mixin folds fields in; mixins are not instantiable; cycles are loud', () => {
    const out = run(
      'Stamps = schema :mixin\n  createdAt! datetime\nS = schema :shape\n  name! string\n  @mixin Stamps',
      `return [S.ok({name: "x", createdAt: new Date()}), S.ok({name: "x"}), Stamps.safe({}).errors[0].error];`,
    );
    expect(out).toEqual([true, false, 'mixin']);
  });

  test('@ensure refinements run after field validation, in order', () => {
    const out = run(
      'S = schema :input\n  pw! string\n  pw2! string\n  @ensure "match", :pw2, (u) -> u.pw is u.pw2',
      `const bad = S.safe({pw: "a", pw2: "b"});
       return [S.ok({pw: "a", pw2: "a"}), bad.errors[0].message, bad.errors[0].field];`,
    );
    expect(out).toEqual([true, 'match', 'pw2']);
  });

  test('@ensure! makes the schema async-validating; sync entries refuse', async () => {
    const { code } = compile('S = schema :input\n  e! email\n  @ensure! "taken", (u) -> Promise.resolve(u.e != "x@y.co")');
    const S = new Function('__schema', `${code}\nreturn S;`)(__schema);
    expect(() => S.parse({ e: 'a@b.co' })).toThrow(/async refinements.*parseAsync/);
    expect((await S.safeAsync({ e: 'a@b.co' })).ok).toBe(true);
    expect((await S.safeAsync({ e: 'x@y.co' })).errors[0].message).toBe('taken');
  });

  test('nested schema field types resolve through the registry', () => {
    const out = run(
      'Address = schema :shape\n  street! string\nUser = schema :shape\n  name! string\n  addr! Address\n  addrs? Address[]',
      `return [
        User.ok({name: "a", addr: {street: "s"}}),
        User.safe({name: "a", addr: {street: 7}}).errors[0].field,
        User.safe({name: "a", addr: {street: "s"}, addrs: [{street: "t"}, {nope: 1}]}).errors[0].field,
      ];`,
    );
    expect(out).toEqual([true, 'addr.street', 'addrs[1].street']);
  });

  test('the projection algebra: pick/omit/partial/required/extend', () => {
    const out = run(
      'User = schema :shape\n  name! string\n  email! email\n  bio? text',
      `const View = User.pick("name");
       const NoBio = User.omit("bio");
       const Soft = User.partial();
       const Hard = Soft.required("name");
       return [
         View.ok({name: "a"}),
         NoBio.ok({name: "a", email: "a@b.co"}),
         Soft.ok({}),
         Hard.ok({}),
         Hard.ok({name: "a"}),
       ];`,
    );
    expect(out).toEqual([true, true, true, false, true]);
  });

  test('the array combinator aggregates item failures by index', () => {
    const out = run(
      'S = schema\n  n! integer',
      `const r = S.array.safe([{n: 1}, {n: "x"}]);
       return [S.array.ok([{n: 1}, {n: 2}]), r.errors[0].field, S.array.safe({}).errors[0].error];`,
    );
    expect(out).toEqual([true, '[1].n', 'not_array']);
  });

  test('toJSONSchema exports the wire contract', () => {
    const out = run(
      'S = schema\n  email! email\n  age? ~integer, 18..120',
      `return S.toJSONSchema();`,
    );
    expect(out.type).toBe('object');
    expect(out.required).toEqual(['email']);
    expect(out.properties.email).toEqual({ type: 'string', format: 'email' });
    expect(out.properties.age.minimum).toBe(18);
  });

  // The primitive-validator and JSON-type tables are keyed by the
  // user's type name, so an Object.prototype name must MISS them
  // exactly as any unknown name does — never resolve to the inherited
  // function (an unbound `valueOf` throws from the validator; `Object`
  // validates nothing) nor be CALLED to put a bare string where a
  // subschema belongs. An unknown name rejects at validation and at
  // JSON Schema export alike.
  test('a field type named after an Object.prototype member is an unknown type, not a primitive', () => {
    const out = run(
      'S = schema\n  a? constructor\n  b? valueOf\n  c? toString',
      `const fields = (f) => { try { f(); return null; } catch (e) { return [e.name, e.issues.map((i) => i.field)]; } };
       return [fields(() => S.ok({a: 1, b: 1, c: 1})), fields(() => S.toJSONSchema())];`,
    );
    const unknown = run(
      'U = schema\n  a? stirng',
      `const fields = (f) => { try { f(); return null; } catch (e) { return [e.name, e.issues.map((i) => i.field)]; } };
       return [fields(() => U.ok({a: 1})), fields(() => U.toJSONSchema())];`,
    );
    expect(out).toEqual([['SchemaError', ['a', 'b', 'c']], ['SchemaError', ['a', 'b', 'c']]]);
    expect(unknown).toEqual([['SchemaError', ['a']], ['SchemaError', ['a']]]);
  });

  test('SchemaError carries structured issues', () => {
    const out = run(
      'S = schema\n  n! integer',
      `try { S.parse({}); return null; }
       catch (e) { return [e instanceof SchemaError, e.name, e.schemaName, e.issues[0].field]; }`,
    );
    expect(out).toEqual([true, 'SchemaError', 'S', 'n']);
  });

  test('registry: same-name different-definition collides loudly; identical re-registration rebinds', () => {
    run('A = schema :shape\n  x! string', 'return A;');
    run('A2 = schema :shape\n  x! string', 'return A2;');
    expect(() => run('A = schema :shape\n  x! integer', 'return A;'))
      .toThrow(/already registered with a different definition/);
  });

  test('non-canonical field names are loud at normalization', () => {
    expect(() => run('S = schema\n  mdmID! string', 'return S.parse({mdmID: "x"});'))
      .toThrow(/not canonical camelCase/);
  });
});

// ════════════════════════════════════════════════════════════════════
// The DSL's negative battery (all rejections positioned and loud)
// ════════════════════════════════════════════════════════════════════

describe('schema DSL: loud rejections', () => {
  test('the persistence spellings stay :model-only on the other kinds (the completed matrix)', () => {
    schemaFails('S = schema :shape\n  a! string, {was: "b"}', /persistence metadata.*:model\/:mixin-only/);
    schemaFails('S = schema :shape\n  a! string @unique', /persistence metadata.*:model\/:mixin-only/);
    schemaFails('I = schema :input\n  a! string\n  @times', /:model-only/);
    schemaFails('S = schema :shape\n  a! string\n  @belongsTo User', /:model-only/);
    schemaFails('S = schema :shape\n  a! string\n  @scope :hot, -> @where(a: 1)', /query scopes.*:model-only/);
    schemaFails('M = schema :mixin\n  a! string\n  @defaultScope -> @where(a: 1)', /query scopes.*:model-only/);
    schemaFails('S = schema :shape, on: analytics\n  a! string', /'on:'.*applies to :model only/);
    schemaFails('E = schema :enum, on: analytics\n  :a\n  :b', /'on:'.*applies to :model only/);
  });

  test('an enum whose input would name two members rejects', () => {
    schemaFails('E = schema :enum\n  :a "b"\n  :b "c"', /enum member ':a' has the value "b", which is the name of member ':b'/);
    schemaFails('E = schema :enum\n  :a 1\n  :a 2', /enum member ':a' is declared twice/);
    // the hand-built form takes the same check
    expect(() => __schema({ kind: 'enum', name: 'H', entries: [
      { tag: 'enum-member', name: 'a', value: 'b' }, { tag: 'enum-member', name: 'b', value: 'c' },
    ] })._normalize()).toThrow(/an input "b" would name both/);
    // a value naming its own member, and two names for one value, are
    // unambiguous — including an alias of a bare member
    expect(run('E = schema :enum\n  :a "a"\n  :c "x"\n  :d "x"', 'return [...E._normalize().enumMembers.values()];'))
      .toEqual(['a', 'x', 'x']);
    expect(run('S = schema :enum\n  :active\n  :enabled "active"', 'return [S.parse("enabled"), S.parse("active")];'))
      .toEqual(['active', 'active']);
    expect(__schema({ kind: 'enum', name: 'H2', entries: [
      { tag: 'enum-member', name: 'on', value: 'on' }, { tag: 'enum-member', name: 'yes', value: 'on' },
    ] })._normalize().enumMembers.get('yes')).toBe('on');
  });

  test('a schema number reads its separators and rejects a BigInt', () => {
    expect(run('E = schema :enum\n  :a 1_000\n  :b -2_000', 'return [...E._normalize().enumMembers.values()];')).toEqual([1000, -2000]);
    expect(run('S = schema :shape\n  n? integer, 1_000..2_000, [1_500]', 'return [S.parse({}).n, S.safe({ n: 2_500 }).ok];'))
      .toEqual([1500, false]);
    schemaFails('E = schema :enum\n  :a 1n\n  :b 2', /enum member ':a' value cannot be a BigInt \(1n\)/);
  });

  test('unknown :model directives reject by name at parse time, positioned', () => {
    schemaFails('U = schema :model\n  name! string\n  @timestamp', /unknown directive '@timestamp' on :model — legal: @mixin, @times/);
    schemaFails('U = schema :model\n  name! string\n  @bogus', /unknown directive '@bogus' on :model/);
    schemaFails('U = schema :model\n  name! string\n  @belongs_too Order', /unknown directive '@belongs_too' on :model/);
    // positioned at the directive name, not the schema head
    try {
      parser.parse('U = schema :model\n  name! string\n  @timestamp');
      throw new Error('unreachable');
    } catch (e) {
      expect(e.start).toBe('U = schema :model\n  name! string\n  @'.length);
    }
  });

  test('malformed or junk-bearing directive args reject at their own position', () => {
    schemaFails('U = schema :model\n  name! string\n  @belongsTo User Order junk 42', /@belongsTo: takes one target name and an optional '\{…\}' options bracket/);
    schemaFails('U = schema :model\n  name! string\n  @times yes please', /@times: takes no arguments/);
    schemaFails('U = schema :model\n  name! string\n  @softDelete now', /@softDelete: takes no arguments/);
    schemaFails('U = schema :model\n  name! string\n  @belongsTo', /@belongsTo requires a target name/);
    schemaFails('U = schema :model\n  name! string\n  @idStart soon', /@idStart requires an integer literal/);
    schemaFails('U = schema :model\n  name! string\n  @idStart 1.5', /integer literal; got 1\.5/);
    schemaFails('U = schema :model\n  name! string\n  @idStart 10 20', /unexpected NUMBER after the integer/);
    schemaFails('U = schema :model\n  name! string\n  @unique', /@unique requires a field name or list/);
    schemaFails('U = schema :model\n  name! string\n  @index', /@index requires a field name or list/);
    schemaFails('U = schema :model\n  name! string\n  @unique [:name] extra', /unexpected IDENTIFIER after the column list/);
    schemaFails('U = schema :model\n  name! string\n  @tableWas', /@tableWas requires the previous table name/);
    schemaFails('U = schema :model\n  name! string\n  @tableWas a b', /takes one table name/);
    schemaFails('U = schema :model\n  name! string\n  @table', /@table requires a table name/);
    schemaFails('U = schema :model\n  name! string\n  @table a b', /takes one table name/);
    // A dotted name would ride through the identifier quoter as ONE
    // identifier — `"crm.accounts"` names a table literally called that.
    // Bare form is caught by the lexer; the quoted form needs its own
    // guard, and both must refuse rather than target the wrong table.
    schemaFails('U = schema :model\n  name! string\n  @table crm.accounts', /takes one table name/);
    schemaFails('U = schema :model\n  name! string\n  @table "crm.accounts"',
      /schema-qualified table names are not supported yet/);
  });

  test('@unique/@index columns must exist on the table (mixin-free models)', () => {
    schemaFails('U = schema :model\n  name! string\n  @unique [nope, missing]', /@unique: unknown column 'nope' — the table has: id, name/);
    schemaFails('U = schema :model\n  name! string\n  @index bogus_column', /@index: unknown column 'bogus_column'/);
    // implicit columns count as known
    const ok = 'U = schema :model\n  name! string\n  @times\n  @softDelete\n  @belongsTo Org\n  @index createdAt\n  @index [org_id, deleted_at]\n  @unique :name';
    expect(() => parseSchema(ok)).not.toThrow();
    // a @mixin defers the whole check to the runtime root (its fields
    // are not parse-visible; normalize re-checks the expanded set)
    expect(() => parseSchema('U = schema :model\n  name! string\n  @mixin Stamps\n  @index createdAt')).not.toThrow();
  });

  // @index/@unique are written in FIELD space and resolve through
  // `{column:}` — but a column's own name has to work too, because
  // `known` is exactly the set the failure message offers, and
  // rejecting a name it lists as present is the message arguing with
  // itself. (The runtime accepted both all along.)
  test('@index/@unique resolve through {column:}, from either side', () => {
    const src = (line) => 'U = schema :model\n  name! string, {column: "USER_NAME"}\n  ' + line;
    expect(() => parseSchema(src('@index [:USER_NAME]'))).not.toThrow();
    expect(() => parseSchema(src('@index [:name]'))).not.toThrow();
    expect(() => parseSchema(src('@unique :USER_NAME'))).not.toThrow();
    schemaFails(src('@index [:nope]'), /@index: unknown column 'nope' — the table has: USER_NAME, id/);
  });

  // A surrogate primary key is a property↔column pair like any
  // field's, so `@primary pid, {column: "PID"}` puts 'pid' in
  // property space and `@index [pid]` resolves to column 'PID' —
  // exactly as the runtime's columnFor resolves it.
  test('@index/@unique resolve the surrogate primary key through its {column:}', () => {
    const pk = 'U = schema :model\n  name! string\n  @primary pid, {column: "PID"}\n  ';
    expect(() => parseSchema(pk + '@index [pid]')).not.toThrow();
    expect(() => parseSchema(pk + '@unique [pid]')).not.toThrow();
    expect(() => parseSchema(pk + '@index [:PID]')).not.toThrow();
    // A natural key resolves through its field declaration.
    expect(() => parseSchema('U = schema :model\n  mrn! string\n  @primary mrn\n  @index [mrn]')).not.toThrow();
    // A genuinely unknown name still rejects with the column list.
    schemaFails(pk + '@index [nope]', /@index: unknown column 'nope' — the table has: PID, name/);
    // The descriptor carries the pair the runtime resolves: the pk's
    // property→column mapping beside the index written in field space.
    const desc = new Function('__schema', compile(pk + '@index [pid]').code + '\nreturn U;')((d) => d);
    expect(desc.entries.find((e) => e.tag === 'directive' && e.name === 'primary').args[0])
      .toEqual({ name: 'pid', column: 'PID' });
    expect(desc.entries.find((e) => e.tag === 'directive' && e.name === 'index').args[0].fields)
      .toEqual(['pid']);
  });

  // The ownership gate's PROPERTY side: `{column:}` renames a field's
  // storage, so a relation deriving the same property over its own
  // column is one property reading two columns — duplicate-column DDL
  // and INSERTs hidden behind the rename.
  test('a property claiming two columns rejects positioned', () => {
    schemaFails('U = schema :model\n  userId! integer, {column: "USER_REF"}\n  @belongsTo User',
      /field 'userId' and the @belongsTo User relation both own property 'userId' \(columns 'USER_REF' and 'user_id'\) — every property reads exactly one column/);
    schemaFails('U = schema :model\n  createdAt! datetime, {column: "CREATED"}\n  @times',
      /field 'createdAt' and @times both own property 'createdAt' \(columns 'CREATED' and 'created_at'\)/);
    // Same column on both sides is the column-side collision, unchanged.
    schemaFails('U = schema :model\n  userId! integer, {column: "user_id"}\n  @belongsTo User',
      /field 'userId' and the @belongsTo User relation both own column 'user_id' — every table column has exactly one owner/);
    // An unrelated field+relation pair still compiles.
    expect(() => parseSchema('U = schema :model\n  title! string, {column: "TITLE"}\n  @belongsTo User')).not.toThrow();
  });

  // Two spellings that canonicalize to one column make DDL the
  // database refuses — rejected here with the runtime's wording,
  // before membership, as the runtime judges it.
  test('@index/@unique columns must be distinct after canonicalization', () => {
    schemaFails('U = schema :model\n  email! string\n  @unique [:email, :email]',
      /@unique columns must be distinct after canonicalization: email, email/);
    schemaFails('U = schema :model\n  userId! integer\n  @index [:userId, :user_id]',
      /@index columns must be distinct after canonicalization: user_id, user_id/);
    // A legitimate multi-column index still compiles.
    expect(() => parseSchema('U = schema :model\n  a! string\n  b! string\n  @index [:a, :b]')).not.toThrow();
  });

  test('relation targets must be canonical PascalCase', () => {
    schemaFails('U = schema :model\n  name! string\n  @belongsTo MDMUser', /target 'MDMUser' is not canonical PascalCase/);
    schemaFails('U = schema :model\n  name! string\n  @hasMany APIKey', /not canonical PascalCase/);
    schemaFails('U = schema :model\n  name! string\n  @hasOne profile', /not canonical PascalCase/);
    expect(() => parseSchema('U = schema :model\n  name! string\n  @belongsTo MdmUser')).not.toThrow();
  });

  test('model-only field spellings: attrs and inline @unique errors', () => {
    schemaFails('U = schema :model\n  a! string, {wat: "b"}', /unknown field 'a' option 'wat' — known options: column, was/);
    schemaFails('U = schema :model\n  a! string, {was: 5}', /'was' names a database column, so it is QUOTED/);
    schemaFails('U = schema :model\n  a! string, {was: "x"}, {was: "y"}', /more than one '\{…\}' attrs bracket/);
    schemaFails('U = schema :model\n  a! string @uniq', /unknown inline attribute '@uniq'.*inline attributes are '@unique' and '@primary'/);
    schemaFails('U = schema :model\n  a! string, @unique, @unique', /more than one '@unique'/);
  });

  test('literal-union defaults: bracket the member, in place', () => {
    const fieldOf = (src, name) => new Function('__schema', compile(src).code + '\nreturn U;')((d) => d)
      .entries.find((e) => e.tag === 'field' && e.name === name);
    const un = (src) => fieldOf(src, 'role');
    // mid-union and first-member brackets both mark the default
    expect(un('U = schema :model\n  role "admin" | ["user"]').constraints.default).toBe('user');
    expect(un('U = schema :model\n  role ["admin"] | "user"').constraints.default).toBe('admin');
    expect(un('U = schema :model\n  role "admin" | ["user"]').literals).toEqual(['admin', 'user']);
    // one default only, whichever spelling
    schemaFails('U = schema :model\n  role "a" | ["b"] | ["c"]', /brackets more than one union member/);
    schemaFails('U = schema :model\n  role "a" | ["b"], ["c"]', /more than one '\[…\]' default bracket/);
    // a default outside the union is a typo, both spellings
    schemaFails('U = schema :model\n  role "admin" | "user", ["usr"]', /defaults to "usr", which is not a member/);
    // a lone leading bracket stays the ordinary default (typeless field)
    expect(fieldOf('U = schema :model\n  label! ["x"]', 'label').constraints.default).toBe('x');
  });

  test('inline @primary: one identity, one spelling, :model-only', () => {
    schemaFails('U = schema :model\n  a! string @primary\n  b! string @primary',
      /both 'a' and 'b' declare '@primary' — a row has one identity/);
    schemaFails('U = schema :model\n  @primary a\n  a! string @primary',
      /'@primary a' and inline '@primary' on field 'a' are two answers to one question/);
    schemaFails('M = schema :mixin\n  a! string @primary',
      /inline '@primary' on field 'a' is :model-only — a mixin cannot declare the primary key/);
    // The compact spellings: elided type defaults to string; the comma
    // before a transform is optional after an inline attribute.
    expect(() => parseSchema("U = schema :model\n  id! @primary -> it.id or 'x'\n  n! string")).not.toThrow();
  });

  test('a field and a directive owning one column collide (mixin-free models)', () => {
    // the exact repro: the field's snake column IS the relation's FK
    schemaFails('U = schema :model\n  userId! integer\n  name! string\n  @belongsTo User',
      /field 'userId' and the @belongsTo User relation both own column 'user_id'/);
    schemaFails('U = schema :model\n  createdAt! datetime\n  @times',
      /field 'createdAt' and @times both own column 'created_at'/);
    schemaFails('U = schema :model\n  deletedAt? datetime\n  @softDelete',
      /field 'deletedAt' and @softDelete both own column 'deleted_at'/);
    // duplicate relations claim one column too — directive-vs-directive
    schemaFails('U = schema :model\n  name! string\n  @belongsTo Org\n  @belongsTo Org',
      /the @belongsTo Org relation and the @belongsTo Org relation both own column 'org_id'/);
    // the legal neighbors stay legal
    expect(() => parseSchema('U = schema :model\n  userName! string\n  @belongsTo User')).not.toThrow();
  });

  test('duplicate @idStart / @tableWas reject at the second occurrence (the silent last-wins family)', () => {
    schemaFails('U = schema :model\n  name! string\n  @idStart 100\n  @idStart 200',
      /duplicate '@idStart' — a :model declares it at most once/);
    schemaFails('U = schema :model\n  name! string\n  @tableWas "old_users"\n  @tableWas "older_users"',
      /duplicate '@tableWas'/);
    schemaFails('U = schema :model\n  name! string\n  @table "a"\n  @table "b"', /duplicate '@table'/);
    schemaFails('U = schema :model\n  name! string\n  @table Alpha\n  @table Beta', /duplicate '@table'/);
  });

  test('duplicate @times / @softDelete reject as once-directives, not as column two-owners', () => {
    // The argument-less pair has no second value to last-win; the
    // duplicate is still refused — it declares itself once — and the
    // runtime holds the same verdict on hand-built descriptors
    // (pinned in runtime-orm.test.js).
    schemaFails('U = schema :model\n  name! string\n  @times\n  @times',
      /duplicate '@times' — declared twice; a :model declares it once/);
    schemaFails('U = schema :model\n  name! string\n  @softDelete\n  @softDelete',
      /duplicate '@softDelete' — declared twice; a :model declares it once/);
  });

  // Quoting picks the NAMESPACE, and the two forms are not
  // interchangeable spellings of one thing:
  //   @table UserProfile     — a LOGICAL name, snake_cased for you
  //   @table "user_profile"  — the LITERAL table, used verbatim
  // Getting it backwards is the interesting case, so each wrong form
  // must name the right one rather than just refusing.
  test('@table / @tableWas: bare is a logical name, quoted is the literal table', () => {
    // Read the resolved name out of the EMITTED descriptor: a `:model`
    // cannot be evaluated in this process (no persistence runtime here,
    // by design), and the resolution happens at parse time anyway.
    const nameOf = (src) => {
      const { code } = compile(src);
      return code.match(/name: "table(?:Was)?", args: \[\{name: "([^"]+)"\}\]/)?.[1]
        ?? `NO MATCH in: ${code}`;
    };
    // BARE — any case you like; all of them snake_case to one answer.
    expect(nameOf('M = schema :model\n  n! string\n  @table UserProfile')).toBe('user_profile');
    expect(nameOf('M = schema :model\n  n! string\n  @table userProfile')).toBe('user_profile');
    expect(nameOf('M = schema :model\n  n! string\n  @table user_profile')).toBe('user_profile');
    expect(nameOf('M = schema :model\n  n! string\n  @table Accounts')).toBe('accounts');
    expect(nameOf('M = schema :model\n  n! string\n  @tableWas LegacyUsers')).toBe('legacy_users');

    // QUOTED — verbatim, and deliberately unpoliced: the literal form
    // exists to reach a table Rip did not name, so an inherited
    // schema's ugly identifier has to survive it intact.
    expect(nameOf('M = schema :model\n  n! string\n  @table "user_profile"')).toBe('user_profile');
    expect(nameOf("M = schema :model\n  n! string\n  @table 'user_profile'")).toBe('user_profile');
    expect(nameOf('M = schema :model\n  n! string\n  @table "UserProfile"')).toBe('UserProfile');
    expect(nameOf('M = schema :model\n  n! string\n  @table "USER_MASTER"')).toBe('USER_MASTER');
    expect(nameOf('M = schema :model\n  n! string\n  @table "tblUsers"')).toBe('tblUsers');

    // The one bare-form guard, shared with every other bare name in the
    // language: consecutive capitals convert surprisingly, and quoting
    // is the escape.
    schemaFails('M = schema :model\n  n! string\n  @table MDMUser',
      /consecutive capitals convert surprisingly \('MDMUser' → 'mdmuser'\).*'@table "MDMUser"'/s);
  });

  // A belongsTo's FK column derives from its ACCESSOR (`as:` if
  // present, else the target), so `author` and `reviewer` to User each
  // claim their own column with no explicit keys; `foreignKey:` names
  // the column directly and always wins.
  test('@belongsTo/@hasMany accept {as:, foreignKey:} and refuse what would mis-map', () => {
    const ok = [
      'P = schema :model',
      '  title! string',
      '  @belongsTo User, {as: author, foreignKey: "author_id"}',
      '  @belongsTo User, {as: reviewer, foreignKey: "reviewer_id"}',
      '  @hasMany Tag, {as: labels, foreignKey: "post_id"}',
    ].join('\n');
    expect(() => parseSchema(ok)).not.toThrow();
    // optional marker still binds to the target, before the options
    expect(() => parseSchema('P = schema :model\n  t! string\n  @belongsTo User?, {as: author}')).not.toThrow();

    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {inverse: "x"}',
      /unknown @belongsTo option 'inverse' — known options: as, foreignKey, through, targetKey/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {as: Author}',
      /'as' is a property name — canonical camelCase/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {as: authorID}',
      /'as' is a property name — canonical camelCase/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {foreignKey: "authorId"}',
      /'foreignKey' is a column name Rip generates/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {as: a, as: b}',
      /@belongsTo repeats option 'as'/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {}',
      /@belongsTo has an empty '\{…\}' options bracket/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {as: 5}',
      /option 'as' names a property, so it is written BARE/);
    // QUOTING PICKS THE NAMESPACE, both ways
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {as: "author"}',
      /option 'as' names a property, so it is written BARE — '\{as: author\}'/);
    schemaFails('P = schema :model\n  t! string\n  @belongsTo User, {foreignKey: author_id}',
      /option 'foreignKey' names a database column, so it is QUOTED/);
    // positioned at the SECOND occurrence
    try {
      parser.parse('U = schema :model\n  name! string\n  @idStart 100\n  @idStart 200');
      throw new Error('unreachable');
    } catch (e) {
      expect(e.start).toBe('U = schema :model\n  name! string\n  @idStart 100\n  @'.length);
    }
  });

  // The compiler claims the same column the runtime derives — twin
  // agreement on the accessor-derived FK (pinned against the runtime's
  // half in runtime-orm.test.js).
  test('the belongsTo column claim follows the accessor: {as:} alone derives its own column', () => {
    // two same-target relations coexist with no explicit keys
    expect(() => parseSchema('P = schema :model\n  t! string\n  @belongsTo User, {as: author}\n  @belongsTo User, {as: reviewer}')).not.toThrow();
    // the claimed column IS the accessor-derived one…
    schemaFails('P = schema :model\n  authorId! integer\n  @belongsTo User, {as: author}',
      /field 'authorId' and the @belongsTo User \(as author\) relation both own column 'author_id'/);
    // …so the target-derived column stays free for a field
    expect(() => parseSchema('P = schema :model\n  userId! integer\n  @belongsTo User, {as: author}')).not.toThrow();
    // explicit foreignKey still wins over the accessor derivation
    schemaFails('P = schema :model\n  bossId! integer\n  @belongsTo User, {as: author, foreignKey: "boss_id"}',
      /field 'bossId' and the @belongsTo User \(as author\) relation both own column 'boss_id'/);
    expect(() => parseSchema('P = schema :model\n  authorId! integer\n  @belongsTo User, {as: author, foreignKey: "boss_id"}')).not.toThrow();
  });

  test('projection folding projects the FK the runtime would: accessor-derived, explicit foreignKey camelized', () => {
    const src = [
      'Post = schema :model',
      '  title! string',
      '  @belongsTo User, {as: author}',
      '  @belongsTo Site, {foreignKey: "host_id"}',
      'V = Post.pick("authorId", "hostId")',
    ].join('\n');
    const { code } = fullCompile(src, { foldProjections: true, runtimeDelivery: 'none' });
    // Folded, not bailed: V is a self-contained shape whose fields are
    // exactly the two FK properties projectableFields would expose.
    expect(code).toContain('V = __schema({kind: "shape", name: "V", entries: [' +
      '{tag: "field", name: "authorId", modifiers: ["!"], typeName: "integer", array: false}, ' +
      '{tag: "field", name: "hostId", modifiers: ["!"], typeName: "integer", array: false}]});');
  });

  test("a :model's `id` field collides with the runtime-managed primary key", () => {
    schemaFails('U = schema :model\n  id! integer\n  name! string', /field 'id' collides with the runtime-managed primary key/);
    // non-model kinds keep `id` as an ordinary field
    expect(() => parseSchema('S = schema :shape\n  id! integer')).not.toThrow();
  });

  test('@scope / @defaultScope grammar errors', () => {
    schemaFails('U = schema :model\n  a! string\n  @scope active, -> @where(a: 1)', /@scope name must be a :symbol/);
    schemaFails('U = schema :model\n  a! string\n  @scope :active', /missing its body/);
    schemaFails('U = schema :model\n  a! string\n  @scope :Active, -> @where(a: 1)', /lowercase-first alphanumeric/);
    schemaFails('U = schema :model\n  a! string\n  @scope :hot, @where(a: 1)', /expected '->' to start the body/);
    schemaFails('U = schema :model\n  a! string\n  @defaultScope (d) -> @where(a: d)', /@defaultScope takes no parameters/);
    schemaFails('U = schema :model\n  a! string\n  @defaultScope ->', /function body is empty/);
  });

  test("hook binding: lifecycle hooks take no parameters; 'on:' body-shape errors", () => {
    schemaFails('U = schema :model\n  a! string\n  beforeSave: (x) -> x', /lifecycle hooks take no parameters — only methods do/);
    schemaFails('U = schema :model, on:\n  a! string', /'on:' requires an adapter expression/);
    schemaFails('U = schema :model; a!; @scope :hot, -> @where(a: 1)', /inline schema bodies do not support '->'/);
  });

  test('kind and body-shape errors', () => {
    schemaFails('U = schema :wat\n  a! string', /unknown schema kind :wat/);
    schemaFails('S = schema :shape', /expected an indented schema body/);
    schemaFails('S = schema :shape;', /inline schema body is empty/);
    schemaFails('S = schema :shape; m: -> 1', /inline schema bodies do not support/);
  });

  test('nested array types reject — one `[]` validates element-wise, deeper nesting never silently flattens', () => {
    schemaFails('X = schema :shape\n  tags! string[][]', /nested array types.*not supported/);
    schemaFails('X = schema :shape\n  m! integer[][][]', /nested array types/);
  });

  test('field-line errors', () => {
    schemaFails('U = schema\n  name: string', /space, no colon/);
    schemaFails('S = schema\n  a! string -> 1', /comma is required before '->'/);
    schemaFails('S = schema\n  a! string, 1..2, 3..4', /more than one range/);
    schemaFails('S = schema\n  a! string, 9..2', /reversed/);
    schemaFails('S = schema\n  a! ~text', /is not coercible/);
    schemaFails('S = schema\n  a! ~integer[]', /does not apply to array types/);
    schemaFails('S = schema\n  a! ~integer, -> 5', /transform replaces coercion/);
    schemaFails('S = schema\n  a! "x" | 5', /literal unions contain string literals only/);
    schemaFails('S = schema\n  a! string, [/re/]', /written bare, not in brackets/);
  });

  test('capability matrix by kind', () => {
    schemaFails('M = schema :mixin\n  a! string\n  m: -> 1', /:mixin schemas are fields-only/);
    schemaFails('M = schema :mixin\n  a! string\n  @ensure "m", (u) -> u.a', /don't accept @ensure/);
    schemaFails('I = schema :input\n  a! string\n  m: -> 1', /:input schemas are fields-only/);
    // `!>` on a :mixin rejects too — mixin expansion copies fields
    // only, so a derived entry would silently vanish on inclusion.
    schemaFails('M = schema :mixin\n  base! integer\n  dbl: !> @base * 2', /:mixin schemas are fields-only/);
  });

  test('@ensure grammar errors', () => {
    schemaFails('S = schema :input\n  a! string\n  @ensure "msg"', /did you forget the comma/);
    schemaFails('S = schema :input\n  a! string\n  @ensure "msg", -> 1', /declare their parameter explicitly/);
    schemaFails('S = schema :input\n  a! string\n  @ensure 5, (u) -> u.a', /string literal message/);
  });

  test(':enum and :union body errors', () => {
    schemaFails('E = schema :enum\n  admin', /must be a :symbol/);
    schemaFails('E = schema :enum\n  :a : 1', /drop the ':' before the value/);
    schemaFails('E = schema :enum\n  @on :x', /don't accept/);
    schemaFails('U = schema :union\n  A\n  B', /requires an '@on :field' discriminator/);
    schemaFails('U = schema :union\n  @on :k\n  A', /at least two constituent/);
    schemaFails('U = schema :union\n  @on :k\n  @on :j\n  A\n  B', /exactly one/);
  });

  test('keyword-named fields take both modifiers: a body word is a name, never a keyword', () => {
    // `when`, `loop`, `for` are legitimate column names. Schema mode
    // reads every word in a body as a name, so `?` after one is the
    // optional modifier as after any other.
    expect(compile('W = schema\n  when! date').code).toContain('{tag: "field", name: "when", modifiers: ["!"]');
    expect(compile('W = schema\n  when? date').code).toContain('{tag: "field", name: "when", modifiers: ["?"]');
  });

  test('pragma errors', () => {
    schemaFails('schema.defaultMacString = 100', /unknown schema pragma/);
    schemaFails('f = ->\n  schema.defaultMaxString = 5', /file top level/);
    schemaFails('schema.defaultMaxString = "x"', /number literal/);
  });

  test('callable param and method-shape errors', () => {
    schemaFails('S = schema :shape\n  m: => 1', /must be followed by '->'/);
    schemaFails('S = schema :shape\n  m: ({a}) -> a', /Unexpected '\{'/);
    schemaFails('S = schema :shape\n  full: (x) ~> @a', /take no parameters/);
    // …but a computed whose BODY is a function value stays legal
    // (`full: ~> (x) -> x` — the getter returns a function).
    const r = parser.parse('S = schema :shape\n  full: ~> (x) -> x');
    expect(r.diagnostics).toEqual([]);
  });

  test("a stray `!>` outside a schema body is a loud parse error; `~>` is the reactive effect head", () => {
    // Both scan as single tokens (so a trailing one never reads as a
    // line-continuing COMPARE); `!>` has no grammar rule outside a
    // schema body, while `~>` is the reactive effect head everywhere
    // the main grammar sees it (test/ui/effects.test.js owns it).
    let failed = false;
    try {
      const r = parser.parse('x = !> 1');
      failed = r.diagnostics.length > 0;
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(parser.parse('x = ~> 1').diagnostics).toEqual([]);
    expect(parser.parse('a ~> b').diagnostics).toEqual([]);
  });

  test('`schema` stays an ordinary identifier outside declarations', () => {
    const { code } = compile('schema = 42\nx = schema + 1');
    expect(code).toContain('schema + 1');
    expect(code).not.toContain('__schema');
    expect(compile('x = a.schema').code).toContain('x = a.schema;');
    expect(compile('x = {schema: 1}').code).toContain('x = {schema: 1};');
  });
});

// ════════════════════════════════════════════════════════════════════
// Runtime delivery: the three paths, suppression, sentinel, zero cost
// ════════════════════════════════════════════════════════════════════

describe('runtime delivery: injection machinery', () => {
  const SRC = 'S = schema\n  a! integer\nconsole.log(S.parse({a: 4}).a)';

  test("the zero-cost gate: no schema → no import, no preamble, no runtime bytes", () => {
    // Every mode compiles a schema-free program to the SAME bytes.
    for (const mode of ['none', 'import', 'inline']) {
      const { code, runtimes } = compile('x = 1 + 2\nf = (a) -> a * x', { runtimeDelivery: mode });
      expect(code).toBe('let x = 1 + 2;\nlet f = function(a) {\n  return (a * x);\n};');
      expect([...runtimes]).toEqual([]);
      expect(code).not.toContain('import');
      expect(code).not.toContain('__schema');
    }
    // And the full pipeline agrees (compile() defaults to 'inline').
    const full = fullCompile('x = 1 + 2');
    expect(full.code).toBe('let x = 1 + 2;');
    expect([...full.runtimes]).toEqual([]);
  });

  test("emit() default is 'none': undecorated output with __schema free", () => {
    const { code, runtimes } = compile(SRC);
    expect(code).not.toContain('import');
    expect(code.startsWith('let S = __schema(')).toBe(true);
    expect([...runtimes]).toEqual(['schema', 'vocab']);
  });

  test("'import' injects ONE import of the shared runtime module, mapped synthetic", () => {
    const { code, mappings } = compile(SRC, { runtimeDelivery: 'import' });
    expect(code.split('\n')[0]).toMatch(/^import \{ __schema, SchemaError, registerCoercer \} from ".*src\/runtime\/schema\.js";$/);
    // the injected line's mapping row: synthetic, zero-width source
    const row = mappings.rows.find((r) => r.role === 'runtime');
    expect(row.mappingKind).toBe('synthetic');
    expect(row.sourceStart).toBe(row.sourceEnd);
    expect(row.generatedStart).toBe(0);
    expect(code.slice(row.generatedStart, row.generatedEnd)).toContain('import { __schema');
    // synthetic rows never serialize into the source map
    expect(mappings.serializableRows().some((r) => r.role === 'runtime')).toBe(false);
  });

  test("'inline' emits the runtime ONCE, IIFE-wrapped, self-contained", () => {
    const { code } = compile(SRC, { runtimeDelivery: 'inline' });
    expect(/^import /m.test(code)).toBe(false);
    expect(code.startsWith('const { __schema, SchemaError, registerCoercer } = (() => {')).toBe(true);
    expect((code.match(/class SchemaError/g) ?? []).length).toBe(1);
    // Value pin via none+binding — do not eval the inline IIFE in a
    // process that already loaded the shared runtime.
    expect(run('S = schema\n  a! integer', 'return S.parse({a: 4}).a;')).toBe(4);
  });

  // ── the shadowing battery (suppression decided statically) ─────────

  test('program-scope shadowing suppresses injection per name', () => {
    // __schema bound by the user: the user's binding wins — no
    // injection of that name (the other names still inject).
    const a = compile('__schema = (d) => d\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(a.code.split('\n')[0]).toMatch(/^import \{ SchemaError, registerCoercer \} from/);
    // SchemaError bound: the others inject.
    const b = compile('SchemaError = 1\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(b.code.split('\n')[0]).toMatch(/^import \{ __schema, registerCoercer \} from/);
    // all bound: nothing injects.
    const c = compile('__schema = (d) => d\nSchemaError = 1\nregisterCoercer = 2\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(c.code).not.toContain('import');
    // inline mode: the IIFE destructuring names only the non-shadowed
    const d = compile('SchemaError = 1\nS = schema\n  a! integer', { runtimeDelivery: 'inline' });
    expect(d.code.startsWith('const { __schema, registerCoercer } = (() => {')).toBe(true);
    // a shadowed __schema in inline mode: the IIFE still delivers the
    // un-shadowed names, and the schema call reaches the USER's binding
    const e = compile('__schema = (d) => d.name\nS = schema\n  a! integer', { runtimeDelivery: 'inline' });
    expect(e.code.startsWith('const { SchemaError, registerCoercer } = (() => {')).toBe(true);
    // none+binding: the user's `__schema` wins; S is the schema name.
    const shadowed = compile('__schema = (d) => d.name\nS = schema\n  a! integer');
    expect(new Function(`${shadowed.code}\nreturn S;`)()).toBe('S');
  });

  test('import bindings suppress (the user already imports the name)', () => {
    const { code } = compile('import { __schema } from "./mine.js"\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    const lines = code.split('\n');
    expect(lines[0]).toMatch(/^import \{ SchemaError, registerCoercer \} from ".*runtime\/schema\.js";$/);
    expect(lines[1]).toBe("import { __schema } from './mine.js';");
  });

  test('destructuring at program scope suppresses', () => {
    const { code } = compile('{__schema, SchemaError, registerCoercer} = pkg\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(code).not.toContain('runtime/schema.js');
  });

  test('class/def/export-declared module-scope names suppress', () => {
    // Statement forms that bind WITHOUT hoisting must suppress too —
    // an injected import of the same name would be a duplicate
    // declaration with no source position.
    const a = compile('class SchemaError\n  m: -> 1\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(a.code.split('\n')[0]).toMatch(/^import \{ __schema, registerCoercer \} from/);
    const b = compile('def __schema(d)\n  d\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(b.code.split('\n')[0]).toMatch(/^import \{ SchemaError, registerCoercer \} from/);
    const c = compile('export class SchemaError\n  m: -> 1\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(c.code.split('\n')[0]).toMatch(/^import \{ __schema, registerCoercer \} from/);
    const d = compile('export def registerCoercer(n, f)\n  f\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(d.code.split('\n')[0]).toMatch(/^import \{ __schema, SchemaError \} from/);
    // and the suppressed output is valid, RUNNING JS — no duplicate
    // declaration anywhere (bind only __schema: SchemaError is the
    // source class)
    const classShadow = compile('class SchemaError\n  m: -> 1\nS = schema\n  a! integer');
    expect(new Function('__schema', `${classShadow.code}\nreturn S.kind;`)(__schema))
      .toBe('input');
  });

  test('function-scope shadowing does NOT suppress module-level injection', () => {
    const { code } = compile('f = ->\n  __schema = 1\n  __schema\nS = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(code.split('\n')[0]).toMatch(/^import \{ __schema, SchemaError, registerCoercer \} from/);
  });

  test("a schema INSIDE a function that locally shadows '__schema' rejects at compile", () => {
    // The accidental case: the local binding shadows the runtime
    // exactly where the emitted __schema(...) call needs it — no
    // working reading exists, so it rejects with the module-scope
    // hatch named.
    emitFails('f = ->\n  __schema = 7\n  S = schema\n    a! integer\n  S', /function-scope binding of '__schema' shadows the schema runtime/);
    // module-level schemas with an unrelated function-local __schema
    // stay fine (the local shadows only its own scope)
    const src = 'f = ->\n  __schema = 7\n  __schema\nS = schema\n  a! integer';
    const r = parser.parse(src);
    expect(r.diagnostics).toEqual([]);
    expect(() => emit(r, { source: src })).not.toThrow();
  });

  test('registerCoercer is reachable from Rip source — register-then-parse end to end', () => {
    // Distinct name: named coercers survive registry.reset().
    const src = [
      'registerCoercer "cents_e2e", (v) ->',
      '  n = Number(v)',
      '  if isNaN(n) then null else Math.round(n * 100)',
      'Price = schema',
      '  amount! ~:cents_e2e',
    ].join('\n');
    expect(run(src, 'return Price.parse({amount: "12.34"}).amount;')).toBe(1234);
  });

  // ── the trigger rule: reference a runtime name → get the runtime ───

  test('a registration-only module (no schema) triggers delivery — the general trigger rule', () => {
    const SRC_REG = 'registerCoercer "cents", (v) -> Math.round(Number(v) * 100)';
    // import mode: the one injected import arrives
    const a = compile(SRC_REG, { runtimeDelivery: 'import' });
    expect(a.code.split('\n')[0]).toMatch(/^import \{ __schema, SchemaError, registerCoercer \} from ".*runtime\/schema\.js";$/);
    expect([...a.runtimes]).toEqual(['schema', 'vocab']);
    // inline byte shape: self-contained IIFE
    const b = compile(SRC_REG, { runtimeDelivery: 'inline' });
    expect(b.code.startsWith('const { __schema, SchemaError, registerCoercer } = (() => {')).toBe(true);
    // none+binding: registerCoercer is reachable and works
    // (distinct name: named coercers survive registry.reset())
    expect(run(
      'registerCoercer "pence", (v) -> Math.round(Number(v) * 100)\nS = schema\n  n! ~:pence',
      'return S.parse({n: "1.5"}).n;',
    )).toBe(150);
    // 'none' stays undecorated, but the module still reports its
    // runtime use
    const c = compile(SRC_REG, { runtimeDelivery: 'none' });
    expect(c.code).not.toContain('import');
    expect([...c.runtimes]).toEqual(['schema', 'vocab']);
  });

  test('a SchemaError-only module (catch handler) triggers delivery too', () => {
    const src = 'try\n  f()\ncatch e\n  throw e if e instanceof SchemaError';
    const { code, runtimes } = compile(src, { runtimeDelivery: 'import' });
    expect(code.split('\n')[0]).toMatch(/^import \{ __schema, SchemaError, registerCoercer \} from/);
    expect([...runtimes]).toEqual(['schema', 'vocab']);
  });

  test('NAME occurrences that are not references never trigger (zero-cost holds)', () => {
    // property name, object key, string literal, own module-scope
    // binding, import binding — none is a free reference
    for (const src of [
      'x = obj.registerCoercer',
      'x = obj?.SchemaError',
      'x = {registerCoercer: 1, SchemaError: 2}',
      'x = "registerCoercer __schema SchemaError"',
      'registerCoercer = (n, f) -> 0\nregisterCoercer "x", (v) -> v',
      'import { registerCoercer } from "./mine.js"\nregisterCoercer "x", (v) -> v',
    ]) {
      const { code, runtimes } = compile(src, { runtimeDelivery: 'import' });
      expect(code).not.toContain('runtime/schema.js');
      expect([...runtimes]).toEqual([]);
    }
  });

  test('pattern shorthand is a BINDING, never a reference — no trigger, byte-identical output in every mode', () => {
    // Every pattern context: object/array param patterns, nested
    // patterns, shorthand-with-default, loop heads, function-local
    // destructures, catch bindings. All binding-only — none may pull
    // the runtime (an unused import, or ~1.2k inlined lines, into an
    // effectively schema-free file would break the zero-cost
    // guarantee).
    const bindingOnly = [
      'f = ({SchemaError}) -> 1',
      'f = ({SchemaError: aliased}) -> aliased',
      'f = ([SchemaError, registerCoercer]) -> 1',
      'def d({__schema})\n  1',
      'f = ({a: {SchemaError}}) -> 1',
      'f = ({SchemaError = 1}) -> 1',
      'f = ([first, ...registerCoercer]) -> first',
      'fn = ->\n  {SchemaError} = obj\n  1',
      'fn = ->\n  [registerCoercer] = arr\n  1',
      'fn = ->\n  for {SchemaError} in xs\n    g()',
      'fn = ->\n  try\n    g()\n  catch {SchemaError}\n    h()',
      // comprehension clauses carry the same loop heads at arity 4
      // (postfix-for lowers to a comprehension) — still bindings
      'x = (1 for {SchemaError} in [{}])',
      'z = f() for {SchemaError} in xs',
      'y = (g() for k, {SchemaError} of obj)',
    ];
    for (const src of bindingOnly) {
      const none = compile(src, { runtimeDelivery: 'none' });
      for (const mode of ['import', 'inline']) {
        const { code, runtimes } = compile(src, { runtimeDelivery: mode });
        expect(code).toBe(none.code);
        expect([...runtimes]).toEqual([]);
      }
    }
    // The contrast: EXPRESSION slots inside a pattern are references
    // — a default value or computed key naming a runtime name still
    // triggers, as does object shorthand in expression position.
    for (const src of [
      'f = ({a = SchemaError}) -> a',
      'f = ([a = registerCoercer("x", g)]) -> a',
      'f = ({[registerCoercer]: v}) -> v',
      'x = {SchemaError}',
      'x = (v for v in xs when v is SchemaError)',
    ]) {
      const { code, runtimes } = compile(src, { runtimeDelivery: 'import' });
      expect(code).toContain('runtime/schema.js');
      expect([...runtimes]).toEqual(['schema', 'vocab']);
    }
  });

  test('the runtime module itself is inject-free plain JavaScript', () => {
    const text = readFileSync(new URL('../../src/runtime/schema.js', import.meta.url).pathname, 'utf8');
    // The runtime cannot depend on its own injection, and it may not
    // reach outside the runtime family. It once had NO imports at all;
    // it now carries exactly one, to `./vocab.js`, so the naming rules
    // and the directive vocabulary have a single definition shared with
    // the compiler and the ORM runtime. That import is legal only
    // because the emitter strips single-line relative sibling imports
    // and `requires: ['vocab']` fuses the dependency ahead of it.
    const imports = text.match(/^import .*$/gm) ?? [];
    expect(imports).toEqual([`import { isCanonicalName, FIELD_TYPES, PHONE_RE, ZIP_RE } from './vocab.js';`]);
    expect(text).toMatch(/^export \{ __schema, SchemaError, SchemaRegistry, registerCoercer, SchemaDef, installPersistence \};$/m);
  });
});

// ════════════════════════════════════════════════════════════════════
// Side tables + mappings: schema DSL spans reach the stores
// ════════════════════════════════════════════════════════════════════

describe('schema: stores and mappings', () => {
  test('the schema node and its body role land in the side tables', () => {
    const src = 'S = schema :shape\n  a! string\n  b? integer';
    const { stores, mappings } = compile(src);
    const nodes = stores.nodesByKind('schema');
    expect(nodes.length).toBe(1);
    const id = nodes[0].nodeId;
    // $self spans `schema` through the body's end
    expect(src.slice(nodes[0].sourceStart, nodes[0].sourceEnd)).toBe('schema :shape\n  a! string\n  b? integer');
    const body = stores.role(id, 'body');
    expect(src.slice(body.sourceStart, body.sourceEnd)).toBe(':shape\n  a! string\n  b? integer');
    // both round-trip: the whole emitted __schema(...) is the cover
    const gen = mappings.bestAtSource(body.sourceStart);
    expect(gen).not.toBeNull();
    expect(gen.mappingKind).toBe('cover');
  });

  test('schemas project into the declaration surface (.d.ts)', () => {
    // Schema-declaring modules ship real declarations (intrinsics +
    // aliases + a typed const), and reading them changes nothing else
    // (declarations never change the compile). The full shape
    // batteries live in schema-types.test.js beside this file and in
    // test/toolchain/dts.test.js.
    const result = fullCompile('S = schema :shape\n  a! string');
    expect(result.declarations).toContain('type S = { a: string };');
    expect(result.declarations).toContain('declare const S: Schema<S, S>;');
    expect(result.declarations).toContain('interface Schema<Out, In = unknown> {');
    expect(result.declarations).not.toContain('interface ModelSchema'); // no :model → no persistence tier
    const model = fullCompile('M = schema :model\n  a! string\n  @times');
    expect(model.declarations).toContain('type MData = { a: string } & { id: number; createdAt: Date; updatedAt: Date };');
    expect(model.declarations).toContain('declare const M: ModelSchema<M, MData, number, MCreate>;');
  });

  test('a model declaration gets the standard store rows: $self, body role, cover mapping', () => {
    const src = 'M = schema :model, on: analytics\n  a! string\n  @times\n  beforeSave: -> @a';
    const { stores, mappings } = compile(src);
    const nodes = stores.nodesByKind('schema');
    expect(nodes.length).toBe(1);
    const id = nodes[0].nodeId;
    expect(src.slice(nodes[0].sourceStart, nodes[0].sourceEnd))
      .toBe('schema :model, on: analytics\n  a! string\n  @times\n  beforeSave: -> @a');
    const body = stores.role(id, 'body');
    expect(src.slice(body.sourceStart, body.sourceEnd))
      .toBe(':model, on: analytics\n  a! string\n  @times\n  beforeSave: -> @a');
    const gen = mappings.bestAtSource(body.sourceStart);
    expect(gen).not.toBeNull();
    expect(gen.mappingKind).toBe('cover');
  });

  test('the model sexpr carries the kind string through toJSON', () => {
    const { sexpr } = compile('M = schema :model\n  a! string');
    expect(JSON.stringify(sexpr)).toBe('["program",{},["=",{},["name",{},"M"],["schema",{},["schema-body",{},"model",["schema-dsl",{},["sym",{},"model"],["none",{}],["schema-field",{},["name",{},"a"],["!"],["schema-type",{},["name",{},"string"]],["none",{}]]]]]]]');
  });

  test('the TS face carries the schema type story as TS-only bytes; strip reproduces JS mode', () => {
    // A model program's face carries the intrinsic block, the alias
    // cluster, the binding cast, and the hook's `this` parameter —
    // every byte a recorded TS-only region, so stripping is exactly
    // the JS emission by construction.
    const src = 'M = schema :model\n  a! string\n  beforeSave: -> @a';
    const r = parser.parse(src);
    const js = emit(r, { source: src });
    const ts = emit(parser.parse(src), { source: src, face: 'ts' });
    expect(ts.tsRegions.length).toBeGreaterThan(0);
    expect(ts.code).toContain('type MData = ');
    expect(ts.code).toContain('fn: (function(this: M) {');
    expect(ts.code).toContain(') as unknown as ModelSchema<M, MData, number, MCreate>');
    expect(stripFace(ts.code, ts.tsRegions)).toBe(js.code);
  });

  test('the sexpr carries the kind string through toJSON', () => {
    const { sexpr } = compile('S = schema :shape\n  a! string');
    expect(JSON.stringify(sexpr)).toBe('["program",{},["=",{},["name",{},"S"],["schema",{},["schema-body",{},"shape",["schema-dsl",{},["sym",{},"shape"],["none",{}],["schema-field",{},["name",{},"a"],["!"],["schema-type",{},["name",{},"string"]],["none",{}]]]]]]]');
  });
});

// ════════════════════════════════════════════════════════════════════
// The canonical validation pipeline: one value-returning pipeline
// behind every entry point; nested schemas run their FULL
// contract and their normalized values flow into the parent; array
// length bounds are enforced; async status is transitive.
// ════════════════════════════════════════════════════════════════════

describe('schema pipeline: array length bounds (R14)', () => {
  test('array min/max on length are enforced and agree with JSON Schema', () => {
    const out = run(
      'S = schema :shape\n  tags! string[], 1..2',
      `return [
        S.safe({tags: []}).errors[0].error,
        S.safe({tags: ["a", "b", "c"]}).errors[0].error,
        S.ok({tags: ["a"]}),
        S.ok({tags: ["a", "b"]}),
        S.toJSONSchema().properties.tags,
      ];`,
    );
    expect(out[0]).toBe('min');
    expect(out[1]).toBe('max');
    expect(out[2]).toBe(true);
    expect(out[3]).toBe(true);
    expect(out[4]).toEqual({ type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 });
  });

  test('array length failure carries the field path and precedes nothing spurious', () => {
    const out = run(
      'S = schema :shape\n  xs! integer[], 2..3',
      `const r = S.safe({xs: [1]}); return [r.errors.length, r.errors[0].field, r.errors[0].error];`,
    );
    expect(out).toEqual([1, 'xs', 'min']);
  });
});

describe('schema pipeline: nested normalization and write-back (R10)', () => {
  test('a nested default is applied and written into the parent value', () => {
    const out = run(
      'Child = schema :shape\n  a? integer, [7]\nParent = schema :shape\n  child! Child',
      `return Parent.parse({child: {}}).child.a;`,
    );
    expect(out).toBe(7);
  });

  test('a nested transform is applied and written back', () => {
    const out = run(
      'Child = schema :shape\n  full! string, -> it.first + " " + it.last\nParent = schema :shape\n  child! Child',
      `return Parent.parse({child: {first: "Ada", last: "L"}}).child.full;`,
    );
    expect(out).toBe('Ada L');
  });

  test('a nested coercion is applied and written back', () => {
    const out = run(
      'Child = schema :shape\n  n! ~integer\nParent = schema :shape\n  child! Child',
      `return [Parent.parse({child: {n: "42"}}).child.n, Parent.safe({child: {n: "nan"}}).errors[0].field];`,
    );
    expect(out).toEqual([42, 'child.n']);
  });

  test('a nested @ensure refinement is enforced through the parent', () => {
    const out = run(
      'Child = schema :shape\n  a! integer\n  @ensure "positive", (c) -> c.a > 0\nParent = schema :shape\n  child! Child',
      `return [Parent.ok({child: {a: 1}}), Parent.safe({child: {a: -1}}).errors[0].error, Parent.safe({child: {a: -1}}).errors[0].field];`,
    );
    expect(out).toEqual([true, 'ensure', 'child']);
  });

  test('nested date strings coerce to Date and write back', () => {
    const out = run(
      'Child = schema :shape\n  when! date\nParent = schema :shape\n  child! Child',
      `return Parent.parse({child: {when: "2026-07-12"}}).child.when instanceof Date;`,
    );
    expect(out).toBe(true);
  });

  test('array-of-nested normalizes every element and writes them back', () => {
    const out = run(
      'Child = schema :shape\n  a? integer, [5]\nParent = schema :shape\n  kids! Child[]',
      `return Parent.parse({kids: [{}, {a: 9}]}).kids.map((k) => k.a);`,
    );
    expect(out).toEqual([5, 9]);
  });

  test('two-level nesting normalizes and prefixes issue paths correctly', () => {
    const out = run(
      'Leaf = schema :shape\n  v! integer\n  @ensure "pos", (l) -> l.v > 0\nMid = schema :shape\n  leaf! Leaf\nTop = schema :shape\n  mid! Mid',
      `return [Top.parse({mid: {leaf: {v: 3}}}).mid.leaf.v, Top.safe({mid: {leaf: {v: -1}}}).errors[0].field];`,
    );
    expect(out).toEqual([3, 'mid.leaf']);
  });

  test('a discriminated-union nested member runs its full contract', () => {
    const out = run(
      'Click = schema :shape\n  kind! "click"\n  x! integer, [0]\nScroll = schema :shape\n  kind! "scroll"\n  dy! integer\nEvent = schema :union\n  @on :kind\n  Click\n  Scroll\nWrap = schema :shape\n  ev! Event',
      `return [Wrap.parse({ev: {kind: "click"}}).ev.x, Wrap.safe({ev: {kind: "scroll", dy: "x"}}).errors[0].field];`,
    );
    expect(out).toEqual([0, 'ev.dy']);
  });
});

describe('schema pipeline: transitive async status (E2)', () => {
  test('a parent with a nested @ensure! child refuses sync and validates async', async () => {
    const src = 'Child = schema :shape\n  e! string\n  @ensure! "taken", (c) -> Promise.resolve(c.e != "x")\nParent = schema :shape\n  child! Child';
    expect(() => run(src, 'return Parent.parse({child: {e: "ok"}});'))
      .toThrow(/async refinements/);
    const good = await run(src, 'return Parent.safeAsync({child: {e: "ok"}});');
    expect(good.ok).toBe(true);
    const bad = await run(src, 'return Parent.safeAsync({child: {e: "x"}});');
    expect(bad.ok).toBe(false);
    expect(bad.errors[0].field).toBe('child');
  });

  test('array-of-nested with async refinement is transitively async', async () => {
    const src = 'Child = schema :shape\n  n! integer\n  @ensure! "even", (c) -> Promise.resolve(c.n % 2 is 0)\nParent = schema :shape\n  kids! Child[]';
    expect(() => run(src, 'return Parent.ok({kids: [{n: 2}]});')).toThrow(/async refinements/);
    const bad = await run(src, 'return Parent.safeAsync({kids: [{n: 2}, {n: 3}]});');
    expect(bad.ok).toBe(false);
    expect(bad.errors[0].field).toBe('kids[1]');
  });
});

describe('schema pipeline: defensive async and materialization parity', () => {
  test('nested async issues keep declaration and array order', async () => {
    const src =
      'Child = schema :shape\n  n! integer\n  @ensure! "even", (c) -> Promise.resolve(c.n % 2 is 0)\n' +
      'Parent = schema :shape\n  before! integer\n  child! Child\n  coerced! ~integer\n  middle! string\n  kids! Child[]\n  after! boolean';
    const r = await run(src,
      'return Parent.safeAsync({before: "x", child: {n: 3}, coerced: "no", middle: 4, kids: [{n: 5}, {n: "x"}], after: 1});');
    expect(r.errors.map((e) => [e.field, e.error])).toEqual([
      ['before', 'type'],
      ['child', 'ensure'],
      ['coerced', 'coerce'],
      ['middle', 'type'],
      ['kids[0]', 'ensure'],
      ['kids[1].n', 'type'],
      ['after', 'type'],
    ]);
  });

  test('nested parse materializes the exact child class, methods, eager values, and enum values', () => {
    const out = run(
      'State = schema :enum\n  :ready 7\n' +
      'Child = schema :shape\n  name! string\n  state! State\n  upper: -> @name.toUpperCase()\n  size: !> @name.length\n' +
      'Parent = schema :shape\n  child! Child',
      `const direct = Child.parse({name: "ada", state: "ready"});
       const nested = Parent.parse({child: {name: "ada", state: "ready"}}).child;
       return [
         nested.constructor === direct.constructor,
         nested.upper(),
         nested.size,
         nested.state,
         Object.keys(nested).sort(),
       ];`,
    );
    expect(out).toEqual([true, 'ADA', 3, 7, ['name', 'size', 'state']]);
  });

  test('nested eager-derived waits for the complete graph to pass stages 1–9', async () => {
    const src =
      'hits = 0\n' +
      'explode = ->\n  hits += 1\n  throw Error("child derived")\n' +
      'Child = schema :shape\n  n! integer\n  boom: !> explode()\n' +
      'Parent = schema :shape\n  child! Child\n  later! integer';
    const sync = run(src, `let parsed = null;
      try { Parent.parse({child: {n: 1}, later: "bad"}); } catch (e) { parsed = [e.constructor.name, e.issues?.[0]?.field]; }
      const safe = Parent.safe({child: {n: 1}, later: "bad"});
      return [hits, parsed, safe.errors.map((e) => [e.field, e.error])];`);
    expect(sync).toEqual([
      0,
      ['SchemaError', 'later'],
      [['later', 'type']],
    ]);

    const asyncOut = await run(src, `return (async () => {
      let parsed = null;
      try { await Parent.parseAsync({child: {n: 1}, later: "bad"}); }
      catch (e) { parsed = [e.constructor.name, e.issues?.[0]?.field]; }
      const safe = await Parent.safeAsync({child: {n: 1}, later: "bad"});
      return [hits, parsed, safe.errors.map((e) => [e.field, e.error])];
    })();`);
    expect(asyncOut).toEqual([
      0,
      ['SchemaError', 'later'],
      [['later', 'type']],
    ]);
  });

  test('successful sync and async nested parses materialize children only after validation', async () => {
    const src =
      'hits = 0\n' +
      'derive = (n) ->\n  hits += 1\n  n * 2\n' +
      'Child = schema :shape\n  n! integer\n  doubled: !> derive @n\n' +
      'Parent = schema :shape\n  child! Child\n  later! integer';
    const sync = run(src,
      'out = Parent.parse({child: {n: 3}, later: 1}); return [out.child.constructor.name, out.child.doubled, hits];');
    expect(sync).toEqual(['Child', 6, 1]);
    const asyncOut = await run(src,
      'return Parent.parseAsync({child: {n: 4}, later: 1}).then((out) => [out.child.constructor.name, out.child.doubled, hits]);');
    expect(asyncOut).toEqual(['Child', 8, 1]);
  });

  test('array parse rethrows eager-derived failures while safe reports indexed derived issues', async () => {
    const src = 'Item = schema :shape\n  n! integer\n  boom: !> throw Error("derived boom")';
    const sync = run(src, `let raw = null;
      let scalarRaw = null;
      try { Item.parse({n: 1}); } catch (e) { scalarRaw = [e.constructor.name, e.message]; }
      try { Item.array.parse([{n: 1}]); } catch (e) { raw = [e.constructor.name, e.message]; }
      return [
        scalarRaw,
        Item.safe({n: 1}).errors.map((e) => [e.field, e.error]),
        raw,
        Item.array.safe([{n: 1}]).errors.map((e) => [e.field, e.error]),
      ];`);
    expect(sync).toEqual([
      ['Error', 'derived boom'],
      [['', 'derived']],
      ['Error', 'derived boom'], [[
      '[0]', 'derived',
      ]],
    ]);
    const asyncOut = await run(src, `return (async () => {
      let scalarRaw = null;
      try { await Item.parseAsync({n: 1}); } catch (e) { scalarRaw = [e.constructor.name, e.message]; }
      let raw = null;
      try { await Item.array.parseAsync([{n: 1}]); } catch (e) { raw = [e.constructor.name, e.message]; }
      const scalarSafe = await Item.safeAsync({n: 1});
      const safe = await Item.array.safeAsync([{n: 1}]);
      return [
        scalarRaw,
        scalarSafe.errors.map((e) => [e.field, e.error]),
        raw,
        safe.errors.map((e) => [e.field, e.error]),
      ];
    })();`);
    expect(asyncOut).toEqual([
      ['Error', 'derived boom'],
      [['', 'derived']],
      ['Error', 'derived boom'], [[
      '[0]', 'derived',
      ]],
    ]);
  });

  test('a warmed union follows registry replacement on all six entry points', async () => {
    const shape = (max, asyncEnsure) => __schema({
      kind: 'shape',
      name: 'Click',
      entries: [
        { tag: 'field', name: 'kind', modifiers: ['!'], typeName: 'literal-union', literals: ['click'], array: false },
        { tag: 'field', name: 'x', modifiers: ['!'], typeName: 'integer', array: false, constraints: { max } },
        ...(asyncEnsure ? [{ tag: 'ensure', message: 'even', field: 'x', async: true, fn: async (v) => v.x % 2 === 0 }] : []),
      ],
    });
    shape(10, false);
    __schema({
      kind: 'shape',
      name: 'Scroll',
      entries: [
        { tag: 'field', name: 'kind', modifiers: ['!'], typeName: 'literal-union', literals: ['scroll'], array: false },
        { tag: 'field', name: 'y', modifiers: ['!'], typeName: 'integer', array: false },
      ],
    });
    const Event = __schema({
      kind: 'union',
      name: 'Event',
      entries: [
        { tag: 'directive', name: 'on', args: [{ field: 'kind' }] },
        { tag: 'union-member', name: 'Click' },
        { tag: 'union-member', name: 'Scroll' },
      ],
    });
    expect(Event.parse({ kind: 'click', x: 8 }).x).toBe(8);
    SchemaRegistry.replace = true;
    try { shape(5, true); } finally { SchemaRegistry.replace = false; }
    const input = { kind: 'click', x: 7 };
    expect(() => Event.parse(input)).toThrow(/async refinements/);
    expect(() => Event.safe(input)).toThrow(/async refinements/);
    expect(() => Event.ok(input)).toThrow(/async refinements/);
    await expect(Event.parseAsync(input)).rejects.toBeInstanceOf(SchemaError);
    expect((await Event.safeAsync(input)).errors.map((e) => e.error)).toEqual(['max']);
    expect(await Event.okAsync(input)).toBe(false);
  });
});

// The schema entry: the scanner reads a schema body in the schema
// alphabet and cuts it from the tape into SCHEMA_BODY's payload, which
// the driver parses from SchemaBody; each embedded Rip island inside it is
// a SCHEMA_CODE token whose own payload the driver parses from the
// program's start symbol on the same stack. These pins hold what the
// corpus gates cannot name one by one: the payload tapes and their
// islands, the value a schema body token takes, nested frames, the loud
// and the explained rejections, the program table the entries leave
// alone, mode coherence, the scanner's opener set, and the generator's
// checks.
describe('the schema entry', () => {
  // This file's own `compile` above is a test helper; this block's is the compiler's.
  const compile = fullCompile;
  const parse = (src, opts = {}) => {
    const p = Parser();
    p.lexer = makeParserLexer('<schema-entry>', { tolerant: opts.tolerant ?? false });
    return p.parse(src, opts);
  };
  const bodies = (src) => parse(src).stores.entryValues.filter((v) => v[0] === 'schema-body');
  const bodyTape = (src) => {
    const { tokens, payloads } = tokenize(src);
    return { payload: payloads.get(tokens.find((t) => t.kind === 'SCHEMA_BODY')), payloads, tokens };
  };
  const islandsOf = (payload) => payload.filter((t) => t.kind === 'SCHEMA_CODE');

  describe('the payload tapes', () => {
    test('a body is its schema alphabet: names, modifiers, symbols, directive families', () => {
      const { payload } = bodyTape('M = schema :model\n  else? string, [:a]\n  @belongsTo User?\n  @ensure! "m", (x) -> x');
      expect(payload.map((t) => [t.kind, typeof t.value === 'string' ? t.value : t.kind])).toEqual([
        ['S_KIND', 'model'], ['INDENT', 'INDENT'],
        ['S_WORD', 'else'], ['S_OPT', '?'], ['S_WORD', 'string'], [',', ','], ['[', '['], ['S_SYMBOL', 'a'], [']', ']'], ['TERMINATOR', '\n'],
        ['S_DIRECTIVE', 'belongsTo'], ['S_WORD', 'User'], ['S_OPT', '?'], ['TERMINATOR', '\n'],
        ['S_ENSURE', 'ensure'], ['S_BANG', '!'], ['STRING', '"m"'], [',', ','], ['S_PARAMS', '(x)'], ['->', '->'], ['SCHEMA_CODE', 'x'],
        ['OUTDENT', 'OUTDENT'],
      ]);
    });

    test('one island per code site, in source order', () => {
      const { payload } = bodyTape('M = schema :model, on: db\n  a! string, -> it.trim()\n  beforeSave: -> 1\n  @scope :active, -> @where(a: 1)\n  @ensure "m", (x) -> x');
      expect(islandsOf(payload).map((t) => t.value)).toEqual(['db', 'it.trim()', '1', '@where(a: 1)', 'x']);
    });

    test('an island runs every lexer pass and keeps its symbols', () => {
      const { payload, payloads } = bodyTape('S = schema :shape\n  m: -> f :a, b');
      expect(payloads.get(islandsOf(payload)[0]).map((t) => t.kind)).toEqual(['IDENTIFIER', 'CALL_START', 'SYMBOL', ',', 'IDENTIFIER', 'CALL_END']);
    });

    test("a block body's own INDENT and OUTDENT stay outside its island's payload", () => {
      const { payload, payloads } = bodyTape('S = schema :shape\n  m: ->\n    a\n    b');
      expect(payloads.get(islandsOf(payload)[0]).map((t) => t.kind)).toEqual(['IDENTIFIER', 'TERMINATOR', 'IDENTIFIER']);
    });

    test('an empty island is an empty payload, zero-width at its entry', () => {
      const { payload, payloads } = bodyTape('S = schema :shape\n  m: ->\n  a string');
      const [code] = islandsOf(payload);
      expect([code.value, code.start, code.end, payloads.get(code)]).toEqual(['', 20, 20, []]);
    });

    test('the exit rules: a line, a part, an element, the head line', () => {
      // A transform ends at a comma at its own level; a method body keeps
      // its commas; a predicate inside `@ensure […]` ends at a comma or a
      // line; the adapter ends at the `;` that opens an inline body.
      expect(islandsOf(bodyTape('S = schema :shape\n  a string, -> f a, [1]').payload).map((t) => t.value)).toEqual(['f a']);
      expect(islandsOf(bodyTape('S = schema :shape\n  m: -> f a, b').payload).map((t) => t.value)).toEqual(['f a, b']);
      expect(islandsOf(bodyTape('S = schema :shape\n  @ensure ["a", (u) -> f u, "b", (u) -> g u]').payload).map((t) => t.value)).toEqual(['f u', 'g u']);
      expect(islandsOf(bodyTape('S = schema :model, on: (a; b); x!').payload).map((t) => t.value)).toEqual(['(a; b)']);
    });

    test("the descriptor keeps each island's tokens", () => {
      const r = parse('S = schema :shape\n  m: -> [:a]');
      const { entries } = r.stores.entryValues.find((v) => v[0] === 'schema-body')[2];
      expect(entries[0].bodyTokens.map((t) => t.kind)).toEqual(['[', 'SYMBOL', ']']);
    });

    test("islands run their passes after the tape, so the tape's own minted ids never move", () => {
      const { payload, payloads, tokens } = bodyTape('f x\nS = schema :shape\n  m: -> g y\nh z');
      const tapeMinted = tokens.filter((t) => t.generated).map((t) => t.id);
      const minted = payloads.get(islandsOf(payload)[0]).filter((t) => t.generated).map((t) => t.id);
      expect(minted.length).toBeGreaterThan(0);
      expect(Math.min(...minted)).toBeGreaterThan(Math.max(...tapeMinted));
    });
  });

  describe('the value a schema body token takes', () => {
    test('["schema-body", {}, descriptor, ["schema-dsl", …]], each island a program', () => {
      const [v] = bodies('S = schema :shape\n  m: -> [:a]');
      expect(v[2].kind).toBe('shape');
      expect(JSON.stringify(v[3])).toBe('["schema-dsl",{},["sym",{},"shape"],["none",{}],["schema-callable",{},["name",{},"m"],["none",{}],"->",["code",{},"[:a]",["program",{},["array",{},["symbol",{},"a"]]]]]]');
    });

    test('a schema nested in a method body is a nested frame: its body value sits inside the code tree', () => {
      const r = parse('S = schema :shape\n  m: ->\n    T = schema :shape\n      v number\n    T');
      // Values close innermost first: the inner body, the code holding it,
      // then the outer body.
      expect(r.stores.entryValues.map((v) => v[0])).toEqual(['schema-body', 'code', 'schema-body']);
      const [inner, code] = r.stores.entryValues;
      expect(JSON.stringify(code[3])).toContain(JSON.stringify(inner));
    });

    test('the schema descriptor records where it read each word it copies', () => {
      const src = 'S = schema :shape\n  name string\n  m: (a, b) -> name\n';
      const d = parse(src).sexpr[2][3][2][2];
      const word = (at, w) => src.slice(at, at + w.length);
      expect(word(d.kindAt, 'shape')).toBe('shape');
      expect(word(d.entries[0].start, 'name')).toBe('name');
      expect(word(d.entries[0].typeSpan[0], 'string')).toBe('string');
      expect(d.entries[1].params.map((p) => p.param[2])).toEqual([['name', {}, 'a'], ['name', {}, 'b']]);
    });
  });

  describe('a payload a grammar rejects', () => {
    test('island code: recorded and repaired in tolerant mode', () => {
      const r = parse('S = schema :shape\n  m: -> 1 2', { tolerant: true });
      expect(r.sexpr).not.toBe(null);
      expect(r.diagnostics[0].start).toBe(28);
    });

    test('a field line ending in a comma at the end of input is complete, strict or tolerant', () => {
      expect(classifyCompleteness('S = schema :shape\n  a! string,').status).toBe('complete');
      for (const tolerant of [false, true]) {
        const r = compile('S = schema :shape\n  a! string,', { tolerant, runtimeDelivery: 'none' });
        expect(r.code).toContain('{tag: "field", name: "a"');
      }
    });

    test("a half-typed member's line is the tolerant scan's repair unit", () => {
      const { lexDiagnostics, payloads, tokens } = tokenize('S = schema :shape\n  a! string\n  greet: \n  b! string', '<t>', { tolerant: true });
      expect(lexDiagnostics.map((d) => d.start)).toEqual([37]);
      const words = payloads.get(tokens.find((t) => t.kind === 'SCHEMA_BODY')).filter((t) => t.kind === 'S_WORD').map((t) => t.value);
      expect(words).toEqual(['a', 'string', 'b', 'string']);
    });
  });

  describe('the driver and the generator', () => {
    const withoutSchema = () => {
      const bare = structuredClone(grammar);
      delete bare.entries.SchemaBody;
      delete bare.entries.Root;
      bare.entries.TypeAnnotation.terminals = bare.entries.TypeAnnotation.terminals.filter((t) => t !== 'S_PARAMS');
      for (const nt of Object.keys(bare.grammar)) if (nt.startsWith('Schema') && nt !== 'Schema') delete bare.grammar[nt];
      for (const t of Object.keys(bare.displays)) if (t.startsWith('S_') || t === 'SCHEMA_CODE') delete bare.displays[t];
      for (const t of Object.keys(bare.leaves)) if (t.startsWith('S_')) delete bare.leaves[t];
      delete bare.kinds;
      return bare;
    };

    test('the program table is the table without the schema entries, row for row', () => {
      const gen = new Generator(withoutSchema());
      expect(gen.parseTable.length).toBeLessThan(shipped.parseTable.length);
      const rows = gen.parseTable.map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).filter(([, a]) => a != null).map(([k, a]) => [k, Array.isArray(a) ? (a[0] === 1 ? a[1] : a[0] === 2 ? -a[1] : 0) : a]))));
      expect(rows).toEqual(shipped.parseTable.slice(0, rows.length).map((row) => JSON.stringify(row)));
    });

    test('mode coherence: no state reads both a schema-only and a program-only terminal', () => {
      const { parseTable, symbolIds, tokenNames } = shipped;
      const name = Object.fromEntries(Object.entries(symbolIds).map(([n, id]) => [id, n]));
      const terminalsOf = (row) => Object.keys(row ?? {}).filter((id) => tokenNames[id] !== undefined).map((id) => name[id]);
      const schemaOnly = new Set(Object.keys(symbolIds).filter((n) => n.startsWith('S_') || n === 'SCHEMA_CODE' || n === '!>'));
      // The terminals the schema alphabet shares with programs: its
      // punctuation, literals and layout.
      const shared = new Set(['INDENT', 'OUTDENT', 'TERMINATOR', ',', '[', ']', '{', '}', '|', '..', '-', ':', '.', '->', 'EFFECT', 'NUMBER', 'STRING', 'REGEX', '$end']);
      const schemaStates = new Set();
      parseTable.forEach((row, k) => { if (terminalsOf(row).some((t) => schemaOnly.has(t))) schemaStates.add(k); });
      expect(schemaStates.size).toBeGreaterThan(20);
      for (const [k, row] of parseTable.entries()) {
        const ts = terminalsOf(row);
        if (schemaStates.has(k)) expect([k, ts.filter((t) => !schemaOnly.has(t) && !shared.has(t))]).toEqual([k, []]);
      }
      // And no program state shifts a schema-only terminal but SCHEMA_CODE's
      // own states (the program's start symbol is its entry).
      for (const [k, row] of parseTable.entries()) {
        if (schemaStates.has(k)) continue;
        expect([k, terminalsOf(row).filter((t) => schemaOnly.has(t))]).toEqual([k, []]);
      }
    });

    test("the scanner's opener set is the table's: every terminal SCHEMA follows, in scan-time spelling", () => {
      const { parseTable, symbolIds } = shipped;
      const name = Object.fromEntries(Object.entries(symbolIds).map(([n, id]) => [id, n]));
      // A state's accessing symbol: the one every edge into it carries.
      const accessing = [];
      parseTable.forEach((row) => { for (const [x, a] of Object.entries(row ?? {})) if (typeof a === 'number' && a > 0) (accessing[a] ??= new Set()).add(name[x]); });
      const SCAN_TIME = { POST_IF: 'IF', POST_UNLESS: 'UNLESS', LOOSE_ELSE: 'ELSE', TEXT: '=', RangeDots: '..' };
      // Nonterminal edges with a scan-time reading of their own: the start
      // of input is a null previous token, and an elision's last token is
      // the comma already in the set.
      const NO_TOKEN = new Set(['<start>', 'Elisions']);
      const table = new Set();
      parseTable.forEach((row, k) => {
        if (!(row?.[symbolIds.SCHEMA] > 0)) return;
        for (const x of accessing[k] ?? ['<start>']) if (!NO_TOKEN.has(x)) table.add(SCAN_TIME[x] ?? x);
      });
      // An arrow's block is the INDENT the implicit passes open after it.
      const SCAN_ONLY = new Set(['->', '=>']);
      expect(table.size).toBeGreaterThan(40);
      expect([...SCHEMA_OPENERS].filter((t) => !table.has(t) && !SCAN_ONLY.has(t)).sort()).toEqual([]);
      expect([...table].filter((t) => !SCHEMA_OPENERS.has(t)).sort()).toEqual([]);
      expect([...SCHEMA_BARE_OPENERS].filter((t) => !SCHEMA_OPENERS.has(t))).toEqual([]);
    });

    test('the program start symbol as an entry starts at state 0 and adds no rule or state', () => {
      const gen = new Generator(structuredClone(grammar));
      const root = gen.entries.find((e) => e.start === 'Root');
      expect([root.state, root.rule]).toEqual([0, null]);
      const without = structuredClone(grammar);
      delete without.entries.Root;
      delete without.kinds;
      const plain = new Generator(without);
      expect(plain.parseTable.length).toBe(gen.parseTable.length);
      expect(plain.rules.length).toBe(gen.rules.length);
    });

    test('entry rejection policy: types are opaque in a tolerant parse, schema entries never', () => {
      expect(shipped.entries[shipped.symbolIds.TYPE]).toEqual([shipped.entries[shipped.symbolIds.TYPE][0], 'type', true]);
      expect(shipped.entries[shipped.symbolIds.SCHEMA_BODY].slice(1)).toEqual(['schema-body', false]);
      expect(shipped.entries[shipped.symbolIds.SCHEMA_CODE]).toEqual([0, 'code', false]);
    });

    test('an entry is checked against the grammar', () => {
      const variant = (edit) => { const g = structuredClone(grammar); edit(g); return () => new Generator(g); };
      expect(variant((g) => { g.entries.SchemaBody.opaque = 'yes'; })).toThrow(/entries: 'SchemaBody' opaque must be 'tolerant' when present/);
      expect(variant((g) => { g.grammar.SchemaLine.push(['Expression']); })).toThrow(/entries: 'Expression' is reached from both 'Root' and 'SchemaBody'/);
    });

    test('reductions inside nested frames reach onReduce once each, when the outermost entry accepts', () => {
      const p = Parser();
      p.lexer = makeParserLexer('<schema-entry>');
      const seen = [];
      p.ctx = { onReduce: (r) => seen.push(ruleNames[r]) };
      p.parse('S = schema :shape\n  m: -> [:a]');
      expect(seen.filter((n) => n.startsWith('SchemaCallable →'))).toHaveLength(1);
      expect(seen.filter((n) => n === 'Atom → SYMBOL')).toHaveLength(1);
      expect(seen.indexOf('Atom → SYMBOL')).toBeLessThan(seen.findIndex((n) => n.startsWith('SchemaCallable →')));
    });
  });
});
