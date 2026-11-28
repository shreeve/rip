// The schema TYPE story, shared by declaration emission (src/ts/dts.js) and
// the TS face (src/emit/face.js) so the two artifacts cannot drift.
//
// What renders:
//   - the INTRINSIC declarations (SchemaIssue / SchemaSafeResult /
//     ArraySchema / Schema / SchemaQuery / ModelSchema): type-level
//     interfaces ONLY, per-file inline; the persistence tier
//     (SchemaQuery/ModelSchema) emits only where a :model exists
//   - per-schema alias lines and the binding's declared type:
//       :enum   → bare literal-union type + validation const
//       :mixin  → bare fields type only (no runtime value surface)
//       :union  → constituent-union type + validation const
//       :input  → bare name (Data split only where `!>` derived
//                 exists) + Schema<Out, In> const
//       :shape  → bare name (Data split only where behavior exists)
//                 + Schema<Out, In> const
//       :model  → NameData / NameCreate / bare Name instance type +
//                 ModelSchema<Name, NameData, number, NameCreate>
//                 const (& scope statics; NameQuery where scopes
//                 exist)
//   - the callable `this` types keyed by entry index: the instance type
//     for method/computed/derived/hook (the runtime binds `this` to the
//     instance), the query type for scope/defaultScope (the runtime
//     applies them to a builder); ensure predicates and field
//     transforms are honestly absent (the runtime calls them unbound)
//
// A field naming a schema declared in the module, or a binding the module
// imports, renders that name; any other name renders `unknown`, never an
// unresolved identifier in a shipped artifact.
//
// The emitted type names are a module-level namespace: a collision with the
// intrinsic vocabulary, another schema alias, or a user-declared
// type/interface/class REJECTS loudly at the typed artifact; JS output
// never carries these names.
//
// Pure text/tree work: no stores, builder or I/O. Rejections throw
// SchemaTypeError carrying the offending offset or node; dts wraps them as
// DtsError and the face as a positioned diagnostic.

import { IDENT_SOURCE } from '../ident.js';
import { isList, isNode, isStruct, wordOf } from '../sexpr.js';
import { isFunc } from '../emit/tree.js';
import { derivedSchemaDescriptors, behaviorName, paramsOf, relationOf } from '../schema.js';
// The runtime derives its INSTALLED names from vocab.js too, so the
// renderer cannot drift. src/runtime/orm.js is never imported here (it
// would evaluate the persistence install into the compiler process);
// vocab.js is a side-effect-free leaf.
import { camelCase, fkName } from '../runtime/vocab.js';
export { behaviorName } from '../schema.js';

export class SchemaTypeError extends Error {
  constructor(message, start = null, node = null) {
    super(message);
    this.name = 'SchemaTypeError';
    this.start = start;
    // A user declaration is positioned through the face's stores; a bare
    // offset exists only for descriptor-sourced offenders.
    this.node = node;
  }
}

// ── naming ───────────────────────────────────────────────────────────

// The FK property a belongsTo puts on the instance: `{foreignKey:}` names
// the COLUMN, otherwise it is named after the relation's ACCESSOR
// (`@belongsTo Partner, {as: parent}` reads parent_id); the property is the
// camel of it, as in the runtime.
const fkProp = (rel) => camelCase(rel.foreignKey ?? fkName(rel.accessor));

// Declaring the pk as a field alongside an explicit @primary makes it a
// caller-supplied NATURAL key, the rule the compiler and runtime share.
const primaryKeyName = (descriptor) =>
  descriptor.entries.find((e) => e.tag === 'directive' && e.name === 'primaryKey')
    ?.args?.[0]?.name ?? 'id';

const isNaturalKey = (descriptor) => {
  const pk = descriptor.entries.find((e) => e.tag === 'directive' && e.name === 'primaryKey');
  return !!pk && descriptor.entries.some((e) => e.tag === 'field' && e.name === pk.args[0].name);
};

// A `through` relation is the one kind the owner can write. `add`/`remove`
// answer with how many links changed; `set` reports both halves.
const throughWriters = (rel, acc, isKnown) => {
  if (!rel.through) return [];
  const Acc = acc[0].toUpperCase() + acc.slice(1);
  const one = isKnown ? rel.target : 'unknown';
  const items = `items: ${one} | number | string | Array<${one} | number | string>`;
  const attrs = 'attrs?: Record<string, unknown>';
  return [
    `add${Acc}(${items}, ${attrs}): Promise<number>`,
    `remove${Acc}(${items}): Promise<number>`,
    `set${Acc}(${items}, ${attrs}): Promise<{ added: number; removed: number }>`,
  ];
};

// ── the intrinsic vocabulary ─────────────────────────────────────────

// email/url/uuid/phone/zip are validation refinements, not distinct value
// shapes. date/datetime hold Date instances after parse (the runtime
// coerces ISO strings).
export const INTRINSIC_FIELD_TYPES = {
  __proto__: null,
  string: 'string',
  text: 'string',
  email: 'string',
  url: 'string',
  uuid: 'string',
  phone: 'string',
  zip: 'string',
  number: 'number',
  integer: 'number',
  boolean: 'boolean',
  date: 'Date',
  datetime: 'Date',
  json: 'unknown',
  any: 'any',
};

// The reserved vocabulary, split by emission tier: a user declaration
// collides only with a tier the module ACTUALLY emits (a user
// `ModelSchema` beside validation-only schemas is legal). Schema-emitted
// ALIAS names check against the whole set, so adding a :model never turns a
// legal schema name into a collision.
export const VALIDATION_INTRINSIC_NAMES = new Set([
  'SchemaIssue', 'SchemaSafeResult', 'ArraySchema', 'Schema',
]);
export const MIXIN_INTRINSIC_NAMES = new Set(['MixinSchema']);
export const MODEL_INTRINSIC_NAMES = new Set(['SchemaOrder', 'SchemaQuery', 'ModelSchema']);
export const SCHEMA_INTRINSIC_NAMES = new Set([
  ...VALIDATION_INTRINSIC_NAMES, ...MIXIN_INTRINSIC_NAMES, ...MODEL_INTRINSIC_NAMES,
]);

