// The schema PERSISTENCE runtime: the model machinery behind the
// `:model` kind (the ORM: find/where/create/save/destroy, the query
// builder, relations, lifecycle hooks, scopes, soft delete,
// upsert/insertMany, transactions) and DDL (`toSQL`). It installs into the validation
// runtime (./schema.js) through the persistence seam; kind 'model'
// rejects loudly in any process where this module is absent.
//
// Delivery: toolchain paths import this file (its import of ./schema.js
// makes the dependency real in the module graph); standalone output
// inlines this body INTO the validation runtime's IIFE (the emitter strips
// the import and export lines), so both bodies share one scope exactly as
// the module graph does. Duplicate copies in one process reject through
// the validation runtime's process-wide sentinel; every path into this
// module evaluates that module first.
//
// Storage boundary: the Contract-v2 adapter. `query(sql, params) →
// {columns, data, rowCount}` is the one required method; `begin()` and a
// truthful `capabilities` object are optional and feature-detected. The
// default adapter speaks HTTP to a duckdb-harbor-shaped endpoint
// (RIP_DB_URL); tests install in-memory recording adapters. SQL engines
// stay user-side so the dependency graph stays empty. There is no browser fork: the adapter contract is the whole
// environment story, and transactions need AsyncLocalStorage and reject
// loudly where the host has none.

import { SchemaError, SchemaRegistry, registerCoercer, SchemaDef, installPersistence } from './schema.js';
import { harborAdapter, decodeTemporal, isPlainObject } from './duckdb.js';
import { snakeCase, camelCase, pluralize, fkName, accessorOf, isCanonicalTarget, isCanonicalName, attrValueError, MODEL_DIRECTIVES, ONCE_DIRECTIVES, RELATION_DIRECTIVES, FIELD_ATTRS, RELATION_ATTRS } from './vocab.js';

// A SQL identifier in a STRUCTURED position: a string, free of control
// characters, a member of the operation's canonical column set, emitted
// double-quote escaped. The trusted string overloads of where()/order()
// sit outside this helper by owner decision O4. Names a caller may spell
// as camelCase properties resolve and reject through callerColumn first,
// so the snake_case inventory below is never shown to someone who wrote
// property names.
function quoteIdent(name, allowed, what) {
  if (typeof name !== 'string') {
    throw new Error('schema: ' + what + ' must be a string column name; got ' + (name === null ? 'null' : typeof name));
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('schema: ' + what + ' contains control characters: ' + JSON.stringify(name));
  }
  if (allowed !== null && !allowed.has(name)) {
    throw new Error('schema: unknown ' + what + " '" + name + "' — known columns: " + [...allowed].sort().join(', '));
  }
  return '"' + name.replace(/"/g, '""') + '"';
}

// The one place a name reaches SQL as a string LITERAL: nextval() takes
// the sequence by name. The literal twin of quoteIdent, so no name is
// ever pasted raw.
function quoteLiteral(text, what) {
  if (typeof text !== 'string') {
    throw new Error('schema: ' + what + ' must be a string; got ' + (text === null ? 'null' : typeof text));
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error('schema: ' + what + ' contains control characters: ' + JSON.stringify(text));
  }
  return "'" + text.replace(/'/g, "''") + "'";
}

// LIMIT/OFFSET interpolate as bare integers: no coercion and no numeric
// strings (a request-derived string is the injection surface).
function pageInt(n, what) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new Error('schema: ' + what + '() requires a safe non-negative integer number; got ' + (typeof n === 'string' ? JSON.stringify(n) : String(n)));
  }
  return n;
}

// ── structured filters: comparison operators ──────────────────────────
//
// `where({age: {gte: 18, lt: 65}})` reads an object VALUE as a map of
// operators, except for fields whose declared type is itself an object
// (`json`, `any`, arrays): `where({prefs: {like: true}})` on a json
// column is an EQUALITY test against that document. The field's declared
// TYPE decides, never the value's shape.

// `IN ()` is a syntax error at the database; both empty cases have an
// exact constant answer.
function inFragment(col, values, params, negated, field) {
  const op = negated ? 'nin' : 'in';
  if (!Array.isArray(values)) {
    throw new Error("schema: where() " + op + " on '" + field + "' requires an array; got " +
      (values === null ? 'null' : typeof values));
  }
  if (values.length === 0) return negated ? '1 = 1' : '1 = 0';
  params.push(...values);
  return col + (negated ? ' NOT IN (' : ' IN (') + values.map(() => '?').join(', ') + ')';
}

// Each pushes its own params, so clause order and param order stay locked
// together however the caller nests them.
const WHERE_OPS = new Map([
  // `= NULL` is never true in SQL, so null becomes IS [NOT] NULL.
  ['eq', (col, v, p) => { if (v === null) return col + ' IS NULL'; p.push(v); return col + ' = ?'; }],
  ['ne', (col, v, p) => { if (v === null) return col + ' IS NOT NULL'; p.push(v); return col + ' <> ?'; }],
  ['gt', (col, v, p) => { p.push(v); return col + ' > ?'; }],
  ['gte', (col, v, p) => { p.push(v); return col + ' >= ?'; }],
  ['lt', (col, v, p) => { p.push(v); return col + ' < ?'; }],
  ['lte', (col, v, p) => { p.push(v); return col + ' <= ?'; }],
  ['like', (col, v, p) => { p.push(v); return col + ' LIKE ?'; }],
  ['ilike', (col, v, p) => { p.push(v); return col + ' ILIKE ?'; }],
  ['in', (col, v, p, f) => inFragment(col, v, p, false, f)],
  ['nin', (col, v, p, f) => inFragment(col, v, p, true, f)],
  ['between', (col, v, p, f) => {
    if (!Array.isArray(v) || v.length !== 2) {
      throw new Error("schema: where() between on '" + f + "' requires a two-element [low, high] array");
    }
    p.push(v[0], v[1]);
    return col + ' BETWEEN ? AND ?';
  }],
]);

// A closed set: ORDER BY is interpolated, so an open string would be an
// injection surface.
const ORDER_DIRS = new Set([
  'asc', 'desc',
  'asc nulls first', 'asc nulls last',
  'desc nulls first', 'desc nulls last',
]);

function orderDir(dir, field) {
  const key = typeof dir === 'string' ? dir.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  if (!ORDER_DIRS.has(key)) {
    throw new Error("schema: order() direction for '" + field + "' must be one of " +
      [...ORDER_DIRS].map((d) => JSON.stringify(d)).join(', ') + '; got ' +
      (typeof dir === 'string' ? JSON.stringify(dir) : (dir === null ? 'null' : typeof dir)));
  }
  return key.toUpperCase();
}

// The pluralizer, FK rule and accessor rule live in ./vocab.js: the
// compiler's type renderer derives the same names and must not import
// this module (it would install persistence into the compiler process).
function tableName(model) { return pluralize(snakeCase(model)); }

// An acronym-style target would derive FK and accessor names the
// snake/camel round-trip cannot reproduce.
const canonicalTarget = isCanonicalTarget;

// ── reserved names ────────────────────────────────────────────────────

const RESERVED_STATIC = new Set([
  'parse', 'array', 'safe', 'ok', 'parseAsync', 'safeAsync', 'okAsync', 'toJSONSchema',
  'find', 'findMany', 'with', 'where', 'all', 'first', 'count', 'create', 'toSQL',
  'includes', 'upsert', 'insertMany', 'updateAll', 'deleteAll', 'withDeleted', 'onlyDeleted',
  'unscoped',
]);
// Scopes install on both the model and the builder.
const SCOPE_RESERVED = new Set([
  ...RESERVED_STATIC,
  'limit', 'offset', 'order', 'orderBy',
]);
const RESERVED_INSTANCE = new Set([
  'save', 'set', 'destroy', 'restore', 'reload', 'ok', 'errors', 'toJSON', 'savedChanges', 'markDirty',
  '_saving', '_relMemo',
]);
// Declaring these as user fields would shadow the runtime API or duplicate the SET writes @times /
// @softDelete make. Mixin-included fields are exempt: a mixin is the
// explicit-control alternative to @times.
const RESERVED_IMPLICIT = new Set([
  'createdAt', 'updatedAt', 'deletedAt',
]);
const RESERVED = new Set([
  ...RESERVED_STATIC,
  ...RESERVED_INSTANCE,
  ...RESERVED_IMPLICIT,
]);

const HOOK_NAMES = new Set([
  'beforeValidation', 'afterValidation',
  'beforeSave', 'afterSave',
  'beforeCreate', 'afterCreate',
  'beforeUpdate', 'afterUpdate',
  'beforeDestroy', 'afterDestroy',
  // Fire after the outermost COMMIT / ROLLBACK, or immediately when no
  // transaction is open.
  'afterCommit', 'afterRollback',
]);

// Writable columns per normalization, held beside it so the table never
// widens what a model prints or serializes.
const WRITES = new WeakMap();

// ── per-instance persistence state ────────────────────────────────────

// Keyed camelCase like the dirty set / savedChanges / markDirty. The PK is
// captured so save()'s UPDATE WHERE targets the originally-loaded row even
// if `inst[pk]` is reassigned in memory.
function snapshot(norm, inst) {
  const snap = Object.create(null);
  snap[norm.primaryKey] = snapshotValue(inst[norm.primaryKey]);
  for (const { name } of WRITES.get(norm)) snap[name] = snapshotValue(inst[name]);
  return snap;
}

function persistedIdentity(def, inst, operation) {
  const norm = def._normalize();
  const pk = norm.primaryKey;
  const snap = inst._snapshot;
  if (!inst._persisted) {
    throw new Error(
      'schema: ' + operation + ' on ' + (def.name || 'model') +
      ' requires a persisted instance');
  }
  if (!snap || !Object.prototype.hasOwnProperty.call(snap, pk) || snap[pk] == null) {
    throw new Error(
      'schema: ' + operation + ' on persisted ' + (def.name || 'instance') +
      ' has no persisted identity in _snapshot.' + pk +
      ' — hydrate or save the instance before using identity-dependent operations');
  }
  return snap[pk];
}

// SameValue-Zero: NaN equals NaN so a persisted NaN never forces an UPDATE
// every save; +0/-0 stay equal, as the DB does not distinguish them.
function sameValue(a, b) {
  return a === b || (a !== a && b !== b);
}

// Snapshots own their values: an object mutated while SQL awaits cannot
// advance the committed snapshot. Custom instances flatten to enumerable
// data so model bookkeeping and prototypes never enter persistence state.
function snapshotValue(value, seen = new Map()) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(snapshotValue(item, seen));
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [key, item] of value) {
      out.set(snapshotValue(key, seen), snapshotValue(item, seen));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const item of value) out.add(snapshotValue(item, seen));
    return out;
  }
  const out = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype);
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = snapshotValue(value[key], seen);
  return out;
}

function snapshotEqual(a, b, seen = new Map()) {
  if (sameValue(a, b)) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
  let paired = seen.get(a);
  if (paired) return paired === b;
  seen.set(a, b);
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((item, i) => snapshotEqual(item, b[i], seen));
  }
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    const aa = [...a], bb = [...b];
    return aa.every(([ak, av], i) =>
      snapshotEqual(ak, bb[i][0], seen) && snapshotEqual(av, bb[i][1], seen));
  }
  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
    const aa = [...a], bb = [...b];
    return aa.every((item, i) => snapshotEqual(item, bb[i], seen));
  }
  const ak = Object.keys(a), bk = Object.keys(b);
  return ak.length === bk.length && ak.every((key, i) =>
    key === bk[i] && snapshotEqual(a[key], b[key], seen));
}

// {identity, value} per instance and accessor, non-enumerable so it never
// reaches Object.keys / JSON.stringify. Identity is captured before
// resolution, null and [] results included.
function relMemoSet(inst, acc, identity, value) {
  if (!inst._relMemo) {
    Object.defineProperty(inst, '_relMemo', {
      value: new Map(), enumerable: false, writable: false, configurable: true,
    });
  }
  inst._relMemo.set(acc, { identity, value });
  return value;
}

// ── the persistence seam: model normalization ─────────────────────────

function modelError(def, field, error, message) {
  return new SchemaError([{ field, error, message }], def.name, def.kind);
}

// ── property ↔ column, the two directions ─────────────────────────────
//
// The maps are authoritative; the snake/camel derivation is only the
// fallback for an unmapped name, which then fails validation naming the
// known columns. Callers may spell a key either way, so the column
// direction tries the map, then an exact column, then the derivation.
function columnFor(norm, key) {
  const mapped = norm.columnOf.get(key);
  if (mapped !== undefined) return mapped;
  if (norm.fieldOf.has(key)) return key;
  return snakeCase(key);
}

function fieldFor(norm, column) {
  return norm.fieldOf.get(column) ?? camelCase(column);
}

// A structured key the CALLER wrote (where()/order()/updateAll()). The
// rejection speaks the caller's namespace: it echoes the key as written
// and inventories property names, with the column beside each where the
// spellings differ.
function callerColumn(norm, key, allowed, what) {
  const column = columnFor(norm, key);
  if (typeof column === 'string' && !/[\u0000-\u001f\u007f]/.test(column) &&
      allowed !== null && !allowed.has(column)) {
    const known = [...allowed].sort().map((col) => {
      const prop = fieldFor(norm, col);
      return prop === col ? col : prop + ' (column ' + col + ')';
    }).join(', ');
    throw new Error('schema: unknown ' + what + " '" + key + "' — known: " + known);
  }
  return quoteIdent(column, allowed, what);
}

function normalizeDirectiveRelation(def, directive) {
  const name = directive.name;
  if (!RELATION_DIRECTIVES.includes(name)) return null;
  const a = directive.args[0];
  const target = a.target;
  const targetLc = accessorOf(target);
  // A belongsTo's FK derives from its ACCESSOR, the name the relation goes
  // by: `@belongsTo User` reads user_id and `{as: reviewer}` reads
  // reviewer_id, so two relations to one model coexist with no explicit
  // keys; an explicit `{foreignKey:}` wins. hasOne/hasMany keys live on
  // the OTHER table and name the OWNER, so `as:` never described them.
  const optional = !!a.optional;
  if (name === 'belongsTo') {
    const accessor = a.as ?? targetLc;
    return {
      kind: 'belongsTo', target, optional,
      accessor,
      foreignKey: a.foreignKey ?? fkName(accessor),
    };
  }
  // A `through` relation owns no column on either end: `foreignKey` /
  // `targetKey` name columns on the JOIN model and may stay unresolved
  // until query time, when that model's own @belongsTo can say. The kind
  // still decides the SHAPE of the answer: hasOne takes the first row,
  // hasMany all of them.
  if (a.through) {
    return {
      kind: name, target, optional, through: a.through,
      accessor: a.as ?? (name === 'hasOne' ? targetLc : pluralize(targetLc)),
      foreignKey: a.foreignKey ?? null,
      targetKey: a.targetKey ?? null,
    };
  }
  if (name === 'hasOne') {
    return {
      kind: 'hasOne', target, optional,
      accessor: a.as ?? targetLc,
      foreignKey: a.foreignKey ?? fkName(def.name),
    };
  }
  return {
    kind: 'hasMany', target, optional,
    accessor: a.as ?? pluralize(targetLc),
    foreignKey: a.foreignKey ?? fkName(def.name),
  };
}

// The two join columns of a `through` relation, resolved late against the
// JOIN MODEL (the registry fills in module-load order). Each side is
// whichever @belongsTo on the join model points at that end; an explicit
// `foreignKey:`/`targetKey:` names the column directly and skips the
// search. Ambiguity is
// refused, never guessed: two @belongsTo to the same end (author +
// reviewer) have no single right answer, and picking one would wire the
// relation to the wrong column silently.
function throughKeys(def, rel, join) {
  const joinNorm = join._normalize();
  if (!(joinNorm.columns instanceof Set)) {
    throw new Error('schema: relation ' + (def.name || 'model') + '.' + rel.accessor +
      ' reads through ' + rel.through + ', which is not a persisted :model');
  }
  const side = (explicit, model, what) => {
    if (explicit) {
      quoteIdent(explicit, joinNorm.columns, 'through ' + what + ' key');
      return explicit;
    }
    const hits = [];
    for (const [, r] of joinNorm.relations) {
      if (r.kind === 'belongsTo' && r.target === model) hits.push(r);
    }
    if (hits.length === 1) return hits[0].foreignKey;
    const option = what === 'owner' ? 'foreignKey' : 'targetKey';
    if (!hits.length) {
      throw new Error('schema: relation ' + (def.name || 'model') + '.' + rel.accessor +
        ' reads through ' + rel.through + ', which declares no @belongsTo ' + model +
        " — add one, or name the column: {through: " + rel.through + ', ' + option + ': "' +
        fkName(model) + '"}');
    }
    throw new Error('schema: relation ' + (def.name || 'model') + '.' + rel.accessor +
      ' reads through ' + rel.through + ', which declares ' + hits.length + ' @belongsTo ' + model +
      ' (' + hits.map((r) => r.accessor).join(', ') + ') — name the column to say which: ' +
      '{through: ' + rel.through + ', ' + option + ': "' + hits[0].foreignKey + '"}');
  };
  const ownerKey = side(rel.foreignKey, def.name, 'owner');
  const targetKey = side(rel.targetKey, rel.target, 'target');
  // A self-referential relation whose join model declares ONE @belongsTo
  // to the shared target resolves both sides to one column: every row its
  // own partner.
  if (ownerKey === targetKey) {
    throw new Error('schema: relation ' + (def.name || 'model') + '.' + rel.accessor +
      ' reads through ' + rel.through + " with '" + ownerKey +
      "' as both its owner and target column — one column cannot hold both ends of a link; " +
      'name distinct columns with {foreignKey: "…"} and {targetKey: "…"}');
  }
  return { joinNorm, ownerKey, targetKey };
}

