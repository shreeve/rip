// The DuckDB substrate: the one way anything in Rip talks to DuckDB. This
// is its driver section: the HTTP wire to duckdb-harbor, the session
// lifecycle, NDJSON reading, the typed error taxonomy and the temporal
// codec. It owns everything from the socket up to `{ columns, data, rowCount }`
// (decoded per column type, typed errors thrown): URL resolution, NDJSON
// reading, error classification, timeouts, cancellation and the session
// lifecycle. How a statement's text is built and what a row becomes
// belong to the caller.
//
// `src/runtime/orm.js` (the `schema :model` runtime) and `packages/db/db.rip`
// (the rip/db client, CLI and MCP server) both call it, so there is
// one wire client, one default port, one cancellation story and one
// decode seam across both tiers.
//
// A RUNTIME module, spliced into compiled output: it may import siblings
// only as './name.js' and must run without the compiler present.

const DEFAULT_URL = 'http://127.0.0.1:9495';
const DEFAULT_TIMEOUT_MS = 30_000;
// Short on purpose: the caller is owed its error now, and a cancel that
// does not land is collected by harbor's own deadline anyway.
const CANCEL_TIMEOUT_MS = 2_000;

const processEnv = () => (typeof process !== 'undefined' && process.env) || {};

// Explicit url wins, then RIP_DB_URL, then the default. Trailing slashes
// are trimmed so `${url}/sql` never doubles.
function resolveUrl(url, env) {
  if (arguments.length < 2) env = processEnv();
  return String(url || (env || {}).RIP_DB_URL || DEFAULT_URL).replace(/\/+$/, '');
}

// `http://user:secret@host` is a legal harbor URL that reaches error
// messages, hence logs, so userinfo is stripped for display only.
function displayUrl(url) {
  return String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1<redacted>@');
}

// ── Target resolution: two transports plus one resolver ─────────────
//
// `http(s)://host:port` dials TCP; `unix:///path/to.sock` dials a unix
// socket through Bun's fetch `unix` option (the dummy hostname is never
// resolved). `harbor:<name>` is resolution sugar, never a third
// transport, mirroring harbor's contract (crates/common: config.rs,
// paths.rs). The name lives in harbor's config.toml as
// `[connection.<name>]`; identity is derived, never registered:
//
//   <state>/runtime/<basename ≤40>-<fnv1a32(canonical path)>.sock
//
// The socket carries no credential: the 0700 runtime dir is the whole of
// it. A `url` entry is a remote, used verbatim. An entry with `port` may
// serve TCP instead of the socket (an explicit start honors the port; a
// summon never does), so a live socket wins and the port is the fallback.
//
// Reading the config needs a filesystem, which this runtime-portable
// module may not import unconditionally: `process.getBuiltinModule`
// (Bun, Node ≥ 22.3) is the guarded door, and without it `harbor:` names
// fail naming the reason while both raw spellings keep working.

function builtinFs() {
  try { return process.getBuiltinModule('node:fs'); } catch { return null; }
}

// Mirrors `config_root()` / `state_root()` in harbor's
// crates/common/src/paths.rs and must not drift from them. An absolute
// $HARBOR_HOME collapses both roots onto one directory. A relative one
// is ignored, as harbor ignores it: resolving it would look for sockets
// in the process's start directory and find none, which reads as an
// empty fleet rather than a broken environment.
function harborRoot(env) {
  const home = env.HARBOR_HOME;
  if (home && home.startsWith('/')) return home;
  if (env.XDG_STATE_HOME && env.XDG_STATE_HOME.startsWith('/')) return `${env.XDG_STATE_HOME}/harbor`;
  return `${env.HOME || ''}/.local/state/harbor`;
}

function harborConfigRoot(env) {
  const home = env.HARBOR_HOME;
  if (home && home.startsWith('/')) return home;
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/')) return `${env.XDG_CONFIG_HOME}/harbor`;
  return `${env.HOME || ''}/.config/harbor`;
}

