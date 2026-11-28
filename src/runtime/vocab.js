// The schema vocabulary: what a `:model` may declare, the argument shape
// of each declaration, and the naming rules every derived identifier
// obeys. Three layers share it at different times, so a new directive is
// one table entry with no copies to drift:
//
//   src/schema.js         the compiler: validates source tokens
//   src/runtime/schema.js the validation runtime: checks declared names
//   src/runtime/orm.js    the persistence runtime: validates descriptor
//                         objects, since `__schema({...})` takes a
//                         hand-built descriptor it cannot trust
//
// RUNTIME_TABLE key 'vocab', no bound names: it ships only as a
// dependency, fused ahead of whatever requires it.
//
// Two rules follow from inline delivery:
//   1. No imports: this is a leaf and must stay one (the compiler imports
//      it at build time, so a cycle would be a bootstrap cycle).
//   2. Every name is unique across the RUNTIME modules: the fused bodies
//      share one IIFE, so a name here can only collide with a sibling.

// ── the snake_case ↔ camelCase bijection ─────────────────────────────
//
// Reversible only on canonical names, which the predicates below enforce.

function snakeCase(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function camelCase(col) {
  return String(col).replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// ── derived names ────────────────────────────────────────────────────
//
// Plural, FK column and accessor, derived from a canonical TARGET. They
// live in this leaf because importing orm.js into the compiler would
// evaluate the persistence install.

const UNCOUNTABLE = new Set(['equipment', 'information', 'rice', 'money', 'species', 'series', 'fish', 'sheep', 'data']);

const IRREGULAR = new Map([['person', 'people'], ['man', 'men'], ['woman', 'women'], ['child', 'children'], ['tooth', 'teeth'], ['foot', 'feet'], ['mouse', 'mice']]);

// Irregular plurals answer in lowercase whatever the input's case; an
// uncountable word returns unchanged.
function pluralize(word) {
  const lw = word.toLowerCase();
  if (UNCOUNTABLE.has(lw)) return word;
  if (IRREGULAR.has(lw)) return IRREGULAR.get(lw);
  if (/[^aeiouy]y$/i.test(word)) return word.slice(0, -1) + 'ies';
  if (/(s|x|z|ch|sh)$/i.test(word)) return word + 'es';
  return word + 's';
}

// The FK column; the FK property is `camelCase` of it, one derivation.
function fkName(model) { return snakeCase(model) + '_id'; }

// hasMany pluralizes this; hasOne/belongsTo take it as-is. `{as:}`
// overrides it everywhere.
function accessorOf(target) { return target[0].toLowerCase() + target.slice(1); }

// ── name rules ───────────────────────────────────────────────────────

// Consecutive capitals break the round-trip — `mdmID` snakes to `mdm_id`
// and camels back to `mdmId`, a different name — so they are refused
// wherever a name is derived rather than stated.
//   ok:  name, mrn, firstName, mdmId, line2     bad: ID, mdmID, foo_bar
function isCanonicalName(name) {
  return typeof name === 'string' && /^[a-z][a-zA-Z0-9]*$/.test(name) && !/[A-Z]{2,}/.test(name);
}

// The same rule, uppercase-first.
//   ok:  User, MdmUser, Line2                   bad: user, MDMUser
function isCanonicalTarget(target) {
  return typeof target === 'string' && /^[A-Z][a-zA-Z0-9]*$/.test(target) && !/[A-Z]{2,}/.test(target);
}

// A column Rip generates and reads back as a property (`{foreignKey:}`,
// `{was:}`), so it must survive the round-trip: the strict lowercase form.
function isColumnName(col) {
  return typeof col === 'string' && /^[a-z_][a-z0-9_]*$/.test(col);
}

// A column that already exists under a name Rip did not choose
// (`{column: "USER_NAME"}`). Nothing round-trips through it, so only what
// would break the SQL is refused: a dot would ride through the quoter as
// ONE identifier (`"crm.users"` is a column so called, not a qualified
// name), and an embedded double quote is always a typo.
function isLiteralColumn(col) {
  return typeof col === 'string' && col.length > 0 &&
    !/[\u0000-\u001f\u007f".]/.test(col);
}

// ── the `:model` directive vocabulary ────────────────────────────────
//
// name → the shape of its arguments: a contract between the compiler's
// token parser and the runtime's object validator.
//
//   'none'    @times                 no arguments
//   'target'  @belongsTo User, {...}      a PascalCase model + options
//   'columns' @index [:a, :b]             one field name or a list
//   'int'     @idStart 1000               an integer literal
//   'name'    @table UserProfile          a table name; bare is a
//             @table "USER_MASTER"        logical name Rip snake_cases,
//                                         quoted is the literal table
//   'field'   @primary patientId          a camelCase property name and
//             …, {column: "PATIENT_ID"}   the column it reads, same pair
//                                         a declared field spells
const MODEL_DIRECTIVES = {
  __proto__: null,
  mixin: 'target',
  times: 'none',
  softDelete: 'none',
  belongsTo: 'target',
  hasOne: 'target',
  hasMany: 'target',
  index: 'columns',
  unique: 'columns',
  idStart: 'int',
  table: 'name',
  tableWas: 'name',
  primary: 'field',
};

// Directives a :model declares at most once: a repeat would silently
// last-win in the runtime's read loops (or, for @times/@softDelete, be
// tolerated as idempotent), so both layers reject it.
const ONCE_DIRECTIVES = ['idStart', 'table', 'tableWas', 'primary', 'times', 'softDelete'];

// Plain arrays: the error messages `.join(', ')` them directly.
//
// `mixin` shares the 'target' shape but derives no names, so it is
// absent here.
const RELATION_DIRECTIVES = ['belongsTo', 'hasOne', 'hasMany'];

// ── the `{key: value}` option vocabularies ───────────────────────────
//
// Each key maps to the namespace its value lives in, which decides how
// it is written, what validates it, and whether Rip converts it. Same
// rule as `@table`: bare identifiers are Rip's naming, quoted strings
// the database's.
//
//   'property'  a Rip camelCase name       BARE     {as: author}
//   'model'     a Rip PascalCase name      BARE     {through: Membership}
//   'column'    a column Rip generates     QUOTED   {foreignKey: "author_id"}
//   'literal'   a column Rip did not name  QUOTED   {column: "USER_NAME"}
//
// Known keys only, in both brackets — a typo'd option baked silently
// into every downstream schema is worse than a hard error.

//   column: the column this field reads and writes; without it the
//           column is the field name snake_cased.
//   was:    the column-rename annotation the migration differ consumes
const FIELD_ATTRS = { __proto__: null, column: 'literal', was: 'column' };

//   as:         without it the accessor derives from the TARGET; this
//               is what lets `author` and `reviewer` both reach User.
//   foreignKey: without it, a belongsTo derives it from the ACCESSOR
//               (`{as: reviewer}` → reviewer_id), so two named relations
//               to one model carry their own columns; hasOne/hasMany/
//               through derive from the OWNER.
//   through:    the join model a @hasMany/@hasOne reads through.
//   targetKey:  the join model's column pointing at the TARGET.
//               `through` only; without it, the join model's own
//               @belongsTo says.
const RELATION_ATTRS = {
  __proto__: null,
  as: 'property',
  foreignKey: 'column',
  through: 'model',
  targetKey: 'column',
};

// Returns the middle of an error sentence (the compiler frames it with a
// source position, the runtime with a model), or null when the value is
// good. Shape only: bare-versus-quoted is a token fact the compiler
// alone can check.
function attrValueError(kind, key, value) {
  if (typeof value !== 'string' || !value.length) {
    return "'" + key + "' requires a non-empty string";
  }
  if (kind === 'property' && !isCanonicalName(value)) {
    return "'" + key + "' is a property name — canonical camelCase, e.g. {" + key + ': author}';
  }
  if (kind === 'model' && !isCanonicalTarget(value)) {
    return "'" + key + "' is a model name — canonical PascalCase, e.g. {" + key + ': Membership}';
  }
  if (kind === 'column' && !isColumnName(value)) {
    return "'" + key + "' is a column name Rip generates — lowercase, digits and underscores " +
      'only, e.g. {' + key + ': "author_id"}';
  }
  if (kind === 'literal' && !isLiteralColumn(value)) {
    return "'" + key + "' is a database column name — any spelling the database uses, but with " +
      'no dots, double quotes, or control characters';
  }
  return null;
}

export {
  snakeCase,
  camelCase,
  pluralize,
  fkName,
  accessorOf,
  isCanonicalName,
  isCanonicalTarget,
  isColumnName,
  isLiteralColumn,
  attrValueError,
  MODEL_DIRECTIVES,
  ONCE_DIRECTIVES,
  RELATION_DIRECTIVES,
  FIELD_ATTRS,
  RELATION_ATTRS,
};
