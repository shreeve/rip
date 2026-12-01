// Client projection extraction — what assembleBundle uses to lift
// server-defined projections across the browser boundary.
import { beforeEach, describe, expect, test } from 'bun:test';
import { extractClientProjections } from '../../src/projections.js';
import { compile } from '../../src/compiler.js';
import { __schema, SchemaRegistry } from '../../src/runtime/schema.js';
// Models in the parity fixture need the persistence runtime loaded.
import '../../src/runtime/orm.js';

const MODELS = `export User = schema :model
  firstName! string, 1..
  lastName!  string
  email!     email @unique
  phone?     string
  @times

export Order = schema :model
  total! number, 0..
  @times
  @belongsTo User

export UserView  = User.pick("id", "firstName", "lastName", "email", "phone")
export Greeter = schema :shape
  name! string
  hi: -> "hi"
export helper = () -> 42
`;

const loadFromSynthetic = (syntheticSource, name) => {
  const js = compile(syntheticSource, { runtimeDelivery: 'none', path: 'shared.rip' })
    .code.replace(/export const /g, 'const ');
  // eslint-disable-next-line no-new-func
  const fn = new Function('__schema', `${js}\n;return ${name};`);
  return fn(__schema);
};

describe('extractClientProjections', () => {
  beforeEach(() => SchemaRegistry.reset());

  test('folded projection is shippable and round-trips validation', () => {
    const r = extractClientProjections(MODELS, ['UserView'], { path: 'api/models.rip' });
    expect(r.ok).toBe(true);
    expect(r.source.trim()).toMatch(/^export UserView = __schema\(/);

    const View = loadFromSynthetic(r.source, 'UserView');
    expect(View.kind).toBe('shape');

    SchemaRegistry.reset();
    const runtimeJs = compile(MODELS, { runtimeDelivery: 'none', path: 'api/models.rip' })
      .code.replace(/export const /g, 'const ');
    // eslint-disable-next-line no-new-func
    const RuntimeView = new Function('__schema', `${runtimeJs}\n;return UserView;`)(__schema);
    for (const sample of [
      { id: 1, firstName: 'Al', lastName: 'Bo', email: 'a@b.com', phone: 'x' },
      { firstName: '', email: 'bad' },
      {},
    ]) {
      expect(JSON.stringify(View.safe(sample))).toBe(JSON.stringify(RuntimeView.safe(sample)));
    }
  });

  test('a pick folds to a self-contained shape literal: V references no User', () => {
    const src = 'User = schema :model\n  name! string\n  @times\nV = User.pick("id", "name")\n';
    expect(extractClientProjections(src, ['V'])).toEqual({ ok: true, source:
      'export V = __schema({kind: "shape", name: "V", entries: [' +
      '{tag: "field", name: "id", modifiers: ["!"], typeName: "integer", array: false}, ' +
      '{tag: "field", name: "name", modifiers: ["!"], typeName: "string", array: false}]})\n' });
  });

  test('a pick with a dynamic key does not fold, so it does not ship', () => {
    const src = 'User = schema :model\n  name! string\nk = "name"\nV = User.pick(k)\n';
    const r = extractClientProjections(src, ['V']);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/'V' from 'module' isn't a shippable schema/);
  });

  test('folding projects the FK the runtime would: accessor-derived, explicit foreignKey camelized', () => {
    const src = [
      'Post = schema :model',
      '  title! string',
      '  @belongsTo User, {as: author}',
      '  @belongsTo Site, {foreignKey: "host_id"}',
      'V = Post.pick("authorId", "hostId")',
    ].join('\n');
    // Folded, not bailed: V is a self-contained shape whose fields are
    // exactly the two FK properties projectableFields would expose.
    expect(extractClientProjections(src, ['V']).source).toBe('export V = __schema({kind: "shape", name: "V", entries: [' +
      '{tag: "field", name: "authorId", modifiers: ["!"], typeName: "integer", array: false}, ' +
      '{tag: "field", name: "hostId", modifiers: ["!"], typeName: "integer", array: false}]})\n');
  });

  test('a :model is refused', () => {
    const r = extractClientProjections(MODELS, ['User'], { path: 'api/models.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/:model/);
  });

  test('a schema with behavior is refused', () => {
    const r = extractClientProjections(MODELS, ['Greeter'], { path: 'api/models.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/behavior/);
  });

  test('a field transform is refused', () => {
    const src = 'export Slug = schema :shape\n  name! string, -> it.name.toLowerCase()\n';
    const r = extractClientProjections(src, ['Slug'], { path: 'api/models.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/behavior/);
  });

  test('a literal value of "function" does not trip behavior detection', () => {
    const src = 'export Thing = schema :shape\n  kind! "function" | "class"\n  name! string\n';
    const r = extractClientProjections(src, ['Thing'], { path: 'api/models.rip' });
    expect(r.ok).toBe(true);
    expect(r.source).toMatch(/literals/);
    expect(r.source).not.toMatch(/\btransform:/);
  });

  test('a non-schema value is refused', () => {
    const r = extractClientProjections(MODELS, ['helper'], { path: 'api/models.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/shippable schema/);
  });

  test('synthetic source carries no model/ORM artifacts', () => {
    const r = extractClientProjections(MODELS, ['UserView'], { path: 'api/models.rip' });
    expect(r.ok).toBe(true);
    expect(r.source).not.toMatch(/kind:\s*"model"/);
    expect(r.source).not.toMatch(/hasMany|belongsTo/);
  });

  test('a projection transitively ships its nested schema dependency', () => {
    const src = 'Item = schema :shape\n  id! number\nOrder = schema :shape\n  items! Item[]\nOrderPub = Order.pick("items")\n';
    const r = extractClientProjections(src, ['OrderPub'], { path: 'm.rip' });
    expect(r.ok).toBe(true);
    expect(r.source).toMatch(/export OrderPub = __schema/);
    expect(r.source).toMatch(/export Item = __schema/);
  });

  test('a projection ships its mixins, their nested types and their own mixins', () => {
    const src = [
      'Theme = schema',
      '  brand! string',
      'Stamped = schema :mixin',
      '  at! string',
      'Branding = schema :mixin',
      '  theme! Theme',
      '  @mixin Stamped',
      'Config = schema',
      '  site! string',
      '  @mixin Branding',
      '',
    ].join('\n');
    const r = extractClientProjections(src, ['Config'], { path: 'm.rip' });
    expect(r.ok).toBe(true);
    for (const name of ['Config', 'Branding', 'Stamped', 'Theme']) {
      expect(r.source).toMatch(new RegExp(`export ${name} = __schema`));
    }

    const Config = loadFromSynthetic(r.source, 'Config');
    expect(Config.parse({ site: 's', theme: { brand: 'b' }, at: 'now' }))
      .toEqual({ site: 's', theme: { brand: 'b' }, at: 'now' });
    expect(Config.safe({ site: 's' }).ok).toBe(false);
  });

  test('a mixin defined outside the file is refused, not shipped dangling', () => {
    const src = 'Config = schema\n  site! string\n  @mixin Branding\n';
    const r = extractClientProjections(src, ['Config'], { path: 'm.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/'Branding'/);
  });

  test('a non-shippable nested type (a :model) is refused', () => {
    const src = 'Owner = schema :model\n  name! string\nThing = schema :shape\n  owner! Owner\nThingPub = Thing.pick("owner")\n';
    const r = extractClientProjections(src, ['ThingPub'], { path: 'm.rip' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/nested type/);
    expect(r.error).toMatch(/:model/);
  });
});