// A directive that reads only part of what the user wrote acted on a
// different program, so extra, missing and wrong-typed args all reject.
function validateDirectiveArgs(def, d) {
  const shape = MODEL_DIRECTIVES[d.name];
  if (shape === undefined) {
    throw modelError(def, '', 'directive',
      "unknown directive '@" + d.name + "' on :model — legal: " +
      Object.keys(MODEL_DIRECTIVES).map((n) => '@' + n).join(', '));
  }
  const args = d.args || [];
  const bad = (why) => {
    throw modelError(def, '', 'directive', '@' + d.name + ': ' + why);
  };
  switch (shape) {
    case 'none':
      if (args.length) bad('takes no arguments');
      break;
    case 'target': {
      if (args.length !== 1 || !args[0] || typeof args[0].target !== 'string') {
        bad('takes exactly one target name');
      }
      // Mixin targets never derive names.
      if (d.name !== 'mixin' && !canonicalTarget(args[0].target)) {
        bad("target '" + args[0].target + "' is not canonical PascalCase — use an uppercase-first, " +
          "alphanumeric name with no consecutive uppercase letters (e.g. 'MdmUser' not 'MDMUser'); " +
          'the derived FK column and accessor names ride the snake_case bijection');
      }
      // `__schema()` is also reached directly (hand-built descriptors), so
      // the runtime holds the compiler's line.
      if (d.name !== 'mixin') {
        for (const [key, kind] of Object.entries(RELATION_ATTRS)) {
          const value = args[0][key];
          if (value === undefined) continue;
          const why = attrValueError(kind, key, value);
          if (why) bad('option ' + why + "; got '" + value + "'");
        }
        if (args[0].through !== undefined && d.name === 'belongsTo') {
          bad("option 'through' is for @hasMany/@hasOne — a @belongsTo holds its key in its own " +
            'row, so it has nothing to read through');
        }
        if (args[0].targetKey !== undefined && args[0].through === undefined) {
          bad("option 'targetKey' names a column on the join model, so it requires 'through'");
        }
      }
      break;
    }
    case 'columns': {
      if (args.length !== 1 || !args[0] || !Array.isArray(args[0].fields) || !args[0].fields.length) {
        bad('takes a non-empty column list');
      }
      break;
    }
    case 'int': {
      if (args.length !== 1 || !args[0] || !Number.isInteger(args[0].value)) {
        bad('takes one integer literal (e.g. @idStart 10001)');
      }
      break;
    }
    case 'name': {
      if (args.length !== 1 || !args[0] || typeof args[0].name !== 'string' || !args[0].name.length) {
        bad('takes one prior table name');
      }
      break;
    }
    case 'field': {
      if (args.length !== 1 || !args[0] || typeof args[0].name !== 'string') {
        bad('takes one property name');
      }
      if (!isCanonicalName(args[0].name)) {
        bad("'" + args[0].name + "' is not canonical camelCase — lowercase-first, alphanumeric, " +
          "no consecutive capitals ('patientId' not 'patientID'); the property, the snapshot key " +
          'and the JSON key all ride the snake_case bijection');
      }
      // Hand-built descriptors may leave the column implicit.
      const column = args[0].column;
      if (column !== undefined) {
        const why = attrValueError('literal', 'column', column);
        if (why) bad('option ' + why + "; got '" + column + "'");
      }
      break;
    }
  }
}

// The migration runner keeps its whole state (history, the '@lock' row,
// the '@op:…' rows) in one table of this name. The runner filters its other names
// itself; naming them here would drag CLI-only vocabulary into a file that
// ships to the browser.
const RUNNER_TABLE_NAMES = new Set(['schema']);

// Attaches the model layer to a freshly-built base norm: directive
// validation, relations, table naming, timestamps / softDelete,
// reserved-name enforcement, hook-name validation and the index-column
// check. Runs inside _normalize(), so every downstream layer (validator,
// ORM plan, DDL plan) sees a fully-validated model.
function finishModelNorm(def, norm) {
  if (!def.name) {
    throw modelError(def, '', 'name', 'a :model needs a name — its table name derives from it');
  }

  const collision = (n, where) => {
    throw modelError(def, n, 'collision', n + ' collides with ' + where);
  };

  // Declared entries only: mixin-included fields may spell
  // createdAt/updatedAt.
  for (const e of def._desc.entries || []) {
    if ((e.tag === 'field' || e.tag === 'method' || e.tag === 'computed' || e.tag === 'derived') &&
        RESERVED.has(e.name)) {
      collision(e.name, 'reserved ORM name');
    }
    if (e.tag === 'hook' && !HOOK_NAMES.has(e.name)) {
      throw modelError(def, e.name, 'hook',
        "unknown lifecycle hook '" + e.name + "' — recognized: " + [...HOOK_NAMES].join(', '));
    }
  }
  for (const [n] of norm.scopes) {
    if (SCOPE_RESERVED.has(n)) collision(n, 'reserved query API name');
  }

  let timestamps = false;
  let softDelete = false;
  let tableWas = null;
  let table = null;
  let primaryKey = null;
  const relations = new Map();
  const seenOnce = new Set();
  for (const d of norm.directives) {
    validateDirectiveArgs(def, d);
    if (ONCE_DIRECTIVES.includes(d.name)) {
      if (seenOnce.has(d.name)) {
        // Same verdict as the compiler.
        throw modelError(def, '', 'directive',
          MODEL_DIRECTIVES[d.name] === 'none'
            ? "duplicate '@" + d.name + "' — declared twice; a :model declares it once"
            : "duplicate '@" + d.name + "' — a :model declares it at most once " +
              '(the second would silently override the first)');
      }
      seenOnce.add(d.name);
    }
    if (d.name === 'times') timestamps = true;
    else if (d.name === 'softDelete') softDelete = true;
    else if (d.name === 'table') table = d.args[0].name;
    else if (d.name === 'tableWas') tableWas = d.args[0].name;
    else if (d.name === 'primary') primaryKey = d.args[0];
    const rel = normalizeDirectiveRelation(def, d);
    if (rel) {
      if (relations.has(rel.accessor)) collision(rel.accessor, 'relation');
      if (norm.fields.has(rel.accessor)) collision(rel.accessor, 'field');
      if (norm.methods.has(rel.accessor)) collision(rel.accessor, 'method');
      if (norm.computed.has(rel.accessor)) collision(rel.accessor, 'computed');
      if (norm.derived.has(rel.accessor)) collision(rel.accessor, 'derived');
      if (norm.hooks.has(rel.accessor)) collision(rel.accessor, 'hook');
      relations.set(rel.accessor, rel);
    }
  }

  // '@primary' on a field line serializes as a field flag, not a directive.
  if (!primaryKey) {
    for (const [n, f] of norm.fields) {
      if (f.primary) { primaryKey = { name: n }; break; }
    }
  }

  norm.relations = relations;
  norm.timestamps = timestamps;
  norm.softDelete = softDelete;
  norm.tableWas = tableWas;
  // The primary key is a PROPERTY and a COLUMN, and `{column:}` lets them
  // differ, as for every declared field.
  norm.primaryKey = primaryKey?.name ?? 'id';
  norm.primaryKeyColumn = primaryKey
    ? (primaryKey.column ?? snakeCase(primaryKey.name))
    : 'id';
  // `@table` is a permanent override (the pluralizer is bypassed);
  // `@tableWas` is a one-time rename signal naming the DEPLOYED table.
  norm.tableName = table ?? tableName(def.name);

  // The runner filters its table out of every diff, so a model claiming
  // it would be silently absent from `plan` and `make`.
  if (RUNNER_TABLE_NAMES.has(norm.tableName)) {
    throw modelError(def, norm.tableName, 'collision',
      "'" + norm.tableName + "' is reserved for the migration runner's own state — " +
      'rename the model, or give it another table with @table');
  }

  // ── surrogate or natural: DECLARING the pk as a field is the switch ─
  //
  //   @primary patientId   undeclared: the runtime's INTEGER surrogate
  //                        (sequence default, RETURNING absorption,
  //                        caller input refused)
  //
  //   @primary mrn         declared with a type: a NATURAL key the caller
  //   mrn! string          supplies, written like any other column
  //
  // No third case: a declared pk with surrogate posture would be a
  // `string` over an INTEGER sequence, and an undeclared natural key has
  // no type. Both declarations are required: a bare `id! integer` with no
  // @primary collides, since it means "I have an id", not "turn off the
  // sequence", and a silent posture flip is unnoticeable at the default name.
  const pkField = primaryKey ? (norm.fields.get(norm.primaryKey) ?? null) : null;
  norm.primaryKeyField = pkField;
  norm.naturalKey = pkField !== null;
  if (!pkField && norm.fields.has(norm.primaryKey)) {
    collision(norm.primaryKey, 'the runtime-managed primary key');
  }
  if (pkField) {
    if (pkField.optional === true || pkField.required !== true) {
      throw modelError(def, norm.primaryKey, 'primary',
        "the primary key '" + norm.primaryKey + "' is declared optional — a row's " +
        'identity is never absent; declare it required (!)');
    }
    if (pkField.array === true) {
      throw modelError(def, norm.primaryKey, 'primary',
        "the primary key '" + norm.primaryKey + "' is declared as an array — a primary key is one value");
    }
    for (const d of norm.directives) {
      if (d.name === 'idStart') {
        throw modelError(def, norm.primaryKey, 'primary',
          "@idStart seeds the sequence behind a runtime-managed primary key, but '" +
          norm.primaryKey + "' is declared as a field, which makes it caller-supplied — " +
          'there is no sequence to seed. Drop @idStart, or drop the field declaration');
      }
    }
  }

  // ── the property ↔ column mapping ───────────────────────────────────
  //
  // One map each way, consulted everywhere: `{column:}` ends the
  // injectivity of name → snake_case, so inlining the derivation at a use
  // site would be wrong. `columnOf` doubles as the column-OWNERSHIP
  // guard: a field whose column equals a belongsTo FK, a directive-managed
  // column (mixin `createdAt` + `@times`) or another field's `{column:}`
  // would otherwise emit duplicate-column DDL that fails only at the
  // database.
  const columnOf = new Map();
  const fieldOf = new Map();
  const ownerOf = new Map();
  const claim = (property, col, owner) => {
    if (fieldOf.has(col)) {
      throw modelError(def, property, 'collision',
        ownerOf.get(col) + ' and ' + owner + " both own column '" + col +
        "' — every table column has exactly one owner");
    }
    // The mirror gate: a `{column:}` field beside a relation deriving the
    // same property would map one property onto two columns.
    const prior = columnOf.get(property);
    if (prior !== undefined) {
      throw modelError(def, property, 'collision',
        ownerOf.get(prior) + ' and ' + owner + " both own property '" + property +
        "' (columns '" + prior + "' and '" + col +
        "') — every property reads exactly one column");
    }
    columnOf.set(property, col);
    fieldOf.set(col, property);
    ownerOf.set(col, owner);
  };
  // A natural key claims its column through the field loop below.
  if (!norm.naturalKey) claim(norm.primaryKey, norm.primaryKeyColumn, 'the primary key');
  for (const [n, f] of norm.fields) {
    // `__schema({…})` takes hand-built descriptors; hold the compiler's line.
    for (const [key, kind] of Object.entries(FIELD_ATTRS)) {
      const value = f.attrs?.[key];
      if (value === undefined) continue;
      const why = attrValueError(kind, key, value);
      if (why) {
        throw modelError(def, n, 'attr',
          "field '" + n + "' option " + why + "; got '" + value + "'");
      }
    }
    claim(n, f.attrs?.column ?? snakeCase(n), "field '" + n + "'");
  }
  for (const [, rel] of relations) {
    if (rel.kind !== 'belongsTo') continue;
    claim(camelCase(rel.foreignKey), rel.foreignKey,
      'the @belongsTo ' + rel.target + ' relation');
  }
  if (timestamps) {
    claim('createdAt', 'created_at', '@times');
    claim('updatedAt', 'updated_at', '@times');
  }
  if (softDelete) claim('deletedAt', 'deleted_at', '@softDelete');
  norm.columnOf = columnOf;
  norm.fieldOf = fieldOf;
  // Properties hydrate and row absorption coerce through coerceTemporal.
  // An array field is a JSON document whatever its element type, so it is
  // excluded; @times / @softDelete columns are datetime by definition.
  const temporalOf = new Map();
  for (const [n, f] of norm.fields) {
    if (f.array !== true && (f.typeName === 'date' || f.typeName === 'datetime')) {
      temporalOf.set(n, f.typeName);
    }
  }
  if (timestamps) {
    temporalOf.set('createdAt', 'datetime');
    temporalOf.set('updatedAt', 'datetime');
  }
  if (softDelete) temporalOf.set('deletedAt', 'datetime');
  norm.temporalOf = temporalOf;
  const known = new Set(fieldOf.keys());
  // The field's own `{column:}` is what the table has; a different one on
  // the directive is two answers to one question.
  if (norm.naturalKey) {
    const fieldColumn = columnOf.get(norm.primaryKey);
    if (primaryKey?.column !== undefined && primaryKey.column !== fieldColumn) {
      throw modelError(def, norm.primaryKey, 'primary',
        "@primaryKey names column '" + primaryKey.column + "' but field '" + norm.primaryKey +
        "' reads column '" + fieldColumn + "' — state the column once, on the field");
    }
    norm.primaryKeyColumn = fieldColumn;
  }

  // @index / @unique are written in FIELD space and resolved through the
  // map, so an index on `name` indexes whatever column `name` reads; an
  // index over an undeclared column is invalid DDL that would otherwise
  // surface only when the SQL runs.
  for (const d of norm.directives) {
    if (d.name !== 'index' && d.name !== 'unique') continue;
    const columns = d.args[0].fields.map((c) => columnFor(norm, c));
    if (new Set(columns).size !== columns.length) {
      throw modelError(def, '', 'index',
        '@' + d.name + ' columns must be distinct after canonicalization: ' +
        columns.join(', '));
    }
    for (let i = 0; i < columns.length; i++) {
      const c = d.args[0].fields[i];
      if (!known.has(columns[i])) {
        throw modelError(def, c, 'index',
          '@' + d.name + ": unknown column '" + c + "' — the table has: " + [...known].sort().join(', '));
      }
    }
  }

  // The canonical column sets every STRUCTURED SQL position validates
  // against. `columns` (every persisted column) serves filters;
  // caller-WRITABLE input keys are a narrower set, owned by the creation
  // paths. `conflictTargets` keeps each exact unique tuple the database
  // can arbitrate (pk, unique fields, @unique indexes).
  norm.columns = known;
  // In write order: declared fields, then belongsTo FKs (no field
  // descriptor; an FK is a scalar id).
  const writes = [];
  for (const [name, field] of norm.fields) writes.push({ name, column: columnOf.get(name), field });
  for (const [, rel] of relations) {
    if (rel.kind === 'belongsTo') writes.push({ name: fieldFor(norm, rel.foreignKey), column: rel.foreignKey, field: null });
  }
  WRITES.set(norm, writes);
  norm.callerWritableColumns = new Set(writes.map((w) => w.column));
  const conflictTargets = [[norm.primaryKeyColumn]];
  for (const [fname, f] of norm.fields) {
    if (f.unique === true) conflictTargets.push([columnOf.get(fname)]);
  }
  for (const d of norm.directives) {
    if (d.name === 'unique') conflictTargets.push(d.args[0].fields.map((c) => columnFor(norm, c)));
  }
  norm.conflictTargets = conflictTargets;
  norm.conflictColumns = new Set(conflictTargets.flat());
  norm.conflictTargetKeys = new Set(conflictTargets.map((tuple) =>
    [...tuple].sort().join('\u0000')));
}

// Eager @scope statics: `User.active()` must work as the very first call;
// the invocation itself triggers normalization and its collision checks.
// Prototype methods win on a name conflict (`in` sees the chain).
function decorateDef(def, desc) {
  def._adapter = desc.adapter
    ? assertAdapter(desc.adapter, "schema :model on: (" + (desc.name || 'anon') + ')')
    : null;
  for (const e of desc.entries || []) {
    if (e.tag !== 'scope' || (e.name in def)) continue;
    const sfn = e.fn;
    Object.defineProperty(def, e.name, {
      enumerable: false, configurable: true,
      value: function (...args) { return invokeScope(def, null, sfn, args); },
    });
  }
}

// A belongsTo FK has its target key's type. An unregistered target is not
// an error here (the relation's own validation says so at query time);
// the INTEGER surrogate answers until the target can say otherwise.
function relationKeyType(rel) {
  const target = SchemaRegistry.get(rel.target);
  if (!target || target.kind !== 'model') return 'integer';
  let targetNorm;
  try { targetNorm = target._normalize(); } catch { return 'integer'; }
  return targetNorm.primaryKeyField?.typeName ?? 'integer';
}

// The full projectable column set: declared fields plus the columns a
// :model manages implicitly (id, @times, @softDelete, belongsTo FKs).
// Algebra operates over THIS set, so a client projection can pick `id` or
// `createdAt`.
function projectableFields(def) {
  const norm = def._normalize();
  const out = new Map(norm.fields);
  const col = (name, typeName, required) => {
    if (!out.has(name)) {
      out.set(name, {
        name, required: !!required, optional: !required,
        typeName, literals: null, array: false,
        coerce: false, coercer: null, constraints: null, transform: null,
      });
    }
  };
  // Fires only for the INTEGER surrogate: `col` never overwrites a
  // natural key's declared field.
  col(norm.primaryKey, 'integer', true);
  if (norm.timestamps) { col('createdAt', 'datetime', true); col('updatedAt', 'datetime', true); }
  if (norm.softDelete) col('deletedAt', 'datetime', false);
  for (const [, rel] of norm.relations) {
    if (rel.kind !== 'belongsTo') continue;
    col(fieldFor(norm, rel.foreignKey), relationKeyType(rel), !rel.optional);
  }
  return out;
}

function jsonSchemaModelColumns(def, properties) {
  const norm = def._normalize();
  if (!norm.naturalKey) properties[norm.primaryKey] = { type: 'integer' };
  for (const [, rel] of norm.relations) {
    if (rel.kind !== 'belongsTo') continue;
    const t = relationKeyType(rel) === 'integer' ? 'integer' : 'string';
    properties[fieldFor(norm, rel.foreignKey)] = rel.optional
      ? { type: [t, 'null'] }
      : { type: t };
  }
  if (norm.timestamps) {
    properties.createdAt = { type: 'string', format: 'date-time' };
    properties.updatedAt = { type: 'string', format: 'date-time' };
  }
  if (norm.softDelete) {
    properties.deletedAt = { type: ['string', 'null'], format: 'date-time' };
  }
}

// ── the adapter (Contract v2) ─────────────────────────────────────────

// Temporal encode/decode lives in ./duckdb.js (one decode seam); this
// runtime never touches the wire: an installed adapter owns that.

// The default adapter when an app installs none, configured from
// RIP_DB_URL (`src/cli/schema.js` advertises this path). It calls the one
// harbor client; a hand-rolled fetch copy drifts (wrong port, discarded
// error text, no timeouts or cancellation).
//
// timeoutMs: 0 means "no client clock; inherit harbor's deployment
// default", not "no deadline". The operator's
// HARBOR_STATEMENT_TIMEOUT_MS is the only layer that can recover a wedged
// pool (harbor's reaper interrupts from its own thread while the cancel
// endpoint needs a free worker); a client clock returns while the
// statement runs on, so an upstream retry manufactures runaways.
//
// The migration runner opts out per statement with `timeoutMs: null`: a
// 200M-row CREATE INDEX takes minutes on a small VM, while a request
// handler past ~30s is already lost.
function defaultAdapter(overrides) {
  return harborAdapter({
    url: overrides?.url,
    // 0 unless the caller asked otherwise; reachable through
    // schema.connect() so an app can set a client deadline at all.
    // `undefined` (no opinion) is not `null` (opt out).
    timeoutMs: overrides?.timeoutMs === undefined ? 0 : overrides.timeoutMs,
  });
}

