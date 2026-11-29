// The schema VALIDATION runtime — the first feature runtime
// through the delivery machinery: the pure validation core every
// compiled `__schema({...})` call needs. The persistence surface
// (:model, ORM, hydration, relations) lives in its sibling module,
// src/runtime/orm.js, which installs through the persistence
// seam below; kind 'model' rejects loudly wherever that module is
// absent.
//
// Delivery: this file is BOTH the shared module toolchain paths
// import (the emitter injects `import { __schema, SchemaError } from
// …` on the loader path) and the body standalone output inlines once
// (IIFE-wrapped; the emitter strips the export line below). It is
// plain JavaScript — the runtime compiles inject-free by construction
// (it cannot depend on its own injection).
//
// Process-wide sentinel: two standalone copies meeting in one process
// would not share the registry or SchemaError identity — silent
// non-propagation. Loading a second copy therefore rejects LOUDLY
// with instructions. The shared module evaluates once per process
// (module cache), so toolchain-path programs never trip it.

import { isCanonicalName } from './vocab.js';

const __RIP_SCHEMA_SENTINEL = Symbol.for('rip.runtime.schema');
if (globalThis[__RIP_SCHEMA_SENTINEL]) {
  throw new Error(
    'two copies of the Rip schema runtime loaded in one process — schemas from different copies ' +
    'cannot see each other (separate registries, distinct SchemaError classes). Run .rip sources ' +
    'through the rip CLI/loader (one shared runtime module per process), or load only one ' +
    'standalone-compiled file per process.',
  );
}
globalThis[__RIP_SCHEMA_SENTINEL] = true;

// The persistence seam: src/runtime/orm.js installs
// its model machinery here at load. Kind 'model' is rejected loudly
// until it does — a hand-built model descriptor in a process without
// the persistence runtime has no working reading. The seam carries:
//   finishModelNorm(def, norm)     — relations, tableName, reserved
//                                    and directive validation
//   decorateDef(def, desc)         — scope statics, the on: adapter
//   projectableFields(def)         — algebra's model column set
//   jsonSchemaModelColumns(def, p) — the wire shape's implicit columns
let persistence = null;
function installPersistence(impl) {
  if (persistence && persistence !== impl) {
    throw new Error('the Rip schema persistence runtime is already installed — two different copies met in one process');
  }
  persistence = impl;
}

class SchemaError extends Error {
  constructor(issues, schemaName, schemaKind) {
    super(formatIssues(issues, schemaName));
    this.name = 'SchemaError';
    this.issues = issues;
    this.schemaName = schemaName || null;
    this.schemaKind = schemaKind || null;
  }
}

// A declaration error found while validating — a plain @ensure whose
// check answers with a promise. It escapes the catch that turns a
// throwing check into a failed check: the schema, not the data, is wrong.
class SchemaEnsureError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'SchemaEnsureError';
  }
}

function formatIssues(issues, name) {
  if (!issues || !issues.length) return 'SchemaError';
  const head = name ? name + ': ' : '';
  return head + issues.map((i) => i.message || i.error || 'invalid').join('; ');
}