// Only `[section]` headers and scalar `key = value` pairs; the keys read
// here (path, url, port) are all scalars, and a full TOML parser is not a
// dependency this runtime-portable module may have.
function tomlScalars(text) {
  const sections = {};
  let current = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) { current = sections[section[1]] ??= {}; continue; }
    const kv = current && line.match(/^([\w-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const value = kv[2];
    const quoted = value.match(/^"([^"]*)"/) || value.match(/^'([^']*)'/);
    if (quoted) current[kv[1]] = quoted[1];
    else if (/^\d+\s*(#.*)?$/.test(value)) current[kv[1]] = Number.parseInt(value, 10);
  }
  return sections;
}

function expandTilde(p, env) {
  return p.startsWith('~/') || p === '~' ? `${env.HOME || ''}${p.slice(1)}` : p;
}

const encoder = new TextEncoder();

// Byte-for-byte the hash in harbor's socket_for, hand-rolled there too:
// the socket name must be stable across releases and runtimes.
function fnv1a32(str) {
  let h = 0xcbf29ce484222325n;
  for (const b of encoder.encode(str)) {
    h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return (h & 0xffffffffn).toString(16).padStart(8, '0');
}

// The canonical identity of a database path, as harbor spells it: symlinks
// resolved and absolutized. A not-yet-created file canonicalizes its parent and keeps its own name.
function canonicalDb(fs, p) {
  try { return fs.realpathSync(p); } catch { /* the file may not exist yet */ }
  const cut = p.lastIndexOf('/');
  const dir = cut > 0 ? p.slice(0, cut) : cut === 0 ? '/' : '.';
  return `${fs.realpathSync(dir)}/${p.slice(cut + 1)}`;
}

// Harbor's socket_for: the basename is for readability (truncated on
// char boundaries to fit sun_path's ~104-byte budget), the hash for
// identity.
function socketFor(fs, runtime, db) {
  const canon = canonicalDb(fs, db);
  const hash = fnv1a32(canon);
  const base = canon.slice(canon.lastIndexOf('/') + 1) || 'db';
  const budget = 103 - (encoder.encode(runtime).length + 1 + 1 + 8 + 5); // '/', '-', hash8, ".sock"
  if (budget <= 0) {
    throw new ConnectionError(
      `db: runtime dir is too deep for a unix socket (${runtime}) — shorten $HARBOR_HOME`);
  }
  const cut = Math.min(40, budget);
  const chars = Array.from(base);
  while (chars.length && encoder.encode(chars.join('')).length > cut) chars.pop();
  return `${runtime}/${chars.join('')}-${hash}.sock`;
}

function resolveHarborName(name, env) {
  const fs = builtinFs();
  if (!fs) {
    throw new ConnectionError(
      `db: harbor:${name} needs filesystem access to read harbor's config — ` +
      'use an http:// or unix:// url in this runtime');
  }
  const configPath = `${harborConfigRoot(env)}/config.toml`;
  let sections;
  try {
    sections = tomlScalars(fs.readFileSync(configPath, 'utf8'));
  } catch (cause) {
    const error = new ConnectionError(
      `db: harbor:${name} — no readable harbor config at ${configPath} ` +
      `(attach the database first: harbor <db.duckdb> attach)`);
    error.cause = cause;
    throw error;
  }
  const conn = sections[`connection.${name}`];
  if (!conn) {
    throw new ConnectionError(
      `db: harbor:${name} — no [connection.${name}] in ${configPath} ` +
      `(attach the database first: harbor <db.duckdb> attach)`);
  }
  if (conn.url) {
    const base = String(conn.url).replace(/\/+$/, '');
    return { base, unix: null, shown: `harbor:${name} (${displayUrl(base)})` };
  }
  if (!conn.path) {
    throw new ConnectionError(
      `db: harbor:${name} — [connection.${name}] in ${configPath} names neither a path nor a url`);
  }
  const runtime = `${harborRoot(env)}/runtime`;
  const unix = socketFor(fs, runtime, expandTilde(conn.path, env));
  if (conn.port && !fs.existsSync(unix)) {
    // Harbor's TCP door is loopback by construction.
    const base = `http://127.0.0.1:${conn.port}`;
    return { base, unix: null, shown: `harbor:${name} (${base})` };
  }
  return { base: 'http://harbor', unix, shown: `harbor:${name} (unix://${unix})` };
}

// The one resolver every dialer uses. For plain http(s) URLs this is
// exactly resolveUrl + displayUrl.
function resolveTarget(url, env) {
  if (arguments.length < 2) env = processEnv();
  const raw = String(url || (env || {}).RIP_DB_URL || DEFAULT_URL).trim();
  const harbor = raw.match(/^harbor:(?:\/\/)?([\w.-]+)$/);
  if (harbor) return resolveHarborName(harbor[1], env);
  const unix = raw.match(/^unix:\/\/(\/.+)$/);
  if (unix) return { base: 'http://harbor', unix: unix[1], shown: raw };
  const base = raw.replace(/\/+$/, '');
  return { base, unix: null, shown: displayUrl(base) };
}

// ── The typed error hierarchy ────────────────────────────────────────
//
// Extra fields (httpStatus; code/details/sql on a QueryError) are
// stamped at the throw site. One `isDbError` catch covers transport,
// engine and cancellation. A result the driver refuses to hand over (a
// session with no id, a JSON cell that does not parse) is a plain
// DbError: neither the engine's verdict nor a transport failure. The
// field is `columnName` because JavaScriptCore stamps its own numeric
// `column`, the throw site, on every Error.

class DbError extends Error {
  constructor(message) { super(message); this.name = 'DbError'; }
}
class ConnectionError extends DbError {
  constructor(message) { super(message); this.name = 'ConnectionError'; }
}
class QueryError extends DbError {
  constructor(message) { super(message); this.name = 'QueryError'; }
}
// `code` says who cancelled: 'ABORTED' is the caller's own signal, and
// harbor's code (e.g. 'cancelled' from a statement deadline) wins when
// supplied; a deployment with HARBOR_STATEMENT_TIMEOUT_MS must tell them
// apart.
class CancelledError extends DbError {
  constructor(message, code = 'ABORTED') {
    super(message);
    this.name = 'CancelledError';
    this.code = code;
  }
}

/** @returns {value is DbError} */
function isDbError(value) { return value instanceof DbError; }

// ── Values at the wire ───────────────────────────────────────────────
//
// The one decode seam, keyed off the per-column type harbor sends. LIST,
// STRUCT and DECIMAL (a lossless string `rip/decimal` parses exactly)
// arrive shaped; temporal columns become `Date` and a JSON column's text
// becomes its document.
//
// A naive TIMESTAMP is defined as UTC wall-clock and gets `Z` appended,
// so a result never shifts with the host's offset. On the way out a
// `Date` becomes an ISO-8601 UTC string (nested ones included), because
// JSON has no date type; DuckDB's implicit VARCHAR cast reads it back.

const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:?\d{2})?$/;
const HAS_ZONE = /([Zz]|[+-]\d{2}:?\d{2})$/;

// 'utc' naive wall-clock we define as UTC -> append `Z`, then parse
// 'instant' already carries `Z`/offset (TIMESTAMPTZ) -> parse as-is
// 'civil' date-only -> parse as-is (UTC midnight)
// null not a type we decode (TIME, INTERVAL, scalars, nested) -> leave
function temporalKind(duckdbType) {
  switch (String(duckdbType ?? '').trim().toUpperCase()) {
    case 'TIMESTAMP': case 'TIMESTAMP_S': case 'TIMESTAMP_MS':
    case 'TIMESTAMP_NS': case 'DATETIME':
      return 'utc';
    case 'TIMESTAMP WITH TIME ZONE': case 'TIMESTAMPTZ':
      return 'instant';
    case 'DATE':
      return 'civil';
    default:
      return null;
  }
}

// Null, non-strings, non-ISO shapes and anything that fails to parse
// return unchanged, so a column's type stays stable except for genuine
// temporal values. Sub-millisecond precision is not preserved.
function decodeTemporal(value, kind) {
  if (!kind || typeof value !== 'string' || !ISO_SHAPE.test(value)) return value;
  // Canonical ISO 8601 keeps parsing engine-independent.
  let iso = value.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (kind === 'utc' && !HAS_ZONE.test(iso)) iso = `${iso}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? value : date;
}

// Text that does not parse is an error naming the column: a string in
// place of the declared document reads wrong on every path and saves
// back as a VARIANT string. The engine stores NaN and ±Infinity inside a
// document and harbor spells them bare, which JSON cannot carry. A
// DbError, not a QueryError: the engine accepted the statement, and
// packages/db's `isRetryable` reads a QueryError's message for a
// conflict, which a column name could spell. The message never carries
// the cell's text: a document can hold what a log should not.

/**
 * @param {unknown} value
 * @param {object | null} [column]
 * @param {number | null} [row]
 */
function decodeJson(value, column = null, row = null) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (cause) {
    const name = column?.name ?? null;
    const error = new DbError(
      `db: ${name == null ? 'a JSON column' : `column '${name}'`} holds text that is not JSON (${cause.message}) — ` +
      'the engine stores NaN and ±Infinity inside a document, and JSON has no form for them. ' +
      'Read the value in SQL through a cast (doc.x::DOUBLE), or repair the row.');
    error.code = 'invalid_json';
    if (name != null) error.columnName = name;
    if (row != null) error.row = row;
    error.cause = cause;
    throw error;
  }
}

// `null` for every type that arrives already shaped (scalars, LIST,
// STRUCT, DECIMAL's lossless string). A JSON column is JSON text; so is
// any column harbor labels `encoding: 'json'`, which is how a VARIANT
// crosses the wire.
function cellKind(column) {
  const type = String(column?.duckdbType ?? column?.type ?? '').trim().toUpperCase();
  return type === 'JSON' || column?.encoding === 'json' ? 'json' : temporalKind(type);
}

// A cell that cannot decode fails the query that read it (`row` is its
// index in the result). When no column decodes, rows return uncopied.
function decodeRows(columns, rows) {
  const kinds = (columns ?? []).map(cellKind);
  if (!kinds.some((k) => k)) return rows;
  return rows.map((row, r) => row.map((v, i) => (!kinds[i] ? v : kinds[i] === 'json' ? decodeJson(v, columns[i], r) : decodeTemporal(v, kinds[i]))));
}

/** @returns {v is Record<string, unknown>} */
function isPlainObject(v) {
  return v != null && typeof v === 'object' &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

// An Invalid Date, NaN, ±Infinity, `undefined`, a function and a symbol
// all serialize to `null` in the parameter list (and vanish as an object
// key), and a database cannot recover the difference between "no value"
// and NULL, so each throws here.
function encodeParam(v) {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) {
      throw new TypeError('db: cannot bind an Invalid Date as a query parameter');
    }
    return v.toISOString();
  }
  if (v === undefined) {
    throw new TypeError(
      'db: cannot bind `undefined` as a query parameter — JSON drops it to null; ' +
      'pass null if the value really is SQL NULL');
  }
  if (typeof v === 'number' && !Number.isFinite(v)) {
    throw new TypeError(
      'db: cannot bind ' + (Number.isNaN(v) ? 'NaN' : String(v)) +
      ' as a query parameter — JSON turns it into null, which would write ' +
      'SQL NULL for a number the caller computed');
  }
  if (typeof v === 'function' || typeof v === 'symbol') {
    throw new TypeError(
      'db: cannot bind a ' + typeof v + ' as a query parameter — JSON has no ' +
      'form for it and turns it into null, which would write SQL NULL for a ' +
      'value the caller passed');
  }
  if (typeof v === 'bigint') {
    throw new TypeError(
      'db: cannot bind a BigInt as a query parameter — JSON cannot serialize it. ' +
      'Bind a Number if the value is within 2^53, or a string for an exact ' +
      'BIGINT/HUGEINT literal');
  }
  if (Array.isArray(v)) return v.map(encodeParam);
  if (isPlainObject(v)) {
    const out = {};
    for (const k of Object.keys(v)) out[k] = encodeParam(v[k]);
    return out;
  }
  return v;
}

function encodeParams(params) { return params.map(encodeParam); }

// ── Reading harbor's wire ────────────────────────────────────────────
//
// `/sql` answers in newline-delimited JSON (a `schema` line, one `row`
// line per row, then `end`, or a single `error` line, also the body of
// every non-200), so `response.json()` cannot read a result.
//
// Only `sql_error` and `unsupported_type` are engine domains and travel
// as `errorCode`, classifying as QueryError; `unauthorized`, `not_found`
// and the rest are availability problems and fall through to
// ConnectionError.

const ENGINE_ERROR_CODES = ['sql_error', 'unsupported_type'];

function parseNdjson(text) {
  const env = { columns: [], data: [] };
  let sawEnd = false;
  for (const line of String(text).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg = null;
    try { msg = JSON.parse(trimmed); } catch { msg = null; }
    if (!isPlainObject(msg)) continue;
    switch (msg.type) {
      case 'schema':
        env.columns = msg.columns ?? [];
        break;
      case 'row':
        env.data.push(msg.values ?? []);
        break;
      case 'end':
        sawEnd = true;
        env.rowCount = msg.rowCount;
        break;
      case 'error':
        env.error = msg.message ?? 'db request failed';
        // `errorCode` decides the error class and is engine-only;
        // `harborCode` is whatever harbor said, so a caller can tell a
        // busy pool from a bad statement without parsing prose.
        if (msg.code != null) env.harborCode = msg.code;
        if (ENGINE_ERROR_CODES.includes(msg.code)) env.errorCode = msg.code;
        break;
      default:
        break;
    }
  }
  // Harbor omits `end` only when the stream broke, the one signal that
  // survives a dead socket, so its absence is the truncation report;
  // without it the rows that arrived would pass as the whole result. An
  // `error` line is its own terminator.
  if (!sawEnd && env.error == null) {
    env.error = 'db: the result stream ended without its terminator, so the result is incomplete';
    env.harborCode = 'truncated';
  }
  env.rowCount ??= env.data.length;
  return env;
}

// One JSON object with no `type` (`/ready`, a session open, test fetch
// doubles) is read verbatim; anything else is NDJSON.
function parseBody(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return {};
  let once;
  try { once = JSON.parse(trimmed); } catch { once = undefined; }
  if (isPlainObject(once) && once.type == null) return once;
  return parseNdjson(trimmed);
}

// Rejects the moment the signal fires even if the injected fetch ignores
// it, so a hung socket cannot outlive the deadline.
function abortable(signal, promise) {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = (fn) => (value) => {
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    promise.then(settle(resolve), settle(reject));
    if (signal.aborted) onAbort();
  });
}

// ── Naming a statement so it can be stopped ──────────────────────────
//
// A statement inside DuckDB runs to completion and harbor runs a bounded
// number at once, so a wire abort only stops us listening and the
// connection stays out of service. Naming the statement makes it
// stoppable.
//
// The caller supplies the id because harbor's reply does not begin until
// the statement is streaming or done, far too late to cancel. Harbor
// answers 409 while a statement of that name runs, so the id is fresh
// per request.
let _queryN = 0;
function newQueryId() {
  _queryN = (_queryN + 1) % 1_000_000;
  return `rip-${_queryN.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Harbor's success envelope → the public result shape. Each column is
// normalized to `{ name, type }` (aliasing `duckdbType`) with harbor's
// per-column extras preserved; a write with no result set arrives as
// empty columns and data. A bare-string column becomes `{ name }` rather than spreading into
// char indices. A cell that cannot decode throws with the statement
// stamped on the error.
function toColumn(c) {
  return typeof c === 'string' ? { name: c } : { ...c, type: c.duckdbType ?? c.type };
}

/**
 * @param {object | null | undefined} env
 * @param {string | null} [sql]
 */
function toResult(env, sql = null) {
  const columns = (env?.columns ?? []).map(toColumn);
  let data;
  try {
    data = decodeRows(columns, env?.data ?? []);
  } catch (error) {
    if (sql != null && isDbError(error)) error.sql = sql;
    throw error;
  }
  return {
    columns,
    data,
    rowCount: env?.rowCount ?? (env?.data?.length ?? 0),
  };
}

/**
 * An Adapter Contract v2 value — `{ query, begin, catalog,
 * capabilities }` — speaking to duckdb-harbor over HTTP.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.url]   harbor base URL; else RIP_DB_URL, else the default
 * @param {Function} [opts.fetch]    injected fetch (tests)
 * @param {number|null} [opts.timeoutMs] per-statement deadline, ours AND harbor's.
 *     > 0   — run a client clock and send the same deadline to harbor
 *     0     — no client clock; INHERIT harbor's deployment default
 *             (HARBOR_STATEMENT_TIMEOUT_MS), by sending no field at all
 *     null  — no client clock and NO deadline anywhere: sends an
 *             explicit 0, which harbor reads as "no limit" (how a
 *             migration opts out of a deployment-wide default).
 *   `query(sql, params, { timeoutMs })` overrides it per call.
 */
function harborAdapter(opts = {}) {
  const target = resolveTarget(opts.url);
  const base = target.base;
  // Redacted: error messages may say this, never the raw URL.
  const shown = target.shown;
  const rawFetch = opts.fetch ?? ((...a) => globalThis.fetch(...a));
  // Wrapped once so every call site stays transport-blind.
  const fetchFn = target.unix
    ? (url, init) => rawFetch(url, { ...(init || {}), unix: target.unix })
    : rawFetch;
  // Not `??`: `null` is the opt-out and must survive.
  const timeoutMs = opts.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : opts.timeoutMs;

  // NDJSON is requested explicitly, though the reader handles either
  // shape: harbor's one-document shape cannot
  // be flushed as it is built, so it has a size ceiling and refuses past
  // it with a 406, and this adapter buffers the response anyway.
  // No Authorization, ever: harbor authenticates nobody (a unix socket's
  // 0700 directory and a loopback-only port are the access control).
  const headers = () => (
    { 'Content-Type': 'application/json', 'Accept': 'application/x-ndjson' }
  );

  // Never rejects: a failure only delays harbor's own collection
  // (deadline, idle TTL). `ms` bounds the call so a hung harbor cannot
  // wedge a caller's finally block; 0 means no clock.
  const bestEffortDelete = async (pathOf, ms) => {
    try {
      const ctrl = new AbortController();
      const timer = ms > 0 ? setTimeout(() => ctrl.abort(), ms) : null;
      try {
        await abortable(ctrl.signal, fetchFn(`${base}${pathOf()}`, { method: 'DELETE', headers: headers(), signal: ctrl.signal }));
      } finally {
        if (timer != null) clearTimeout(timer);
      }
    } catch {
      // nothing to do: harbor collects it
    }
  };

  // A late cancel is harmless: a finished statement answers
  // `{"cancelled":false}`, not an error.
  const stopStatement = async (queryId) => {
    if (queryId != null) await bestEffortDelete(() => `/sql/queries/${encodeURIComponent(queryId)}`, CANCEL_TIMEOUT_MS);
  };

  const request = async (method, path, body, sql = null, signal = null, timeoutOverride) => {
    // The deadline goes to harbor as well as being enforced here: a
    // client that times out silently leaves the runaway the deadline
    // exists to kill. Harbor distinguishes an absent field (deployment
    // default) from an explicit 0 (no limit), so the two "no client
    // clock" states must not collapse.
    const deadline = timeoutOverride === undefined ? timeoutMs : timeoutOverride;
    let queryId = null;
    if (path === '/sql') {
      queryId = newQueryId();
      body = { ...body, queryId };
      if (deadline > 0) body.timeoutMs = deadline;
      else if (deadline === null) body.timeoutMs = 0;
    }
    const ctrl = new AbortController();
    let timedOut = false;
    let timer = null;
    if (deadline > 0) {
      timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, deadline);
    }
    const relay = () => ctrl.abort(signal.reason);
    if (signal) {
      if (signal.aborted) relay();
      else signal.addEventListener('abort', relay, { once: true });
    }
    try {
      let response = null;
      try {
        response = await abortable(ctrl.signal, fetchFn(`${base}${path}`, {
          method,
          headers: headers(),
          ...(body != null ? { body: JSON.stringify(body) } : {}),
          signal: ctrl.signal,
        }));
      } catch (cause) {
        // Our own timer fired (TIMEOUT), the caller's signal fired (ABORTED),
        // or the transport failed. All ConnectionError so a retry loop
        // catches the family; `code` tells them apart.
        let error;
        if (timedOut) {
          error = new ConnectionError(`db: harbor at ${shown} timed out after ${deadline}ms`);
          error.code = 'TIMEOUT';
        } else if (signal?.aborted) {
          error = new ConnectionError('db: harbor request aborted by the caller');
          error.code = 'ABORTED';
        } else {
          error = new ConnectionError(`db: harbor at ${shown} is unreachable: ${cause.message}`);
        }
        // Not awaited: the caller is owed its failure now.
        if (timedOut || signal?.aborted) stopStatement(queryId);
        error.cause = cause;
        throw error;
      }
      // An unreadable body is not an empty result, but only raises when
      // the status claimed success: a non-2xx has its own story.
      let data = {};
      let unread = null;
      try {
        data = typeof response.text === 'function'
          ? parseBody(await response.text())
          : await response.json();
      } catch (cause) {
        data = {};
        unread = cause;
      }
      if (unread != null && response.ok) {
        const error = new ConnectionError(
          `db: harbor at ${shown} sent a response that could not be read: ${unread.message}`);
        error.cause = unread;
        error.httpStatus = response.status;
        throw error;
      }
      if (!response.ok || data.ok === false || data.error != null) {
        const message = (data.error || `db request failed: ${response.status} ${response.statusText ?? ''}`).trim();
        // Classified by domain, not by whether SQL was present, so a retry
        // loop keyed on ConnectionError catches a 5xx during a query.
        let error;
        if (response.status === 499 || data.harborCode === 'cancelled') {
          // Same event as a local abort, whoever stopped it.
          error = new CancelledError(message, data.harborCode ?? 'ABORTED');
        } else if (data.errorCode != null) {
          error = new QueryError(message);
          error.code = data.errorCode;
          if (data.errorDetails != null) error.details = data.errorDetails;
        } else if (!response.ok) {
          error = new ConnectionError(message);
        } else {
          error = new QueryError(message);
        }
        if (sql != null) error.sql = sql;
        error.httpStatus = response.status;
        if (data.harborCode != null) error.code ??= data.harborCode;
        // Harbor sends Retry-After when the wait is knowable (a transaction
        // pool with nothing free); honouring it beats inventing a backoff.
        // Absent is not zero: `Number(null)` is 0, and `retryAfterMs = 0`
        // would read as a server instruction that skips the client's own
        // backoff, so only a header that is present speaks.
        let raw = null;
        try { raw = response.headers?.get?.('Retry-After') ?? null; } catch { raw = null; }
        if (raw != null && String(raw).trim() !== '') {
          const after = Number(raw);
          if (Number.isFinite(after) && after >= 0) error.retryAfterMs = after * 1000;
        }
        throw error;
      }
      return data;
    } finally {
      if (timer != null) clearTimeout(timer);
      signal?.removeEventListener('abort', relay);
    }
  };

  /**
   * @param {string} sql
   * @param {unknown[] | null} [params]
   * @param {{ signal?: AbortSignal | null, timeoutMs?: number | null }} [opts]
   */
  const query = async (sql, params = null, opts = {}) =>
    toResult(await request('POST', '/sql', params?.length ? { sql, params: encodeParams(params) } : { sql },
      sql, opts?.signal, opts?.timeoutMs), sql);

  // `GET /catalog` (duckdb-harbor >= 0.9.0): the deployed schema in one
// call — tables with columns, primary keys, genuine CREATE INDEX indexes,
// structural foreign keys and sequences — as a stable JSON contract that
  // never varies with the DuckDB version harbor links. A 404 gets its own
  // words: the deployment predates the endpoint, so the fix is an
  // upgrade, never a retry.
  /** @param {{ signal?: AbortSignal | null, timeoutMs?: number | null }} [opts] */
  const catalog = async (opts = {}) => {
    try {
      return await request('GET', '/catalog', null, null, opts?.signal, opts?.timeoutMs);
    } catch (error) {
      if (error?.httpStatus === 404) {
        const upgrade = new ConnectionError(
          `db: harbor at ${shown} has no /catalog endpoint — reading the deployed schema takes ` +
          'one GET /catalog call, which needs duckdb-harbor >= v0.9.0. Upgrade that deployment.');
        upgrade.httpStatus = 404;
        upgrade.cause = error;
        throw upgrade;
      }
      throw error;
    }
  };

  /** @param {unknown} [options] */
  const begin = async (options = {}) => {
    const session = await request('POST', '/sql/sessions/new', {});
    const sessionId = session.sessionId;
    // Without a session id BEGIN/COMMIT would run as independent
    // autocommit statements on the pool.
    if (sessionId == null) {
      throw new DbError('db: harbor returned no session id for the transaction');
    }
    /**
     * @param {string} sql
     * @param {unknown[] | null} [params]
     * @param {{ signal?: AbortSignal | null, timeoutMs?: number | null }} [opts]
     */
    const run = async (sql, params = null, opts = {}) => toResult(await request(
      'POST', '/sql',
      params?.length ? { sql, params: encodeParams(params), sessionId } : { sql, sessionId },
      sql, opts?.signal, opts?.timeoutMs), sql);
    const drop = () => bestEffortDelete(() => `/sql/sessions/${sessionId}`, timeoutMs);
    // A failed BEGIN would orphan the session with no handle to clean up.
    try {
      await run('BEGIN');
    } catch (error) {
      await drop();
      throw error;
    }
    return {
      query: run,
      // A failed COMMIT still releases the transaction now, not at idle TTL.
      commit: async () => {
        try { await run('COMMIT'); } finally { await drop(); }
      },
      rollback: async () => {
        try { await run('ROLLBACK'); } finally { await drop(); }
      },
    };
  };

  return {
    query,
    begin,
    // Presence is the capability: the migration runner tests
    // `typeof adapter.catalog === 'function'`.
    catalog,
    // DuckDB rolls DDL back with the transaction, so the migration
    // runner may claim a whole-file rollback.
    capabilities: /** @type {{ tx: true, ddlTransactional: true }} */ ({ tx: true, ddlTransactional: true }),
  };
}

export {
  harborAdapter, resolveUrl, resolveTarget, socketFor, toResult,
  DbError, ConnectionError, QueryError, CancelledError, isDbError,
  temporalKind, decodeTemporal, cellKind, decodeJson, decodeRows, encodeParam, encodeParams,
  parseNdjson, parseBody, isPlainObject, abortable,
  DEFAULT_URL, DEFAULT_TIMEOUT_MS,
};