// The contract's floor, checked at every installation seam so a missing
// query() fails there, not as a raw TypeError inside the first ORM call.
// A near-miss (an object lacking the method) is named distinctly from a
// non-object, so the message says what to add.
// begin() stays optional, checked at the transaction path.
function assertAdapter(a, who) {
  if (!a || (typeof a !== 'object' && typeof a !== 'function')) {
    throw new Error(
      who + ': an adapter must implement query(sql, params) — Adapter Contract v2; got ' +
      (a === null ? 'null' : typeof a) + ', not an adapter object');
  }
  if (typeof a.query !== 'function') {
    const keys = Object.keys(a).slice(0, 8).join(', ') || '(no enumerable keys)';
    throw new Error(
      who + ': the adapter has no query() method — Adapter Contract v2 requires ' +
      'query(sql, params); the object carries: ' + keys);
  }
  return a;
}

let currentAdapter = defaultAdapter();
// Lets the SQL funnel reword connection failures on this never-chosen
// adapter as the configuration problem they are; every explicit adapter
// (setAdapter, connect, on:) lacks it.
currentAdapter.__schemaImplicitDefault = true;

// Read by the CLI pre-flight so a `rip schema` run against nothing fails
// naming the fix, not a connection error.
let adapterExplicit = false;

function __schemaSetAdapter(a) {
  currentAdapter = assertAdapter(a, 'schema.setAdapter()');
  adapterExplicit = true;
}

function adapterConfigured() {
  const env = (typeof process !== 'undefined' && process.env) || {};
  return adapterExplicit || !!env.RIP_DB_URL;
}

// A def's own `on:` adapter, else the process-global one.
function adapterFor(def) {
  return (def && def._adapter) || currentAdapter;
}

// Builds an adapter without installing it (for `schema :model, on:`).
// Harbor authenticates nobody (duckdb.js), so accepting a token would
// read as protection that does not exist.
function connect(opts) {
  const o = typeof opts === 'string' ? { url: opts } : (opts || {});
  if ('token' in o) {
    throw new Error('schema.connect(): harbor takes no token — it authenticates nobody; its socket directory and loopback-only port are the access control');
  }
  for (const k of Object.keys(o)) {
    if (k !== 'url' && k !== 'timeoutMs') throw new Error("schema.connect({url, timeoutMs?}): unknown option '" + k + "'");
  }
  if (!o.url) throw new Error('schema.connect({url, timeoutMs?}): a url is required');
  return defaultAdapter({ url: o.url, timeoutMs: o.timeoutMs });
}

// ── transactions ──────────────────────────────────────────────────────
//
// `schema.transaction! -> …` propagates ambiently (AsyncLocalStorage):
// every ORM call inside the block routes through the transaction's handle,
// so model code is unchanged. Block throws → ROLLBACK + afterRollback
// hooks; returns → COMMIT + afterCommit hooks. A nested call on the SAME adapter
// joins; a different adapter is independent (cross-adapter atomicity is
// impossible and the runtime never pretends otherwise).
//
// The singleton initializes through a MEMOIZED PROMISE so concurrent
// cold-start transactions share one AsyncLocalStorage; a per-caller
// `new ALS()` would let the second overwrite the first's instance and
// silently route its statements to autocommit. A host without
// node:async_hooks rejects at every attempt (the rejected promise is the memo).
let txALS = null;
let txALSInit = null;

function txALSGet() {
  if (!txALSInit) {
    txALSInit = (async () => {
      let ALS = null;
      let importError = null;
      try {
        ({ AsyncLocalStorage: ALS } = await import('node:async_hooks'));
      } catch (e) {
        importError = e;
      }
      if (!ALS) {
        const err = new Error(
          'schema.transaction() needs AsyncLocalStorage (node:async_hooks), which this host does not ' +
          'provide — ambient transactions are unavailable here (browsers have no async context to pin ' +
          'a connection to). Run transactional code on Bun or Node.');
        if (importError) err.cause = importError;
        throw err;
      }
      txALS = new ALS();
      return txALS;
    })();
  }
  return txALSInit;
}

function txStore(adapter) {
  if (!txALS) return null;
  const map = txALS.getStore();
  return (map && map.get(adapter)) || null;
}

// The single SQL funnel; constraint violations become structured SchemaErrors.
async function runSQL(def, sql, params, opts) {
  const adapter = adapterFor(def);
  const tx = txStore(adapter);
  try {
    return await (tx ? tx.handle.query(sql, params, opts) : adapter.query(sql, params, opts));
  } catch (e) {
    // On the never-configured default, a connection failure is a
    // configuration problem: name the fix.
    const env = (typeof process !== 'undefined' && process.env) || {};
    if (e?.name === 'ConnectionError' && adapter.__schemaImplicitDefault === true && !env.RIP_DB_URL) {
      const err = new Error(
        'schema: no database is configured — nothing installed an adapter and RIP_DB_URL is unset, ' +
        'so this statement dialed the default duckdb-harbor endpoint. Call schema.setAdapter(adapter) ' +
        'or schema.setAdapter(schema.connect({url})), or set RIP_DB_URL. ' +
        '(' + (e.message || String(e)) + ')');
      err.cause = e;
      throw err;
    }
    throw translateDBError(e, def);
  }
}

// The default on the second parameter is load-bearing for TYPES: without
// it TypeScript infers arity 2 and reports TS2554 on `schema.transaction! ->`.
/**
 * @param {Record<string, any>|Function} optsOrFn
 * @param {Function} [maybeFn]
 */
async function transaction(optsOrFn, maybeFn = undefined) {
  const fn = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
  const opts = typeof optsOrFn === 'function' ? {} : (optsOrFn || {});
  if (typeof fn !== 'function') {
    throw new Error('schema.transaction(fn): expected a function (got ' + typeof fn + ')');
  }
  const adapter = opts.on ? assertAdapter(opts.on, 'schema.transaction(on:)') : currentAdapter;

  if (txStore(adapter)) return fn();

  if (typeof adapter.begin !== 'function') {
    throw new Error(
      'schema.transaction(): the configured adapter does not support transactions ' +
      '(no begin() method; see Adapter Contract v2). Install an adapter with begin().');
  }
  const als = await txALSGet();

  const handle = await adapter.begin(opts);
  // `after` collects {def, inst, restore} for writes on models declaring
  // afterCommit / afterRollback; `restore` is what a ROLLBACK puts back.
  const store = { adapter, handle, after: [] };
  // Other adapters' ambient contexts stay visible; only this slot is rebound.
  const nextMap = new Map(als.getStore() || []);
  nextMap.set(adapter, store);
  let result;
  try {
    result = await als.run(nextMap, fn);
  } catch (err) {
    try { await handle.rollback(); } catch {}
    // Restore BEFORE the hooks so afterRollback observes truth.
    rollbackTxState(store);
    try {
      await flushTxHooks(store, 'afterRollback');
    } catch (hookErr) {
      // The block's error stays the outcome; the hook error rides its cause chain.
      attachCause(err, hookErr);
    }
    throw err;
  }
  try {
    await handle.commit();
  } catch (e) {
    // The outcome is UNKNOWN (durable-but-unacknowledged, or discarded).
    // Neither hook family runs, as each would assert an unobserved outcome,
    // and instance state is NOT restored: un-persisting rows that may exist
    // would be a different lie. The caller must verify the rows before
    // retrying.
    const models = [...new Set(store.after.map((entry) => entry.def.name || '(anonymous model)'))];
    const err = new Error(
      'schema: COMMIT failed — the transaction outcome is indeterminate: the writes' +
      (models.length ? ' to ' + models.join(', ') : '') +
      ' may or may not have been applied. Neither afterCommit nor afterRollback hooks ran; ' +
      'verify the rows before retrying. (' + ((e && e.message) || String(e)) + ')');
    err.cause = e;
    throw err;
  }
  // Runs OUTSIDE the transaction: exceptions propagate but cannot roll back.
  await flushTxHooks(store, 'afterCommit');
  return result;
}

// DuckDB answers a bulk UPDATE/DELETE with a one-row result whose single
// `Count` column carries the affected rows, so the envelope's `rowCount`
// is 1 even when nothing matched. That Count shape is the one AFFIRMATIVE
// affected-rows answer: `rowCount` counts RESULT rows, and a mutation
// without RETURNING legitimately answers an empty set, so a bare
// `rowCount: 0` means "the adapter did not say". Only an affirmed 0 proves
// a row gone to save/destroy/restore. Harbor sends integers past 2^53-1 as
// strings, so coerce rather than return a type that depends on magnitude.
function affirmedRowCount(res) {
  const cols = res?.columns;
  const data = res?.data;
  if (Array.isArray(cols) && cols.length === 1 && Array.isArray(data) && data.length === 1) {
    const name = String(cols[0]?.name ?? cols[0] ?? '');
    if (name.toLowerCase() === 'count') {
      const n = data[0]?.[0];
      if (typeof n === 'number') return n;
      if (typeof n === 'bigint' || typeof n === 'string') return Number(n);
    }
  }
  return null;
}

function affectedRows(res) {
  const affirmed = affirmedRowCount(res);
  if (affirmed !== null) return affirmed;
  return res?.rowCount ?? res?.rows ?? null;
}

// An instance write that affirmed ZERO rows: the row is GONE (deleted or
// re-keyed), not "no change", so the instance stops claiming persistence.
function staleRowError(def, api, pk, identity) {
  return new SchemaError([{
    field: pk,
    error: 'stale',
    message: 'schema: ' + api + ' on ' + (def.name || 'model') + ' ' + pk + '=' + String(identity) +
      ' matched no row — the row no longer exists (stale instance); _persisted is now false',
  }], def.name, def.kind);
}

function assertLanded(def, inst, res, api, identity) {
  if (affirmedRowCount(res) !== 0) return;
  inst._persisted = false;
  throw staleRowError(def, api, def._normalize().primaryKey, identity);
}

// DuckDB's UPDATE and DELETE accept only a WHERE. Dropping limit/offset/
// order would let a caller who scoped a bulk mutation to one row mutate
// every matching row, so refuse rather than widen.
function assertWhereOnly(rel, method) {
  const ignored = [];
  if (rel._limit != null) ignored.push('limit');
  if (rel._offset != null) ignored.push('offset');
  if (rel._order != null) ignored.push('order');
  if (!ignored.length) return;
  throw new Error(
    `${method}() cannot honor ${ignored.join(', ')} — DuckDB's UPDATE and DELETE accept only a WHERE. ` +
    `Narrow the condition, or read the rows first and mutate them by primary key.`);
}

// The mirror of adoptTransaction: lets the other tier join a transaction
// we opened instead of committing on another connection.
function txHandle(adapter) {
  const store = txStore(adapter);
  return store ? store.handle : null;
}

// Bind an ALREADY-OPEN handle as this adapter's ambient transaction for
// `fn`. A transaction opened by the other tier (rip/db's `transaction`) is
// invisible to `runSQL`, so without this a model write inside it would
// autocommit and survive that transaction's rollback.
//
// The caller owns begin/commit/rollback; `fn` is handed a `settle` it
// calls once the commit or rollback has landed, so afterCommit never
// fires ahead of its COMMIT.
async function adoptTransaction(adapter, handle, fn) {
  const als = await txALSGet();
  const store = { adapter, handle, after: [] };
  const next = new Map(als.getStore() || []);
  next.set(adapter, store);
  return als.run(next, () => fn(async (outcome) => {
    // The transaction is over: unbind the slot before any hook runs, as
    // the native path does. A bound slot would route hook statements to
    // the dead handle and let the flush queue grow without bound.
    next.delete(adapter);
    if (outcome === 'afterRollback') rollbackTxState(store);
    return flushTxHooks(store, outcome);
  }));
}

// Flushes a SNAPSHOT of the queue. Both transaction paths unbind the
// adapter's ambient slot first, so an entry cannot arrive mid-flush (a
// hook's own writes autocommit); the snapshot keeps the flush finite
// against a store something still appends to. Dedupes by instance (a row saved twice
// gets one callback). One throwing hook must not cancel the rest; failures
// rethrow after the flush (several aggregate).
async function flushTxHooks(store, hookName) {
  const entries = store.after.slice();
  const seen = new Set();
  const failures = [];
  for (const entry of entries) {
    if (seen.has(entry.inst)) continue;
    seen.add(entry.inst);
    try {
      await runHook(entry.def, entry.inst, hookName);
    } catch (e) {
      failures.push(e);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures,
      'schema: ' + failures.length + ' ' + hookName + ' hooks threw');
  }
}

// The instance state a ROLLBACK must put back, captured by each write
// BEFORE it changes anything and carried on its queue entry.
function txRestorePoint(norm, inst) {
  return {
    persisted: inst._persisted,
    snapshot: inst._snapshot,
    pkValue: inst[norm.primaryKey],
  };
}

// Each instance returns to the state captured at its FIRST in-tx write
// (entries are chronological), so afterRollback hooks never observe a
// revoked id or snapshot. An instance created in the transaction returns
// to _persisted=false with no pk, so a later save() re-INSERTs.
function rollbackTxState(store) {
  const seen = new Set();
  for (const entry of store.after) {
    if (seen.has(entry.inst) || !entry.restore) continue;
    seen.add(entry.inst);
    const { def, inst, restore } = entry;
    inst._persisted = restore.persisted;
    inst._snapshot = restore.snapshot;
    const pk = def._normalize().primaryKey;
    if (restore.pkValue === undefined) {
      if (pk in inst) delete inst[pk];
    } else {
      inst[pk] = restore.pkValue;
    }
  }
}

// Append `extra` at the first free `cause` link, bounded against
// pathological chains. A non-Error throw has no cause slot.
function attachCause(err, extra) {
  let node = err;
  for (let hops = 0; hops < 16 && node instanceof Error; hops++) {
    if (node.cause === undefined) {
      try { node.cause = extra; } catch {}
      return;
    }
    node = node.cause;
  }
}

// Queues an instance's commit-time hooks on the ambient transaction for
// ITS adapter, with the pre-write state a rollback restores. Returns
// false when no transaction is open: the caller fires afterCommit
// immediately, since the statement is the commit.
function enqueueTxHook(def, inst, restorePoint) {
  const tx = txStore(adapterFor(def));
  if (!tx) return false;
  tx.after.push({ def, inst, restore: restorePoint });
  return true;
}

// ── constraint-violation translation ──────────────────────────────────
//
// A recognizable DB constraint violation becomes a SchemaError, so a
// UNIQUE failure is structured like a validator failure; the original
// rides as `.cause`. Recognition is message-pattern based (DuckDB shapes).
// There are no pre-write uniqueness SELECTs: they race.
function translateDBError(e, def) {
  const msg = (e && e.message) || '';
  // A NOT NULL failure names the COLUMN, which `{column:}` makes differ
  // from the field name. This runs inside a catch, so normalization
  // failing falls back to the derived name.
  let norm = null;
  try { norm = def && def.kind === 'model' ? def._normalize() : null; } catch { norm = null; }
  const issue = constraintIssue(msg, norm);
  if (!issue) return e;
  const err = new SchemaError([issue], def ? def.name : null, def ? def.kind : null);
  err.cause = e;
  return err;
}

// A column when the model knows the name as one, the plain derivation
// otherwise: the unique pattern yields an INDEX name, which no mapping covers.
function constraintName(raw, norm) {
  return norm ? fieldFor(norm, raw) : camelCase(raw);
}

function constraintIssue(msg, norm) {
  const nameOf = (raw) => constraintName(raw, norm);
  let m;
  m = msg.match(/[Dd]uplicate key "([A-Za-z0-9_]+):[^"]*" violates (?:unique|primary key) constraint/);
  if (m || /violates unique constraint/i.test(msg)) {
    const field = m ? nameOf(m[1]) : '';
    return { field, error: 'unique', message: (field || 'value') + ' already taken' };
  }
  m = msg.match(/NOT NULL constraint failed:\s*(?:[A-Za-z0-9_]+\.)?([A-Za-z0-9_]+)/i);
  if (m) {
    const field = nameOf(m[1]);
    return { field, error: 'required', message: field + ' is required' };
  }
  if (/[Vv]iolates foreign key constraint/.test(msg)) {
    m = msg.match(/"([A-Za-z0-9_]+):[^"]*"/);
    const field = m ? nameOf(m[1]) : '';
    return { field, error: 'reference', message: (field || 'reference') + ' refers to a missing or still-referenced record' };
  }
  if (/CHECK constraint failed/i.test(msg)) {
    return { field: '', error: 'check', message: msg };
  }
  return null;
}

// ── the query builder ─────────────────────────────────────────────────

// Runs a scope body with `this` bound to a query builder (fresh from a
// model static, the existing one when chained). A body returning anything
// but the builder falls back to the builder, so
// a stray trailing expression never breaks a chain.
function invokeScope(def, builder, fn, args) {
  const q = builder || new SchemaQuery(def);
  const out = fn.apply(q, args);
  return out instanceof SchemaQuery ? out : q;
}