// Null-prototype: indexed by the user's field type name, so an
// inherited Object.prototype member must never satisfy the lookup.
const types = {
  __proto__: null,
  string:   (v) => typeof v === 'string',
  number:   (v) => typeof v === 'number' && !Number.isNaN(v),
  integer:  (v) => Number.isInteger(v),
  boolean:  (v) => typeof v === 'boolean',
  date:     (v) => v instanceof Date && !Number.isNaN(v.getTime()),
  datetime: (v) => v instanceof Date && !Number.isNaN(v.getTime()),
  email:    (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  url:      (v) => typeof v === 'string' && /^https?:\/\/.+/.test(v),
  uuid:     (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  phone:    (v) => typeof v === 'string' && /^[\d\s\-+()]+$/.test(v),
  zip:      (v) => typeof v === 'string' && /^\d{5}(-\d{4})?$/.test(v),
  text:     (v) => typeof v === 'string',
  json:     (v) => v !== undefined,
  variant:  (v) => v !== undefined,
  any:      () => true,
};

// Built-in types whose values normalize before they validate. An email
// is matched without regard to case or surrounding space, so every
// email field holds it trimmed and lower-cased.
const normalizers = {
  __proto__: null,
  email: (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
};

// Strict coercion tables for the `~type` marker — "coerce, then
// validate". Deliberately narrow: `~integer` rejects "12.5" and NaN,
// `~boolean` accepts exactly six tokens, `~date` accepts ISO-8601
// strings and finite epoch numbers. A failed coercion is
// {error: 'coerce'}, distinct from {error: 'type'}.
const COERCERS = {
  integer(v) {
    if (typeof v === 'number') return Number.isInteger(v) ? { ok: true, value: v } : { ok: false };
    if (typeof v === 'string' && /^[+-]?\d+$/.test(v.trim())) return { ok: true, value: parseInt(v.trim(), 10) };
    return { ok: false };
  },
  number(v) {
    if (typeof v === 'number') return Number.isNaN(v) ? { ok: false } : { ok: true, value: v };
    if (typeof v === 'string' && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v.trim())) {
      return { ok: true, value: Number(v.trim()) };
    }
    return { ok: false };
  },
  boolean(v) {
    if (typeof v === 'boolean') return { ok: true, value: v };
    if (v === 'true' || v === '1' || v === 1) return { ok: true, value: true };
    if (v === 'false' || v === '0' || v === 0) return { ok: true, value: false };
    return { ok: false };
  },
  date(v) {
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? { ok: false } : { ok: true, value: v };
    if (typeof v === 'number' && Number.isFinite(v)) return { ok: true, value: new Date(v) };
    if (typeof v === 'string' && dayExists(v)) {
      const d = new Date(v);
      if (!Number.isNaN(d.getTime())) return { ok: true, value: d };
    }
    return { ok: false };
  },
};
COERCERS.datetime = COERCERS.date;

// A leading YYYY-MM-DD whose written calendar date EXISTS. Date()
// silently normalizes an impossible day (Feb 30 becomes Mar 1),
// changing the user's date instead of failing, so validity is pure
// calendar math on the written components — days in the written month,
// leap years included — independent of any timezone suffix.
function dayExists(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return false;
  const mo = +m[2], day = +m[3];
  return mo >= 1 && mo <= 12 && day >= 1 && day <= new Date(Date.UTC(+m[1], mo, 0)).getUTCDate();
}


// An object schema's input must BE an object — a primitive, null, or
// an array would spread into a valid-looking empty instance when every
// field is optional. Returns the structured issue, or null for a real
// object.
function objectIssue(data) {
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) return null;
  const kind = data === null ? 'null' : Array.isArray(data) ? 'an array' : 'a ' + typeof data;
  return { field: '', error: 'object', message: 'input must be an object; got ' + kind };
}

// Named-coercer registry for the `~:name` field syntax. A coercer is a
// function (wireValue) → coercedValue, where null/undefined means
// "didn't convert" → {error: 'coerce'}. `false` is a legitimate
// coerced value (a boolean vocabulary must produce it). `opts.raw`
// passes the value through un-stringified (coercers over
// arrays/objects).
const namedCoercers = new Map();

function registerCoercer(name, fn, opts) {
  if (typeof name !== 'string' || typeof fn !== 'function') {
    throw new Error('registerCoercer(name, fn, opts?): name string and fn required');
  }
  const tag = Object.prototype.toString.call(fn);
  if (tag === '[object AsyncFunction]' || tag === '[object GeneratorFunction]' || tag === '[object AsyncGeneratorFunction]') {
    throw new Error("registerCoercer: coercer '~:" + name + "' must be a plain synchronous function");
  }
  const raw = opts?.raw === true;
  const existing = namedCoercers.get(name);
  if (existing) {
    // Same policy as schema names: a re-evaluation of the same module
    // (browser reboot, hot reload) re-registers the same definition and
    // is tolerated; a DIFFERENT definition is a genuine foreign claim
    // and rejects loudly. Coercers are pure by contract, so identical
    // source text means identical behavior.
    if (existing.raw === raw && String(existing.fn) === String(fn)) return fn;
    throw new Error("registerCoercer: coercer '~:" + name + "' is already registered");
  }
  namedCoercers.set(name, { fn, raw });
  return fn;
}

// A field type that resolves to a schema with its OWN pipeline —
// nested shapes, inputs, models, and unions. These validate through
// the child's full contract and return normalized values; enums and
// primitives validate inline.
function nestedDef(typeName) {
  if (types[typeName]) return null;
  const d = SchemaRegistry.get(typeName);
  return d && (d.kind === 'shape' || d.kind === 'input' || d.kind === 'model' || d.kind === 'union') ? d : null;
}

// Nested field validation runs the child's FULL sync pipeline —
// structure, transforms, coercions, defaults, dates, fields,
// refinements — and returns the child's NORMALIZED value so the
// parent writes it back (a parent must never retain raw input its
// child's own schema would transform). Returns { value } on success,
// { errors } on failure; issues arrive unprefixed and the caller
// prefixes once at the field boundary.
function validateValue(v, typeName, opts) {
  const prim = types[typeName];
  if (prim) {
    if (normalizers[typeName]) v = normalizers[typeName](v);
    return prim(v) ? { value: v } : { errors: [{ field: '', error: 'type', message: 'must be ' + typeName }] };
  }
  const subDef = SchemaRegistry.get(typeName);
  if (!subDef) return { value: v };
  if (subDef.kind === 'enum') {
    const errs = subDef._validateEnum(v, true);
    return errs.length
      ? { errors: [{ field: '', error: 'enum', message: errs[0].message }] }
      : { value: subDef._materializeEnum(v) };
  }
  if (subDef.kind === 'mixin') {
    return { errors: [{ field: '', error: 'type', message: ':mixin ' + typeName + ' is not usable as a field type' }] };
  }
  const t = nestedTarget(subDef, v, typeName);
  if (!(t instanceof SchemaDef)) return t;
  const childOpts = { ...opts, materialize: false, materializeNested: false };
  return nestedOutcome(opts?.existing ? t._runExistingSync(v, childOpts) : t._runSync(v, childOpts), opts);
}

// The async twin: nested children await their own async pipelines, so
// an @ensure! at any depth is awaited, never silently accepted.
async function validateValueAsync(v, typeName, opts) {
  const subDef = nestedDef(typeName);
  if (subDef === null) return validateValue(v, typeName, opts);
  const t = nestedTarget(subDef, v, typeName);
  if (!(t instanceof SchemaDef)) return t;
  const childOpts = { ...opts, materialize: false, materializeNested: false };
  return nestedOutcome(await (opts?.existing ? t._runExistingAsync(v, childOpts) : t._runAsync(v, childOpts)), opts);
}

// The schema a nested value validates through: a union's constituent
// for the value's discriminator, else the child itself, which needs an
// object. A failure answers { errors }.
function nestedTarget(subDef, v, typeName) {
  if (subDef.kind === 'union') {
    const r = subDef._unionResolve(v);
    return r.issue ? { errors: [r.issue] } : r.def;
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return { errors: [{ field: '', error: 'type', message: 'must be a ' + typeName + ' object' }] };
  }
  return subDef;
}

// A child pipeline's result as a field value. An eager-derived throw
// propagates raw under `derived: 'throw'` (parse) and is an issue
// otherwise (safe).
function nestedOutcome(res, opts) {
  if (res.thrown) {
    if (opts?.derived === 'throw') throw res.thrown;
    return { errors: [{ field: '', error: 'derived', message: res.thrown?.message || String(res.thrown) }] };
  }
  return res.ok ? { value: res.value } : { errors: res.errors };
}

function joinField(head, child) {
  if (!child) return head;
  return head + (child.startsWith('[') ? child : '.' + child);
}

function rewriteMessage(joinedField, childField, childMessage) {
  if (!childField) return joinedField + ' ' + childMessage;
  if (childMessage.startsWith(childField)) {
    return joinedField + childMessage.slice(childField.length);
  }
  return joinedField + ': ' + childMessage;
}

// A child's issues, re-rooted under the field (or element) holding it.
function prefixIssues(errors, head, issues) {
  for (const e of issues) {
    const joined = joinField(head, e.field);
    errors.push({ field: joined, error: e.error, message: rewriteMessage(joined, e.field, e.message) });
  }
}

function literalIssue(n, f) {
  return { field: n, error: 'enum', message: n + ' must be one of ' + f.literals.map((l) => JSON.stringify(l)).join(', ') };
}

// Adds a value's min/max (and a string's pattern) issues to `out`,
// which is null until the first one; answers `out`. An array's bounds
// count items — the minItems/maxItems the JSON Schema face advertises —
// a string's count characters, a number's bound it.
function constraintIssues(out, n, v, c, isArray) {
  if (!c) return out;
  if (isArray) {
    if (c.min != null && v.length < c.min) out = addIssue(out, n, 'min', ' must have at least ' + c.min + ' items');
    if (c.max != null && v.length > c.max) out = addIssue(out, n, 'max', ' must have at most ' + c.max + ' items');
  } else if (typeof v === 'string') {
    if (c.min != null && v.length < c.min) out = addIssue(out, n, 'min', ' must be at least ' + c.min + ' chars');
    if (c.max != null && v.length > c.max) out = addIssue(out, n, 'max', ' must be at most ' + c.max + ' chars');
    if (c.regex) {
      // A /g or /y constraint is stateful through lastIndex — identical
      // inputs must validate identically, so the cursor resets before
      // every test.
      if (c.regex.global || c.regex.sticky) c.regex.lastIndex = 0;
      if (!c.regex.test(v)) out = addIssue(out, n, 'pattern', ' is invalid');
    }
  } else if (typeof v === 'number') {
    if (c.min != null && v < c.min) out = addIssue(out, n, 'min', ' must be >= ' + c.min);
    if (c.max != null && v > c.max) out = addIssue(out, n, 'max', ' must be <= ' + c.max);
  }
  return out;
}

function addIssue(out, field, error, message) {
  (out ??= []).push({ field, error, message: field + message });
  return out;
}

const MATERIALIZATION_ERROR = Symbol('schema.materialization-error');

function materializationError(error, field) {
  if (error && error[MATERIALIZATION_ERROR]) {
    return {
      [MATERIALIZATION_ERROR]: true,
      error: error.error,
      field: joinField(field, error.field),
    };
  }
  return { [MATERIALIZATION_ERROR]: true, error, field };
}

function unwrapMaterializationError(error) {
  return error && error[MATERIALIZATION_ERROR]
    ? { thrown: error.error, derivedField: error.field }
    : { thrown: error, derivedField: '' };
}

// Structural signature of a declaration — name-shape only, function
// bodies excluded. Two registrations with the same signature are the
// same declaration arriving twice and rebind silently; different
// signatures under one name are a real collision and throw (unless
// `SchemaRegistry.replace` — dev/HMR semantics).
function signature(def) {
  const safe = (v) => JSON.stringify(v ?? null, (k, x) =>
    x instanceof RegExp ? String(x) : (typeof x === 'function' ? '<fn>' : x));
  const parts = [def.kind];
  for (const e of def._desc.entries || []) {
    switch (e.tag) {
      case 'field':
        parts.push('f:' + e.name + ':' + (e.typeName || '') +
          (e.array ? '[]' : '') + ':' + (e.modifiers || []).join('') +
          (e.literals ? ':' + e.literals.join(',') : '') +
          ':' + safe(e.constraints) + (e.coerce ? ':~' + (e.coercer || '') : '') +
          (e.transform ? ':t' : ''));
        break;
      case 'enum-member':
        parts.push('e:' + e.name + '=' + String(e.value));
        break;
      case 'directive':
        parts.push('d:' + e.name + ':' + safe(e.args));
        break;
      case 'ensure':
        parts.push('n:' + (e.message || ''));
        break;
      default:
        parts.push(e.tag + ':' + (e.name || ''));
    }
  }
  return parts.join('|');
}

// Registry generation: bumped on every registration or scope swap.
// Transitive async-status memos key on it, so a schema that becomes
// reachable-async through a LATER registration is re-planned on next
// use rather than trusting a stale answer.
let registryGen = 0;

const SchemaRegistry = {
  _entries: new Map(),
  replace: false,
  register(def) {
    if (!def.name) return;
    registryGen++;
    const existing = this._entries.get(def.name);
    if (existing && existing.def !== def && !this.replace) {
      if (signature(existing.def) !== signature(def)) {
        def._reject(def.name, 'collision',
          "schema name '" + def.name + "' is already registered with a different definition. " +
          'Schema names are app-global (they resolve nested field types and @mixin references), so two ' +
          'different schemas cannot share one name. Rename one — or, for dev/HMR reload semantics, set ' +
          'SchemaRegistry.replace = true before re-evaluating modules.');
      }
    }
    this._entries.set(def.name, { def, kind: def.kind });
  },
  get(name) {
    const entry = this._entries.get(name);
    return entry ? entry.def : null;
  },
  getKind(name, kind) {
    const entry = this._entries.get(name);
    return entry && entry.kind === kind ? entry.def : null;
  },
  has(name) { return this._entries.has(name); },
  names() { return [...this._entries.keys()]; },
  reset() { this._entries.clear(); registryGen++; },
  // Run `fn` against a fresh, empty registry; restore afterward
  // (success, throw, or async rejection) — the test-scoping seam.
  scope(fn) {
    const saved = this._entries;
    this._entries = new Map();
    registryGen++;
    const restoreEntries = () => { this._entries = saved; registryGen++; };
    try {
      const r = fn();
      if (r && typeof r.then === 'function') return r.finally(restoreEntries);
      restoreEntries();
      return r;
    } catch (e) {
      restoreEntries();
      throw e;
    }
  },
};

// A field entry's normalized record. unique/primary/attrs are
// persistence metadata riding the field (inline @unique/@primary,
// {was:} column renames) — inert for validation, read by the
// persistence layer.
function fieldRecord(e) {
  return {
    name: e.name,
    required: e.modifiers.includes('!'),
    optional: e.modifiers.includes('?'),
    unique: e.unique === true,
    primary: e.primary === true,
    attrs: e.attrs || null,
    typeName: e.typeName,
    literals: e.literals || null,
    array: e.array === true,
    coerce: e.coerce === true,
    coercer: e.coercer || null,
    constraints: e.constraints || null,
    transform: e.transform || null,
  };
}

// The entry points' pipeline options. Shared: nothing writes them.
const PARSE = { materialize: true, materializeNested: true, derived: 'throw' };
const SAFE = { materialize: true, materializeNested: true, derived: 'issue' };
const OK = { materialize: false, materializeNested: false, derived: 'issue' };

// parse's answer: the value, an eager-derived throw raw, or the issues
// as a SchemaError attributed to the schema (a union's constituent)
// that produced them.
function parsed(def, r) {
  if (r.ok) return r.value;
  if (r.thrown) throw r.thrown;
  const src = r.from || def;
  throw new SchemaError(r.errors, src.name, src.kind);
}

// safe's answer, an eager-derived throw reported as an issue.
function verdict(r) {
  if (r.ok) return { ok: true, value: r.value, errors: null };
  if (r.thrown) {
    return { ok: false, value: null, errors: [{ field: r.derivedField || '', error: 'derived', message: r.thrown?.message || String(r.thrown) }] };
  }
  return { ok: false, value: null, errors: r.errors };
}

function notInstantiable(def) {
  return new Error(":mixin schema '" + (def.name || 'anon') + "' is not instantiable");
}

function mixinVerdict() {
  return { ok: false, value: null, errors: [{ field: '', error: 'mixin', message: 'not instantiable' }] };
}

// A union's failure carries the constituent that produced it, so a
// throwing wrapper attributes the error correctly.
function fromConstituent(res, def) {
  return res.ok ? res : { ...res, from: res.from || def };
}

function ensureIssue(r) {
  return { field: r.field || '', error: 'ensure', message: r.message || 'ensure failed' };
}

class SchemaDef {
  constructor(desc) {
    if (desc.kind === 'model' && !persistence) {
      throw new Error(
        "schema: kind 'model' needs the persistence runtime (src/runtime/orm.js), which is not " +
        'loaded in this process — reference a persistence name (schema.transaction, __schemaSetAdapter) ' +
        'or import the module directly',
      );
    }
    this._desc = desc;
    this.kind = desc.kind;
    this.name = desc.name || null;
    this._norm = null;
    this._klass = null;
    this._unionPlanCache = null;
    this._sourceModel = null;
    if (desc.kind === 'model') persistence.decorateDef(this, desc);
  }

  // A declaration error: one issue, attributed to this schema.
  _reject(field, error, message) {
    throw new SchemaError([{ field, error, message }], this.name, this.kind);
  }

  _normalize() {
    if (this._norm) return this._norm;

    const fields = new Map();
    const methods = new Map();
    const computed = new Map();
    const derived = new Map();
    const hooks = new Map();
    const scopes = new Map();
    let defaultScope = null;
    const directives = [];
    const enumMembers = new Map();
    const ensures = [];

    const collision = (n, where) => this._reject(n, 'collision', n + ' collides with ' + where);
    const noteCollision = (n) => {
      if (fields.has(n)) collision(n, 'field');
      if (methods.has(n)) collision(n, 'method');
      if (computed.has(n)) collision(n, 'computed');
      if (derived.has(n)) collision(n, 'derived');
      if (hooks.has(n)) collision(n, 'hook');
    };
    const modelOnly = (what) => this._reject('', 'kind', what + ' is :model-only (this schema is :' + this.kind + ')');
    // Directive names are validated per kind — an unknown name is a
    // silently wrong schema, never a no-op. The
    // persistence set is validated by the seam below; the base kinds
    // accept exactly their matrix.
    const baseDirectives = this.kind === 'union' ? new Set(['on']) : new Set(['mixin']);

    for (const e of this._desc.entries) {
      switch (e.tag) {
        case 'field':
          // Canonical camelCase only, on every kind: a schema valid today
          // must stay valid when the persistence layer, which derives
          // column names from field names, loads.
          if (!isCanonicalName(e.name)) {
            this._reject(e.name, 'invalid-name',
              "field name '" + e.name + "' is not canonical camelCase. " +
              'Use a lowercase-first, alphanumeric identifier with no consecutive uppercase letters ' +
              "(e.g. 'mdmId' not 'mdmID').");
          }
          noteCollision(e.name);
          fields.set(e.name, fieldRecord(e));
          break;
        case 'method':
          noteCollision(e.name);
          methods.set(e.name, e.fn);
          break;
        case 'computed':
          noteCollision(e.name);
          computed.set(e.name, e.fn);
          break;
        case 'derived':
          noteCollision(e.name);
          derived.set(e.name, e.fn);
          break;
        case 'hook':
          if (this.kind !== 'model') modelOnly("lifecycle hook '" + e.name + "'");
          if (hooks.has(e.name)) collision(e.name, 'duplicate hook');
          hooks.set(e.name, e.fn);
          break;
        case 'scope':
          if (this.kind !== 'model') modelOnly("query scope '@scope :" + e.name + "'");
          if (scopes.has(e.name)) collision(e.name, 'scope');
          scopes.set(e.name, e.fn);
          break;
        case 'defaultScope':
          if (this.kind !== 'model') modelOnly('@defaultScope');
          if (defaultScope) this._reject('', 'collision', 'only one @defaultScope per model');
          defaultScope = e.fn;
          break;
        case 'directive':
          if (this.kind !== 'model' && !baseDirectives.has(e.name)) {
            this._reject('', 'directive', "unknown directive '@" + e.name + "' on :" + this.kind +
              ' — legal here: ' + [...baseDirectives].map((d) => '@' + d).join(', '));
          }
          directives.push({ name: e.name, args: e.args || [] });
          break;
        case 'enum-member':
          if (enumMembers.has(e.name)) this._reject(e.name, 'enum', "enum member ':" + e.name + "' is declared twice");
          enumMembers.set(e.name, e.value !== undefined ? e.value : e.name);
          break;
        case 'union-member':
          break;
        case 'ensure':
          ensures.push({
            message: e.message,
            field: e.field || '',
            async: e.async === true,
            fn: e.fn,
          });
          break;
        default:
          // An unrecognized entry tag is a silently wrong schema —
          // reject rather than drop (the unknown-name class at
          // the entry level).
          this._reject('', 'entry', "unknown schema entry tag '" + e.tag + "'");
      }
    }

    if (this.kind === 'shape' || this.kind === 'input' || this.kind === 'mixin' || this.kind === 'model') {
      expandMixins(this, fields, directives, {
        stack: [this.name || '<anon>'],
        seen: new Set([this.name || '<anon>']),
      });
    }

    // A value that is the name of a member holding a different value
    // resolves that input two ways (the compiler's checkEnumMembers, for
    // hand-built enums); an alias of the same value is unambiguous.
    for (const [n, v] of enumMembers) {
      if (typeof v === 'string' && enumMembers.has(v) && enumMembers.get(v) !== v) {
        this._reject(n, 'enum', "enum member ':" + n + "' has the value " + JSON.stringify(v) +
          ", which is the name of member ':" + v + "' — an input " + JSON.stringify(v) + ' would name both');
      }
    }

    let unionOn = null;
    const unionMembers = [];
    if (this.kind === 'union') {
      for (const d of directives) {
        if (d.name === 'on' && d.args?.[0]?.field) unionOn = d.args[0].field;
      }
      for (const e of this._desc.entries) {
        if (e.tag === 'union-member') unionMembers.push(e.name);
      }
    }

    const norm = {
      fields, methods, computed, derived, hooks, scopes, defaultScope,
      directives, enumMembers, ensures,
      hasAsyncEnsures: ensures.some((r) => r.async),
      unionOn, unionMembers,
    };
    // Kind 'model' cannot exist without the persistence runtime (the
    // constructor rejects), so the seam is present here by
    // construction: relations, tableName, reserved-name enforcement,
    // and the directive/argument validation attach now.
    //
    // CACHE ONLY ON SUCCESS. finishModelNorm is where every model-level
    // rejection lives — the column-ownership gate, the natural-key
    // posture, attr validation, duplicate directives, unknown @index
    // columns — and caching before it ran latched a norm with
    // `columns`, `columnOf`, `fieldOf` and `relations` all undefined.
    // The schema then reported NO error on every later call and failed
    // as a TypeError deep in a query instead. A rejected model must
    // keep rejecting, with the same message, forever.
    if (this.kind === 'model') persistence.finishModelNorm(this, norm);
    // The fields each preparation stage acts on, in declaration order,
    // so a stage no field asks for costs nothing per validation. Like
    // the rest of the norm, the lists are fixed at first normalize: a
    // field record is never edited after it.
    const entries = [...fields];
    norm.stages = {
      transform: entries.filter(([, f]) => f.transform),
      coerce: entries.filter(([, f]) => f.coerce),
      default: entries.filter(([, f]) => f.constraints?.default !== undefined),
      date: entries.filter(([, f]) => f.typeName === 'date' || f.typeName === 'datetime'),
    };
    this._norm = norm;
    return this._norm;
  }

  // ── :union dispatch (lazy plan: value → constituent map) ───────────

  _unionPlan() {
    if (this._unionPlanCache && this._unionPlanCache.gen === registryGen) {
      return this._unionPlanCache.plan;
    }
    const norm = this._normalize();
    const disc = norm.unionOn;
    if (this.kind !== 'union' || !disc) {
      throw new Error("schema: '" + (this.name || 'anon') + "' is not a :union");
    }
    const map = new Map();
    const members = [];
    for (const name of norm.unionMembers) {
      const def = SchemaRegistry.get(name);
      if (!def) this._reject('', 'union', 'unknown union constituent: ' + name + ' (import the file that declares it)');
      members.push(def);
      const f = def._normalize().fields.get(disc);
      if (!f || f.typeName !== 'literal-union' || !f.literals?.length) {
        this._reject(disc, 'union', name + " must declare '" + disc +
          "' as a string-literal type (e.g. " + disc + '! "click") to join union ' + (this.name || ''));
      }
      for (const lit of f.literals) {
        if (map.has(lit)) {
          this._reject(disc, 'union', 'duplicate discriminator value ' + JSON.stringify(lit) +
            ' in ' + (map.get(lit).name || 'anon') + ' and ' + name);
        }
        map.set(lit, def);
      }
    }
    const plan = {
      disc, map,
      expected: [...map.keys()].join(' | '),
      hasAsyncEnsures: members.some((d) => d._normalize().hasAsyncEnsures),
    };
    this._unionPlanCache = { gen: registryGen, plan };
    return plan;
  }

  _unionResolve(data) {
    const plan = this._unionPlan();
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return { issue: { field: plan.disc, error: 'union', message: 'expected an object with ' + plan.disc } };
    }
    const def = plan.map.get(data[plan.disc]);
    if (!def) {
      return { issue: { field: plan.disc, error: 'union', message: 'expected one of ' + plan.expected } };
    }
    return { def };
  }

  // Eager-derived entries (!>) — one pass, declaration order,
  // materialized once at instance creation (use ~> for live
  // recomputation). Own enumerable properties, so they round-trip
  // through Object.keys / JSON.stringify.
  _applyEagerDerived(inst) {
    const norm = this._normalize();
    if (!norm.derived.size) return;
    for (const [n, fn] of norm.derived) {
      const v = fn.call(inst);
      Object.defineProperty(inst, n, {
        value: v, enumerable: true, writable: true, configurable: true,
      });
    }
  }

  // Stage 10 walks the already-normalized graph bottom-up. Validation
  // never constructs a child or runs its eager-derived fields; the
  // complete root graph must clear stages 1–9 before this walk starts.
  // `original` preserves existing nested instance identity when the
  // normalized field graph is unchanged.
  _materializeValidatedValue(working, original, existing) {
    this._materializeNestedValues(working, original, existing);
    return this._materializeOwnValidatedValue(working, original, existing);
  }

  _materializeNestedValues(working, original, existing) {
    const norm = this._normalize();
    for (const [n, f] of norm.fields) {
      const child = nestedDef(f.typeName);
      if (!child) continue;
      const value = working[n];
      if (value === undefined || value === null) continue;
      const oldValue = original == null ? undefined : original[n];
      if (f.array) {
        if (!Array.isArray(value)) continue;
        const out = new Array(value.length);
        for (let i = 0; i < value.length; i++) {
          try {
            out[i] = child._materializeResolvedValue(
              value[i],
              Array.isArray(oldValue) ? oldValue[i] : undefined,
              existing,
            );
          } catch (error) {
            throw materializationError(error, n + '[' + i + ']');
          }
        }
        working[n] = out;
      } else {
        try {
          working[n] = child._materializeResolvedValue(value, oldValue, existing);
        } catch (error) {
          throw materializationError(error, n);
        }
      }
    }
  }

  _materializeOwnValidatedValue(working, original, existing) {
    const norm = this._normalize();
    if (existing) {
      let unchanged = original !== null && typeof original === 'object';
      if (unchanged) {
        for (const [n] of norm.fields) {
          if (working[n] !== original[n]) { unchanged = false; break; }
        }
      }
      if (unchanged) return original;
    }

    const inst = new (this._getClass())(working);
    this._applyEagerDerived(inst);
    return inst;
  }

  _materializeResolvedValue(working, original, existing) {
    if (this.kind === 'union') {
      const resolved = this._unionResolve(working);
      if (resolved.issue) return working;
      return resolved.def._materializeValidatedValue(working, original, existing);
    }
    return this._materializeValidatedValue(working, original, existing);
  }

  // `@ensure` predicates — schema-level cross-field invariants,
  // running AFTER per-field validation against typed, defaulted data.
  // Truthy → pass; falsy or thrown → the declared message. All run;
  // declaration order preserved.
  _applyEnsures(data) {
    const ensures = this._normalize().ensures;
    if (!ensures.length) return [];
    const errs = [];
    for (const r of ensures) {
      if (!this._syncEnsureVerdict(r, data)) errs.push(ensureIssue(r));
    }
    return errs;
  }

  // A plain @ensure's verdict; a check that throws fails. A promise is
  // always truthy, so a check that answers with one would pass without
  // being consulted; it is a declaration error (only @ensure! awaits),
  // raised loudly rather than read as a verdict.
  _syncEnsureVerdict(r, data) {
    try {
      const result = r.fn(data);
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        throw new SchemaEnsureError(
          "schema '" + (this.name || 'anon') + "': @ensure \"" + (r.message || 'ensure') +
          "\" answered with a promise, which a plain @ensure would read as passing — declare it '@ensure!' to await it");
      }
      return !!result;
    } catch (err) {
      if (err instanceof SchemaEnsureError) throw err;
      return false;
    }
  }

  // Async-aware pass: plain refinements answer inline, @ensure! ones run
  // CONCURRENTLY; issues surface in declaration order.
  async _applyEnsuresAsync(data) {
    const ensures = this._normalize().ensures;
    if (!ensures.length) return [];
    const passed = await Promise.all(ensures.map((r) => (r.async
      ? (async () => { try { return !!(await r.fn(data)); } catch { return false; } })()
      : this._syncEnsureVerdict(r, data))));
    return ensures.filter((r, i) => !passed[i]).map(ensureIssue);
  }

  // Transitive async status: can this schema REACH a schema with an
  // async refinement — through nested fields, array element types, or
  // union constituents? Reachability over a possibly-cyclic, mutable
  // graph: a revisited node contributes "not proven async" (the root's
  // DFS still visits every reachable node, so the root's answer is
  // exact), and only the queried root memoizes, keyed on the registry
  // generation — a later registration invalidates every memo, so a
  // schema that becomes reachable-async re-plans on next use.
  _transitiveAsync() {
    if (this._taGen === registryGen) return this._taCache;
    const seen = new Set();
    const walk = (def) => {
      if (seen.has(def)) return false;
      seen.add(def);
      const norm = def._normalize();
      if (norm.hasAsyncEnsures) return true;
      if (def.kind === 'union') {
        for (const name of norm.unionMembers) {
          const m = SchemaRegistry.get(name);
          if (m && walk(m)) return true;
        }
        return false;
      }
      for (const f of norm.fields.values()) {
        const child = nestedDef(f.typeName);
        if (child && walk(child)) return true;
      }
      return false;
    };
    this._taCache = walk(this);
    this._taGen = registryGen;
    return this._taCache;
  }

  // Field types resolve at first validation, not at declaration: by
  // then the module's later schemas have registered, so a forward
  // reference resolves and a name that still resolves to nothing is a
  // misspelling or a missing import. Memoized on the registry
  // generation; only success is remembered.
  _assertFieldTypes() {
    if (this._ftGen === registryGen) return;
    const issues = [];
    for (const [n, f] of this._normalize().fields) {
      if (f.typeName === 'literal-union' || types[f.typeName] || SchemaRegistry.has(f.typeName)) continue;
      issues.push({ field: n, error: 'type', message: n + ": unknown type '" + f.typeName + "' (correct the spelling, or import the file that declares it)" });
    }
    if (issues.length) throw new SchemaError(issues, this.name, this.kind);
    this._ftGen = registryGen;
  }

  // A schema that can reach ≥1 @ensure! is async-validating: sync
  // entry points refuse loudly rather than sometimes-returning a
  // promise or silently accepting an unawaited refinement.
  _assertSyncValidatable(api) {
    if (!this._transitiveAsync()) return;
    const own = this.kind !== 'union' && this._normalize().hasAsyncEnsures;
    throw new Error(
      "schema '" + (this.name || 'anon') + "' has async refinements (@ensure!" +
      (own ? '' : ' in a nested or constituent schema') + '); ' +
      '.' + api + '() is sync. Use parseAsync/safeAsync/okAsync instead.');
  }

  _getClass() {
    if (this._klass) return this._klass;
    const norm = this._normalize();
    const name = this.name || 'Schema';

    const fieldNames = [...norm.fields.keys()];
    const klass = ({ [name]: class {
      constructor(data) {
        if (data && typeof data === 'object') {
          for (const k of fieldNames) {
            if (k in data && data[k] !== undefined) this[k] = data[k];
          }
        }
      }
    } })[name];

    for (const [n, fn] of norm.methods) {
      Object.defineProperty(klass.prototype, n, {
        value: fn, writable: true, enumerable: false, configurable: true,
      });
    }
    for (const [n, fn] of norm.computed) {
      Object.defineProperty(klass.prototype, n, {
        get: fn, enumerable: false, configurable: true,
      });
    }

    this._klass = klass;
    return klass;
  }

  // Coerce ISO date strings to Date for date/datetime fields — over
  // JSON a date is a string. Only ISO-shaped strings coerce (a lax
  // `new Date("5")` would let bad input slip through as a bogus
  // Date). Array fields coerce element-wise.
  _coerceDates(working) {
    const dates = this._normalize().stages.date;
    if (dates.length === 0) return;
    const isoShaped = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(s);
    // A day that does not exist leaves the string in place for the
    // type check to reject.
    const toDate = (s) => {
      if (!dayExists(s)) return s;
      const d = new Date(s);
      return Number.isNaN(d.getTime()) ? s : d;
    };
    for (const [n, f] of dates) {
      const v = working[n];
      if (f.array && Array.isArray(v)) {
        working[n] = v.map((el) => (isoShaped(el) ? toDate(el) : el));
      } else if (isoShaped(v)) {
        working[n] = toDate(v);
      }
    }
  }

  // Field validation, and — because nested values validate through
  // the child schema's FULL pipeline — nested normalization: on
  // success the child's normalized value writes back into `data`
  // (always a replacement, never an in-place write, since `data` is a
  // working copy whose array/object values are still shared with
  // caller input). Without `collect` the first issue answers false:
  // `errors` is then null, and constraintIssues answers non-null only
  // once it has added an issue.
  _validateFields(data, collect, skip, opts) {
    const norm = this._normalize();
    this._assertFieldTypes();
    const errors = collect ? [] : null;
    for (const [n, f] of norm.fields) {
      if (skip && skip.has(n)) continue;
      let v = data == null ? undefined : data[n];
      if (v === undefined || v === null) {
        if (f.required) {
          if (!collect) return false;
          errors.push({ field: n, error: 'required', message: n + ' is required' });
        }
        continue;
      }
      if (f.array) {
        if (!Array.isArray(v)) {
          if (!collect) return false;
          errors.push({ field: n, error: 'type', message: n + ' must be an array' });
          continue;
        }
        if (constraintIssues(errors, n, v, f.constraints, true) !== null && !collect) return false;
        let bad = false;
        let changed = false;
        const out = new Array(v.length);
        for (let i = 0; i < v.length; i++) {
          const res = validateValue(v[i], f.typeName, opts);
          if (res.errors) {
            if (!collect) return false;
            prefixIssues(errors, n + '[' + i + ']', res.errors);
            bad = true;
          } else {
            out[i] = res.value;
            if (res.value !== v[i]) changed = true;
          }
        }
        if (!bad && changed) data[n] = out;
        continue;
      }
      if (f.typeName === 'literal-union') {
        if (!f.literals.includes(v)) {
          if (!collect) return false;
          errors.push(literalIssue(n, f));
          continue;
        }
      } else {
        const res = validateValue(v, f.typeName, opts);
        if (res.errors) {
          if (!collect) return false;
          prefixIssues(errors, n, res.errors);
          continue;
        }
        if (res.value !== v) data[n] = v = res.value;
      }
      if (f.constraints !== null && constraintIssues(errors, n, v, f.constraints, false) !== null && !collect) return false;
    }
    return collect ? errors : true;
  }

  _applyDefaults(data) {
    for (const [n, f] of this._normalize().stages.default) {
      if (data[n] === undefined || data[n] === null) {
        const d = f.constraints.default;
        data[n] = (typeof d === 'object' && d !== null && !(d instanceof RegExp))
          ? structuredClone(d) : d;
      }
    }
    return data;
  }

  // Inline field transforms run once during parse (and safe/ok). Each
  // receives the whole raw input as `it`; its return becomes the
  // field's candidate value before default + validation.
  _applyTransforms(raw, working) {
    const errors = [];
    for (const [n, f] of this._normalize().stages.transform) {
      try {
        working[n] = f.transform(raw);
      } catch (e) {
        errors.push({ field: n, error: 'transform', message: e?.message || String(e) });
      }
    }
    return errors;
  }

  // `~type` / `~:name` coercions: the wire value converts before
  // defaults and validation, so range checks see the coerced value.
  // Failed coercions land in `failed` so per-field validation doesn't
  // double-report. Mutually exclusive with transforms at compile time.
  _applyCoercions(working, failed) {
    const errors = [];
    for (const [n, f] of this._normalize().stages.coerce) {
      const v = working[n];
      if (v === undefined || v === null) continue;
      if (f.coercer) {
        const entry = namedCoercers.get(f.coercer);
        if (!entry) {
          throw new Error(
            "schema: no coercer registered for '~:" + f.coercer + "' (field '" + n + "' on " +
            (this.name || 'anon') + "). Register it with registerCoercer('" + f.coercer + "', fn).");
        }
        const input = entry.raw ? v : String(v).trim();
        let out;
        try { out = entry.fn(input); } catch { out = null; }
        if (out === null || out === undefined) {
          errors.push({ field: n, error: 'coerce', message: n + ' is not a valid ' + f.coercer });
          failed.add(n);
        } else {
          working[n] = out;
        }
        continue;
      }
      const r = COERCERS[f.typeName] ? COERCERS[f.typeName](v) : { ok: false };
      if (r.ok) {
        working[n] = r.value;
      } else {
        errors.push({ field: n, error: 'coerce', message: n + ' cannot be coerced to ' + f.typeName });
        failed.add(n);
      }
    }
    return errors;
  }

  // Issues ranked by their root field's declaration position, stable
  // within a rank; unknown roots rank last. Valid input has none to rank.
  _orderFieldErrors(early, fieldErrors) {
    if (early.length === 0 && fieldErrors.length === 0) return fieldErrors;
    const order = new Map();
    let index = 0;
    for (const [name] of this._normalize().fields) order.set(name, index++);
    return early.concat(fieldErrors).map((issue, seq) => {
      const root = String(issue.field || '').split(/[.[]/, 1)[0];
      return { issue, seq, rank: order.has(root) ? order.get(root) : index };
    }).sort((a, b) => a.rank - b.rank || a.seq - b.seq).map((entry) => entry.issue);
  }

  _validateEnum(data, collect) {
    const norm = this._normalize();
    for (const [n, v] of norm.enumMembers) {
      if (data === n || data === v) return collect ? [] : true;
    }
    if (!collect) return false;
    const members = [...norm.enumMembers.keys()].join(', ');
    return [{ field: '', error: 'enum', message: (this.name || 'enum') + ' expected one of: ' + members }];
  }

  _materializeEnum(data) {
    const norm = this._normalize();
    for (const [n, v] of norm.enumMembers) {
      if (data === n || data === v) return v;
    }
    return data;
  }

  // ── the canonical validation pipeline ───────────────────────────────
  //
  // ONE value-returning pipeline (sync and its async twin) behind
  // every entry point, per field in declaration order:
  //   1. structure check          2. copy into a working value
  //   3. transforms               4. coercions
  //   5. defaults                 6. date normalization
  //   7. field validation         8. nested normalization/write-back
  //   9. refinements             10. materialization + eager-derived
  // Returns { ok: true, value } | { ok: false, errors } — plus
  // `from` (the union member that produced the errors, so throwing
  // wrappers attribute correctly) and `thrown` (an eager-derived
  // throw, which parse propagates raw and safe reports as an issue).
  // `materialize: false` stops root materialization after stage 9;
  // `materializeNested` controls the stage-10 graph walk. Stages 7–8
  // run fused inside
  // _validateFields: a nested value validates through the child's
  // full pipeline exactly once, and that same run's normalized value
  // writes back into the parent working value.
  _runSync(data, opts) {
    if (this.kind === 'union') {
      const r = this._unionResolve(data);
      return r.issue ? { ok: false, errors: [r.issue] } : fromConstituent(r.def._runSync(data, opts), r.def);
    }
    if (this.kind === 'enum') {
      const errs = this._validateEnum(data, true);
      return errs.length ? { ok: false, errors: errs } : { ok: true, value: this._materializeEnum(data) };
    }
    const objIssue = objectIssue(data);
    if (objIssue) return { ok: false, errors: [objIssue] };
    const working = { ...data };
    const failed = new Set();
    const early = this._prepare(data, working, failed);
    const errs = this._orderFieldErrors(early, this._validateFields(working, true, failed, opts));
    if (errs.length) return { ok: false, errors: errs };
    const ensureErrs = opts?.skipEnsures ? [] : this._applyEnsures(working);
    if (ensureErrs.length) return { ok: false, errors: ensureErrs };
    return this._finish(working, null, opts);
  }

  // Async twin: identical stages, but nested/union-typed fields await
  // the children's async pipelines — an @ensure! at any depth is
  // awaited, never silently accepted — and refinements await per
  // _applyEnsuresAsync.
  async _runAsync(data, opts) {
    if (this.kind === 'union') {
      const r = this._unionResolve(data);
      return r.issue ? { ok: false, errors: [r.issue] } : fromConstituent(await r.def._runAsync(data, opts), r.def);
    }
    if (this.kind === 'enum') return this._runSync(data, opts);
    const objIssue = objectIssue(data);
    if (objIssue) return { ok: false, errors: [objIssue] };
    const working = { ...data };
    const failed = new Set();
    const early = this._prepare(data, working, failed);
    const errs = this._orderFieldErrors(early, await this._validateFieldsAsync(working, failed, opts));
    if (errs.length) return { ok: false, errors: errs };
    const ensureErrs = opts?.skipEnsures ? [] : await this._applyEnsuresAsync(working);
    if (ensureErrs.length) return { ok: false, errors: ensureErrs };
    return this._finish(working, null, opts);
  }

  // Stages 3–6 on the working copy: transforms, coercions, defaults,
  // dates. Answers the transform and coercion issues; `failed` collects
  // the fields whose coercion failed, so field validation does not
  // report them twice.
  _prepare(raw, working, failed) {
    const early = this._applyTransforms(raw, working);
    for (const issue of this._applyCoercions(working, failed)) early.push(issue);
    this._applyDefaults(working);
    this._coerceDates(working);
    return early;
  }

  // Stage 10. `original` is the value an existing-value run checks, kept
  // (with its nested instances) where the normalized graph is unchanged;
  // null for new input.
  _finish(working, original, opts) {
    const existing = original !== null;
    try {
      if (opts?.materializeNested) this._materializeNestedValues(working, original, existing);
      return { ok: true, value: opts?.materialize ? this._materializeOwnValidatedValue(working, original, existing) : working };
    } catch (error) {
      return { ok: false, errors: null, ...unwrapMaterializationError(error) };
    }
  }

  // Async field validation is one declaration-order walk. Nested
  // children are awaited at their field position rather than appended
  // after all primitive issues, so the issue stream remains the schema's
  // written order at every depth.
  async _validateFieldsAsync(working, failed, opts) {
    const norm = this._normalize();
    this._assertFieldTypes();
    const errors = [];
    for (const [n, f] of norm.fields) {
      if (failed && failed.has(n)) continue;
      const v = working[n];
      if (v === undefined || v === null) {
        if (f.required) errors.push({ field: n, error: 'required', message: n + ' is required' });
        continue;
      }
      if (f.array) {
        if (!Array.isArray(v)) {
          errors.push({ field: n, error: 'type', message: n + ' must be an array' });
          continue;
        }
        constraintIssues(errors, n, v, f.constraints, true);
        const out = new Array(v.length);
        let bad = false;
        for (let i = 0; i < v.length; i++) {
          const res = await validateValueAsync(v[i], f.typeName, opts);
          if (res.errors) {
            bad = true;
            prefixIssues(errors, n + '[' + i + ']', res.errors);
          } else {
            out[i] = res.value;
          }
        }
        if (!bad) working[n] = out;
        continue;
      }
      if (f.typeName === 'literal-union') {
        if (!f.literals.includes(v)) {
          errors.push(literalIssue(n, f));
          continue;
        }
      } else {
        const res = await validateValueAsync(v, f.typeName, opts);
        if (res.errors) {
          prefixIssues(errors, n, res.errors);
          continue;
        }
        working[n] = res.value;
      }
      if (f.constraints !== null) constraintIssues(errors, n, working[n], f.constraints, false);
    }
    return errors;
  }

  _runExistingSync(data, opts) {
    if (this.kind === 'union') {
      const r = this._unionResolve(data);
      return r.issue ? { ok: false, errors: [r.issue] } : fromConstituent(r.def._runExistingSync(data, opts), r.def);
    }
    if (this.kind === 'enum') return this._runSync(data, opts);
    const objIssue = objectIssue(data);
    if (objIssue) return { ok: false, errors: [objIssue] };
    const working = { ...data };
    const errs = this._validateFields(working, true, null, { ...opts, existing: true });
    if (errs.length) return { ok: false, errors: errs };
    const ensureErrs = opts?.skipEnsures ? [] : this._applyEnsures(working);
    if (ensureErrs.length) return { ok: false, errors: ensureErrs };
    return this._finish(working, data, opts);
  }

  async _runExistingAsync(data, opts) {
    if (this.kind === 'union') {
      const r = this._unionResolve(data);
      return r.issue ? { ok: false, errors: [r.issue] } : fromConstituent(await r.def._runExistingAsync(data, opts), r.def);
    }
    if (this.kind === 'enum') return this._runSync(data, opts);
    const objIssue = objectIssue(data);
    if (objIssue) return { ok: false, errors: [objIssue] };
    const working = { ...data };
    const errs = await this._validateFieldsAsync(working, null, { ...opts, existing: true });
    if (errs.length) return { ok: false, errors: errs };
    const ensureErrs = opts?.skipEnsures ? [] : await this._applyEnsuresAsync(working);
    if (ensureErrs.length) return { ok: false, errors: ensureErrs };
    return this._finish(working, data, opts);
  }

  parse(data) {
    if (this.kind === 'mixin') throw notInstantiable(this);
    this._assertSyncValidatable('parse');
    return parsed(this, this._runSync(data, PARSE));
  }

  // Array combinator: `Schema.array` is a list-of-this schema with the
  // same validation family. Item failures aggregate, tagged `[index]`.
  get array() {
    const elem = this;
    const notArray = (data) => {
      const got = data === null ? 'null'
        : data === undefined ? 'undefined'
        : typeof data === 'object' ? ('an object with keys [' + Object.keys(data).join(', ') + ']')
        : typeof data;
      return { field: '', error: 'not_array', message: 'expected an array, received ' + got };
    };
    const at = (i, issue) => ({ ...issue, field: '[' + i + ']' + (issue.field ? '.' + issue.field : '') });
    const collect = (results) => {
      const value = [];
      const errors = [];
      results.forEach((r, i) => {
        if (r.ok) value.push(r.value);
        else for (const e of r.errors) errors.push(at(i, e));
      });
      return { value, errors };
    };
    // An item's SchemaError joins the list; any other throw propagates.
    const itemFailed = (errors, i, e) => {
      if (!(e instanceof SchemaError)) throw e;
      for (const issue of e.issues) errors.push(at(i, issue));
    };
    const parseItems = (data) => {
      const value = [];
      const errors = [];
      data.forEach((x, i) => {
        try { value.push(elem.parse(x)); } catch (e) { itemFailed(errors, i, e); }
      });
      return { value, errors };
    };
    const parseItemsAsync = async (data) => {
      const value = [];
      const errors = [];
      for (let i = 0; i < data.length; i++) {
        try { value.push(await elem.parseAsync(data[i])); } catch (e) { itemFailed(errors, i, e); }
      }
      return { value, errors };
    };
    const requireArray = (data) => {
      if (!Array.isArray(data)) throw new SchemaError([notArray(data)], elem.name, elem.kind);
      return data;
    };
    const parsedList = ({ value, errors }) => {
      if (errors.length) throw new SchemaError(errors, elem.name, elem.kind);
      return value;
    };
    const safeList = ({ value, errors }) => (errors.length ? { ok: false, value: null, errors } : { ok: true, value, errors: null });
    return {
      parse(data) {
        return parsedList(parseItems(requireArray(data)));
      },
      safe(data) {
        if (!Array.isArray(data)) return { ok: false, value: null, errors: [notArray(data)] };
        return safeList(collect(data.map((x) => elem.safe(x))));
      },
      ok(data) {
        return Array.isArray(data) && data.every((x) => elem.ok(x));
      },
      async parseAsync(data) {
        return parsedList(await parseItemsAsync(requireArray(data)));
      },
      async safeAsync(data) {
        if (!Array.isArray(data)) return { ok: false, value: null, errors: [notArray(data)] };
        return safeList(collect(await Promise.all(data.map((x) => elem.safeAsync(x)))));
      },
      async okAsync(data) {
        return Array.isArray(data) && (await Promise.all(data.map((x) => elem.okAsync(x)))).every(Boolean);
      },
      toJSONSchema() {
        return { type: 'array', items: elem.toJSONSchema() };
      },
    };
  }

  safe(data) {
    if (this.kind === 'mixin') return mixinVerdict();
    this._assertSyncValidatable('safe');
    return verdict(this._runSync(data, SAFE));
  }

  ok(data) {
    if (this.kind === 'mixin') return false;
    this._assertSyncValidatable('ok');
    return this._runSync(data, OK).ok;
  }

  // Async entry points — work on EVERY schema (sync-only ones resolve
  // immediately); REQUIRED when @ensure! refinements are reachable.
  async parseAsync(data) {
    if (this.kind === 'mixin') throw notInstantiable(this);
    return parsed(this, await this._runAsync(data, PARSE));
  }

  async safeAsync(data) {
    if (this.kind === 'mixin') return mixinVerdict();
    return verdict(await this._runAsync(data, SAFE));
  }

  async okAsync(data) {
    if (this.kind === 'mixin') return false;
    return (await this._runAsync(data, OK)).ok;
  }

  // ── projection algebra ──────────────────────────────────────────────

  pick(...keys) {
    return derive(this, (src) => {
      const out = new Map();
      for (const k of knownFields(this, src, keys, 'pick')) out.set(k, src.get(k));
      return out;
    });
  }

  omit(...keys) {
    return derive(this, (src) => {
      const drop = new Set(knownFields(this, src, keys, 'omit'));
      const out = new Map();
      for (const [k, v] of src) if (!drop.has(k)) out.set(k, v);
      return out;
    });
  }

  partial() {
    return derive(this, (src) => {
      const out = new Map();
      for (const [k, v] of src) out.set(k, { ...v, required: false });
      return out;
    });
  }

  required(...keys) {
    return derive(this, (src) => {
      const req = new Set(knownFields(this, src, keys, 'required'));
      const out = new Map();
      for (const [k, v] of src) out.set(k, { ...v, required: req.has(k) ? true : v.required });
      return out;
    });
  }

  extend(other) {
    if (!(other instanceof SchemaDef)) {
      throw new Error('extend(): argument must be a schema value');
    }
    if (other.kind === 'union') {
      throw new Error('extend(): :union schemas have no fields to merge');
    }
    return derive(this, (src) => {
      const merged = new Map(src);
      const otherFields = other._normalize().fields;
      for (const [k, v] of otherFields) {
        if (merged.has(k)) {
          throw new Error("extend(): field '" + k + "' collides between " + (this.name || 'schema') + ' and ' + (other.name || 'other'));
        }
        merged.set(k, v);
      }
      return merged;
    });
  }

  toJSONSchema() {
    const ctx = { defs: new Map(), expanding: new Set() };
    const root = jSONSchemaBody(this, ctx);
    root.$schema = 'https://json-schema.org/draft/2020-12/schema';
    if (this.name) root.title = this.name;
    if (ctx.defs.size) {
      root.$defs = {};
      for (const [k, v] of ctx.defs) root.$defs[k] = v;
    }
    return root;
  }
}