const VALIDATION_INTRINSICS = [
  'interface SchemaIssue { field: string; error: string; message: string; }',
  'type SchemaSafeResult<T> = { ok: true; value: T; errors: null } | { ok: false; value: null; errors: SchemaIssue[] };',
  'interface ArraySchema<Out> {',
  '  parse(data: unknown): Out[];',
  '  safe(data: unknown): SchemaSafeResult<Out[]>;',
  '  ok(data: unknown): boolean;',
  '  parseAsync(data: unknown): Promise<Out[]>;',
  '  safeAsync(data: unknown): Promise<SchemaSafeResult<Out[]>>;',
  '  okAsync(data: unknown): Promise<boolean>;',
  '  toJSONSchema(): Record<string, unknown>;',
  '}',
  // `Out` is the parsed value type; `In` the projectable data shape. With
  // `In` defaulted to unknown, `keyof In` is never and the algebra offers
  // nothing, which is right where no data shape is known.
  'interface Schema<Out, In = unknown> {',
  '  parse(data: unknown): Out;',
  '  array: ArraySchema<Out>;',
  '  safe(data: unknown): SchemaSafeResult<Out>;',
  '  ok(data: unknown): boolean;',
  '  parseAsync(data: unknown): Promise<Out>;',
  '  safeAsync(data: unknown): Promise<SchemaSafeResult<Out>>;',
  '  okAsync(data: unknown): Promise<boolean>;',
  '  toJSONSchema(): Record<string, unknown>;',
  '  pick<K extends keyof In>(...keys: K[]): Schema<Pick<In, K>, Pick<In, K>>;',
  '  omit<K extends keyof In>(...keys: K[]): Schema<Omit<In, K>, Omit<In, K>>;',
  '  partial(): Schema<Partial<In>, Partial<In>>;',
  '  required<K extends keyof In>(...keys: K[]): Schema<Omit<In, K> & Required<Pick<In, K>>, Omit<In, K> & Required<Pick<In, K>>>;',
  '  extend<U>(other: Schema<U>): Schema<In & U, In & U>;',
  '}',
];

// The mixin tier, emitted only where a `:mixin` exists. A mixin is NOT
// instantiable (src/runtime/schema.js: `parse` throws, `safe` always fails),
// so the parse surface stays absent. The projection algebra stays:
// `derive` refuses only `:union` and `:enum`, and a derivation from a mixin
// is a plain, instantiable `:shape`, so pick/omit/partial/required/extend
// answer here, each returning `Schema` over the projected shape. `Out` names
// the shape the mixin contributes (the companion alias other schemas
// intersect), not anything callable. The second declaration MERGES into
// `Schema`, adding the mixin-argument overload of `extend` only where the
// tier exists.
const MIXIN_INTRINSICS = [
  'interface MixinSchema<Out> {',
  '  toJSONSchema(): Record<string, unknown>;',
  '  pick<K extends keyof Out>(...keys: K[]): Schema<Pick<Out, K>, Pick<Out, K>>;',
  '  omit<K extends keyof Out>(...keys: K[]): Schema<Omit<Out, K>, Omit<Out, K>>;',
  '  partial(): Schema<Partial<Out>, Partial<Out>>;',
  '  required<K extends keyof Out>(...keys: K[]): Schema<Omit<Out, K> & Required<Pick<Out, K>>, Omit<Out, K> & Required<Pick<Out, K>>>;',
  '  extend<U>(other: Schema<U, any> | MixinSchema<U>): Schema<Out & U, Out & U>;',
  '}',
  'interface Schema<Out, In = unknown> {',
  '  extend<U>(other: MixinSchema<U>): Schema<In & U, In & U>;',
  '}',
];

// The persistence tier, as src/runtime/orm.js serves it: all()/first()/
// count() take no arguments, and updateAll/deleteAll live on the BUILDER
// only. A chain step answers `this`: the runtime returns the same builder,
// which carries the model's scopes, so `NameQuery` survives every step.
// `order` takes caller-authored SQL spliced verbatim, a {field: direction}
// object, or a list of them.
const MODEL_INTRINSICS = [
  "type SchemaOrder<Data> = string | Partial<Record<keyof Data, 'asc' | 'desc' | 'asc nulls first' | 'asc nulls last' | 'desc nulls first' | 'desc nulls last' | 'ASC' | 'DESC' | 'ASC NULLS FIRST' | 'ASC NULLS LAST' | 'DESC NULLS FIRST' | 'DESC NULLS LAST'>> | Partial<Record<keyof Data, 'asc' | 'desc' | 'asc nulls first' | 'asc nulls last' | 'desc nulls first' | 'desc nulls last' | 'ASC' | 'DESC' | 'ASC NULLS FIRST' | 'ASC NULLS LAST' | 'DESC NULLS FIRST' | 'DESC NULLS LAST'>>[];",
  'interface SchemaQuery<T, Data = Record<string, unknown>> {',
  '  all(): Promise<T[]>;',
  '  first(): Promise<T | null>;',
  '  count(): Promise<number>;',
  '  where(cond: Partial<Record<keyof Data, unknown>> | string, ...params: unknown[]): this;',
  '  limit(n: number): this;',
  '  offset(n: number): this;',
  '  order(spec: SchemaOrder<Data>): this;',
  '  orderBy(spec: SchemaOrder<Data>): this;',
  '  includes(...specs: unknown[]): this;',
  '  withDeleted(): this;',
  '  onlyDeleted(): this;',
  '  updateAll(values: Partial<Record<keyof Data, unknown>>): Promise<number | null>;',
  '  deleteAll(): Promise<number | null>;',
  '  unscoped(): this;',
  '}',
  'interface ModelSchema<Instance, Data = unknown, Id = number, Create = Partial<Data>, Query = SchemaQuery<Instance, Data>> extends Schema<Instance, Data> {',
  '  find(id: Id): Promise<Instance | null>;',
  '  with(cond: string | Partial<Record<keyof Data, unknown>>, ...params: unknown[]): Promise<Instance | null>;',
  '  findMany(ids: Id[]): Promise<Instance[]>;',
  '  where(cond: Partial<Record<keyof Data, unknown>> | string, ...params: unknown[]): Query;',
  '  includes(...specs: unknown[]): Query;',
  '  withDeleted(): Query;',
  '  onlyDeleted(): Query;',
  '  unscoped(): Query;',
  '  order(spec: SchemaOrder<Data>): Query;',
  '  limit(n: number): Query;',
  '  offset(n: number): Query;',
  '  all(): Promise<Instance[]>;',
  '  first(): Promise<Instance | null>;',
  '  count(): Promise<number>;',
  '  create(data: Create): Promise<Instance>;',
  '  upsert(data: Create, opts: { on: unknown }): Promise<Instance>;',
  '  insertMany(rows: Create[]): Promise<Instance[]>;',
  '  toSQL(options?: { dropFirst?: boolean; header?: string; idStart?: number }): string;',
  '}',
];