class SchemaQuery {
  constructor(def) {
    this._def = def;
    this._clauses = [];
    this._params = [];
    this._limit = null;
    this._offset = null;
    this._order = null;
    this._includes = [];
    this._unscoped = false;
    this._defaultScopeApplied = false;
    // 'live' | 'all' (.withDeleted) | 'deleted' (.onlyDeleted)
    this._deleted = 'live';
    // Builder method names win on collision (normalize rejects those anyway).
    const scopes = def._normalize().scopes;
    if (scopes && scopes.size) {
      for (const [sname, sfn] of scopes) {
        if (!(sname in this)) {
          Object.defineProperty(this, sname, {
            enumerable: false, configurable: true,
            value: (...args) => invokeScope(def, this, sfn, args),
          });
        }
      }
    }
  }
  where(cond, ...params) {
    // The O4-trusted overload covers the SQL's content, not its composition:
    // clauses join with AND, so an unparenthesized top-level OR would
    // swallow the soft-delete filter and @defaultScope beside it.
    if (typeof cond === 'string') {
      this._clauses.push('(' + cond + ')');
      this._params.push(...params);
    } else if (cond && typeof cond === 'object') {
      const norm = this._def._normalize();
      for (const [k, v] of Object.entries(cond)) {
        const column = columnFor(norm, k);
        const col = callerColumn(norm, k, norm.columns, 'where() key');
        const field = norm.fields.get(fieldFor(norm, column));
        const opaque = !!field &&
          (field.array === true || isDocument(field));
        if (v === undefined) {
          // IS NULL here would turn `where(title: params.title)` with a
          // missing param into a silent empty result.
          throw new Error("schema: where() value for '" + k + "' is undefined — an absent " +
            'value cannot filter; pass null to match IS NULL, or omit the key');
        }
        if (v === null) {
          this._clauses.push(col + ' IS NULL');
        } else if (Array.isArray(v)) {
          // `IN ()` is a syntax error at the database.
          if (v.length === 0) {
            this._clauses.push('1 = 0');
          } else {
            this._clauses.push(col + ' IN (' + v.map(() => '?').join(', ') + ')');
            this._params.push(...v);
          }
        } else if (v instanceof RegExp) {
          // A real regexp_matches, never a lossy LIKE translation. Only the
          // semantic flags (i, m, s) carry; g, y, u, d do not apply to a
          // boolean match.
          const options = [...v.flags].filter((f) => 'ims'.includes(f)).join('');
          if (options !== '') {
            this._clauses.push('regexp_matches(' + col + ', ?, ?)');
            this._params.push(v.source, options);
          } else {
            this._clauses.push('regexp_matches(' + col + ', ?)');
            this._params.push(v.source);
          }
        } else if (isPlainObject(v) && !opaque) {
          const ops = Object.keys(v);
          if (ops.length === 0) {
            throw new Error("schema: where() on '" + k + "' got an empty operator object — " +
              'name an operator (' + [...WHERE_OPS.keys()].join(', ') + ') or pass a value');
          }
          // Several operators on one field read as AND ({gte, lt} is a range).
          for (const name of ops) {
            const op = WHERE_OPS.get(name);
            if (!op) {
              throw new Error("schema: unknown where() operator '" + name + "' on '" + k +
                "' — known operators: " + [...WHERE_OPS.keys()].join(', '));
            }
            this._clauses.push(op(col, v[name], this._params, k));
          }
        } else {
          this._clauses.push(col + ' = ?');
          this._params.push(v);
        }
      }
    } else {
      // Anything else (a number, null, a boolean) is a dropped filter, and a
      // dropped filter widens whatever runs next: `where(user.id).deleteAll()`
      // (missing the `{id: …}` wrapper) would delete every row.
      throw new Error('schema: where() takes a conditions object or SQL text with params; got ' +
        (cond === null ? 'null' : typeof cond) +
        (typeof cond === 'number' || typeof cond === 'bigint'
          ? ' — a primary-key lookup is find(pk), or spell the filter {id: …}' : ''));
    }
    return this;
  }
  limit(n) { this._limit = pageInt(n, 'limit'); return this; }
  offset(n) { this._offset = pageInt(n, 'offset'); return this; }
  order(spec) {
    // The string form is the O4-trusted overload, spliced verbatim. The
    // structured forms (`{createdAt: 'desc'}`, or an array of them when one
    // object's key order will not do) resolve and quote every identifier, so a request-
    // derived sort key never reaches ORDER BY unchecked.
    if (typeof spec === 'string') {
      this._order = spec;
      return this;
    }
    const entries = Array.isArray(spec) ? spec : [spec];
    const norm = this._def._normalize();
    const parts = [];
    for (const entry of entries) {
      if (!isPlainObject(entry)) {
        throw new Error('schema: order(spec) accepts a trusted SQL string, a {field: direction} ' +
          'object, or an array of them; got ' + (entry === null ? 'null' : typeof entry));
      }
      for (const [k, dir] of Object.entries(entry)) {
        parts.push(callerColumn(norm, k, norm.columns, 'order() key') +
          ' ' + orderDir(dir, k));
      }
    }
    if (parts.length === 0) {
      throw new Error('schema: order(spec) named no columns to sort by');
    }
    this._order = parts.join(', ');
    return this;
  }
  orderBy(spec) { return this.order(spec); }
  includes(...specs) {
    this._includes.push(...normalizeIncludes(specs));
    return this;
  }
  withDeleted() { this._deleted = 'all'; return this; }
  onlyDeleted() { this._deleted = 'deleted'; return this; }
  unscoped() { this._unscoped = true; return this; }
  // Lazy, at terminal time, so .unscoped() works anywhere in the chain and
  // the default's clauses never double-apply.
  _applyDefaultScope() {
    if (this._unscoped || this._defaultScopeApplied) return;
    this._defaultScopeApplied = true;
    const fn = this._def._normalize().defaultScope;
    if (fn) fn.call(this);
  }
  _whereParts(norm) {
    const where = [...this._clauses];
    if (norm.softDelete) {
      if (this._deleted === 'live') where.push('"deleted_at" IS NULL');
      else if (this._deleted === 'deleted') where.push('"deleted_at" IS NOT NULL');
    }
    return where;
  }
  _buildSQL() {
    const n = this._def._normalize();
    const parts = ['SELECT * FROM ' + quoteIdent(n.tableName, null, 'table')];
    const where = this._whereParts(n);
    if (where.length) parts.push('WHERE ' + where.join(' AND '));
    if (this._order) parts.push('ORDER BY ' + this._order);
    if (this._limit != null) parts.push('LIMIT ' + this._limit);
    if (this._offset != null) parts.push('OFFSET ' + this._offset);
    return parts.join(' ');
  }
  async all() {
    this._applyDefaultScope();
    if (this._includes.length) validateIncludes(this._def, this._includes);
    const sql = this._buildSQL();
    const res = await runSQL(this._def, sql, this._params);
    const instances = (res.data || []).map((row) => this._def._hydrate(res.columns, row));
    // Eager loading: batched second queries that fill the relation memos;
    // never changes the root result set.
    if (this._includes.length && instances.length) {
      await preload(this._def, instances, this._includes);
    }
    return instances;
  }
  async first() {
    this._limit = 1;
    const arr = await this.all();
    return arr[0] || null;
  }
  async count() {
    this._applyDefaultScope();
    const n = this._def._normalize();
    const parts = ['SELECT COUNT(*) FROM ' + quoteIdent(n.tableName, null, 'table')];
    const where = this._whereParts(n);
    if (where.length) parts.push('WHERE ' + where.join(' AND '));
    const res = await runSQL(this._def, parts.join(' '), this._params);
    return res.data?.[0]?.[0] || 0;
  }
  // The bulk path: bypasses validation and per-instance hooks.
  async updateAll(values) {
    assertWhereOnly(this, 'updateAll');
    this._applyDefaultScope();
    const n = this._def._normalize();
    const keys = values && typeof values === 'object' ? Object.keys(values) : [];
    // Must not synthesize an UPDATE containing only the timestamp column.
    if (!keys.length) return 0;
    const sets = [];
    const params = [];
    for (const k of keys) {
      const column = columnFor(n, k);
      const field = n.fields.get(fieldFor(n, column));
      const quoted = callerColumn(n, k, n.callerWritableColumns, 'updateAll() key');
      sets.push(quoted + ' = ' + placeholderFor(field));
      params.push(serialize(values[k], field));
    }
    if (n.timestamps) {
      sets.push('"updated_at" = ?');
      params.push(new Date());
    }
    const where = this._whereParts(n);
    let sql = 'UPDATE ' + quoteIdent(n.tableName, null, 'table') + ' SET ' + sets.join(', ');
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    const res = await runSQL(this._def, sql, [...params, ...this._params]);
    return affectedRows(res);
  }
  // The bulk path: soft-delete aware (UPDATE deleted_at, else real
  // DELETE); bypasses per-instance hooks.
  async deleteAll() {
    assertWhereOnly(this, 'deleteAll');
    this._applyDefaultScope();
    const n = this._def._normalize();
    const where = this._whereParts(n);
    let sql, params;
    if (n.softDelete && this._deleted === 'live') {
      sql = 'UPDATE ' + quoteIdent(n.tableName, null, 'table') + ' SET "deleted_at" = ?';
      params = [new Date(), ...this._params];
    } else {
      sql = 'DELETE FROM ' + quoteIdent(n.tableName, null, 'table');
      params = this._params;
    }
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    const res = await runSQL(this._def, sql, params);
    return affectedRows(res);
  }
}

// ── eager loading ─────────────────────────────────────────────────────

// Normalizes .includes arguments into [{name, children}] trees: strings,
// symbols, arrays and nested maps to any depth.
function normalizeIncludes(specs) {
  const out = [];
  for (const s of specs) {
    if (s == null) continue;
    if (typeof s === 'symbol') out.push({ name: Symbol.keyFor(s) || s.description, children: [] });
    else if (typeof s === 'string') out.push({ name: s, children: [] });
    else if (Array.isArray(s)) out.push(...normalizeIncludes(s));
    else if (typeof s === 'object') {
      for (const [k, v] of Object.entries(s)) {
        out.push({ name: k, children: normalizeIncludes([v]) });
      }
    }
  }
  return out;
}

function validateIncludes(def, specs) {
  const norm = def._normalize();
  for (const spec of specs) {
    const rel = norm.relations.get(spec.name);
    if (!rel) {
      throw new Error(
        "schema: includes('" + spec.name + "') — no such relation on " + (def.name || 'model') +
        '. Declared relations: ' + ([...norm.relations.keys()].join(', ') || '(none)'));
    }
    const target = SchemaRegistry.get(rel.target);
    if (!target) throw new Error('schema: unknown relation target "' + rel.target + '" from ' + (def.name || 'anon'));
    validateRelationTarget(def, rel, target);
    if (spec.children.length) validateIncludes(target, spec.children);
  }
}

function validateRelationTarget(def, rel, target) {
  const targetNorm = target._normalize();
  if (!(targetNorm.columns instanceof Set)) {
    throw new Error(
      'schema: relation ' + (def.name || 'model') + '.' + rel.accessor +
      ' targets ' + rel.target + ', which is not a persisted :model');
  }
  if (rel.kind === 'belongsTo') {
    quoteIdent(targetNorm.primaryKeyColumn, targetNorm.columns, 'relation primary key');
  } else if (rel.through) {
    // Resolving the join model's keys is the whole check.
    quoteIdent(targetNorm.primaryKeyColumn, targetNorm.columns, 'relation primary key');
    throughKeys(def, rel, joinModel(def, rel));
  } else {
    quoteIdent(rel.foreignKey, targetNorm.columns, 'relation key');
  }
  return targetNorm;
}

function joinModel(def, rel) {
  const join = SchemaRegistry.get(rel.through);
  if (!join) {
    throw new Error('schema: unknown join model "' + rel.through + '" for relation ' +
      (def.name || 'anon') + '.' + rel.accessor);
  }
  return join;
}

// Owner identities in, one `[ownerIdentity, targetIdentity]` pair per join
// row out. Deliberately NOT a JOIN: no row duplicates and no join-table
// columns leak into target instances.
async function throughPairs(def, rel, join, keys, identities) {
  if (!identities.length) return [];
  // Both halves of a set() diff must see the same rows, so the join
  // model's @defaultScope and @softDelete apply here as in the unlink.
  const scoped = new SchemaQuery(join);
  scoped._applyDefaultScope();
  const where = [
    quoteIdent(keys.ownerKey, keys.joinNorm.columns, 'through owner key') +
      ' IN (' + identities.map(() => '?').join(', ') + ')',
    ...scoped._whereParts(keys.joinNorm),
  ];
  const sql = 'SELECT ' + quoteIdent(keys.ownerKey, keys.joinNorm.columns, 'through owner key') +
    ', ' + quoteIdent(keys.targetKey, keys.joinNorm.columns, 'through target key') +
    ' FROM ' + quoteIdent(keys.joinNorm.tableName, null, 'table') +
    ' WHERE ' + where.join(' AND ');
  const res = await runSQL(join, sql, [...identities, ...scoped._params]);
  return (res.data || []).filter((row) => row[1] != null);
}

// Batched preload: one query per relation per nesting level (WHERE fk IN
// (…)), never JOINs, so no row duplication and uniform across relation
// kinds. Results land in the relation memo, so accessors resolve from
// cache with no query.
async function preload(def, instances, specs) {
  if (!instances.length || !specs.length) return;
  const norm = def._normalize();
  for (const spec of specs) {
    const rel = norm.relations.get(spec.name);
    if (!rel) {
      throw new Error(
        "schema: includes('" + spec.name + "') — no such relation on " + (def.name || 'model') +
        '. Declared relations: ' + ([...norm.relations.keys()].join(', ') || '(none)'));
    }
    const target = SchemaRegistry.get(rel.target);
    if (!target) throw new Error('schema: unknown relation target "' + rel.target + '" from ' + (def.name || 'anon'));
    const targetNorm = validateRelationTarget(def, rel, target);
    const children = [];
    // The belongsTo and through paths can hand many owners the same child;
    // a Set avoids an O(owners x targets) scan. hasMany grouping already
    // yields each row once.
    const seen = new Set();
    const collect = (r) => { if (!seen.has(r)) { seen.add(r); children.push(r); } };
    // Captured before any await: a reload/absorption bumps the generation
    // and a mutable FK can change identity, either of which makes this
    // result ineligible for memoization.
    const requests = new Map();
    for (const inst of instances) {
      requests.set(inst, {
        generation: inst._relGeneration,
        identity: relationIdentity(def, inst, rel),
      });
    }
    const current = (inst, request) =>
      inst._relGeneration === request.generation &&
      sameValue(relationIdentity(def, inst, rel), request.identity);
    if (rel.kind === 'belongsTo') {
      const ids = [...new Set(
        [...requests.values()].map((request) => request.identity).filter((v) => v != null),
      )];
      const rows = ids.length ? await target.findMany(ids) : [];
      const pk = targetNorm.primaryKey;
      const byId = new Map(rows.map((r) => [r[pk], r]));
      for (const inst of instances) {
        const request = requests.get(inst);
        if (!current(inst, request)) continue;
        const v = request.identity != null ? (byId.get(request.identity) ?? null) : null;
        relMemoSet(inst, spec.name, request.identity, v);
        if (v) collect(v);
      }
    } else if (rel.through) {
      // Three steps, all set-based: the join rows for every owner at once,
      // then the distinct targets in one findMany, then group.
      const join = joinModel(def, rel);
      const keys = throughKeys(def, rel, join);
      const ids = [...new Set([...requests.values()].map((r) => r.identity).filter((v) => v != null))];
      const pairs = await throughPairs(def, rel, join, keys, ids);
      const targetIds = [...new Set(pairs.map((p) => p[1]))];
      const rows = targetIds.length ? await target.findMany(targetIds) : [];
      const byId = new Map(rows.map((r) => [r[targetNorm.primaryKey], r]));
      const groups = new Map();
      for (const [ownerId, targetId] of pairs) {
        const r = byId.get(targetId);
        if (!r) continue; // a dangling join row names no target
        if (!groups.has(ownerId)) groups.set(ownerId, []);
        groups.get(ownerId).push(r);
        collect(r);
      }
      for (const inst of instances) {
        const request = requests.get(inst);
        if (!current(inst, request)) continue;
        const g = groups.get(request.identity) || [];
        relMemoSet(inst, spec.name, request.identity,
          rel.kind === 'hasOne' ? (g[0] ?? null) : g);
      }
    } else {
      const fkCamel = fieldFor(targetNorm, rel.foreignKey);
      const ids = [...new Set([...requests.values()].map((request) => request.identity))];
      let rows = [];
      if (ids.length) {
        rows = await new SchemaQuery(target)
          .where(quoteIdent(rel.foreignKey, targetNorm.columns, 'relation key') + ' IN (' + ids.map(() => '?').join(', ') + ')', ...ids)
          .all();
      }
      const groups = new Map();
      for (const r of rows) {
        const k = r[fkCamel];
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
        children.push(r);
      }
      for (const inst of instances) {
        const request = requests.get(inst);
        if (!current(inst, request)) continue;
        const g = groups.get(request.identity) || [];
        relMemoSet(
          inst, spec.name, request.identity,
          rel.kind === 'hasOne' ? (g[0] ?? null) : g);
      }
    }
    if (spec.children.length) await preload(target, children, spec.children);
  }
}

// ── writing a `through` relation ──────────────────────────────────────
//
// The link is a ROW, so linking and unlinking go THROUGH the join model's
// `insertMany` and `deleteAll`: they validate rows, respect its fields,
// defaults, `@times` and `@softDelete`, and a join model with required
// columns takes them as `attrs`. Hooks are skipped (insertMany's bulk-path
// contract); a join row needing hooks should be created directly.

// The pieces every write needs: the join model, its two columns, the
// owner's identity, and the target identities being named.
function throughPlan(def, inst, rel, acc, items, api) {
  const join = joinModel(def, rel);
  const keys = throughKeys(def, rel, join);
  const identity = persistedIdentity(def, inst, api);
  const list = items == null ? [] : (Array.isArray(items) ? items : [items]);
  const targetNorm = SchemaRegistry.get(rel.target)?._normalize();
  const targetIds = list.map((item, i) => {
    if (item !== null && typeof item === 'object') {
      const pk = targetNorm ? targetNorm.primaryKey : 'id';
      const v = item[pk];
      if (v == null) {
        throw new Error('schema: ' + api + ' received an unsaved ' + rel.target +
          ' at [' + i + '] — it has no ' + pk + ' to link to; save it first');
      }
      return v;
    }
    if (item == null) {
      throw new Error('schema: ' + api + ' received ' + String(item) + ' at [' + i + ']');
    }
    return item;
  });
  return { join, keys, identity, targetIds: [...new Set(targetIds)] };
}

// The target identities this owner is already linked to.
async function throughLinked(def, rel, plan) {
  const pairs = await throughPairs(def, rel, plan.join, plan.keys, [plan.identity]);
  return new Set(pairs.map((p) => p[1]));
}

// Every write invalidates the memo: the relation's value changed. The
// write landed in the JOIN TABLE, so sibling relations reading through
// the same join model clear along with the writer's own memo entry.
function throughInvalidate(def, inst, rel, acc) {
  inst._relGeneration++;
  if (!inst._relMemo) return;
  inst._relMemo.delete(acc);
  for (const [sibling, r] of def._normalize().relations) {
    if (r.through === rel.through) inst._relMemo.delete(sibling);
  }
}

// Linking something already linked is a no-op: duplicate join rows would
// read back as duplicate targets.
//
// The check-then-insert awaits between its halves, so two concurrent adds
// of one tuple can both read "not linked". With a unique pair index on the
// join table (the deployment-side recommendation), the loser's unique
// violation MEANS "already linked": the loop re-reads and retries only
// what is still missing. Without that index the race stands; closing it
// is a DDL decision no JS-side guard can make across processes.
async function throughAdd(def, inst, rel, acc, items, attrs) {
  const api = 'add' + acc[0].toUpperCase() + acc.slice(1) + '()';
  const plan = throughPlan(def, inst, rel, acc, items, api);
  if (!plan.targetIds.length) return 0;
  const linked = await throughLinked(def, rel, plan);
  const fresh = plan.targetIds.filter((id) => !linked.has(id));
  if (!fresh.length) return 0;
  const joinNorm = plan.keys.joinNorm;
  const ownerField = fieldFor(joinNorm, plan.keys.ownerKey);
  const targetField = fieldFor(joinNorm, plan.keys.targetKey);
  if (attrs != null && !isPlainObject(attrs)) {
    throw new Error('schema: ' + api + ' attrs must be a plain object of ' + rel.through +
      ' columns; got ' + (attrs === null ? 'null' : typeof attrs));
  }
  const joinRow = (id) => ({
    ...(attrs || {}),
    [ownerField]: plan.identity,
    [targetField]: id,
  });
  let added = 0;
  let toLink = fresh;
  try {
    while (toLink.length) {
      try {
        await plan.join.insertMany(toLink.map(joinRow));
        added += toLink.length;
        break;
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        // insertMany is one statement, so nothing landed. A shrunken missing
        // set proves this race; no shrink means another unique constraint
        // (an attrs column, say) tripped, and that rethrows.
        const nowLinked = await throughLinked(def, rel, plan);
        const missing = toLink.filter((id) => !nowLinked.has(id));
        if (missing.length === toLink.length) throw e;
        toLink = missing;
      }
    }
  } finally {
    // Even a raced no-op learned the join rows changed under it.
    throughInvalidate(def, inst, rel, acc);
  }
  return added;
}