// ── JSON Schema export (draft 2020-12) ───────────────────────────────
// Field types map per the reference table; nested registry schemas
// become `$ref`s under `$defs` (cycle-safe); enums map to `enum`,
// unions to `oneOf` + a discriminator. Transforms and refinements
// export as `description` annotations, never silently dropped.

// Null-prototype: indexed by the user's field type name (see `types`).
const JSON_TYPES = {
  __proto__: null,
  string:   () => ({ type: 'string' }),
  text:     () => ({ type: 'string' }),
  email:    () => ({ type: 'string', format: 'email' }),
  url:      () => ({ type: 'string', format: 'uri' }),
  uuid:     () => ({ type: 'string', format: 'uuid' }),
  phone:    () => ({ type: 'string', pattern: '^[\\d\\s\\-+()]+$' }),
  zip:      () => ({ type: 'string', pattern: '^\\d{5}(-\\d{4})?$' }),
  number:   () => ({ type: 'number' }),
  integer:  () => ({ type: 'integer' }),
  boolean:  () => ({ type: 'boolean' }),
  date:     () => ({ type: 'string', format: 'date' }),
  datetime: () => ({ type: 'string', format: 'date-time' }),
  json:     () => ({}),
  variant:  () => ({}),
  any:      () => ({}),
};

