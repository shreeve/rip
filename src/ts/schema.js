// The schema TYPE story — one renderer, two consumers (the
// types.js precedent): declaration emission (src/ts/dts.js) and the
// TS-face emission (src/emit/face.js) both render a schema descriptor's
// type surface through this module, so the two artifacts cannot drift
// in declaration structure.
//
// What renders:
//   - the INTRINSIC declarations (SchemaIssue / SchemaSafeResult /
//     ArraySchema / Schema / SchemaQuery / ModelSchema) — type-level
//     interfaces ONLY, per-file inline; the persistence
//     tier (SchemaQuery/ModelSchema) emits only where a :model exists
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
//   - the callable `this` types () keyed by entry index —
//     the instance type for method/computed/derived/hook (the
//     runtime binds `this` to the instance), the query type for
//     scope/defaultScope (the runtime applies them to a builder);
//     ensure predicates and field transforms are honestly absent
//     (the runtime calls them unbound)
//
// Field types map through the intrinsic vocabulary below; a field
// naming a schema declared in the SAME module renders that name (the
// alias exists — recursion and mutual reference resolve in TS type
// space), and so does one naming a binding the module IMPORTS (a
// .rip schema export carries its instance type under the same name,
// and the import statement survives in both artifacts); an unknown
// name renders `unknown` — never an unresolved identifier in a
// shipped artifact (emitting it bare would be an unresolved
// name, and the artifact would fail any self-contained checker).
//
// Computed/derived members type `unknown`; a method states its declared
// parameter list and types its output `unknown`.
//
// The emitted type names are a module-level namespace: a collision —
// with the intrinsic vocabulary, between two schema-derived aliases,
// or with a user-declared type/interface/class name — REJECTS
// loudly at the typed artifact; JS shipping output never
// carries these names and is untouched.
//
// Pure text/tree work: no stores, no builder, no I/O. Rejections
// throw SchemaTypeError carrying the offending source offset where
// one is known; dts wraps them as DtsError and the TS face as a
// positioned emitter diagnostic.

import { isList, isNode, isNone, isStruct, wordOf } from '../sexpr.js';
import { isFunc } from '../emit/tree.js';
import { derivedSchemaDescriptors, behaviorName, relationOf } from '../schema.js';
// The naming rules, under readable local spellings. One definition —
// the runtime derives its INSTALLED names from the same file, so the
// renderer cannot drift from it. src/runtime/orm.js is still never
// imported here (that would evaluate the persistence install into the
// compiler process); vocab.js is a side-effect-free leaf, the same
// reason src/schema.js imports it.
import { camelCase, fkName, FIELD_TYPES } from '../runtime/vocab.js';
export { behaviorName } from '../schema.js';

export class SchemaTypeError extends Error {
  constructor(message, start = null, node = null) {
    super(message);
    this.name = 'SchemaTypeError';
    this.start = start;
    // The offending sexpr NODE when the offender is a user
    // declaration (the face positions through its stores; a bare
    // offset only exists for descriptor-sourced offenders).
    this.node = node;
  }
}

// ── naming ───────────────────────────────────────────────────────────

// The FK property a belongsTo puts on the instance — `{foreignKey:}`
// names the COLUMN, otherwise the column is named after the relation's
// ACCESSOR (`@belongsTo Partner, {as: parent}` reads parent_id), and
// the property is the camel of it, the same derivation the runtime
// makes.
const fkProp = (rel) => camelCase(rel.foreignKey ?? fkName(rel.accessor));

// The primary key, and which of the two postures it is in. Declaring
// the pk as a field alongside an explicit @primary is what makes it
// a caller-supplied NATURAL key — the same two-part rule the compiler
// and the runtime read.
const primaryKeyName = (descriptor) =>
  descriptor.entries.find((e) => e.tag === 'directive' && e.name === 'primaryKey')
    ?.args?.[0]?.name ?? 'id';

const isNaturalKey = (descriptor) => {
  const pk = descriptor.entries.find((e) => e.tag === 'directive' && e.name === 'primaryKey');
  return !!pk && descriptor.entries.some((e) => e.tag === 'field' && e.name === pk.args[0].name);
};

// A `through` relation is the one kind the owner can write, so it
// carries three more methods, named off the accessor. `add`/`remove`
// answer with how many links changed; `set` reports both halves.
const throughWriters = (rel, acc, isKnown) => {
  if (!rel.through) return [];
  const Acc = acc[0].toUpperCase() + acc.slice(1);
  const one = isKnown ? named(rel.target) : 'unknown';
  const items = ['items: ', one, ' | number | string | Array<', one, ' | number | string>'];
  const attrs = 'attrs?: Record<string, unknown>';
  return [
    [`add${Acc}(`, ...items, `, ${attrs}): Promise<number>`],
    [`remove${Acc}(`, ...items, '): Promise<number>'],
    [`set${Acc}(`, ...items, `, ${attrs}): Promise<{ added: number; removed: number }>`],
  ];
};