// A translated DB unique violation (constraintIssue's 'unique'
// classification): the shape addX's race handling keys on.
function isUniqueViolation(e) {
  return e instanceof SchemaError && Array.isArray(e.issues) &&
    e.issues.some((issue) => issue.error === 'unique');
}

async function throughRemove(def, inst, rel, acc, items) {
  const api = 'remove' + acc[0].toUpperCase() + acc.slice(1) + '()';
  const plan = throughPlan(def, inst, rel, acc, items, api);
  if (!plan.targetIds.length) return 0;
  const removed = await throughUnlink(def, rel, plan, plan.targetIds);
  throughInvalidate(def, inst, rel, acc);
  return removed;
}

// Fresh rows validate BEFORE the unlink DELETE, so a set() whose insert
// half cannot succeed never destroys the links it was replacing. The memo
// invalidates whenever either half was ATTEMPTED: a failed insert after a
// landed delete still changed the link set, and an untruthful rowCount
// must not keep a stale answer alive.
async function throughSet(def, inst, rel, acc, items, attrs) {
  const api = 'set' + acc[0].toUpperCase() + acc.slice(1) + '()';
  if (attrs != null && !isPlainObject(attrs)) {
    throw new Error('schema: ' + api + ' attrs must be a plain object of ' + rel.through +
      ' columns; got ' + (attrs === null ? 'null' : typeof attrs));
  }
  const plan = throughPlan(def, inst, rel, acc, items, api);
  const linked = await throughLinked(def, rel, plan);
  const wanted = new Set(plan.targetIds);
  const stale = [...linked].filter((id) => !wanted.has(id));
  const fresh = plan.targetIds.filter((id) => !linked.has(id));
  const joinNorm = plan.keys.joinNorm;
  const freshRows = fresh.map((id) => ({
    ...(attrs || {}),
    [fieldFor(joinNorm, plan.keys.ownerKey)]: plan.identity,
    [fieldFor(joinNorm, plan.keys.targetKey)]: id,
  }));
  if (freshRows.length) await validateInsertRows(plan.join, freshRows);
  let removed = 0;
  try {
    if (stale.length) removed = await throughUnlink(def, rel, plan, stale);
    if (freshRows.length) await plan.join.insertMany(freshRows);
  } finally {
    if (stale.length || fresh.length) throughInvalidate(def, inst, rel, acc);
  }
  return { added: fresh.length, removed };
}

// Through the join model's own builder, so `deleteAll` alone decides
// soft vs real delete (a `@softDelete` join soft-deletes).
function throughUnlink(def, rel, plan, targetIds) {
  const { joinNorm, ownerKey, targetKey } = plan.keys;
  const where = quoteIdent(ownerKey, joinNorm.columns, 'through owner key') + ' = ?' +
    ' AND ' + quoteIdent(targetKey, joinNorm.columns, 'through target key') +
    ' IN (' + targetIds.map(() => '?').join(', ') + ')';
  return new SchemaQuery(plan.join).where(where, plan.identity, ...targetIds).deleteAll();
}

function relationIdentity(def, inst, rel) {
  if (rel.kind === 'belongsTo') return inst[fieldFor(def._normalize(), rel.foreignKey)];
  return persistedIdentity(def, inst, 'resolve relation ' + rel.accessor);
}

async function resolveRelation(def, rel, identity) {
  const target = SchemaRegistry.get(rel.target);
  if (!target) throw new Error('schema: unknown relation target "' + rel.target + '" from ' + (def.name || 'anon'));
  const targetNorm = validateRelationTarget(def, rel, target);
  if (rel.kind === 'belongsTo') {
    return identity != null ? await target.find(identity) : null;
  }
  if (rel.through) {
    const join = joinModel(def, rel);
    const keys = throughKeys(def, rel, join);
    const pairs = identity != null
      ? await throughPairs(def, rel, join, keys, [identity])
      : [];
    const targetIds = [...new Set(pairs.map((p) => p[1]))];
    const found = targetIds.length ? await target.findMany(targetIds) : [];
    // Pair order is the relation's one deterministic order (the eager path
    // answers in it), so hasOne picks the same row on both paths.
    const byId = new Map(found.map((r) => [r[targetNorm.primaryKey], r]));
    const ordered = [];
    for (const id of targetIds) {
      const r = byId.get(id);
      if (r) ordered.push(r);
    }
    return rel.kind === 'hasOne' ? (ordered[0] ?? null) : ordered;
  }
  if (rel.kind === 'hasOne') {
    return await new SchemaQuery(target).where(quoteIdent(rel.foreignKey, targetNorm.columns, 'relation key') + ' = ?', identity).first();
  }
  if (rel.kind === 'hasMany') {
    return await new SchemaQuery(target).where(quoteIdent(rel.foreignKey, targetNorm.columns, 'relation key') + ' = ?', identity).all();
  }
  return null;
}

// ── save / destroy ────────────────────────────────────────────────────

async function runHook(def, inst, name) {
  const fn = def._normalize().hooks.get(name);
  if (fn) await fn.call(inst);
}

// After a successful save/destroy/restore/upsert: queues afterCommit /
// afterRollback on the ambient transaction (with the pre-write state a
// rollback restores), or fires afterCommit immediately when no transaction
// is open. Only models declaring one of the two hooks pay any cost, which also
// scopes rollback state restoration to instances with an observer.
async function settleTxHooks(def, inst, restorePoint) {
  const hooks = def._normalize().hooks;
  if (!hooks.has('afterCommit') && !hooks.has('afterRollback')) return;
  if (!enqueueTxHook(def, inst, restorePoint)) {
    await runHook(def, inst, 'afterCommit');
  }
}

async function save(def, inst) {
  // A hook calling save() on its own instance would race the snapshot /
  // savedChanges machinery and likely loop. Per-instance only.
  if (inst._saving) {
    throw new Error(
      'schema: save() re-entered on the same ' + (def.name || 'instance') +
      '; a hook on this instance called save() while a save was already in flight.');
  }
  inst._saving = true;
  try {

  const norm = def._normalize();
  const isNew = !inst._persisted;
  const identity = isNew ? null : persistedIdentity(def, inst, 'save()');
  const restorePoint = txRestorePoint(norm, inst);

  await runHook(def, inst, 'beforeValidation');
  const validated = await def._runExistingAsync(inst, {
    materialize: false,
    materializeNested: true,
    derived: 'throw',
  });
  if (!validated.ok) {
    if (validated.thrown) throw validated.thrown;
    const src = validated.from || def;
    throw new SchemaError(validated.errors, src.name, src.kind);
  }
  // Validation stages normalization in a separate graph; commit only after
  // everything succeeds so a failed save leaves the instance intact.
  for (const [name] of norm.fields) {
    if (validated.value[name] !== inst[name]) inst[name] = validated.value[name];
  }
  await runHook(def, inst, 'afterValidation');

  await runHook(def, inst, 'beforeSave');
  if (isNew) await runHook(def, inst, 'beforeCreate');
  else       await runHook(def, inst, 'beforeUpdate');

  // The prior diff is kept so a refused UPDATE can put it back: the
  // instance reports the last save that actually happened, like
  // _snapshot and _dirty.
  const priorChanges = inst.savedChanges;
  inst.savedChanges = new Map();

  if (isNew) {
    // After every before-hook, which is one more channel that can set the
    // pk. A preset surrogate would let the RETURNING check below pass on a
    // garbage response.
    assertPkPosture(def, norm, inst, 'save()');
    const cols = [], placeholders = [], values = [];
    const writtenColumns = [];
    for (const { name, column, field } of WRITES.get(norm)) {
      const v = inst[name];
      if (v == null) continue;
      cols.push(quoteIdent(column, norm.callerWritableColumns, 'insert column'));
      placeholders.push(placeholderFor(field));
      values.push(serialize(v, field));
      writtenColumns.push([name, v]);
    }
    // Empty `(…) VALUES (…)` lists are a syntax error; a row with no
    // insertable values takes DEFAULT VALUES.
    const sql = cols.length
      ? 'INSERT INTO ' + quoteIdent(norm.tableName, null, 'table') + ' (' + cols.join(', ') + ') VALUES (' + placeholders.join(', ') + ') RETURNING *'
      : 'INSERT INTO ' + quoteIdent(norm.tableName, null, 'table') + ' DEFAULT VALUES RETURNING *';
    const res = await runSQL(def, sql, values);
    if (res.data?.[0] && res.columns) {
      absorbRow(inst, res.columns, res.data[0], 'row absorption', norm);
    }
    // A malformed response would otherwise mark the instance persisted with
    // an undefined id, and a later save() would UPDATE WHERE id = undefined.
    // (upsert is exempt: ON CONFLICT DO NOTHING returns no row.)
    if (inst[norm.primaryKey] == null) {
      throw new Error(
        'schema: INSERT INTO "' + norm.tableName + '" produced no ' + norm.primaryKey +
        ' — the adapter\'s query() must answer {columns, data, rowCount} with the RETURNING row ' +
        '(Adapter Contract v2); got ' +
        (res && typeof res === 'object'
          ? '{columns: ' + (Array.isArray(res.columns) ? res.columns.length + ' cols' : typeof res.columns) +
            ', data: ' + (Array.isArray(res.data) ? res.data.length + ' rows' : typeof res.data) + '}'
          : String(res)));
    }
    // Mirrors the hydrate path: !> eager-derived fields fire once, now that
    // the RETURNING columns are on the instance. Snapshot BEFORE flipping
    // _persisted so a save() never sees "_persisted = true, _snapshot =
    // null" (which would fall through to a full-row UPDATE).
    def._applyEagerDerived(inst);
    inst._snapshot = snapshot(norm, inst);
    inst._persisted = true;
    // INSERT records [null, newValue] per written column; @times columns
    // were assigned on this INSERT, so they join the diff.
    for (const [n, v] of writtenColumns) inst.savedChanges.set(n, [null, v]);
    if (norm.timestamps) {
      if (inst.createdAt != null) inst.savedChanges.set('createdAt', [null, inst.createdAt]);
      if (inst.updatedAt != null) inst.savedChanges.set('updatedAt', [null, inst.updatedAt]);
    }
  } else {
    // Writes only fields changed per snapshot or marked dirty (in-place
    // mutation of an object value that identity cannot see); a no-op save
    // issues no SQL. `nextSnap` is built BEFORE the await and installed
    // only on success: capturing after would let a concurrent mutation mark
    // itself clean without being persisted.
    const sets = [], values = [];
    const snap = inst._snapshot;
    const dirty = inst._dirty;
    const changes = inst.savedChanges;
    const dirtyVersions = new Map();
    let nextSnap = null;
    for (const { name, column, field } of WRITES.get(norm)) {
      const cur = inst[name];
      const isDirty = dirty && dirty.has(name);
      const changed = !snap || !Object.prototype.hasOwnProperty.call(snap, name) || !snapshotEqual(snap[name], cur);
      if (!isDirty && !changed) continue;
      if (!nextSnap) nextSnap = Object.assign(Object.create(null), snap || {});
      const written = snapshotValue(cur);
      sets.push(quoteIdent(column, norm.callerWritableColumns, 'update column') + ' = ' + placeholderFor(field));
      values.push(serialize(written, field));
      nextSnap[name] = written;
      const old = snap && Object.prototype.hasOwnProperty.call(snap, name) ? snap[name] : null;
      changes.set(name, [old, written]);
      if (isDirty) dirtyVersions.set(name, inst._dirtyVersions.get(name));
    }
    // Bump updated_at only when this UPDATE emits SQL. The column is never
    // diffed (not in _snapshot); a user `updatedAt` field is rejected at
    // normalize, so no duplicate SET arises.
    let priorUpdatedAt = null;
    let tsBumped = false;
    if (norm.timestamps && sets.length > 0) {
      const newTs = new Date();
      const oldTs = inst.updatedAt != null ? inst.updatedAt : null;
      sets.push('"updated_at" = ?');
      values.push(newTs);
      inst.updatedAt = newTs;
      priorUpdatedAt = oldTs;
      tsBumped = true;
      changes.set('updatedAt', [oldTs, newTs]);
    }
    if (sets.length) {
      const pk = norm.primaryKeyColumn;
      values.push(identity);
      const sql = 'UPDATE ' + quoteIdent(norm.tableName, null, 'table') +
        ' SET ' + sets.join(', ') + ' WHERE ' +
        quoteIdent(pk, norm.columns, 'primary key') + ' = ?';
      let res;
      try {
        res = await runSQL(def, sql, values);
      } catch (e) {
        // Nothing changed: restore the diff and timestamp to match the
        // untouched _snapshot/_dirty.
        inst.savedChanges = priorChanges;
        if (tsBumped) inst.updatedAt = priorUpdatedAt;
        throw e;
      }
      // An affirmed zero means the row is gone: restore as for a refused
      // write and drop _persisted. A later save() rejects the retained pk as
      // caller-supplied, like any unsaved instance carrying a surrogate id.
      if (affirmedRowCount(res) === 0) {
        inst.savedChanges = priorChanges;
        if (tsBumped) inst.updatedAt = priorUpdatedAt;
        inst._persisted = false;
        throw staleRowError(def, 'save()', norm.primaryKey, identity);
      }
      inst._snapshot = nextSnap;
      for (const [name, version] of dirtyVersions) {
        if (inst._dirtyVersions.get(name) === version) inst._dirty.delete(name);
      }
    }
  }

  if (isNew) await runHook(def, inst, 'afterCreate');
  else       await runHook(def, inst, 'afterUpdate');
  await runHook(def, inst, 'afterSave');
  await settleTxHooks(def, inst, restorePoint);
  return inst;

  } finally {
    inst._saving = false;
  }
}

// The DECLARED type decides coercion, never the value's shape. Harbor
// already yields `Date`s; adapters answering strings or epoch milliseconds
// would otherwise hydrate raw wire text whose meaning shifts by adapter.
// Interpretation matches the harbor codec (decodeTemporal): naive
// wall-clock is UTC, a zoned string is the instant it names, a bare date
// is UTC midnight, so one row is one instant on every adapter. An
// unreadable value is adapter breakage and rejects naming column and value.
function coerceTemporal(value, typeName, column, operation) {
  if (value == null || value instanceof Date) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  if (typeof value === 'string') {
    const decoded = decodeTemporal(value, /[T ]/.test(value) ? 'utc' : 'civil');
    if (decoded instanceof Date) return decoded;
  }
  throw new Error(
    'schema: ' + operation + " adapter invariant — column '" + column + "' is declared " +
    typeName + ' but the adapter delivered ' +
    (typeof value === 'string' ? 'unparseable ' + JSON.stringify(value) : String(value) + ' (' + typeof value + ')') +
    '; temporal columns arrive as Date, ISO-8601 / SQL timestamp text, or epoch milliseconds');
}

// Validates one adapter row before any caller reads or absorbs it. Column
// names canonicalize through the same snake→camel boundary as instances;
// two spellings for one canonical key would let the later value silently
// overwrite an identity or conflict target.
function validateAdapterRow(columns, row, operation, norm) {
  if (!Array.isArray(columns) || !columns.length || !Array.isArray(row) ||
      row.length !== columns.length) {
    throw new Error(
      'schema: ' + operation + ' adapter invariant — expected named columns and one matching row');
  }
  const indexes = new Map();
  const sourceOf = new Map();
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i];
    if (!column || typeof column.name !== 'string' || !column.name.length) {
      throw new Error(
        'schema: ' + operation + ' adapter invariant — every column needs a non-empty string name');
    }
    const canonical = norm ? fieldFor(norm, column.name) : camelCase(column.name);
    if (indexes.has(canonical)) {
      // The fix is dropping or mapping one of two real columns, so name both.
      throw new Error(
        "schema: " + operation + " adapter invariant — duplicate canonical column '" +
        canonical + "'" + (norm ? " on table \"" + norm.tableName + '"' : '') +
        ": columns '" + sourceOf.get(canonical) + "' and '" + column.name +
        "' both canonicalize to it");
    }
    indexes.set(canonical, i);
    sourceOf.set(canonical, column.name);
  }
  return indexes;
}