function fieldJSONSchema(f, ctx) {
  let s;
  if (f.typeName === 'literal-union' && f.literals?.length) {
    s = f.literals.length === 1 ? { const: f.literals[0] } : { enum: [...f.literals] };
  } else if (JSON_TYPES[f.typeName]) {
    s = JSON_TYPES[f.typeName]();
  } else {
    const sub = SchemaRegistry.get(f.typeName);
    s = sub ? jSONSchemaRef(sub, ctx) : {};
  }
  const c = f.constraints;
  if (c && !f.array) {
    if (s.type === 'string') {
      if (c.min != null) s.minLength = c.min;
      if (c.max != null) s.maxLength = c.max;
      if (c.regex) s.pattern = c.regex.source;
    } else if (s.type === 'number' || s.type === 'integer') {
      if (c.min != null) s.minimum = c.min;
      if (c.max != null) s.maximum = c.max;
    }
  }
  if (f.array) {
    const items = s;
    s = { type: 'array', items };
    if (c) {
      if (c.min != null) s.minItems = c.min;
      if (c.max != null) s.maxItems = c.max;
    }
  }
  if (c && c.default !== undefined) s.default = c.default;
  const note = (text) => { s.description = (s.description ? s.description + ' ' : '') + text; };
  if (f.coerce) note('Coerced from wire data (' + (f.coercer ? '~:' + f.coercer : '~' + f.typeName) + ').');
  if (f.transform) note('Derived via transform; the raw input may use different keys.');
  return s;
}