// A built-in field type's TS type, read off its JSON Schema fragment
// (vocab.js FIELD_TYPES): date/datetime fields hold Date instances after
// parse (the runtime coerces ISO strings), every stringy refinement
// (email/url/uuid/phone/zip) is `string`, and the type-less fragments
// are the opaque pair — `any` stays `any`, `json`/`variant` are `unknown`.
export const intrinsicType = (name) => {
  const j = FIELD_TYPES[name]?.json;
  if (!j) return undefined;
  if (name === 'any') return 'any';
  return j.format?.startsWith('date') ? 'Date' : j.type === 'integer' ? 'number' : j.type ?? 'unknown';
};

// The reserved vocabulary, split by emission tier: a user declaration
// collides only with the tier a module ACTUALLY emits (a user
// `ModelSchema` beside validation-only schemas is legal — the
// persistence tier never prints there). Schema-emitted ALIAS names
// check against the whole set — a schema named `ModelSchema` would
// still collide the moment a :model joins the file, and reserving the
// full vocabulary for schema names keeps that cliff out of the
// language.
const VALIDATION_INTRINSIC_NAMES = new Set([
  'SchemaIssue', 'SchemaSafeResult', 'ArraySchema', 'Schema',
]);
const MIXIN_INTRINSIC_NAMES = new Set(['MixinSchema']);
const MODEL_INTRINSIC_NAMES = new Set(['SchemaOrder', 'SchemaQuery', 'ModelSchema']);
const SCHEMA_INTRINSIC_NAMES = new Set([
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
  // `Out` is the parsed value type; `In` the projectable data shape.
  // Algebra methods parameterize over `In`, so derived schemas
  // (`View = User.omit("bio")`) type through TS's own Pick/Omit —
  // with `In` defaulted to unknown, `keyof In` is never and algebra
  // offers nothing, which is right where no data shape is known.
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

// The mixin tier — emitted only where a `:mixin` exists, the persistence
// tier's rule. A `:mixin` is NOT instantiable: verified against
// src/runtime/schema.js, `parse` throws, `safe` always
// fails, `ok` is always false — so the parse surface stays absent and
// the checker refuses what the runtime would throw on. The projection
// algebra is a different story: `derive` refuses only `:union`
// and `:enum`, and a derivation from a mixin is a plain `:shape`,
// instantiable like any other — so pick/omit/partial/required/extend
// answer here, each returning `Schema` over the projected shape.
// `Out` names the shape the mixin contributes — the companion alias
// other schemas intersect — rather than anything callable. The second
// declaration MERGES into `Schema` (TS interface merging), adding the
// mixin-argument overload of `extend` only where the tier exists —
// the runtime's `extend()` refuses only `:union`.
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

// The persistence tier — the query builder and model statics exactly
// as src/runtime/orm.js serves them: all()/first()/count()
// take no arguments (reads route through where()), updateAll/
// deleteAll live on the BUILDER only. A chain step answers `this`: the
// runtime returns the same builder, which carries the model's scopes
// as own methods, so a model's `NameQuery` survives every step.
// `order` takes caller-authored SQL spliced verbatim, or a
// {field: direction} object, or a list of them, whose keys the runtime
// resolves against the model's columns; it reads a direction in either
// case.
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

// The intrinsic block's lines: always the validation tier, plus the mixin
// and persistence tiers only when the module declares one.
export const schemaIntrinsicLines = (withModel, withMixin = false) => [
  ...VALIDATION_INTRINSICS,
  ...(withMixin ? MIXIN_INTRINSICS : []),
  ...(withModel ? MODEL_INTRINSICS : []),
];

// ── collection ───────────────────────────────────────────────────────

// The projection folder lives with the runtime's own algebra
// (src/schema.js), so the shape a derivation TYPES is the shape the
// runtime BUILDS, computed once. Naming helpers live in schema.js
// so the JS face can spell behavior bindings without this type story.
// A schema node: ["schema", {}, ["schema-body", {}, descriptor, dsl]].
const isSchemaNode = (x) =>
  isNode(x) && x[0] === 'schema' && x.length === 3 && isNode(x[2]) && x[2][0] === 'schema-body' &&
  x[2][2] !== null && typeof x[2][2] === 'object' && Array.isArray(x[2][2].entries);

const schemaDeclOf = (n, exported) => {
  if (!isNode(n) || n[0] !== '=' || n.length !== 4 || n[1].void === true || !isSchemaNode(n[3])) return null;
  const name = wordOf(n[2]);
  return name === undefined ? null : { name, descriptor: n[3][2][2], node: n[3], exported };
};

// A program's statements; none for anything else.
const programStmts = (program) => (isNode(program) && program[0] === 'program' ? program.slice(2) : []);
// The statement an `export` wraps, or the statement itself.
const unexported = (stmt) => (isNode(stmt) && stmt[0] === 'export' && stmt.length === 3 ? stmt[2] : stmt);

// The named schema declarations that are MODULE TOP-LEVEL statements,
// in declaration order — the `.d.ts` road's population. A declaration
// inside a function is not module surface; an anonymous schema has no
// name to declare.
export function collectSchemaDecls(programSexpr) {
  const out = [];
  for (const stmt of programStmts(programSexpr)) {
    const decl = schemaDeclOf(unexported(stmt), unexported(stmt) !== stmt);
    if (decl !== null) out.push(decl);
  }
  return out;
}

const isDefNode = (x) => isNode(x) && x[0] === 'def' && x.length === 5;

// Every named schema declaration (`Name = schema …`) the face types,
// grouped by the FUNCTION scope whose binding it is: the module, and
// each function body beneath it — an arrow, a def, an effect body, a
// multi-statement computed body. A block opens no scope: a declaration
// inside an `if`, a `try`, or a loop hoists to the enclosing function,
// and its alias and cast belong there. Class and component bodies are
// member lists, not statement lists: a member's own `=` is a field
// whose schema is anonymous (no `name:`), so members are walked only
// for the function scopes their values hold. Parameter lists are not
// walked: a schema in a parameter default sits where no scope's
// aliases are visible, and schemaExpr rejects it.
// `hooks.boundary` is the emitter's scope classifier (scopeBoundary),
// the one definition of what opens a scope — the reactive and effect
// heads are shapes a plumbing list can spell, which only the
// NodeStore's semanticKind tells apart — and `hooks.isBlock` its block
// test.
// Returns { module, scopes }: `module` as collectSchemaDecls gives it
// plus the block-nested module-scope declarations, each scope as
// { owner, keys, decls, parent } — `keys` are the body's own statement
// nodes (the emitter places the scope's aliases at the statement list
// holding one of them), `parent` the enclosing scope or null directly
// under the module. Every function scope is listed, declaring or not,
// outermost first.
function collectScopedSchemaDecls(programSexpr, hooks) {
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

// How many times the module's top level BINDS each name with `=`.
// A companion may only be stated for a name bound exactly once: a
// rebound name holds a different value on different lines, and one
// alias cannot describe both. Counted over every `=` statement rather
// than only the foldable ones, so a name folded once and reassigned
// something unprojectable is caught too.
function collectAssignedNames(programSexpr) {
  const counts = new Map();
  for (const stmt of programStmts(programSexpr)) {
    const assign = unexported(stmt);
    if (!isNode(assign) || assign[0] !== '=' || assign.length !== 4 || assign[1].void === true) continue;
    const name = wordOf(assign[2]);
    if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

// User-declared TYPE-SPACE names among one scope's own statements —
// everything that occupies a TS type name in the emitted artifacts:
// type/interface declarations and class declarations. The collision
// check runs the scope's schema alias names against this set.
function userTypeNamesOf(stmts) {
  const names = new Map(); // name → {what, node} (message + face position)
  for (const stmt of stmts.map(unexported)) {
    if (!isNode(stmt)) continue;
    const decl = stmt[0] === 'type-decl' ? stmt[2][3] : null;
    if (decl !== null && !isNone(decl)) {
      const what = decl[0] === 'type-alias' ? 'type' : 'interface';
      names.set(decl[2][2], { what: `the ${what} declaration '${decl[2][2]}'`, node: stmt });
    } else if (stmt[0] === 'class') {
      const name = wordOf(stmt[2]);
      if (name !== undefined) names.set(name, { what: `class ${name}`, node: stmt });
    }
  }
  return names;
}

// Map of name → { what, node } over the module's top-level statements; `what`
// reads into the collision message and `node` positions it.
function collectUserTypeNames(programSexpr) {
  return userTypeNamesOf(programStmts(programSexpr));
}

// Is the program a MODULE by its own VALUE-LEVEL syntax — a
// top-level module import or an export STATEMENT node? The caller
// supplies isModuleImport (the emitter's semanticKind-backed
// discriminator): a dynamic-import CALL statement spells the same
// head as a module import and must stay non-module-making, and the
// shapes collide at three elements (`import(Foo, "./m.js")` vs
// `import Foo from "./m.js"`), so shape alone cannot decide.
// Type-only exports (`export type Q = …`) parse as type-decl
// statements, not export nodes, so they are not detected; the
// consequence is a redundant marker beside a line that already makes
// the face a module — harmless. Where a program is NOT value-level
// module-shaped, the TS FACE appends the `export {}` module marker
// (TS-only): without it the face is a global SCRIPT whose
// top-level bindings (and, for schema files, intrinsic aliases)
// collide across files in one program (TS2451/TS2300) — false
// diagnostics, since the loader runs every .rip file as an ES
// module. The .d.ts gates on its own EMITTED lines instead
// (src/ts/dts.js — declaration emission can erase every module
// indicator the source carried).
export function isModuleShaped(programSexpr, isModuleImport) {
  for (const stmt of programStmts(programSexpr)) {
    if (!isStruct(stmt)) continue;
    if (stmt[0] === 'export') return true;
    if (isModuleImport(stmt)) return true;
  }
  return false;
}

// ── field/property rendering ─────────────────────────────────────────

// Alias text is built as SEGMENTS: plain strings, and the pieces the
// face maps, each tagged with what it copies —
//   {text, member, optional}  a body entry's own member name (and
//                             whether a `?` follows it)
//   {text, typeOf}            the head of a field member's type
//   {text, ref}               a schema an entry names: a union
//                             constituent, a mixin or relation target
//   {text, name}              a type name
//   {text, types}             type text the author wrote
// so the face places each row as it emits, never by reading the text
// back. The `.d.ts` reads the text alone.
export const aliasText = (segs) => segs.map((s) => (typeof s === 'string' ? s : s.text)).join('');
const named = (text) => ({ text, name: text });
const joined = (lists, sep) => lists.flatMap((l, i) => (i > 0 ? [sep, ...l] : l));
const braced = (props) => (props.length ? ['{ ', ...joined(props, '; '), ' }'] : ['{}']);
const intersect = (base, refs) => [...base, ...refs.flatMap((r) => [' & ', r])];

// A field entry's TS type: literal unions verbatim, the intrinsic
// vocabulary through the table, a KNOWN name as itself (a same-module
// schema alias, or an imported binding), anything else `unknown` —
// never an unresolved identifier in a shipped artifact.
//
// A `[null]` default widens the type: the runtime substitutes it when
// the input is absent OR null (_applyDefaults), so `invite? string,
// [null]` parses to `invite: null` and a bare `string` would be a lie
// about the value every default-taking parse produces. NOT under `!`:
// a required field rejects the substituted null on every parse
// (_validate runs after _applyDefaults), so the null never survives
// to a parsed value — widening there would promise one anyway. The
// default-satisfies relation keeps the unwidened type, so a `[null]`
// default on a required field publishes at the literal instead of
// landing as a runtime error on every default-taking parse.
const fieldTypeSegs = (entry, known) => {
  const nullable = entry.constraints?.default === null && !entry.modifiers?.includes('!') ? ' | null' : '';
  if (entry.typeName === 'literal-union' && entry.literals?.length) {
    return [{ text: entry.literals.map((l) => JSON.stringify(l)).join(' | '), typeOf: entry }, nullable];
  }
  const isKnown = intrinsicType(entry.typeName) === undefined && known && known.has(entry.typeName);
  const base = intrinsicType(entry.typeName) ?? (isKnown ? entry.typeName : 'unknown');
  return [{ text: base, typeOf: entry, name: isKnown ? base : undefined }, entry.array ? '[]' : '', nullable];
};
const fieldType = (entry, known) => aliasText(fieldTypeSegs(entry, known));

// A field's member: its name, a `?` when `optional`, and its type with
// `suffix` after it.
const fieldMember = (e, optional, type, suffix = '') => [{ text: e.name, member: e, optional }, optional ? '?: ' : ': ', ...type, suffix];

// A descriptor's field members; `shape(e, required, type)` decides each
// one's `[optional, suffix]`.
const fieldMembers = (descriptor, known, shape) => descriptor.entries.filter((e) => e.tag === 'field').map((e) => {
  const type = fieldTypeSegs(e, known);
  const [optional, suffix] = shape(e, !e.modifiers.includes('!'), type);
  return fieldMember(e, optional, type, suffix);
});
const endsNullable = (type) => aliasText(type).endsWith(' | null');

// A field a projection folded from a :model (`column`, set by the
// fold) is a row column: optional, it admits the `null` a loaded row
// holds for a NULL column beside omission, so the alias agrees with
// the algebra's own `Pick<Data, K>` answer for a row.
const fieldProps = (descriptor, known) => fieldMembers(descriptor, known, (e, optional, type) =>
  [optional, optional && e.column === true && !endsNullable(type) ? ' | null' : '']);

// A :model's declared fields as ROW properties. An optional field's
// column is nullable, and a loaded row holds `null` for a NULL column
// (hydrate stores every selected column as the adapter delivers it, so
// a declared column is never absent on an instance): the field types
// `T | null`, with no `?`. `absent` admits omission as well, for the
// ensure shape, whose create-path data is input the optional field may
// be missing from.
const modelFieldProps = (descriptor, known, absent) => fieldMembers(descriptor, known, (e, optional, type) =>
  [optional && absent, !optional || endsNullable(type) ? '' : ' | null']);

// `& Mixin` intersections for @mixin directives whose target is a
// same-module :mixin schema (unknown targets contribute nothing —
// the runtime resolves them late; the type surface stays honest
// about what it can see).
const mixinRefs = (descriptor, byName) => {
  const refs = [];
  for (const e of descriptor.entries) {
    if (e.tag !== 'directive' || e.name !== 'mixin') continue;
    const target = e.args?.[0]?.target;
    if (target && byName.get(target)?.descriptor.kind === 'mixin') refs.push({ text: target, ref: e });
  }
  return refs;
};

// Each relation a descriptor declares, with the entry declaring it.
const relationsOf = (descriptor) => descriptor.entries.flatMap((e) => {
  const rel = relationOf(e);
  return rel === null ? [] : [{ ...rel, entry: e }];
});

// A :model's implicitly-managed columns as Data properties: the `id`
// pk, belongsTo FK columns, and the @times/@softDelete columns.
// Timestamp columns are `Date` — the adapter decodes temporal columns
// to real Date objects at the wire, and the runtime manages them as
// Dates (matching the `Date` a declared date/datetime field renders).
const modelImplicitProps = (descriptor) => {
  const pkName = primaryKeyName(descriptor);
  // A NATURAL key is a declared field — it already types as itself,
  // with its own declared type, so nothing implicit is added for it.
  const props = isNaturalKey(descriptor) ? [] : [`${pkName}: number`];
  for (const rel of relationsOf(descriptor)) {
    if (rel.kind !== 'belongsTo') continue;
    props.push(`${fkProp(rel)}: number${rel.optional ? ' | null' : ''}`);
  }
  const has = (n) => descriptor.entries.some((e) => e.tag === 'directive' && e.name === n);
  if (has('times')) props.push('createdAt: Date', 'updatedAt: Date');
  if (has('softDelete')) props.push('deletedAt: Date | null');
  return props.map((p) => [p]);
};

// The create-input shape: a declared field is required iff marked `!`
// with no `[default]` (a defaulted required field is optional at
// insert); belongsTo FKs ride relation optionality; runtime-managed
// columns (id, timestamps, deletedAt) are omitted — the DB fills them.
const modelCreateProps = (descriptor, known) => {
  const props = [];
  const pkName = isNaturalKey(descriptor) ? primaryKeyName(descriptor) : null;
  for (const e of descriptor.entries) {
    if (e.tag !== 'field') continue;
    // A natural key is always required at insert: nothing generates
    // it, so a default cannot stand in for it either. A transform reads
    // the whole input and supplies the field's value, so the input may
    // omit it; the runtime's `!` judges what the transform returned.
    const required = e.name === pkName ||
      (e.modifiers.includes('!') && e.constraints?.default === undefined && !e.transformTokens);
    // An optional field takes null as absent, the way its column stores
    // it; a null default already puts null in the field's own type.
    const nullable = e.name !== pkName && !e.modifiers.includes('!') && e.constraints?.default !== null;
    props.push(fieldMember(e, !required, fieldTypeSegs(e, known), nullable ? ' | null' : ''));
  }
  for (const rel of relationsOf(descriptor)) {
    if (rel.kind !== 'belongsTo') continue;
    props.push([`${fkProp(rel)}${rel.optional ? '?' : ''}: number${rel.optional ? ' | null' : ''}`]);
  }
  return props;
};

// Relation accessor signatures per the runtime's actual shapes:
// async, memoized, `{reload: true}` busts the memo; hasMany accessors
// pluralize through the SAME rules the runtime derives names with.
// Known targets (same-module or imported) type as their bare instance
// name; any other target stays `unknown` honestly.
const relationAccessors = (descriptor, known) => {
  const out = [];
  const OPTS = 'opts?: { reload?: boolean }';
  for (const rel of relationsOf(descriptor)) {
    const isKnown = known.has(rel.target);
    const target = { text: rel.target, ref: rel.entry };
    if (rel.kind === 'hasMany') out.push([`${rel.accessor}(${OPTS}): Promise<`, ...(isKnown ? [target, '[]'] : ['unknown[]']), '>']);
    else out.push([`${rel.accessor}(${OPTS}): Promise<`, ...(isKnown ? [target, ' | null'] : ['unknown']), '>']);
    out.push(...throughWriters(rel, rel.accessor, isKnown));
  }
  return out;
};

// ── the per-schema story ─────────────────────────────────────────────

// One schema's type story:
//   aliasLines — the `type …` lines, as segments (may be empty for a
//                kind that needs none beyond the const)
//   constType  — the declared type of the binding (every kind casts;
//                :mixin's is MixinSchema — the parse surface absent,
//                the projection algebra present)
//   thisTypes  — entry index → the callable's `this` type ()
//   typeNames  — every type name these lines bind (collision fodder)
function schemaTypeStory(decl, byName, known) {
  const { name, descriptor } = decl;
  const kind = descriptor.kind;

  if (kind === 'enum') {
    const members = descriptor.entries
      .filter((e) => e.tag === 'enum-member')
      .map((e) => (e.value !== undefined ? e.value : e.name));
    const union = members.length
      ? members.map((v) => (typeof v === 'string' ? JSON.stringify(v) : String(v))).join(' | ')
      : 'never';
    // `ok` narrows (`data is`) only when every member materializes to
    // its own name — a VALUED member's ok() also accepts the symbol
    // name, which is outside the value union, so the guard would lie.
    const bare = descriptor.entries.every((e) => e.tag !== 'enum-member' || e.value === undefined || e.value === e.name);
    return {
      aliasLines: [['type ', named(name), ` = ${union};`]],
      constType: `{ parse(data: unknown): ${name}; safe(data: unknown): SchemaSafeResult<${name}>; ` +
        `ok(data: unknown): ${bare ? `data is ${name}` : 'boolean'}; ` +
        `parseAsync(data: unknown): Promise<${name}>; safeAsync(data: unknown): Promise<SchemaSafeResult<${name}>>; ` +
        `okAsync(data: unknown): Promise<boolean>; toJSONSchema(): Record<string, unknown>; array: ArraySchema<${name}>; }`,
      thisTypes: new Map(),
      typeNames: [name],
    };
  }

  if (kind === 'union') {
    const members = descriptor.entries.filter((e) => e.tag === 'union-member');
    // Constituents outside the module degrade the WHOLE union to
    // unknown-armed honesty per member, like field types do.
    const armed = members.map((e) => [known.has(e.name) ? { text: e.name, ref: e } : 'unknown']);
    const union = armed.length ? joined(armed, ' | ') : ['never'];
    return {
      aliasLines: [['type ', named(name), ' = ', ...union, ';']],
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
      aliasLines: [['type ', named(name), ' = ', ...intersect(braced(fieldProps(descriptor, known)), mixinRefs(descriptor, byName)), ';']],
      constType: `MixinSchema<${name}>`,
      thisTypes: new Map(),
      typeNames: [name],
    };
  }

  // The fielded instance kinds. Behavior members split Out from In:
  // derived (`!>`) own props, computed (`~>`) readonly getters, and
  // methods live on the instance, never the projectable data shape.
  const dataType = intersect(braced(fieldProps(descriptor, known)), mixinRefs(descriptor, byName));
  // A callable's OUTPUT is derived, not declared: the face emits the
  // behavior object beside the binding (behaviorObjectText) carrying
  // the same compiled bodies the descriptor does, and each member
  // reads `ReturnType<typeof …>` so tsgo infers what the body
  // returns. The SHIPPED declarations cannot: the behavior object is
  // a module-local value with no place in a `.d.ts`, so the dts road
  // keeps `unknown` — the consumer surface stays where it was.
  const bname = behaviorName(name);
  const derived = [];
  const computed = [];
  const methods = [];
  const instanceIdx = []; // entries whose `this` is the instance
  const scopeIdx = [];    // entries whose `this` is the query builder
  const ensureIdx = [];   // `@ensure` predicates — their param IS the data
  const out = (e, face) => (face ? `ReturnType<typeof ${bname}.${e.name}>` : 'unknown');
  // A METHOD's parameters are part of what it promises, so the member
  // states them. The face reads the whole signature off the behavior
  // object, which carries the author's own annotations; the dts, which
  // has no behavior object to reach, respells the declared list and
  // keeps `unknown` for the output. An unannotated parameter is `any`
  // outright — a bare name in a type position would be implicitly `any`
  // anyway, and saying so keeps arity checkable on both roads.
  const sig = (e) => joined(e.params
    .map((p) => (p.type === null ? [`${p.name}${p.optional ? '?' : ''}: any`] : [`${p.name}: `, { text: p.type, types: true }])), ', ');
  const member = (e, face) => {
    const own = { text: e.name, member: e, optional: false };
    return e.tag === 'derived' ? [own, `: ${out(e, face)}`]
      : e.tag === 'computed' ? ['readonly ', own, `: ${out(e, face)}`]
        : face ? [own, `: typeof ${bname}.${e.name}`]
          : [own, ': (', ...sig(e), ') => unknown'];
  };
  descriptor.entries.forEach((e, i) => {
    if (e.tag === 'derived') { derived.push(e); instanceIdx.push(i); }
    else if (e.tag === 'computed') { computed.push(e); instanceIdx.push(i); }
    else if (e.tag === 'method') { methods.push(e); instanceIdx.push(i); }
    else if (e.tag === 'hook') instanceIdx.push(i);
    else if (e.tag === 'scope' || e.tag === 'defaultScope') scopeIdx.push(i);
    else if (e.tag === 'ensure') ensureIdx.push(i);
  });
  // An `@ensure` predicate runs on the typed, defaulted DATA
  // (_applyEnsures passes it straight through), so its one parameter
  // types as the data shape — the only annotation the DSL leaves no
  // room for the author to write.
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
      ['save(): Promise<', named(name), '>'],
      ['set(attrs: Partial<', named(dataName), '>): Promise<', named(name), '>'],
      ['destroy(opts?: { hard?: boolean }): Promise<', named(name), '>'],
      ...(softDelete ? [['restore(): Promise<', named(name), '>']] : []),
      ['ok(): boolean'],
      ['errors(): SchemaIssue[]'],
      ['markDirty(name: string): ', named(name)],
      ['savedChanges: Map<string, [unknown, unknown]>'],
      ['toJSON(): ', named(dataName)],
    ];
    // The ensure predicate's shape is its OWN alias, not ${dataName}:
    // ensures run on BOTH validation paths, and the create path hands
    // them input-derived data where the runtime-managed columns (id,
    // FKs, timestamps) do not exist yet — only the existing-row path
    // passes a row that has them. `Partial<>` over exactly those
    // columns is the honest union of the two paths; typing them
    // non-optional blessed `m.id.toFixed()` in a predicate the create
    // path then crashed.
    const ensureName = `${name}Ensure`;
    const hasEnsures = ensureIdx.length > 0;
    const rowType = intersect(braced(modelFieldProps(descriptor, known, false)), mixinRefs(descriptor, byName));
    const ensureType = intersect(braced(modelFieldProps(descriptor, known, true)), mixinRefs(descriptor, byName));
    const linesFor = (face) => [
      ['type ', named(dataName), ' = ', ...rowType, ' & ', ...braced(modelImplicitProps(descriptor)), ';'],
      ['type ', named(createName), ' = ', ...intersect(braced(modelCreateProps(descriptor, known)), mixinRefs(descriptor, byName)), ';'],
      ...(hasEnsures ? [['type ', named(ensureName), ' = ', ...ensureType, ' & Partial<', ...braced(modelImplicitProps(descriptor)), '>;']] : []),
      ['type ', named(name), ' = ', named(dataName), ' & ', ...braced(instanceExtras(face)), ';'],
    ];
    const aliasLines = linesFor(false);
    const faceAliasLines = linesFor(true);
    const typeNames = [dataName, createName, ...(hasEnsures ? [ensureName] : []), name];
    // `find(id)` takes whatever the key IS: the surrogate's number, or
    // a natural key's own declared type.
    const pkEntry = isNaturalKey(descriptor)
      ? descriptor.entries.find((e) => e.tag === 'field' && e.name === primaryKeyName(descriptor))
      : null;
    const idType = pkEntry ? fieldType(pkEntry, known) : 'number';
    let constType = `ModelSchema<${name}, ${dataName}, ${idType}, ${createName}${scopes.length ? `, ${queryName}` : ''}>`;
    if (scopes.length) {
      const scopeSigs = scopes.map((e) => [`${e.name}(`, ...sig(e), '): ', named(queryName)]);
      const queryLine = ['type ', named(queryName), ' = SchemaQuery<', named(name), ', ', named(dataName), '> & ', ...braced(scopeSigs), ';'];
      aliasLines.push(queryLine);
      faceAliasLines.push(queryLine);
      typeNames.push(queryName);
      constType += ` & ${aliasText(braced(scopeSigs))}`;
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
      ['type ', named(dataName), ' = ', ...dataType, ';'],
      ['type ', named(name), ' = ', named(dataName), ' & ', ...braced(behaviorFor(face)), ';'],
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
    aliasLines: [['type ', named(name), ' = ', ...dataType, ';']],
    constType: `Schema<${name}, ${name}>`,
    thisTypes,
    typeNames: [name],
    ensureTypes: ensuresOf(name),
  };
}

// ── the module story ─────────────────────────────────────────────────

// Build the whole module's schema type story from its program sexpr:
// the declaration list (declaration order), each schema's story, the
// intrinsic tier, and the collision check — REJECTING loudly (a
// SchemaTypeError) when an emitted type name collides with the intrinsic
// vocabulary, another emitted alias, or a user-declared type name.
// Returns null when the module declares no named schema (the zero-
// cost path: no intrinsics, no aliases, nothing).
// `imported` is the module's import-bound local names: each names a
// type the artifact can reference (the import line ships with it), so
// a field, union member, or relation target spelling one renders it
// rather than `unknown`. The caller supplies them because telling a
// module import from a dynamic-import call takes the stores.
// `hooks` (collectScopedSchemaDecls) extends the population from the
// module's top-level statements to every function scope: the face
// passes it, so a declaration types the same wherever it is written;
// the `.d.ts` road passes none, since only module surface declares.
// With it, the module story covers block-nested module-scope
// declarations too, and `scopes` carries one entry per declaring
// function scope — { owner, keys, stories } — whose alias lines the
// emitter places at that scope's top. Each scope claims its own
// type-space namespace (TS block scoping), sees every enclosing
// scope's schemas and the module's as `known`, and is never seen by
// them: a module field naming a function-local schema renders
// `unknown`, never an unresolved identifier.
// `parserSexpr` is the same program in the parser's shape, which the
// derived-schema folder reads.
export function buildSchemaTypeStory(programSexpr, imported = [], hooks = null, parserSexpr) {
  if (parserSexpr === undefined) throw new Error('buildSchemaTypeStory: the parser\'s tree is required for the derived-schema reading');
  const scoped = hooks !== null
    ? collectScopedSchemaDecls(programSexpr, hooks)
    : { module: collectSchemaDecls(programSexpr), scopes: [] };
  const decls = scoped.module;
  const scopes = scoped.scopes.filter((s) => s.decls.length > 0);
  if (decls.length === 0 && scopes.length === 0) return null;
  const everyDecl = [...decls, ...scopes.flatMap((s) => s.decls)];
  // A DERIVED binding (`UserPublic = User.pick("id", "email")`) builds
  // its schema by calling the algebra, so the checker types the VALUE
  // from the intrinsic signatures and needs nothing from here — but the
  // name has no type-space meaning, and `form: UserPublic` reads it as
  // one (TS2749, "refers to a value, but is being used as a type").
  // The shape comes from the same folder the browser bundler uses, so a
  // derivation's TYPE is what the runtime's own algebra BUILDS rather
  // than a second spelling of it, and it is a resolved shape rather
  // than a `Pick<…>` the reader has to apply. Folding is conservative
  // and bails to nothing on an unknown base, dynamic keys, or a mixin —
  // each of those declares no companion, never a wrong one.
  const derived = derivedSchemaDescriptors(parserSexpr);
  const assignedNames = collectAssignedNames(programSexpr);
  // Only names that actually resolve in type space may be `known` —
  // an alias this module emits, or an import binding — a field
  // rendering any other name would ship an unresolved identifier,
  // which this module's whole rendering contract forbids.
  const known = new Set([
    ...decls.map((d) => d.name),
    ...derived.filter((d) => assignedNames.get(d.name) === 1).map((d) => d.name),
    ...imported,
  ]);
  const byName = new Map(decls.map((d) => [d.name, d]));
  const userTypes = collectUserTypeNames(programSexpr);
  const withModel = everyDecl.some((d) => d.descriptor.kind === 'model');
  const withMixin = everyDecl.some((d) => d.descriptor.kind === 'mixin');

  // The user-vs-intrinsic direction: the module is about to EMIT the
  // intrinsic block, so a user type/interface/class name in the
  // emitted tier would duplicate (aliases, TS2300) or silently merge
  // (interfaces) with it — and a function scope that declares a schema
  // reads the intrinsic names through its cast, so a user type of that
  // spelling among its statements would shadow what the cast names.
  // Checked against the tier that actually prints — a user
  // `ModelSchema` beside validation-only schemas is legal. Positioned
  // on the USER declaration (the offender the user can rename).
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

  // One scope's claims on its type-space namespace. Derived bindings
  // claim through the module's too — their alias occupies the same
  // namespace and collides on the same three fronts.
  // `at` positions the rejection where no descriptor offset exists: a
  // folded descriptor is built fresh and carries none, so a derived
  // name's collision would otherwise report against the file instead of
  // the line the reader has to change.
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
        // Positioned on the USER declaration — the offender the user
        // can rename — like the intrinsic-collision path above. The
        // reserved family is `${name}Data` / `${name}Create` /
        // `${name}Ensure` / `${name}Query` beside the schema's own
        // name: a deliberate per-schema namespace reservation.
        throw new SchemaTypeError(
          `${whose} emits the type name '${t}', which collides with ${user.what} — ` +
          `the schema's types and the user declaration would merge or duplicate; rename one`,
          null, user.node);
      }
    };
  };
  const claim = claimer(userTypes, 'module');
  const storyOf = (d, names, visible, claimIn) => {
    const story = schemaTypeStory(d, names, visible);
    for (const t of story.typeNames) claimIn(t, `schema '${d.name}'`, d.descriptor.start ?? null);
    // A field's `[default]` is a bare JS value in the runtime
    // descriptor, related to the field's declared type by nothing the
    // checker can see — so the face states the relation: entry index →
    // the type the default has to satisfy. Kind-independent, because
    // every kind that has fields validates their defaults the same
    // way. The transform half stays runtime-only: relating a
    // transform's RETURN to the field needs its INPUT related to the
    // row shape, and `it` is the declared `any` boundary.
    const defaultTypes = new Map();
    d.descriptor.entries.forEach((e, i) => {
      if (e.tag !== 'field' || e.constraints?.default === undefined) return;
      // Dates are the one ordering exception: `_coerceDates` runs
      // AFTER `_applyDefaults`, so an ISO-string default becomes a
      // real Date on every parse — the satisfies admits the string
      // spelling the runtime deliberately serves. (`~` coercions run
      // before defaults, so no other type earns this.)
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

  // The companion alias, and ONLY that: the binding keeps the type the
  // algebra gives its value, so nothing here re-declares the const and
  // a fold that disagreed with the intrinsic signatures could not turn
  // into a diagnostic on the user's own line. The two agree by
  // construction — `pick` returns `Pick<In, K>` over the same field set
  // the folder projects — and the CLEAN_ROWS in
  // test/lang/tsface-tsc.test.js assign each to the other, so a folder
  // that drifted fails at the checker rather than shipping a wrong
  // shape.
  //
  // A name the module binds more than once gets NO companion. It has no
  // single shape to state — whichever were emitted would describe one
  // assignment and misdescribe the other — and a rebound name is legal
  // code, so the alternative is worse than silence: two claims on one
  // type name would meet the collision check below and REJECT a program
  // that compiles fine without any companion at all.
  const derivations = [];
  for (const d of derived) {
    if (assignedNames.get(d.name) > 1) continue;
    const story = schemaTypeStory({ name: d.name, descriptor: d.descriptor }, byName, known);
    for (const t of story.typeNames) claim(t, `the derived schema '${d.name}'`, null, d.node);
    // `constType` is the DECLARATION road's alone. A face has the
    // algebra call to infer from and must not re-state it; a .d.ts has
    // no call at all, so the value would otherwise vanish while its
    // type name shipped — a consumer could annotate `u: UserView` and
    // still not call `UserView.parse`.
    derivations.push({ decl: d, aliasLines: story.aliasLines, constType: story.constType, typeNames: story.typeNames });
  }

  return {
    stories,
    derivations,
    scopes: scopeStories,
    intrinsicLines: schemaIntrinsicLines(withModel, withMixin),
    withModel,
  };
}