// Absorbs a RETURNING row onto an instance: canonical camelCase own
// properties plus non-enumerable snake_case aliases. Shared by the INSERT
// path, upsert and hydrate's column loop.
function absorbRow(inst, columns, row, operation = 'row absorption', norm = null) {
  validateAdapterRow(columns, row, operation, norm);
  if (typeof inst._relGeneration === 'number') {
    inst._relGeneration++;
    if (inst._relMemo) inst._relMemo.clear();
  }
  for (let i = 0; i < columns.length; i++) {
    const snake = columns[i].name;
    const key = norm ? fieldFor(norm, snake) : camelCase(snake);
    let value = row[i];
    // Coerce before landing so dirty tracking never diffs a wire string
    // against its own coerced self.
    const temporal = norm && norm.temporalOf.get(key);
    if (temporal) value = coerceTemporal(value, temporal, snake, operation);
    if (!(key in inst)) {
      Object.defineProperty(inst, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      inst[key] = value;
    }
    if (snake !== key && !(snake in inst)) {
      Object.defineProperty(inst, snake, {
        enumerable: false, configurable: true,
        get() { return this[key]; },
        set(v) { this[key] = v; },
      });
    }
  }
}

async function destroy(def, inst, opts) {
  if (!inst._persisted) return inst;
  const norm = def._normalize();
  const identity = persistedIdentity(def, inst, 'destroy()');
  const restorePoint = txRestorePoint(norm, inst);
  const hard = opts && opts.hard === true;
  await runHook(def, inst, 'beforeDestroy');
  if (norm.softDelete && !hard) {
    const now = new Date();
    const res = await runSQL(def, 'UPDATE ' + quoteIdent(norm.tableName, null, 'table') +
      ' SET "deleted_at" = ? WHERE ' + quoteIdent(norm.primaryKeyColumn, norm.columns, 'primary key') + ' = ?',
    [now, identity]);
    // A row soft-deleted ELSEWHERE still matches and is re-stamped: a
    // landed write, not staleness.
    assertLanded(def, inst, res, 'destroy()', identity);
    inst.deletedAt = now;
  } else {
    const res = await runSQL(def, 'DELETE FROM ' + quoteIdent(norm.tableName, null, 'table') +
      ' WHERE ' + quoteIdent(norm.primaryKeyColumn, norm.columns, 'primary key') + ' = ?', [identity]);
    // Already gone: must not run the after-destroy lifecycle twice.
    assertLanded(def, inst, res, 'destroy()', identity);
    inst._persisted = false;
  }
  await runHook(def, inst, 'afterDestroy');
  await settleTxHooks(def, inst, restorePoint);
  return inst;
}

// Soft-delete recovery (deleted_at = NULL). Fires the update lifecycle;
// rejects loudly without @softDelete.
async function restore(def, inst) {
  const norm = def._normalize();
  if (!norm.softDelete) {
    throw new Error('schema: restore() requires @softDelete on ' + (def.name || 'model'));
  }
  if (!inst._persisted) return inst;
  const identity = persistedIdentity(def, inst, 'restore()');
  const restorePoint = txRestorePoint(norm, inst);
  await runHook(def, inst, 'beforeUpdate');
  const res = await runSQL(def, 'UPDATE ' + quoteIdent(norm.tableName, null, 'table') +
    ' SET "deleted_at" = NULL WHERE ' + quoteIdent(norm.primaryKeyColumn, norm.columns, 'primary key') + ' = ?',
  [identity]);
  assertLanded(def, inst, res, 'restore()', identity);
  inst.deletedAt = null;
  await runHook(def, inst, 'afterUpdate');
  await settleTxHooks(def, inst, restorePoint);
  return inst;
}

async function reload(def, inst) {
  const norm = def._normalize();
  const identity = persistedIdentity(def, inst, 'reload()');
  // Invalidates relation requests begun against the old instance image.
  inst._relGeneration++;
  const sql = 'SELECT * FROM ' + quoteIdent(norm.tableName, null, 'table') +
    ' WHERE ' + quoteIdent(norm.primaryKeyColumn, norm.columns, 'primary key') + ' = ?';
  const res = await runSQL(def, sql, [identity]);
  const data = Array.isArray(res?.data) ? res.data : [];
  if (!Array.isArray(res?.columns) || data.length !== 1) {
    throw new Error(
      'schema: reload() identity invariant for ' + (def.name || 'model') + ' ' +
      norm.primaryKey + '=' + String(identity) + ' expected exactly one row; got ' + data.length);
  }
  const indexes = validateAdapterRow(res.columns, data[0], 'reload()', norm);
  const pkIndex = indexes.get(norm.primaryKey);
  const returnedIdentity = pkIndex !== undefined ? data[0][pkIndex] : undefined;
  if (!sameValue(returnedIdentity, identity)) {
    throw new Error(
      'schema: reload() identity invariant for ' + (def.name || 'model') +
      ' requested ' + String(identity) + ' but the adapter returned ' +
      String(returnedIdentity));
  }
  absorbRow(inst, res.columns, data[0], 'reload()', norm);
  def._applyEagerDerived(inst);
  inst._snapshot = snapshot(norm, inst);
  inst._dirty.clear();
  inst.savedChanges = new Map();
  if (inst._relMemo) inst._relMemo.clear();
  return inst;
}

// A VARIANT is JSON at the wire in both directions.
function isDocument(field) {
  return !!field && (field.typeName === 'json' || field.typeName === 'any' || field.typeName === 'variant');
}

// A `json` or `any` column serializes objects and arrays only: a string
// handed to it is already JSON text, which the column's own cast validates.
// A `variant` binds through `?::JSON` and must read back what went in, so
// every non-null value serializes and a bare string is a JSON string.
function serialize(v, field) {
  if (!field || v == null) return v;
  const type = field.typeName;
  if (type !== 'variant' && type !== 'json' && type !== 'any') return v;
  carriable(v, field);
  return shallowEnough(type === 'variant' || typeof v === 'object' ? JSON.stringify(v) : v, field);
}

// JSON.stringify answers `undefined` for a function or symbol and `null`
// for NaN, ±Infinity and an Invalid Date, so the driver's guard never sees
// them and the column would take SQL NULL for a computed value. Refused
// here as a whole value; inside a document JSON.stringify's rules apply.
function carriable(v, field) {
  const what =
    typeof v === 'function' ? 'a function' :
    typeof v === 'symbol' ? 'a symbol' :
    typeof v === 'number' && !Number.isFinite(v) ? (Number.isNaN(v) ? 'NaN' : String(v)) :
    v instanceof Date && Number.isNaN(v.getTime()) ? 'an Invalid Date' : null;
  if (what) {
    throw new TypeError(
      "schema: '" + field.name + "' cannot store " + what +
      ' — JSON has no form for it and would write SQL NULL for a value the caller computed');
  }
}

// 100 levels is the depth harbor binds in an object or array parameter (a
// deeper one is its HTTP 400), so a stored document also travels as a
// `where` parameter. A VARIANT UPDATE costs the square of the depth (15s at
// 5,000 levels) and segfaults the engine at 20,000; the cast itself at
// 40,000 (duckdb/duckdb#25967). Nothing upstream stops such a document.
const MAX_DOCUMENT_DEPTH = 100;

function shallowEnough(text, field) {
  if (typeof text !== 'string') return text;
  let depth = 0, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 92) escaped = true;          // backslash
      else if (c === 34) inString = false;        // "
    } else if (c === 34) inString = true;
    else if (c === 123 || c === 91) {             // { [
      if (++depth > MAX_DOCUMENT_DEPTH) {
        throw new Error("schema: '" + field.name + "' nests deeper than " + MAX_DOCUMENT_DEPTH + ' levels');
      }
    } else if (c === 125 || c === 93) depth--;    // } ]
  }
  return text;
}

// A VARIANT stores a bound string as a string, not the document it spells.
function placeholderFor(field) {
  return field?.typeName === 'variant' ? '?::JSON' : '?';
}

// Objects compare in their write representation; temporals by instant,
// since adapters return fresh Date objects.
function canonicalDBValue(v, field) {
  const serialized = serialize(v, field);
  return serialized instanceof Date ? serialized.getTime() : serialized;
}

function returnedRow(res, operation, allowZero, norm) {
  const data = Array.isArray(res?.data) ? res.data : null;
  if (!data) {
    throw new Error('schema: ' + operation + ' RETURNING invariant — adapter data must be an array');
  }
  if (data.length === 0) {
    if (allowZero) return null;
    throw new Error('schema: ' + operation + ' RETURNING invariant — expected exactly one row; got 0');
  }
  if (data.length !== 1) {
    throw new Error('schema: ' + operation + ' RETURNING invariant — expected exactly one row; got ' + data.length);
  }
  const columns = res.columns;
  const row = data[0];
  const indexes = validateAdapterRow(columns, row, operation + ' RETURNING', norm);
  return { columns, row, indexes };
}

// Caller-supplied surrogate primary keys are REJECTED on every insert path:
// the pk is sequence-assigned and never written by the INSERT, so a caller
// id would be silently dropped, and would defeat the
// RETURNING-produced-the-pk check (`inst[pk] == null` passing on a garbage
// response arms a later `UPDATE WHERE id = <caller value>`). Explicit-id
// workflows run SQL through the adapter directly.
function callerPkError(def, api, pk) {
  return new Error(
    'schema: ' + api + ' on ' + (def.name || 'model') + ' received a caller-supplied ' + pk +
    ' — the primary key is runtime-managed (the INSERT never writes it; the real ' + pk +
    ' arrives via RETURNING). Remove ' + pk + ' from the data, declare ' + pk +
    ' as a field to make it a caller-supplied natural key, or run explicit-id SQL ' +
    'through the adapter.');
}

// The natural-key mirror, caught here rather than as a NOT NULL violation
// because the reason is a declared posture, not a table constraint.
function missingPkError(def, api, pk) {
  return new SchemaError([{
    field: pk,
    error: 'required',
    message: 'schema: ' + api + ' on ' + (def.name || 'model') + ' has no ' + pk +
      ' — ' + pk + ' is declared as a field, which makes it a caller-supplied ' +
      'natural key: nothing generates it, so the INSERT has no identity to write',
  }], def.name, def.kind);
}

function assertPkPosture(def, norm, inst, api) {
  const pk = norm.primaryKey;
  if (norm.naturalKey && inst[pk] == null) throw missingPkError(def, api, pk);
  if (!norm.naturalKey && inst[pk] != null) throw callerPkError(def, api, pk);
}

function canonicalInput(def, data, api) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return data;
  const norm = def._normalize();
  const writable = new Map();
  for (const { name, column } of WRITES.get(norm)) {
    writable.set(name, name);
    writable.set(column, name);
  }
  const managed = new Map();
  const addManaged = (name, column, label) => {
    managed.set(name, label);
    managed.set(column, label);
  };
  if (!norm.naturalKey) addManaged(norm.primaryKey, norm.primaryKeyColumn, 'primary key');
  if (norm.timestamps) {
    addManaged('createdAt', 'created_at', 'managed timestamp');
    addManaged('updatedAt', 'updated_at', 'managed timestamp');
  }
  if (norm.softDelete) addManaged('deletedAt', 'deleted_at', 'managed soft-delete column');

  const aliases = new Map();
  const canonical = {};
  for (const key of Object.keys(data).sort()) {
    const name = writable.get(key);
    if (!name) {
      const managedKind = managed.get(key);
      const message = managedKind === 'primary key'
        ? callerPkError(def, api, norm.primaryKey).message
        : managedKind
          ? 'schema: ' + api + ' on ' + (def.name || 'model') + " received runtime-managed key '" + key +
            "' (" + managedKind + ')'
          : 'schema: ' + api + ' on ' + (def.name || 'model') + " received unknown key '" + key +
            "' — writable keys: " + [...new Set(writable.values())].sort().join(', ');
      throw new SchemaError([{
        field: key,
        error: managedKind === 'primary key' ? 'pk' : managedKind ? 'managed' : 'unknown',
        message,
      }], def.name, def.kind);
    }
    const prior = aliases.get(name);
    if (prior) {
      const pair = [prior, key].sort();
      throw new SchemaError([{
        field: name,
        error: 'alias',
        message: 'schema: ' + api + ' on ' + (def.name || 'model') + ' received conflicting aliases ' +
          pair.map((x) => "'" + x + "'").join(' and ') + " for '" + name + "'",
      }], def.name, def.kind);
    }
    aliases.set(name, key);
    canonical[name] = data[key];
  }
  return canonical;
}

async function normalizePersistenceInput(def, data, opts) {
  const canonical = canonicalInput(def, data, opts?.api || 'create()');
  const result = await def._runAsync(canonical, {
    materialize: false,
    materializeNested: true,
    derived: 'throw',
    skipEnsures: opts?.skipEnsures === true,
  });
  if (result.ok) return result.value;
  if (result.thrown) throw result.thrown;
  const src = result.from || def;
  throw new SchemaError(result.errors, src.name, src.kind);
}