function jSONSchemaRef(def, ctx) {
  const name = def.name || 'Anon';
  if (!ctx.defs.has(name) && !ctx.expanding.has(name)) {
    ctx.expanding.add(name);
    ctx.defs.set(name, null);
    ctx.defs.set(name, jSONSchemaBody(def, ctx));
    ctx.expanding.delete(name);
  }
  return { $ref: '#/$defs/' + name };
}

function jSONSchemaBody(def, ctx) {
  const norm = def._normalize();

  if (def.kind === 'enum') {
    return { enum: [...new Set(norm.enumMembers.values())] };
  }

  if (def.kind === 'union') {
    const plan = def._unionPlan();
    const oneOf = norm.unionMembers.map((name) => {
      const member = SchemaRegistry.get(name);
      return member ? jSONSchemaRef(member, ctx) : {};
    });
    return { oneOf, discriminator: { propertyName: plan.disc } };
  }

  // Fielded kinds: a field is required on the wire only when
  // `!`-marked AND defaultless (defaults apply before the check).
  def._assertFieldTypes();
  const properties = {};
  const required = [];
  for (const [n, f] of norm.fields) {
    properties[n] = fieldJSONSchema(f, ctx);
    if (f.required && f.constraints?.default === undefined) required.push(n);
  }
  // A model's wire shape includes the DB-managed columns toJSON()
  // carries (id, FK columns, timestamps, deletedAt).
  if (def.kind === 'model') persistence.jsonSchemaModelColumns(def, properties);
  const out = { type: 'object', properties };
  if (required.length) out.required = required;
  if (norm.ensures.length) {
    out.description = 'Refinements (not expressible in JSON Schema): ' +
      norm.ensures.map((r) => r.message).join('; ') + '.';
  }
  return out;
}