export const schemaIntrinsicLines = (withModel, withMixin = false) => [
  ...VALIDATION_INTRINSICS,
  ...(withMixin ? MIXIN_INTRINSICS : []),
  ...(withModel ? MODEL_INTRINSICS : []),
];

// ── collection ───────────────────────────────────────────────────────

// The projection folder (buildSchemaTypeStory's derived bindings) lives with
// the runtime's own algebra in src/schema.js, so the shape a derivation
// TYPES is the shape the runtime BUILDS, computed once.

// A schema node: ["schema", {}, ["schema-body", {}, descriptor, dsl]].
const isSchemaNode = (x) =>
  isNode(x) && x[0] === 'schema' && x.length === 3 && isNode(x[2]) && x[2][0] === 'schema-body' &&
  x[2][2] !== null && typeof x[2][2] === 'object' && Array.isArray(x[2][2].entries);

const schemaDeclOf = (n, exported) => {
  if (!isNode(n) || n[0] !== '=' || n.length !== 4 || n[1].void === true || !isSchemaNode(n[3])) return null;
  const name = wordOf(n[2]);
  return name === undefined ? null : { name, descriptor: n[3][2][2], node: n[3], exported };
};

const programStmts = (program) => (isNode(program) && program[0] === 'program' ? program.slice(2) : []);
const unexported = (stmt) => (isNode(stmt) && stmt[0] === 'export' && stmt.length === 3 ? stmt[2] : stmt);

// The named schema declarations at MODULE TOP LEVEL, in declaration order:
// the `.d.ts` road's population (a declaration inside a function is not
// module surface).
export function collectSchemaDecls(programSexpr) {
  const out = [];
  for (const stmt of programStmts(programSexpr)) {
    const decl = schemaDeclOf(unexported(stmt), unexported(stmt) !== stmt);
    if (decl !== null) out.push(decl);
  }
  return out;
}

const isDefNode = (x) => isNode(x) && x[0] === 'def' && x.length === 5;

// Every named schema declaration the face types, grouped by the FUNCTION
// scope whose binding it is (the module, and each arrow, def, effect body or
// multi-statement computed body beneath it). A block opens no scope: a
// declaration inside an `if`, `try` or loop hoists to the enclosing
// function. Class and component members are walked only for the function
// scopes their values hold (a member's own `=` is a field whose schema is
// anonymous). Parameter lists are not walked: schemaExpr rejects a schema in
// a default.
// `hooks.boundary` is the emitter's scope classifier (scopeBoundary), the
// one definition of what opens a scope; only the NodeStore's semanticKind
// tells the reactive and effect heads apart.
// Returns { module, scopes }: `module` plus the block-nested module-scope
// declarations; each scope is { owner, keys, decls, parent }, where `keys`
// are the body's statement nodes (the emitter places the scope's aliases at
// the statement list holding one) and `parent` is null directly under the
// module. Every function scope is listed, outermost first.
export function collectScopedSchemaDecls(programSexpr, hooks) {
  const module = [];
  const scopes = [];
  const open = (owner, body, parent) => {
    const scope = { owner, keys: hooks.isBlock(body) ? body.slice(2) : [body], decls: [], parent };
    scopes.push(scope);
    walk(body, scope);
  };
  const members = (block, scope) => {
    if (!isNode(block)) return;
    for (const m of block.slice(2)) {
      if (!isStruct(m)) continue;
      if (m[0] === '=' && m.length === 4) walk(m[3], scope);
      else if (m[0] === 'object') for (const pair of m.slice(2)) { if (isNode(pair) && pair.length === 4) walk(pair[3], scope); }
      else walk(m, scope);
    }
  };
  const walk = (n, scope) => {
    if (isList(n)) {
      for (const el of n) walk(el, scope);
      return;
    }
    if (!isStruct(n)) return;
    const decl = schemaDeclOf(n, false);
    if (decl !== null) {
      (scope === null ? module : scope.decls).push(decl);
      return;
    }
    if (n[0] === 'export' && n.length === 3) {
      const exported = schemaDeclOf(n[2], true);
      if (exported !== null) module.push(exported);
      else walk(n[2], scope);
      return;
    }
    const boundary = hooks.boundary(n);
    if (boundary === 'skip') {
      if (isFunc(n)) open(n, n[3], scope);
      else if (isDefNode(n)) open(n, n[4], scope);
      else if (n[0] === 'component' && n.length === 4) members(n[3], scope);
      return;
    }
    if (boundary === 'effect') {
      open(n, n[3], scope);
      return;
    }
    if (boundary === 'reactive') {
      if (n[0] === 'computed' && hooks.isBlock(n[3]) && n[3].length > 3) open(n, n[3], scope);
      else walk(n[3], scope);
      return;
    }
    if (boundary === 'readonly') {
      walk(n[3], scope);
      return;
    }
    if (boundary === 'class') {
      walk(n[3], scope);
      members(n[4], scope);
      return;
    }
    for (let i = 2; i < n.length; i++) walk(n[i], scope);
  };
  for (const stmt of programStmts(programSexpr)) walk(stmt, null);
  return { module, scopes };
}