function constructInputInstance(def, canonical) {
  const inst = new (def._getClass())(canonical, false);
  for (const [k, v] of Object.entries(canonical)) {
    if (!(k in inst)) {
      Object.defineProperty(inst, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  return inst;
}

// ── ORM statics on SchemaDef ────────────────────────────────────────

SchemaDef.prototype._assertModel = function (api) {
  if (this.kind !== 'model') {
    throw new Error('schema: .' + api + '() is :model-only (got :' + this.kind + ')');
  }
};

// Primary-key lookup only; a conditions lookup is with()'s job. Routed
// through the builder so @softDelete and @defaultScope apply;
// `unscoped().where(id: …).first!` is the escape hatch.
SchemaDef.prototype.find = async function (id) {
  this._assertModel('find');
  if (id === null || id === undefined) {
    // Loud here, not a silent `WHERE pk IS NULL` miss downstream.
    throw new Error('schema: find() got ' + (id === null ? 'null' : 'undefined') +
      ' — pass a primary key; a conditions lookup is with(cond)');
  }
  const t = typeof id;
  if (t !== 'number' && t !== 'bigint' && t !== 'string') {
    throw new Error('schema: find(pk) takes a primary key (number or string); ' +
      (Array.isArray(id) ? 'findMany(ids) is the batch lookup' : 'a conditions lookup is with(cond)') +
      ' — got ' + t);
  }
  const norm = this._normalize();
  return new SchemaQuery(this).where({ [norm.primaryKey]: id }).first();
};

// The exactly-one conditions lookup. LIMIT 2 makes the uniqueness check
// free: two rows means the assumed-unique condition is not, thrown rather
// than silently picking a winner (`where(cond).first!` is the explicit
// "whichever comes first"). Routed through the builder, so @softDelete and
// @defaultScope apply.
SchemaDef.prototype.with = async function (cond, ...params) {
  this._assertModel('with');
  if (cond === null || cond === undefined) {
    throw new Error('schema: with() got ' + (cond === null ? 'null' : 'undefined') +
      ' — pass a conditions object or SQL text with params');
  }
  const t = typeof cond;
  if (t !== 'string' && !isPlainObject(cond)) {
    throw new Error('schema: with(cond) takes a conditions object or SQL text; ' +
      (t === 'number' || t === 'bigint' ? 'a primary-key lookup is find(pk)' : 'got ' + t));
  }
  if (t !== 'string' && params.length) {
    throw new Error('schema: with(cond) with a conditions object takes no extra params — ' +
      'values belong inside the object');
  }
  const found = await new SchemaQuery(this).where(cond, ...params).limit(2).all();
  if (found.length > 1) {
    // Keys only, never values: conditions often carry PII (emails,
    // phone numbers) and this message ends up in logs.
    const shape = t === 'string' ? JSON.stringify(cond) : '{' + Object.keys(cond).join(', ') + '}';
    throw new Error('schema: with() matched more than one ' + (this.name || 'row') + ' for ' + shape +
      ' — the condition was assumed unique. Fix the data, or use where(...).first() to accept ambiguity');
  }
  return found[0] ?? null;
};

SchemaDef.prototype.findMany = async function (ids) {
  this._assertModel('findMany');
  if (!Array.isArray(ids)) throw new Error('schema: findMany(ids) expects an array');
  if (!ids.length) return [];
  const norm = this._normalize();
  return new SchemaQuery(this)
    .where(quoteIdent(norm.primaryKeyColumn, norm.columns, 'primary key') + ' IN (' + ids.map(() => '?').join(', ') + ')', ...ids)
    .all();
};

// A chain may begin at any builder method (`Post.order(…).limit(2).all()`);
// each keeps the declared arity of the builder method it starts.
for (const starter of ['where', 'order', 'limit', 'offset']) {
  SchemaDef.prototype[starter] = function (first, ...rest) {
    this._assertModel(starter);
    return new SchemaQuery(this)[starter](first, ...rest);
  };
}
for (const starter of ['includes', 'withDeleted', 'onlyDeleted', 'unscoped', 'all', 'first', 'count']) {
  SchemaDef.prototype[starter] = function (...args) {
    this._assertModel(starter);
    return new SchemaQuery(this)[starter](...args);
  };
}

SchemaDef.prototype.create = async function (data) {
  this._assertModel('create');
  // Refinements run once, after beforeValidation inside save(), so hooks
  // can affect the value they judge without transforms running twice.
  const canonical = await normalizePersistenceInput(this, data, {
    skipEnsures: true,
    api: 'create()',
  });
  const inst = constructInputInstance(this, canonical);
  await save(this, inst);
  return inst;
};

// INSERT … ON CONFLICT (target) DO UPDATE/NOTHING RETURNING *. Validation
// and beforeSave run before the statement. A returned row completes the
// save lifecycle; a DO NOTHING conflict
// hydrates the authoritative row without save-completion hooks.
// beforeCreate / beforeUpdate never fire: the database branch is unknown
// before execution.
SchemaDef.prototype.upsert = async function (data, opts) {
  this._assertModel('upsert');
  const norm = this._normalize();
  const on = opts && (opts.on ?? opts.conflict);
  if (on == null) throw new Error('schema: upsert(data, on: :column) requires a conflict target');
  // Conflict targets are STRUCTURED SQL and must name one complete declared
  // unique tuple. Tuple order is irrelevant to the database's conflict
  // inference; caller order is retained in the emitted SQL.
  const targetInputs = Array.isArray(on) ? on : [on];
  if (!targetInputs.length) {
    throw new Error('schema: upsert() conflict target must contain at least one column');
  }
  const targets = targetInputs.map((t) => {
    if (typeof t !== 'string' && typeof t !== 'symbol') {
      throw new Error('schema: upsert() conflict targets must be strings or symbols; got ' + (t === null ? 'null' : typeof t));
    }
    const text = typeof t === 'symbol' ? (Symbol.keyFor(t) || t.description) : t;
    if (typeof text !== 'string' || !text.length) {
      throw new Error('schema: upsert() conflict target symbols must have a description');
    }
    // Here, while the caller's spelling is still in hand for the rejection.
    callerColumn(norm, text, norm.conflictColumns, 'upsert() conflict target');
    return columnFor(norm, text);
  });
  if (new Set(targets).size !== targets.length) {
    throw new Error('schema: upsert() conflict target columns must be distinct');
  }
  const targetKey = [...targets].sort().join('\u0000');
  if (!norm.conflictTargetKeys.has(targetKey)) {
    throw new Error(
      'schema: upsert() conflict target (' + targets.join(', ') +
      ') must exactly match a declared primary key, unique field, or @unique tuple');
  }

  const canonical = await normalizePersistenceInput(this, data, {
    skipEnsures: true,
    api: 'upsert()',
  });
  const inst = constructInputInstance(this, canonical);
  const restorePoint = txRestorePoint(norm, inst);

  await runHook(this, inst, 'beforeValidation');
  const validated = await this._runExistingAsync(inst, {
    materialize: false,
    materializeNested: true,
    derived: 'throw',
  });
  if (!validated.ok) {
    if (validated.thrown) throw validated.thrown;
    const src = validated.from || this;
    throw new SchemaError(validated.errors, src.name, src.kind);
  }
  for (const [name] of norm.fields) {
    if (validated.value[name] !== inst[name]) inst[name] = validated.value[name];
  }
  await runHook(this, inst, 'afterValidation');
  await runHook(this, inst, 'beforeSave');

  assertPkPosture(this, norm, inst, 'upsert()');

  const cols = [], placeholders = [], values = [];
  const plannedValues = new Map();
  for (const { name, column, field } of WRITES.get(norm)) {
    const v = inst[name];
    if (v == null) continue;
    cols.push(column);
    placeholders.push(placeholderFor(field));
    const serialized = serialize(v, field);
    values.push(serialized);
    plannedValues.set(column, serialized);
  }
  if (!cols.length) throw new Error('schema: upsert() requires at least one column');
  const targetValues = targets.map((target) => {
    if (!plannedValues.has(target) || plannedValues.get(target) == null) {
      throw new Error(
        "schema: upsert() conflict target '" + target +
        "' requires an explicit non-null canonical input value");
    }
    return plannedValues.get(target);
  });
  const updateCols = cols.filter((c) => !targets.includes(c));
  let conflict = ' ON CONFLICT (' + targets.map((t) => quoteIdent(t, norm.conflictColumns, 'conflict target')).join(', ') + ')';
  if (updateCols.length) {
    const sets = updateCols.map((c) => {
      const quoted = quoteIdent(c, norm.callerWritableColumns, 'upsert column');
      return quoted + ' = EXCLUDED.' + quoted;
    });
    // UTC (see UTC_NOW). now(), not CURRENT_TIMESTAMP: DuckDB resolves a
    // bare keyword in a DO UPDATE SET list as a COLUMN reference.
    if (norm.timestamps) sets.push('"updated_at" = ' + UTC_NOW);
    conflict += ' DO UPDATE SET ' + sets.join(', ');
  } else {
    conflict += ' DO NOTHING';
  }
  const sql = 'INSERT INTO ' + quoteIdent(norm.tableName, null, 'table') + ' (' +
    cols.map((c) => quoteIdent(c, norm.callerWritableColumns, 'upsert column')).join(', ') + ')' +
    ' VALUES (' + placeholders.join(', ') + ')' + conflict + ' RETURNING *';
  const res = await runSQL(this, sql, values);
  // Without `norm`, a {column:} field and a same-named-after-camelCase
  // sibling look like one canonical key and a correct RETURNING * is
  // rejected as a duplicate column.
  const returned = returnedRow(res, 'upsert()', updateCols.length === 0, norm);
  if (returned) {
    absorbRow(inst, returned.columns, returned.row, 'upsert() RETURNING', norm);
    this._applyEagerDerived(inst);
    inst._snapshot = snapshot(norm, inst);
    // Before marking persisted: a malformed response must not manufacture
    // a persisted instance with no identity.
    if (inst._snapshot[norm.primaryKey] == null) {
      throw new Error(
        'schema: upsert() RETURNING for ' + (this.name || 'model') + ' produced no ' +
        norm.primaryKey + " — the adapter's query() must answer the RETURNING row with the " +
        'primary key (Adapter Contract v2)');
    }
    inst._persisted = true;
    await runHook(this, inst, 'afterSave');
    await settleTxHooks(this, inst, restorePoint);
    return inst;
  }
  const lookupSQL = 'SELECT * FROM ' + quoteIdent(norm.tableName, null, 'table') +
    ' WHERE ' + targets.map((target) =>
      quoteIdent(target, norm.conflictColumns, 'conflict target') + ' = ?').join(' AND ');
  const lookup = await runSQL(this, lookupSQL, targetValues);
  const found = Array.isArray(lookup?.data) ? lookup.data : [];
  if (!Array.isArray(lookup?.columns) || found.length !== 1) {
    throw new Error(
      'schema: upsert() conflict lookup invariant for ' + (this.name || 'model') +
      ' expected exactly one row by (' + targets.join(', ') + '); got ' + found.length);
  }
  const canonicalIndexes = validateAdapterRow(
    lookup.columns, found[0], 'upsert() conflict lookup', norm);
  const lookupColumns = new Map();
  for (const [canonical, index] of canonicalIndexes) {
    lookupColumns.set(columnFor(norm, canonical), index);
  }
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const columnIndex = lookupColumns.get(target);
    if (columnIndex === undefined) {
      throw new Error(
        "schema: upsert() conflict lookup invariant — returned row is missing target column '" +
        target + "'");
    }
    const field = norm.fields.get(fieldFor(norm, target));
    const requested = canonicalDBValue(targetValues[i], field);
    const actual = canonicalDBValue(found[0][columnIndex], field);
    if (!sameValue(actual, requested)) {
      throw new Error(
        "schema: upsert() conflict lookup invariant — returned target column '" + target +
        "' does not match the requested value");
    }
  }
  const existing = this._hydrate(lookup.columns, found[0]);
  persistedIdentity(this, existing, 'upsert() conflict lookup');
  return existing;
};

// The DB-free half of insertMany: collects ALL failures into one
// SchemaError (issues prefixed [i].field) before any SQL. setX runs it
// before its unlink DELETE.
async function validateInsertRows(def, rows) {
  const canonicalRows = [];
  const allErrs = [];
  for (let i = 0; i < rows.length; i++) {
    const data = rows[i];
    const rowErrs = [];
    let canonical = null;
    try {
      canonical = canonicalInput(def, data, 'insertMany()');
      const result = await def._runAsync(canonical, {
        materialize: false,
        materializeNested: true,
        derived: 'throw',
      });
      if (result.ok) canonical = result.value;
      else if (result.thrown) throw result.thrown;
      else {
        const src = result.from || def;
        throw new SchemaError(result.errors, src.name, src.kind);
      }
    } catch (e) {
      if (!(e instanceof SchemaError)) throw e;
      rowErrs.push(...e.issues);
    }
    for (const e of rowErrs) {
      allErrs.push({
        field: '[' + i + ']' + (e.field ? '.' + e.field : ''),
        error: e.error,
        message: '[' + i + '] ' + e.message,
      });
    }
    canonicalRows.push(canonical);
  }
  if (allErrs.length) throw new SchemaError(allErrs, def.name, def.kind);
  return canonicalRows;
}

// Bulk insert: validates EVERY row first, then one multi-VALUES INSERT …
// RETURNING *. The bulk path: per-instance hooks are deliberately skipped.
SchemaDef.prototype.insertMany = async function (rows) {
  this._assertModel('insertMany');
  if (!Array.isArray(rows)) throw new Error('schema: insertMany(rows) expects an array');
  if (!rows.length) return [];
  const norm = this._normalize();
  const canonicalRows = await validateInsertRows(this, rows);

  // Union of written columns; missing values insert as NULL / default.
  const colSet = new Set();
  for (const row of canonicalRows) {
    for (const { name } of WRITES.get(norm)) if (row[name] != null) colSet.add(name);
  }
  const colNames = [...colSet];
  if (!colNames.length) throw new Error('schema: insertMany() requires at least one column');
  const values = [];
  const tuples = [];
  for (const row of canonicalRows) {
    const slots = [];
    for (const n of colNames) {
      const field = norm.fields.get(n);
      slots.push(placeholderFor(field));
      values.push(serialize(row[n] ?? null, field));
    }
    tuples.push('(' + slots.join(', ') + ')');
  }
  const sql = 'INSERT INTO ' + quoteIdent(norm.tableName, null, 'table') + ' (' +
    colNames.map((n) => quoteIdent(columnFor(norm, n), norm.callerWritableColumns, 'insertMany column')).join(', ') + ') VALUES ' +
    tuples.join(', ') + ' RETURNING *';
  const res = await runSQL(this, sql, values);
  return (res.data || []).map((row) => this._hydrate(res.columns, row));
};

// ── hydration ─────────────────────────────────────────────────────────

SchemaDef.prototype._hydrate = function (columns, row) {
  this._assertModel('_hydrate');
  // DB rows are trusted: no transforms, defaults, constraints or
  // refinements. Column names arrive snake_case; properties live under
  // camelCase with non-enumerable snake aliases. Values are stored as delivered, except a DECLARED
  // temporal column, which coerces to a `Date` (coerceTemporal).
  const norm = this._normalize();
  // Two spellings for one canonical key (an externally-managed table with
  // both `MRN_NBR` and `mrn`) would hydrate whichever came last, and a
  // later save would write it back through the mapped column.
  validateAdapterRow(columns, row, 'row hydration', norm);
  const data = {};
  for (let i = 0; i < columns.length; i++) {
    const key = fieldFor(norm, columns[i].name);
    // Before the snapshot, so dirty tracking never diffs a wire string
    // against its own coerced Date.
    const temporal = norm.temporalOf.get(key);
    data[key] = temporal
      ? coerceTemporal(row[i], temporal, columns[i].name, 'row hydration')
      : row[i];
  }
  const k = this._getClass();
  const inst = new k(data, true);
  for (const key of Object.keys(data)) {
    if (!(key in inst)) {
      Object.defineProperty(inst, key, {
        value: data[key], enumerable: true, writable: true, configurable: true,
      });
    }
  }
  for (let i = 0; i < columns.length; i++) {
    const snake = columns[i].name;
    const camel = fieldFor(norm, snake);
    if (snake !== camel && !(snake in inst)) {
      Object.defineProperty(inst, snake, {
        enumerable: false, configurable: true,
        get() { return this[camel]; },
        set(v) { this[camel] = v; },
      });
    }
  }
  // Eager-derived fields are not persisted; they recompute here.
  this._applyEagerDerived(inst);
  inst._snapshot = snapshot(norm, inst);
  return inst;
};

// ── the model class: instance wiring ──────────────────────────────────

const baseGetClass = SchemaDef.prototype._getClass;

SchemaDef.prototype._getClass = function () {
  if (this.kind !== 'model') return baseGetClass.call(this);
  if (this._modelKlass) return this._modelKlass;
  const def = this;
  const norm = this._normalize();
  const Base = baseGetClass.call(this);
  const name = this.name || 'Schema';

  const klass = ({ [name]: class extends Base {
    constructor(data, persisted = false) {
      super(data);
      // Non-enumerable so Object.keys(inst) lists only declared fields.
      Object.defineProperty(this, '_dirty', { value: new Set(), enumerable: false, writable: false, configurable: true });
      Object.defineProperty(this, '_dirtyVersions', { value: new Map(), enumerable: false, writable: false, configurable: true });
      Object.defineProperty(this, '_dirtyVersion', { value: 0, enumerable: false, writable: true, configurable: true });
      Object.defineProperty(this, '_persisted', { value: persisted === true, enumerable: false, writable: true, configurable: true });
      Object.defineProperty(this, '_snapshot', { value: null, enumerable: false, writable: true, configurable: true });
      Object.defineProperty(this, '_saving', { value: false, enumerable: false, writable: true, configurable: true });
      Object.defineProperty(this, '_relGeneration', { value: 0, enumerable: false, writable: true, configurable: true });
      // The most recent save()'s diff: [old, new] per field ([null, new] on
      // INSERT); empty after a no-op.
      Object.defineProperty(this, 'savedChanges', { value: new Map(), enumerable: false, writable: true, configurable: true });
    }
  } })[name];

  // Each function reads as `value` in `.name` and stack frames.
  const method = (name, fn) => Object.defineProperty(klass.prototype, name, {
    enumerable: false, configurable: true, writable: true,
    value: Object.defineProperty(fn, 'name', { value: 'value' }),
  });

  // Relation accessors: async, per-instance memoized (eager loading fills
  // the same memo); {reload: true} busts the memo.
  for (const [acc, rel] of norm.relations) {
    Object.defineProperty(klass.prototype, acc, {
      enumerable: false, configurable: true,
      value: async function (opts) {
        const wantsReload = !!(opts && opts.reload === true);
        const identity = relationIdentity(def, this, rel);
        // Bumping the generation drops in-flight reads' memo eligibility, so
        // an older plain read never memoizes its stale image over the reload.
        if (wantsReload) {
          this._relGeneration++;
          if (this._relMemo) this._relMemo.delete(acc);
        }
        const generation = this._relGeneration;
        const memo = this._relMemo && this._relMemo.get(acc);
        if (!wantsReload && memo && sameValue(memo.identity, identity)) {
          return memo.value;
        }
        const v = await resolveRelation(def, rel, identity);
        // Eligibility only: deriving the identity can throw (a hard destroy
        // mid-read leaves none), which must not poison data already read.
        let eligible = this._relGeneration === generation;
        if (eligible) {
          try {
            eligible = sameValue(relationIdentity(def, this, rel), identity);
          } catch {
            eligible = false;
          }
        }
        if (eligible) relMemoSet(this, acc, identity, v);
        return v;
      },
    });
    // A `through` relation is the one kind the owner can WRITE, because the
    // link is a row of its own. Three verbs, named off the ACCESSOR (`teams` → addTeams), the only name
    // unique per relation; depluralizing an arbitrary `{as:}` would be a guess.
    if (rel.through) {
      const Acc = acc[0].toUpperCase() + acc.slice(1);
      const verb = (name, fn) => method(name + Acc, async function (items, attrs) { return fn(def, this, rel, acc, items, attrs); });
      verb('add', throughAdd);
      verb('remove', throughRemove);
      verb('set', throughSet);
    }
  }

  method('save', async function () { return save(def, this); });
  // Shared by set() and markDirty() so they cannot drift on what counts as
  // declared. Returns the normalized field name, or null.
  const writableField = (nm, key) => {
    const n = fieldFor(nm, key);
    return WRITES.get(nm).some((w) => w.name === n) ? n : null;
  };
  // An unknown key throws rather than assigning a property save() would
  // never write. Assignment goes through the instance's own accessors, so
  // dirty tracking matches manual assignment followed by save().
  method('set', async function (attrs) {
    if (!isPlainObject(attrs)) {
      throw new Error('schema: set(attrs) takes a plain object of field values');
    }
    const nm = def._normalize();
    for (const key of Object.keys(attrs)) {
      if (writableField(nm, key) === null) {
        throw new Error("schema: set() — '" + key + "' is not a declared field or belongsTo FK on " +
          (def.name || 'anon'));
      }
    }
    for (const [key, value] of Object.entries(attrs)) this[key] = value;
    return save(def, this);
  });
  method('destroy', async function (opts) { return destroy(def, this, opts); });
  method('restore', async function () { return restore(def, this); });
  method('reload', async function () { return reload(def, this); });
  method('ok', function () { return def._validateFields(this, false); });
  method('errors', function () { return def._validateFields(this, true); });
  // For in-place mutation of an object value, which identity cannot see.
  // Persisted instances only: INSERT writes every set field, so a silent
  // no-op would be a footgun.
  method('markDirty', function (name) {
    if (!this._persisted) {
      throw new Error(
        "schema: markDirty('" + name + "') is only valid on persisted instances; INSERT writes every set field");
    }
    const nm = def._normalize();
    const n = writableField(nm, name);
    if (n === null) {
      throw new Error(
        "schema: markDirty('" + name + "') — '" + fieldFor(nm, name) + "' is not a declared field or belongsTo FK on " + (def.name || 'anon'));
    }
    this._dirty.add(n);
    this._dirtyVersions.set(n, ++this._dirtyVersion);
    return this;
  });
  // Mirrors the own enumerable properties: the pk, declared fields,
  // timestamp columns, deletedAt, FK columns and eager-derived values.
  // Internal state is non-enumerable and
  // methods/computed live on the prototype.
  method('toJSON', function () {
    const out = {};
    for (const k of Object.keys(this)) out[k] = this[k];
    return out;
  });

  this._modelKlass = klass;
  return klass;
};

// ── DDL ───────────────────────────────────────────────────────────────

// Null-prototype: indexed by the user's field type name, so an inherited
// Object.prototype member never passes for an intrinsic and the unknown-
// type rejection below stays reachable.
const SQL_TYPES = {
  __proto__: null,
  string: 'VARCHAR', text: 'TEXT', integer: 'INTEGER', number: 'DOUBLE',
  boolean: 'BOOLEAN', date: 'DATE', datetime: 'TIMESTAMP', email: 'VARCHAR',
  url: 'VARCHAR', uuid: 'UUID', phone: 'VARCHAR', zip: 'VARCHAR', json: 'JSON', any: 'JSON',
  variant: 'VARIANT',
};

// Byte-identical to DuckDB's own spelling from `duckdb_columns()`, so an
// unchanged column never reads as changed to the migration differ.
function sqlEnumType(values) {
  return 'ENUM(' + values.map((v) => "'" + String(v).replace(/'/g, "''") + "'").join(', ') + ')';
}

// Splits `ENUM('a', 'b''c')` back into its member values, or null when the
// type is not an ENUM. SQL string literals only, `''` being one escaped
// quote (the form DuckDB emits and sqlEnumType writes). An ENUM's members ARE its type, so
// the differ must keep the list rather than fold it away like a VARCHAR
// width hint.
function sqlEnumMembers(type) {
  const s = String(type == null ? '' : type).trim();
  if (!/^enum\s*\(/i.test(s) || !s.endsWith(')')) return null;
  const body = s.slice(s.indexOf('(') + 1, -1);
  const members = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && body[i] !== "'") i++;
    if (i >= body.length) break;
    i++;
    let v = '';
    for (;;) {
      if (i >= body.length) return null; // unterminated literal
      if (body[i] === "'") {
        if (body[i + 1] === "'") { v += "'"; i += 2; continue; }
        i++;
        break;
      }
      v += body[i++];
    }
    members.push(v);
  }
  return members.length ? members : null;
}

// A field's declared type → its column type, resolved at DDL time, the
// last moment the registry can be asked. No catch-all: a VARCHAR fallback would turn a typo'd type name
// (`amt! stirng`) into a shipped column nothing complains about. `def`
// only lets the rejection say where.
function columnType(field, def) {
  // A scalar element is DuckDB's own LIST (`tags? string[]` is
  // `VARCHAR[]`, indexable, `list_contains` pushes down, and the wire
  // carries it natively); an element with no scalar form stays JSON.
  if (field.array) {
    const element = SQL_TYPES[field.typeName];
    return element && element !== 'JSON' ? element + '[]' : 'JSON';
  }
  const intrinsic = SQL_TYPES[field.typeName];
  if (intrinsic) return intrinsic;
  // An inline literal union is a closed set of strings, which a DuckDB ENUM
  // enforces. It lives on the field, not in the registry, so it answers
  // first.
  if (field.typeName === 'literal-union') {
    if (!field.literals?.length) {
      throw new Error("schema: field type 'literal-union'" + ' (on ' + (def?.name || 'model') +
        ') has no members — a closed set with nothing in it has no column it could render');
    }
    return sqlEnumType(field.literals);
  }
  const nested = SchemaRegistry.get(field.typeName);
  const where = ' (on ' + (def?.name || 'model') + ')';
  if (!nested) {
    throw new Error("schema: unknown field type '" + field.typeName + "'" + where +
      ' — no schema declares it, and it is not one of: ' +
      Object.keys(SQL_TYPES).sort().join(', ') +
      '. A type Rip cannot map has no column it could honestly render');
  }
  switch (nested.kind) {
    // The column holds the member VALUE. Numbers and booleans have no
    // ENUM form (members are strings), so the column takes their own type:
    // a VARCHAR would hand `1` back as '1', matching no member. Mixed
    // member types reject; a `null` member fits any.
    case 'enum': {
      const values = [...new Set(nested._normalize().enumMembers.values())].filter((v) => v !== null);
      if (!values.length) return 'VARCHAR';
      if (values.every((v) => typeof v === 'string')) return sqlEnumType(values);
      if (values.every((v) => Number.isInteger(v) && v >= -2147483648 && v <= 2147483647)) return 'INTEGER';
      if (values.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'DOUBLE';
      if (values.every((v) => typeof v === 'boolean')) return 'BOOLEAN';
      throw new Error("schema: enum '" + field.typeName + "'" + where + ' mixes member value types (' +
        [...new Set(values.map((v) => typeof v))].join(', ') + ') — a column holds one type, so give every ' +
        'member a value of the same type');
    }
    // A nested schema is an object, so a JSON document, as for arrays.
    case 'shape': case 'input': case 'union': return 'JSON';
    case 'model':
      throw new Error("schema: field type '" + field.typeName + "'" + where +
        ' is a :model — a row does not nest inside a column. Declare the ' +
        'relation instead: @belongsTo ' + field.typeName);
    default:
      throw new Error("schema: field type '" + field.typeName + "'" + where +
        ' is a :' + nested.kind + ', which has no column form');
  }
}

function columnSpec(column, field, def) {
  let base = columnType(field, def);
  if (base === 'VARCHAR' && field.constraints?.max != null) {
    // `..2.5` is a fine validation bound but renders VARCHAR(2.5), which no
    // database accepts, and rounding would guess the column's defining number.
    const max = field.constraints.max;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new Error("schema: column '" + column + "' has a maximum length of " + String(max) +
        ' — a VARCHAR width must be a positive whole number of characters');
    }
    base = 'VARCHAR(' + max + ')';
  }
  return {
    name: column,
    type: base,
    notNull: field.required === true,
    unique: field.unique === true,
    default: field.constraints?.default !== undefined
      ? sQLDefault(columnDefault(field)) : null,
    was: field.attrs?.was || null,
  };
}

// ── the shared sequence ───────────────────────────────────────────────
//
// By default each table's surrogate key draws from its OWN `<table>_seq`,
// so ids collide across tables. `schema.sequence 'id'` makes every
// surrogate key default from `nextval('id')` instead, so no two rows in
// the database share an id. The column stays INTEGER and each table keeps
// its own `id`; ids are merely sparse per table.
//
// It is stated ONCE, for the database, and deliberately not as a
// per-model directive: a shared counter holds only if EVERY table draws
// from it, and a per-model spelling would let one model keep its own
// sequence with overlapping ids and nothing saying so.
let sharedSequence = null;

// `schema.sequence()` reads it back; `null` clears it. Re-stating the same
// name is idempotent (two model files may each state the rule); a
// different one throws, as it would silently re-key every table declared
// under the first.
function sequenceSetting(name, options) {
  if (name === undefined) return sharedSequence && { ...sharedSequence };
  if (name === null) { sharedSequence = null; return null; }
  if (typeof name !== 'string' || !name.length) {
    throw new Error('schema.sequence(): takes the sequence name, e.g. schema.sequence(\'id\')');
  }
  const start = options?.start ?? 1;
  if (!Number.isInteger(start)) {
    throw new Error('schema.sequence(): start must be an integer; got ' + String(start));
  }
  if (sharedSequence && (sharedSequence.name !== name || sharedSequence.start !== start)) {
    throw new Error("schema.sequence(): already declared as '" + sharedSequence.name + "' START " +
      sharedSequence.start + " — a database has one shared sequence; declare it once.");
  }
  sharedSequence = { name, start };
  return { ...sharedSequence };
}

// TIMESTAMP is zone-NAIVE. Three writers touch these columns (the column
// DEFAULT, the ORM's JS Date on save, upsert's DO UPDATE SET), and a bare
// CURRENT_TIMESTAMP or now() resolves in the SESSION's zone while a JS Date
// serializes as UTC, so created_at/updated_at on one row would disagree by
// the machine's offset. Every writer therefore states UTC explicitly: UTC in
// the database, local at the edge.
const UTC_NOW = "timezone('UTC', now())";

// One structure for DDL rendering and the migration differ's comparison.
SchemaDef.prototype._tableSpec = function (options) {
  this._assertModel('_tableSpec');
  const opts = options || {};
  const norm = this._normalize();
  const table = norm.tableName;
  const shared = sharedSequence;
  const seq = shared ? shared.name : table + '_seq';

  // Explicit option wins over @idStart wins over 1.
  let idStart = 1;
  for (const d of norm.directives) {
    if (d.name === 'idStart') idStart = d.args[0].value;
  }
  if (opts.idStart !== undefined) {
    if (!Number.isInteger(opts.idStart)) {
      throw new Error('schema.toSQL(): idStart must be an integer; got ' + String(opts.idStart));
    }
    idStart = opts.idStart;
  }
  // A shared sequence is the DATABASE's counter: @idStart on one model
  // would set where EVERY table starts. The database-wide seed is
  // `schema.sequence 'id', start: 10001`.
  if (shared && idStart !== 1) {
    throw new Error("schema: " + (this.name || table) + " declares @idStart " + idStart +
      ", but this database shares one sequence ('" + shared.name + "') across every table — " +
      'one table cannot seed it. Set the seed on the sequence: ' +
      "schema.sequence('" + shared.name + "', { start: " + idStart + ' })');
  }
  if (shared) idStart = shared.start;

  const columns = [];
  if (!norm.naturalKey) {
    columns.push({
      name: norm.primaryKeyColumn, type: 'INTEGER',
      notNull: true, unique: false, primary: true,
      default: 'nextval(' + quoteLiteral(seq, 'sequence name') + ')', was: null,
    });
  }
  for (const [n, f] of norm.fields) {
    const col = columnSpec(norm.columnOf.get(n), f, this);
    // A natural key is an ordinary column that is the identity: it takes
    // PRIMARY KEY and nothing else, as no sequence generates it.
    if (norm.naturalKey && n === norm.primaryKey) {
      col.primary = true;
      col.notNull = true;
      col.unique = false;
    }
    columns.push(col);
  }

  const foreignKeys = [];
  for (const [, rel] of norm.relations) {
    if (rel.kind !== 'belongsTo') continue;
    const targetDef = SchemaRegistry.get(rel.target);
    // An unregistered target gets the convention's names and INTEGER surrogate.
    const targetNorm = targetDef && targetDef.kind === 'model' ? targetDef._normalize() : null;
    const refTable = targetNorm ? targetNorm.tableName : tableName(rel.target);
    const refColumn = targetNorm ? targetNorm.primaryKeyColumn : 'id';
    // An FK is as wide as its target key: a natural `string` key needs a
    // VARCHAR FK.
    columns.push({
      name: rel.foreignKey,
      type: targetNorm?.primaryKeyField
        ? columnSpec(rel.foreignKey, targetNorm.primaryKeyField, targetDef).type
        : 'INTEGER',
      notNull: !rel.optional, unique: false, default: null, was: null,
    });
    // A cross-adapter target lives in another database, so it stays out of
    // foreignKeys (which orders the dump's DDL); the accessor still works.
    const crossAdapter = targetDef &&
      (targetDef._adapter || null) !== (this._adapter || null);
    if (crossAdapter) continue;
    foreignKeys.push({ column: rel.foreignKey, refTable, refColumn });
  }

  if (norm.timestamps) {
    columns.push({ name: 'created_at', type: 'TIMESTAMP', notNull: false, unique: false, default: UTC_NOW, was: null });
    columns.push({ name: 'updated_at', type: 'TIMESTAMP', notNull: false, unique: false, default: UTC_NOW, was: null });
  }
  if (norm.softDelete) {
    columns.push({ name: 'deleted_at', type: 'TIMESTAMP', notNull: false, unique: false, default: null, was: null });
  }

  // Index names derive from their column set, so a collision is always a
  // redundant or contradictory schema.
  const indexes = [];
  const indexByName = new Map();
  const addIndex = (ix) => {
    if (indexByName.has(ix.name)) {
      throw new Error(
        `Table '${table}': duplicate index '${ix.name}' on (${ix.columns.join(', ')}). ` +
        `Those columns are declared unique/indexed more than once — a '@unique' already ` +
        `creates an index, so remove the redundant '@unique'/'@index' declaration.`);
    }
    indexByName.set(ix.name, ix);
    indexes.push(ix);
  };
  for (const [n, f] of norm.fields) {
    if (!f.unique) continue;
    const col = norm.columnOf.get(n);
    addIndex({ name: 'idx_' + table + '_' + col, columns: [col], unique: true });
  }
  for (const d of norm.directives) {
    if (d.name !== 'index' && d.name !== 'unique') continue;
    const cols = d.args[0].fields.map((c) => columnFor(norm, c));
    addIndex({ name: 'idx_' + table + '_' + cols.join('_'), columns: cols, unique: d.name === 'unique' });
  }

  // A model any registered relation names as `{through:}` is a LINK table,
  // and addX's unique-violation handling makes the database the race
  // arbiter, so the DDL states the pair is UNIQUE. The asserting fact lives
  // on the DECLARING model, a deliberate action-at-a-distance (owner
  // decision), resolved through the registry so registration order never
  // matters. An unresolvable pair derives nothing; the relation refuses
  // loudly at use. Columns sort because a unique constraint has no order and
  // a join model used `through` from BOTH ends must derive ONE index.
  const pairIndexOn = (pairKey) => indexes.find((ix) =>
    ix.columns.length === 2 && [...ix.columns].sort().join('\u0000') === pairKey);
  const derivedPairs = new Map();
  for (const entry of SchemaRegistry._entries.values()) {
    if (entry.kind !== 'model') continue;
    let ownerNorm;
    try { ownerNorm = entry.def._normalize(); } catch { continue; }
    for (const [, rel] of ownerNorm.relations) {
      if (rel.through !== this.name || SchemaRegistry.get(rel.through) !== this) continue;
      let keys;
      try { keys = throughKeys(entry.def, rel, this); } catch { continue; }
      const pair = [keys.ownerKey, keys.targetKey].sort();
      const pairKey = pair.join('\u0000');
      const declared = pairIndexOn(pairKey);
      if (declared) {
        // A declared @unique over the pair IS this index; a plain @index
        // contradicts the link contract.
        if (!declared.unique) {
          throw new Error(
            `Table '${table}': (${declared.columns.join(', ')}) is the link pair of a ` +
            `through-relation (${entry.def.name || 'model'}.${rel.accessor} reads through ${rel.through}), ` +
            `so it must be UNIQUE — declare '@unique' over those columns instead of '@index'.`);
        }
        continue;
      }
      derivedPairs.set(pairKey, { name: 'idx_' + table + '_' + pair.join('_'), columns: pair, unique: true });
    }
  }
  for (const pairKey of [...derivedPairs.keys()].sort()) addIndex(derivedPairs.get(pairKey));

  return {
    name: table,
    sequence: norm.naturalKey ? null : { name: seq, start: idStart, shared: shared != null },
    primaryKey: norm.primaryKeyColumn,
    columns, indexes, foreignKeys,
    tableWas: norm.tableWas || null,
  };
};

function renderColumn(spec, col, inlineUnique) {
  const column = quoteIdent(col.name, null, 'column');
  const parts = ['  ' + column + ' ' + col.type];
  if (col.primary) {
    parts[0] = '  ' + column + ' ' + col.type + ' PRIMARY KEY';
  } else {
    if (col.notNull) parts.push('NOT NULL');
    // Single-column uniqueness renders INLINE; renderCreate decides which
    // columns qualify and drops their indexes.
    if (inlineUnique) parts.push('UNIQUE');
  }
  // No REFERENCES clause, deliberately: DuckDB's FK enforcement is a net
  // loss for an app database. An UPDATE of any indexed column on a
  // referenced table runs as DELETE+INSERT and the DELETE trips the
  // incoming FK (duckdb#13819/#20246); deletes are invisible to FK checks
  // within a transaction; there is no deferral; and ALTER TABLE ADD
  // CONSTRAINT does not exist, so constraints also block rebuilds.
  // Referential integrity is the app's job; `foreignKeys` metadata still
  // orders the dump.
  if (col.default != null) parts.push('DEFAULT ' + col.default);
  return parts.join(' ');
}

function renderIndex(spec, ix) {
  const u = ix.unique ? 'UNIQUE ' : '';
  return 'CREATE ' + u + 'INDEX ' + quoteIdent(ix.name, null, 'index') +
    ' ON ' + quoteIdent(spec.name, null, 'table') +
    ' (' + ix.columns.map((c) => quoteIdent(c, null, 'index column')).join(', ') + ');';
}

// Single-column uniqueness is emitted as an inline UNIQUE constraint;
// everything else stays a named index.
//
// Not cosmetic: in DuckDB a standalone index is a catalog object the table
// DEPENDS on, and DuckDB refuses to ALTER any table something depends on
// ("Dependency Error: Cannot alter entry"), so one index freezes every
// column of its table against migration. An inline constraint enforces the
// same invariant, is still index-backed and serves ON CONFLICT, but carries
// no dependency. (Uniqueness is not what costs: a plain @index blocks
// identically.)
//
// COMPOSITE uniques stay indexes: a deployed composite CONSTRAINT is
// invisible to duckdb_indexes(), so the differ would plan the index anyway.
// Single-column uniqueness has no such gap: foldSpec and the contract both
// fold it into the column's `unique` flag, so both shapes compare equal.
//
// Uniqueness ADDED to an existing table is a table REBUILD (DuckDB has no
// working ALTER TABLE ADD CONSTRAINT); renderCreate renders it inline.

// One predicate, two consumers: renderCreate folds it into the inline
// UNIQUE and the differ's foldSpec into the column flag. They MUST agree
// or the differ would plan an index that already exists.
function isAutoUniqueIndex(spec, ix) {
  return ix.unique === true && ix.columns.length === 1 &&
    ix.name === 'idx_' + spec.name + '_' + ix.columns[0];
}

function renderCreate(spec) {
  const blocks = [];
  // A SHARED sequence outlives every table drawing from it, so it renders
  // once for the database (renderDump, the planner's create-sequence step).
  if (spec.sequence && !spec.sequence.shared) {
    blocks.push('CREATE SEQUENCE ' + quoteIdent(spec.sequence.name, null, 'sequence') +
      ' START ' + spec.sequence.start + ';');
  }
  const inlineUnique = new Set();
  const indexes = [];
  for (const ix of spec.indexes) {
    const col = isAutoUniqueIndex(spec, ix) ? spec.columns.find((c) => c.name === ix.columns[0]) : null;
    if (col && !col.primary) { inlineUnique.add(col.name); continue; }
    indexes.push(ix);
  }
  // A FOLDED spec (the differ's) carries the fact as the column flag with
  // no index left to read.
  for (const c of spec.columns) if (c.unique && !c.primary) inlineUnique.add(c.name);
  const lines = spec.columns.map((c) => renderColumn(spec, c, inlineUnique.has(c.name)));
  // Hand-written composite UNIQUE constraints ride the spec so a rebuild
  // or dump does not silently stop enforcing them.
  for (const cols of spec.compositeUniques ?? []) {
    lines.push('  UNIQUE (' + cols.map((c) => quoteIdent(c, null, 'unique column')).join(', ') + ')');
  }
  blocks.push('CREATE TABLE ' + quoteIdent(spec.name, null, 'table') +
    ' (\n' + lines.join(',\n') + '\n);');
  const ix = indexes.map((i) => renderIndex(spec, i));
  if (ix.length) blocks.push(ix.join('\n'));
  return blocks;
}

// An enum default names a member; the column holds its value.
function columnDefault(field) {
  const nested = SchemaRegistry.get(field.typeName);
  const d = field.constraints.default;
  return nested?.kind === 'enum' ? nested._materializeEnum(d) : d;
}

function sQLDefault(v) {
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (v === null) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return "'" + v.replace(/'/g, "''") + "'";
  return "'" + String(v).replace(/'/g, "''") + "'";
}

SchemaDef.prototype.toSQL = function (options) {
  this._assertModel('toSQL');
  const opts = options || {};
  const { dropFirst = false, header } = opts;
  const spec = this._tableSpec(opts);
  const blocks = [];
  if (header) blocks.push(header);
  if (dropFirst) {
    // A shared sequence survives the table: others draw from it.
    blocks.push('DROP TABLE IF EXISTS ' + quoteIdent(spec.name, null, 'table') + ' CASCADE;' +
      (spec.sequence && !spec.sequence.shared
        ? '\nDROP SEQUENCE IF EXISTS ' + quoteIdent(spec.sequence.name, null, 'sequence') + ';'
        : ''));
  }
  // Standalone DDL must run, so it carries the shared sequence, IF NOT
  // EXISTS because another table may have made it.
  if (spec.sequence?.shared) {
    blocks.push('CREATE SEQUENCE IF NOT EXISTS ' + quoteIdent(spec.sequence.name, null, 'sequence') +
      ' START ' + spec.sequence.start + ';');
  }
  blocks.push(...renderCreate(spec));
  return blocks.join('\n\n') + '\n';
};

// ── install + the user-facing namespace ───────────────────────────────

installPersistence({
  finishModelNorm,
  decorateDef,
  projectableFields,
  jsonSchemaModelColumns,
});

// The migration machinery is CLI-only; a program calling a migration verb
// gets the fix named, never `undefined is not a function`.
function migrationStub(api) {
  return function () {
    throw new Error(
      'schema.' + api + '() is CLI-only — run `rip schema ' +
      (api === 'introspect' ? 'plan' : api) +
      '`; the migration machinery is never delivered into program output (it lives in the rip CLI).');
  };
}

// `schema.transaction! ->`, `schema.connect url: …`, `schema.setAdapter
// adapter`: the namespace user code references; referencing it is what
// delivers this runtime.
const schema = {
  transaction: transaction,
  connect: connect,
  setAdapter: __schemaSetAdapter,
  sequence: sequenceSetting,
  registerCoercer,
  plan: migrationStub('plan'),
  status: migrationStub('status'),
  make: migrationStub('make'),
  migrate: migrationStub('migrate'),
  introspect: migrationStub('introspect'),
};

// normalizePersistenceInput and constructInputInstance are the
// unsaved-instance seam rip/fake's factory composes with.
export { schema, __schemaSetAdapter, transaction, adoptTransaction, txHandle, connect, runSQL, adapterFor, adapterConfigured, quoteIdent, renderCreate, renderIndex, isAutoUniqueIndex, normalizePersistenceInput, constructInputInstance, sqlEnumType, sqlEnumMembers, sequenceSetting };

// Doorbell for packages that must not hard-import this file (rip/db):
// `connect()` sets `globalThis.__ripDbAdapter` and calls
// `__ripSchema.__schemaSetAdapter` if we are loaded; if models load later,
// pick it up here so order does not matter.
if (typeof globalThis !== 'undefined') {
  const g = globalThis;
  g.__ripSchema = g.__ripSchema || {};
  g.__ripSchema.__schemaSetAdapter = __schemaSetAdapter;
  g.__ripSchema.adoptTransaction = adoptTransaction;
  g.__ripSchema.txHandle = txHandle;
  if (g.__ripDbAdapter && !adapterExplicit) {
    try {
      __schemaSetAdapter(g.__ripDbAdapter);
    } catch {
      // Invalid leftover — leave the default adapter in place.
    }
  }
}