// The algebra's field names (an array argument spreads), each of which
// must exist on the source.
function knownFields(def, src, keys, op) {
  const names = keys.flat();
  for (const k of names) {
    if (!src.has(k)) throw new Error(op + ": unknown field '" + k + "' on " + (def.name || 'schema'));
  }
  return names;
}

function derive(source, transform) {
  if (source.kind === 'union') {
    throw new Error('schema algebra (.pick/.omit/.partial/.required/.extend) is not supported on :union — derive from a constituent schema instead');
  }
  if (source.kind === 'enum') {
    throw new Error('schema algebra is not supported on :enum — an enum has no field set');
  }
  // A model projects over its FULL column set — declared fields plus
  // the implicit id/timestamps/softDelete/FK columns the runtime
  // manages — so a client view can pick `id` or `createdAt`. The
  // derived value is always a :shape: ORM surface never carries over.
  const src = source.kind === 'model'
    ? persistence.projectableFields(source)
    : source._normalize().fields;
  const entries = [];
  for (const [, f] of transform(src)) {
    entries.push({ ...f, tag: 'field', modifiers: f.required ? ['!'] : f.optional ? ['?'] : [] });
  }
  const name = (source.name || 'Schema') + 'Derived';
  // Derived schemas bypass the registry — their synthetic names must
  // not shadow the source.
  const derived = new SchemaDef({ kind: 'shape', name, entries });
  // sourceModel propagates through chained algebra: tooling follows the
  // chain back to the original :model for projection hints.
  derived._sourceModel = source._sourceModel || (source.kind === 'model' ? source : null);
  return derived;
}