// How many times the module's top level BINDS each name with `=`. A
// companion may only be stated for a name bound exactly once. Counted over
// every `=` statement, not just foldable ones, so a name reassigned
// something unprojectable is caught too. Returns a Map of name → count.
export function collectAssignedNames(programSexpr) {
  const counts = new Map();
  for (const stmt of programStmts(programSexpr)) {
    const assign = unexported(stmt);
    if (!isNode(assign) || assign[0] !== '=' || assign.length !== 4 || assign[1].void === true) continue;
    const name = wordOf(assign[2]);
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

// User-declared TYPE-SPACE names among one scope's statements (type,
// interface and class declarations), which the schema alias names are
// checked against.
export function userTypeNamesOf(stmts) {
  const names = new Map(); // name → {what, node} (message + face position)
  for (const stmt of stmts.map(unexported)) {
    if (!isNode(stmt)) continue;
    if (stmt[0] === 'type-decl' && typeof stmt[2] === 'string') {
      const m = stmt[2].replace(/^export\s+/, '').match(new RegExp(String.raw`^(type|interface)\s+(${IDENT_SOURCE})`));
      if (m) names.set(m[2], { what: `the ${m[1]} declaration '${m[2]}'`, node: stmt });
    } else if (stmt[0] === 'class') {
      const name = wordOf(stmt[2]);
      if (name !== undefined) names.set(name, { what: `class ${name}`, node: stmt });
    }
  }
  return names;
}

// Map of name → { what, node } over the module's top-level statements; `what`
// reads into the collision message and `node` positions it.
export function collectUserTypeNames(programSexpr) {
  return userTypeNamesOf(programStmts(programSexpr));
}

// Whether the program is a MODULE by value-level syntax: a top-level module
// import or an export STATEMENT. The caller supplies isModuleImport, since a
// dynamic-import CALL spells the same head and the two collide at three
// elements (`import(Foo, "./m.js")` vs `import Foo from "./m.js"`).
// Type-only exports parse as type-decl statements and go undetected, which
// only yields a redundant marker. Where the program is not module-shaped the
// TS face appends `export {}`: otherwise it is a global SCRIPT whose
// top-level bindings collide across files (TS2451/TS2300), false diagnostics
// since the loader runs every .rip file as an ES module. The .d.ts gates on
// its own emitted lines instead, since declaration emission can erase every
// module indicator the source carried.
export function isModuleShaped(programSexpr, isModuleImport) {
  for (const stmt of programStmts(programSexpr)) {
    if (!isStruct(stmt)) continue;
    if (stmt[0] === 'export') return true;
    if (isModuleImport(stmt)) return true;
  }
  return false;
}

// ── field/property rendering ─────────────────────────────────────────

// A field entry's TS type; `known` names resolve as themselves, anything
// else is `unknown`.
//
// A `[null]` default widens the type: the runtime substitutes it when the
// input is absent OR null (_applyDefaults), so `invite? string, [null]`
// parses to `invite: null`. NOT under `!`: _validate runs after
// _applyDefaults and rejects the substituted null, so it never survives to
// a parsed value. The default-satisfies relation keeps the unwidened type,
// so a `[null]` default on a required field is flagged at the literal
// instead of failing every default-taking parse at runtime.
export const fieldType = (entry, known) => {
  const nullable = entry.constraints?.default === null && !entry.modifiers?.includes('!') ? ' | null' : '';
  if (entry.typeName === 'literal-union' && entry.literals?.length) {
    return entry.literals.map((l) => JSON.stringify(l)).join(' | ') + nullable;
  }
  let base = INTRINSIC_FIELD_TYPES[entry.typeName] ??
    (known && known.has(entry.typeName) ? entry.typeName : 'unknown');
  return (entry.array ? `${base}[]` : base) + nullable;
};

// A field folded from a :model (`column`, set by the fold) is a row column:
// optional, it also admits the `null` a loaded row holds, agreeing with the
// algebra's own `Pick<Data, K>`.
const fieldProps = (descriptor, known) => {
  const props = [];
  for (const e of descriptor.entries) {
    if (e.tag !== 'field') continue;
    const required = e.modifiers.includes('!');
    const type = fieldType(e, known);
    const nullable = !required && e.column === true && !type.endsWith(' | null') ? `${type} | null` : type;
    props.push(`${e.name}${required ? '' : '?'}: ${nullable}`);
  }
  return props;
};

// A :model's declared fields as ROW properties. Hydrate stores every
// selected column as delivered, so a declared column is never absent on an
// instance: an optional field types `T | null`, with no `?`. `absent` also
// admits omission, for the ensure shape, whose create-path data is input.
const modelFieldProps = (descriptor, known, absent) => {
  const props = [];
  for (const e of descriptor.entries) {
    if (e.tag !== 'field') continue;
    const required = e.modifiers.includes('!');
    const type = fieldType(e, known);
    const nullable = required || type.endsWith(' | null') ? type : `${type} | null`;
    props.push(`${e.name}${!required && absent ? '?' : ''}: ${nullable}`);
  }
  return props;
};

// `& Mixin` intersections for @mixin directives targeting a same-module
// :mixin; unknown targets contribute nothing (the runtime resolves them late).
const mixinRefs = (descriptor, byName) => {
  const refs = [];
  for (const e of descriptor.entries) {
    if (e.tag !== 'directive' || e.name !== 'mixin') continue;
    const target = e.args?.[0]?.target;
    if (target && byName.get(target)?.descriptor.kind === 'mixin') refs.push(target);
  }
  return refs;
};

const intersect = (base, refs) => (refs.length ? `${base} & ${refs.join(' & ')}` : base);

const relationsOf = (descriptor) => descriptor.entries.map(relationOf).filter((rel) => rel !== null);

// A :model's implicitly-managed columns as Data properties. Timestamps are
// `Date`: the adapter decodes temporal columns at the wire.
const modelImplicitProps = (descriptor) => {
  const pkName = primaryKeyName(descriptor);
  // A NATURAL key is a declared field and types as itself.
  const props = isNaturalKey(descriptor) ? [] : [`${pkName}: number`];
  for (const rel of relationsOf(descriptor)) {
    if (rel.kind !== 'belongsTo') continue;
    props.push(`${fkProp(rel)}: number${rel.optional ? ' | null' : ''}`);
  }
  const has = (n) => descriptor.entries.some((e) => e.tag === 'directive' && e.name === n);
  if (has('times')) props.push('createdAt: Date', 'updatedAt: Date');
  if (has('softDelete')) props.push('deletedAt: Date | null');
  return props;
};

// The create-input shape: a field is required iff marked `!` with no
// `[default]`; belongsTo FKs ride relation optionality; runtime-managed
// columns are omitted.
const modelCreateProps = (descriptor, known) => {
  const props = [];
  const pkName = isNaturalKey(descriptor) ? primaryKeyName(descriptor) : null;
  for (const e of descriptor.entries) {
    if (e.tag !== 'field') continue;
    // Nothing generates a natural key, so a default cannot stand in for it.
    // A transform supplies the field's value from the whole input, so the
    // input may omit it; the runtime's `!` judges what it returned.
    const required = e.name === pkName ||
      (e.modifiers.includes('!') && e.constraints?.default === undefined && !e.transformTokens);
    // An optional field takes null as absent, the way its column stores it;
    // a null default already puts null in the field's own type.
    const nullable = e.name !== pkName && !e.modifiers.includes('!') && e.constraints?.default !== null;
    props.push(`${e.name}${required ? '' : '?'}: ${fieldType(e, known)}${nullable ? ' | null' : ''}`);
  }
  for (const rel of relationsOf(descriptor)) {
    if (rel.kind !== 'belongsTo') continue;
    props.push(`${fkProp(rel)}${rel.optional ? '?' : ''}: number${rel.optional ? ' | null' : ''}`);
  }
  return props;
};

// Relation accessors are async and memoized; `{reload: true}` busts the memo.
// Targets that are not `known` stay `unknown`.
const relationAccessors = (descriptor, known) => {
  const out = [];
  const OPTS = 'opts?: { reload?: boolean }';
  for (const rel of relationsOf(descriptor)) {
    const isKnown = known.has(rel.target);
    if (rel.kind === 'hasMany') out.push(`${rel.accessor}(${OPTS}): Promise<${isKnown ? `${rel.target}[]` : 'unknown[]'}>`);
    else out.push(`${rel.accessor}(${OPTS}): Promise<${isKnown ? `${rel.target} | null` : 'unknown'}>`);
    out.push(...throughWriters(rel, rel.accessor, isKnown));
  }
  return out;
};

const braced = (props) => (props.length ? `{ ${props.join('; ')} }` : '{}');

// ── the per-schema story ─────────────────────────────────────────────

// One schema's type story:
//   aliasLines — the `type …` lines
//   constType  — the declared type of the binding (every kind casts;
//                :mixin's is MixinSchema: parse surface absent, projection
//                algebra present)
//   thisTypes  — entry index → the callable's `this` type
//   typeNames  — every type name these lines bind (collision input)
export function schemaTypeStory(decl, byName, known, source = null) {
  const { name, descriptor } = decl;
  const kind = descriptor.kind;

  if (kind === 'enum') {
    const members = descriptor.entries
      .filter((e) => e.tag === 'enum-member')
      .map((e) => (e.value !== undefined ? e.value : e.name));
    const union = members.length
      ? members.map((v) => (typeof v === 'string' ? JSON.stringify(v) : String(v))).join(' | ')
      : 'never';
    // `ok` narrows (`data is`) only when every member materializes to its
    // own name: a VALUED member's ok() also accepts the symbol name, which
    // is outside the value union, so `data is` would lie.
    const bare = descriptor.entries.every((e) => e.tag !== 'enum-member' || e.value === undefined || e.value === e.name);
    return {
      aliasLines: [`type ${name} = ${union};`],
      constType: `{ parse(data: unknown): ${name}; safe(data: unknown): SchemaSafeResult<${name}>; ` +
        `ok(data: unknown): ${bare ? `data is ${name}` : 'boolean'}; ` +
        `parseAsync(data: unknown): Promise<${name}>; safeAsync(data: unknown): Promise<SchemaSafeResult<${name}>>; ` +
        `okAsync(data: unknown): Promise<boolean>; toJSONSchema(): Record<string, unknown>; array: ArraySchema<${name}>; }`,
      thisTypes: new Map(),
      typeNames: [name],
    };
  }

  if (kind === 'union') {
    const members = descriptor.entries.filter((e) => e.tag === 'union-member').map((e) => e.name);
    // Constituents outside the module type `unknown`, as field types do.
    const armed = members.map((m) => (known.has(m) ? m : 'unknown'));
    const union = armed.length ? armed.join(' | ') : 'never';
    return {
      aliasLines: [`type ${name} = ${union};`],
      constType: `{ parse(data: unknown): ${name}; safe(data: unknown): SchemaSafeResult<${name}>; ` +
        `ok(data: unknown): boolean; ` +
        `parseAsync(data: unknown): Promise<${name}>; safeAsync(data: unknown): Promise<SchemaSafeResult<${name}>>; ` +
        `okAsync(data: unknown): Promise<boolean>; toJSONSchema(): Record<string, unknown>; array: ArraySchema<${name}>; }`,
      thisTypes: new Map(),
      typeNames: [name],
    };
  }

  if (kind === 'mixin') {
    return {
      aliasLines: [`type ${name} = ${intersect(braced(fieldProps(descriptor, known)), mixinRefs(descriptor, byName))};`],
      constType: `MixinSchema<${name}>`,
      thisTypes: new Map(),
      typeNames: [name],
    };
  }

  // Behavior members (derived, computed, methods) live on the instance,
  // never the projectable data shape.
  const dataType = intersect(braced(fieldProps(descriptor, known)), mixinRefs(descriptor, byName));
  // On the face a callable's OUTPUT is read off the behavior object emitted
  // beside the binding (behaviorObjectText) via `ReturnType<typeof …>`. The
  // object is a module-local value with no place in a `.d.ts`, so the dts
  // road keeps `unknown`.
  const bname = behaviorName(name);
  const derived = [];
  const computed = [];
  const methods = [];
  const instanceIdx = []; // entries whose `this` is the instance
  const scopeIdx = [];    // entries whose `this` is the query builder
  const ensureIdx = [];   // `@ensure` predicates — their param IS the data
  const out = (e, face) => (face ? `ReturnType<typeof ${bname}.${e.name}>` : 'unknown');
  // A METHOD states its parameters: the face reads the whole signature off
  // the behavior object, the dts respells the declared list. An unannotated
  // parameter is `any` outright, which keeps arity checkable on both roads.
  const sig = (e) => paramsOf(e.paramTokens ?? [], `'${e.name}'`,
    (msg, start) => { throw new SchemaTypeError(msg, start); }, source)
    .map((p) => (p.type === null ? `${p.name}${p.optional ? '?' : ''}: any` : `${p.name}: ${p.type}`)).join(', ');
  const member = (e, face) =>
    e.tag === 'derived' ? `${e.name}: ${out(e, face)}`
      : e.tag === 'computed' ? `readonly ${e.name}: ${out(e, face)}`
        : face ? `${e.name}: typeof ${bname}.${e.name}`
          : `${e.name}: (${sig(e)}) => unknown`;
  descriptor.entries.forEach((e, i) => {
    if (e.tag === 'derived') { derived.push(e); instanceIdx.push(i); }
    else if (e.tag === 'computed') { computed.push(e); instanceIdx.push(i); }
    else if (e.tag === 'method') { methods.push(e); instanceIdx.push(i); }
    else if (e.tag === 'hook') instanceIdx.push(i);
    else if (e.tag === 'scope' || e.tag === 'defaultScope') scopeIdx.push(i);
    else if (e.tag === 'ensure') ensureIdx.push(i);
  });
  // An `@ensure` predicate runs on the typed, defaulted DATA
  // (_applyEnsures), and the DSL leaves the author no room to annotate it.
  const ensuresOf = (dataName) => new Map(ensureIdx.map((i) => [i, dataName]));
  const behaviorEntries = [...derived, ...computed, ...methods];
  const behaviorFor = (face) => behaviorEntries.map((e) => member(e, face));
  const behavior = behaviorFor(false);

  if (kind === 'model') {
    const dataName = `${name}Data`;
    const createName = `${name}Create`;
    const softDelete = descriptor.entries.some((e) => e.tag === 'directive' && e.name === 'softDelete');
    const scopes = descriptor.entries.filter((e) => e.tag === 'scope');
    const queryName = `${name}Query`;
    const queryType = scopes.length ? queryName : `SchemaQuery<${name}, ${dataName}>`;
    const instanceExtras = (face) => [
      ...behaviorFor(face),
      ...relationAccessors(descriptor, known),
      `save(): Promise<${name}>`,
      `set(attrs: Partial<${dataName}>): Promise<${name}>`,
      `destroy(opts?: { hard?: boolean }): Promise<${name}>`,
      ...(softDelete ? [`restore(): Promise<${name}>`] : []),
      `ok(): boolean`,
      `errors(): SchemaIssue[]`,
      `markDirty(name: string): ${name}`,
      `savedChanges: Map<string, [unknown, unknown]>`,
      `toJSON(): ${dataName}`,
    ];
    // The ensure shape is its OWN alias, not ${dataName}: ensures run on
    // BOTH validation paths, and the create path hands them data where the
    // runtime-managed columns (id, FKs, timestamps) do not exist yet.
    // `Partial<>` over those columns is the union of the two paths; typing
    // them non-optional blessed `m.id.toFixed()` in a predicate the create
    // path then crashed.
    const ensureName = `${name}Ensure`;
    const hasEnsures = ensureIdx.length > 0;
    const rowType = intersect(braced(modelFieldProps(descriptor, known, false)), mixinRefs(descriptor, byName));
    const ensureType = intersect(braced(modelFieldProps(descriptor, known, true)), mixinRefs(descriptor, byName));
    const linesFor = (face) => [
      `type ${dataName} = ${rowType} & ${braced(modelImplicitProps(descriptor))};`,
      `type ${createName} = ${intersect(braced(modelCreateProps(descriptor, known)), mixinRefs(descriptor, byName))};`,
      ...(hasEnsures ? [`type ${ensureName} = ${ensureType} & Partial<${braced(modelImplicitProps(descriptor))}>;`] : []),
      `type ${name} = ${dataName} & ${braced(instanceExtras(face))};`,
    ];
    const aliasLines = linesFor(false);
    const faceAliasLines = linesFor(true);
    const typeNames = [dataName, createName, ...(hasEnsures ? [ensureName] : []), name];
    const pkEntry = isNaturalKey(descriptor)
      ? descriptor.entries.find((e) => e.tag === 'field' && e.name === primaryKeyName(descriptor))
      : null;
    // `find(id)` takes whatever the key IS: the surrogate's number, or a
    // natural key's own declared type.
    const idType = pkEntry ? fieldType(pkEntry, known) : 'number';
    let constType = `ModelSchema<${name}, ${dataName}, ${idType}, ${createName}${scopes.length ? `, ${queryName}` : ''}>`;
    if (scopes.length) {
      const scopeSigs = scopes.map((e) => `${e.name}(${sig(e)}): ${queryName}`);
      aliasLines.push(`type ${queryName} = SchemaQuery<${name}, ${dataName}> & ${braced(scopeSigs)};`);
      faceAliasLines.push(`type ${queryName} = SchemaQuery<${name}, ${dataName}> & ${braced(scopeSigs)};`);
      typeNames.push(queryName);
      constType += ` & ${braced(scopeSigs)}`;
    }
    const thisTypes = new Map();
    for (const i of instanceIdx) thisTypes.set(i, name);
    for (const i of scopeIdx) thisTypes.set(i, queryType);
    return { aliasLines, faceAliasLines, constType, thisTypes, typeNames, behaviorName: bname,
             ensureTypes: ensuresOf(ensureName) };
  }

  // :input / :shape — collapse to one bare name when instance === data.
  const thisTypes = new Map();
  for (const i of instanceIdx) thisTypes.set(i, name);
  if (behavior.length) {
    const dataName = `${name}Data`;
    const linesFor = (face) => [
      `type ${dataName} = ${dataType};`,
      `type ${name} = ${dataName} & ${braced(behaviorFor(face))};`,
    ];
    return {
      aliasLines: linesFor(false),
      faceAliasLines: linesFor(true),
      constType: `Schema<${name}, ${dataName}>`,
      thisTypes,
      typeNames: [dataName, name],
      behaviorName: bname,
      ensureTypes: ensuresOf(dataName),
    };
  }
  return {
    aliasLines: [`type ${name} = ${dataType};`],
    constType: `Schema<${name}, ${name}>`,
    thisTypes,
    typeNames: [name],
    ensureTypes: ensuresOf(name),
  };
}

// ── the module story ─────────────────────────────────────────────────

// Builds the module's schema type story from its program sexpr: each
// schema's story in declaration order, the intrinsic tier, and the
// collision check, which throws SchemaTypeError when an emitted type name
// collides with the intrinsic vocabulary, another emitted alias, or a user
// type name. Returns null when the module declares no named schema.
// `imported` is the module's import-bound local names, which the caller
// supplies because telling a module import from a dynamic-import call
// takes the stores.
// `hooks` (collectScopedSchemaDecls) extends the population to every
// function scope; the face passes it so a declaration types the same
// wherever it is written, the `.d.ts` road none. `scopes` then carries one
// { owner, keys, stories } per declaring function scope, whose alias lines
// the emitter places at that scope's top. Each scope claims its own
// type-space namespace (TS block scoping) and sees the enclosing scopes'
// schemas as `known`, but is never seen by them: a module field naming a
// function-local schema renders `unknown`.
// `parserSexpr` is the program in the parser's shape, which the
// derived-schema folder reads.
export function buildSchemaTypeStory(programSexpr, source = null, imported = [], hooks = null, parserSexpr) {
  if (parserSexpr === undefined) throw new Error('buildSchemaTypeStory: the parser\'s tree is required for the derived-schema reading');
  const scoped = hooks !== null
    ? collectScopedSchemaDecls(programSexpr, hooks)
    : { module: collectSchemaDecls(programSexpr), scopes: [] };
  const decls = scoped.module;
  const scopes = scoped.scopes.filter((s) => s.decls.length > 0);
  if (decls.length === 0 && scopes.length === 0) return null;
  const everyDecl = [...decls, ...scopes.flatMap((s) => s.decls)];
  // A DERIVED binding (`UserPublic = User.pick("id", "email")`) types its
  // VALUE from the intrinsic signatures, but the name has no type-space
  // meaning, so `form: UserPublic` draws TS2749. The folder is the one the
  // runtime's own algebra uses, so the TYPE is what the runtime BUILDS, as a
  // resolved shape rather than a `Pick<…>`. Folding bails to nothing on an
  // unknown base, dynamic keys or a mixin, never a wrong companion.
  const derived = derivedSchemaDescriptors(parserSexpr);
  const assignedNames = collectAssignedNames(programSexpr);
  // Only names that resolve in type space may be `known`, or a field would
  // ship an unresolved identifier.
  const known = new Set([
    ...decls.map((d) => d.name),
    ...derived.filter((d) => assignedNames.get(d.name) === 1).map((d) => d.name),
    ...imported,
  ]);
  const byName = new Map(decls.map((d) => [d.name, d]));
  const userTypes = collectUserTypeNames(programSexpr);
  const withModel = everyDecl.some((d) => d.descriptor.kind === 'model');
  const withMixin = everyDecl.some((d) => d.descriptor.kind === 'mixin');

  // A user type of an emitted intrinsic's name would duplicate (aliases,
  // TS2300) or silently merge (interfaces) with it, and in a function scope
  // would shadow what the cast names. Positioned on the USER declaration,
  // the offender the user can rename.
  const rejectIntrinsicUsers = (types) => {
    for (const [name, user] of types) {
      const emitted = VALIDATION_INTRINSIC_NAMES.has(name) ||
        (withMixin && MIXIN_INTRINSIC_NAMES.has(name)) ||
        (withModel && MODEL_INTRINSIC_NAMES.has(name));
      if (emitted) {
        throw new SchemaTypeError(
          `${user.what} collides with the schema intrinsic declarations this module emits ` +
          `(a schema declaration is present${MODEL_INTRINSIC_NAMES.has(name) ? ', and a :model brings the persistence tier' : ''}) — ` +
          `rename it; the emitted intrinsic vocabulary here is ` +
          `${[...VALIDATION_INTRINSIC_NAMES, ...(withMixin ? MIXIN_INTRINSIC_NAMES : []), ...(withModel ? MODEL_INTRINSIC_NAMES : [])].join(', ')}`,
          null, user.node);
      }
    }
  };
  rejectIntrinsicUsers(userTypes);

  // One scope's claims on its type-space namespace; derived bindings claim
  // through the module's. `at` positions a rejection where no descriptor
  // offset exists (a folded descriptor carries none).
  const claimer = (types, where) => {
    const owners = new Map(); // emitted type name → owning description
    return (t, whose, start, at = null) => {
      if (SCHEMA_INTRINSIC_NAMES.has(t)) {
        throw new SchemaTypeError(
          `${whose} emits the type name '${t}', which is reserved by the schema ` +
          `intrinsic declarations (${[...SCHEMA_INTRINSIC_NAMES].join(', ')}) — rename the schema`,
          start, at);
      }
      const prior = owners.get(t);
      if (prior !== undefined) {
        throw new SchemaTypeError(
          `${whose} emits the type name '${t}', which ${prior} already emits — ` +
          `every schema-emitted type name binds once per ${where}; rename one`,
          start, at);
      }
      owners.set(t, whose);
      const user = types.get(t);
      if (user !== undefined) {
        // Positioned on the USER declaration, as above. The
        // `${name}Data`/`Create`/`Ensure`/`Query` family is a deliberate
        // per-schema namespace reservation.
        throw new SchemaTypeError(
          `${whose} emits the type name '${t}', which collides with ${user.what} — ` +
          `the schema's types and the user declaration would merge or duplicate; rename one`,
          null, user.node);
      }
    };
  };
  const claim = claimer(userTypes, 'module');
  const storyOf = (d, names, visible, claimIn) => {
    const story = schemaTypeStory(d, names, visible, source);
    for (const t of story.typeNames) claimIn(t, `schema '${d.name}'`, d.descriptor.start ?? null);
    // A `[default]` is a bare JS value in the runtime descriptor, so the
    // face states the relation: entry index → the type it must satisfy. The
    // transform half stays runtime-only: relating a transform's RETURN to
    // the field needs its INPUT related to the row shape, and `it` is the
    // declared `any` boundary.
    const defaultTypes = new Map();
    d.descriptor.entries.forEach((e, i) => {
      if (e.tag !== 'field' || e.constraints?.default === undefined) return;
      // `_coerceDates` runs AFTER `_applyDefaults`, so an ISO-string default
      // becomes a real Date on every parse. (`~` coercions run before
      // defaults, so no other type earns this.)
      const admits = e.typeName === 'date' || e.typeName === 'datetime' ? ' | string' : '';
      defaultTypes.set(i, fieldType(e, visible) + admits);
    });
    return { decl: d, ...story, defaultTypes };
  };
  const stories = decls.map((d) => storyOf(d, byName, known, claim));

  const scopeStories = scopes.map((scope) => {
    const chain = [];
    for (let s = scope.parent; s !== null; s = s.parent) chain.unshift(s);
    const inherited = chain.flatMap((s) => s.decls);
    const visible = new Set([...known, ...inherited.map((d) => d.name), ...scope.decls.map((d) => d.name)]);
    const names = new Map([...byName, ...[...inherited, ...scope.decls].map((d) => [d.name, d])]);
    const types = userTypeNamesOf(scope.keys);
    rejectIntrinsicUsers(types);
    const claimIn = claimer(types, 'scope');
    return { owner: scope.owner, keys: scope.keys, stories: scope.decls.map((d) => storyOf(d, names, visible, claimIn)) };
  });

  // The companion alias ONLY: the binding keeps the type the algebra gives
  // its value, so a fold that disagreed with the intrinsic signatures could
  // not become a diagnostic on the user's own line. The two agree because
  // `pick` returns `Pick<In, K>` over the folder's field set, and the
  // CLEAN_ROWS in test/lang/tsface-tsc.test.js assign each to the other.
  //
  // A name bound more than once gets NO companion: it has no single shape,
  // and two claims on one type name would hit the collision check and REJECT
  // a program that is legal without any companion.
  const derivations = [];
  for (const d of derived) {
    if (assignedNames.get(d.name) > 1) continue;
    const story = schemaTypeStory({ name: d.name, descriptor: d.descriptor }, byName, known, source);
    for (const t of story.typeNames) claim(t, `the derived schema '${d.name}'`, null, d.node);
    // `constType` is the declaration road's alone: a face infers from the
    // algebra call, but a .d.ts has no call, so without it the type name
    // would ship while `UserView.parse` vanished.
    derivations.push({ decl: d, aliasLines: story.aliasLines, constType: story.constType });
  }

  return {
    stories,
    derivations,
    scopes: scopeStories,
    intrinsicLines: schemaIntrinsicLines(withModel, withMixin),
    withModel,
  };
}