function expandMixins(host, fields, directives, ctx) {
  for (const d of directives) {
    if (d.name !== 'mixin' || !d.args || !d.args[0]) continue;
    const target = d.args[0].target;
    if (!target) continue;
    if (ctx.stack.includes(target)) host._reject('', 'mixin-cycle', 'mixin cycle: ' + ctx.stack.concat(target).join(' -> '));
    if (ctx.seen.has(target)) continue;
    const mx = SchemaRegistry.getKind(target, 'mixin');
    if (!mx) host._reject('', 'mixin-missing', 'unknown mixin: ' + target);
    ctx.seen.add(target);
    ctx.stack.push(target);
    // Nested mixins first (depth-first), then the mixin's own fields.
    const childDirectives = mx._desc.entries
      .filter((e) => e.tag === 'directive' && e.name === 'mixin')
      .map((e) => ({ name: e.name, args: e.args || [] }));
    expandMixins(host, fields, childDirectives, ctx);
    for (const e of mx._desc.entries) {
      if (e.tag !== 'field') continue;
      const from = e.name + ' from mixin ' + target;
      if (fields.has(e.name)) host._reject(e.name, 'mixin-collision', from + ' collides with existing field');
      // A mixin owns no row identity: the compiler refuses an inline
      // @primary on a mixin field, and a hand-built one is refused here
      // rather than dropped, which would leave the including model on a
      // surrogate key.
      if (e.primary === true) {
        host._reject(e.name, 'mixin-primary', from + " carries inline '@primary' — a mixin cannot declare the primary key; declare it on the :model");
      }
      // A mixin field may carry persistence metadata (@unique, {attrs})
      // for the :model that includes it; expanding it into any other
      // kind would silently strip that metadata — reject instead.
      if (host.kind !== 'model' && (e.unique === true || e.attrs)) {
        host._reject(e.name, 'mixin-persistence',
          from + ' carries persistence metadata (@unique/attrs) — :model-only; a :' + host.kind + ' cannot include it');
      }
      fields.set(e.name, fieldRecord(e));
    }
    ctx.stack.pop();
  }
}

function __schema(descriptor) {
  const def = new SchemaDef(descriptor);
  // Named schemas land in the registry so nested field types
  // (`address! Address`, `role! Role`) resolve at validate time.
  if (def.name) SchemaRegistry.register(def);
  return def;
}


export { __schema, SchemaError, SchemaRegistry, registerCoercer, SchemaDef, installPersistence };

// Console doorbell: after a repl.rip loads an app, the REPL binds
// every registered schema by name — and it must not hard-import this
// runtime to ask (that would evaluate the runtime into every session,
// schemas or not). Load order does not matter: the REPL reads only
// after its preload import completes.
if (typeof globalThis !== 'undefined') {
  globalThis.__ripSchema = globalThis.__ripSchema || {};
  globalThis.__ripSchema.SchemaRegistry = SchemaRegistry;
}
