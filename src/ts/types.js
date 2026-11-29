// The type renderer of both type-rendering consumers: declaration
// emission (src/ts/dts.js) and the TS face (src/emit/face.js). Both
// render the SAME data, a types-entry tree and its source spans, so the
// surfaces cannot drift in structure or in spelling.
//
// Rejections throw TypeTextError with the core message (no consumer
// prefix); dts wraps them as DtsError ("declaration emission: …") and
// the TS face as a positioned emitter diagnostic ("emitter: …").

import { identifierRunAt } from '../ident.js';
import { isNode, isNone, wordOf } from '../sexpr.js';
import { isTypedWrapper } from '../emit/tree.js';

export class TypeTextError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TypeTextError';
  }
}

// ── type rendering ───────────────────────────────────────────────────
// A type's TypeScript text: the tree gives its structure and each
// leaf's span its spelling, and the source between child spans (the
// punctuation and type keywords no node holds) stays with its trivia
// folded: a comment drops, a whitespace run becomes one space, and a
// line break between two members of a braced object type becomes '; '.
// Rip's spellings lower at their leaves alone, so a member NAMED `yes`
// keeps its name: a `lit` prints its token value (`yes` → `true`), and a
// single-quoted string literal prints double-quoted, the convention
// tsc, tsgo and their echoed hovers speak. A brace-free block (a nested
// block under a member's bare ':') prints braced on one line, and a
// union opening its own line drops its leading '|'.

// The children of a node in source order, plumbing lists flattened.
const childrenOf = (n) => {
  const out = [];
  for (const c of n.slice(2)) {
    if (isNode(c)) { if (!isNone(c)) out.push(c); } else if (Array.isArray(c)) out.push(...c.filter((e) => !isNone(e)));
  }
  return out;
};

// A single-quoted string literal respelled double-quoted: an escaped `'`
// loses its backslash, a bare `"` gains one, and every other escape
// (an escaped `"` included) stands.
const doubleQuoted = (text) =>
  text[0] === "'" ? `"${text.slice(1, -1).replace(/\\[^]|"/g, (m) => (m === '"' ? '\\"' : m === "\\'" ? "'" : m))}"` : text;

// A heredoc's value (a template spelling with no substitutions) respelled
// as the double-quoted literal of the same string: a line break escapes as
// `\n`, a `"` gains a backslash, a line continuation drops, and the
// template's own escapes (`` \` `` and `\${`) lose theirs.
const HEREDOC_ESCAPES = { '"': '\\"', '\n': '\\n', '\r': '\\r', '\\`': '`', '\\$': '$', '\\\n': '' };
const heredocString = (value) => `"${value.slice(1, -1).replace(/\\[^]|["\n\r]/g, (m) => HEREDOC_ESCAPES[m] ?? m)}"`;

// The renderer writes its text left to right and records each word as it
// writes it (a leaf, or any word a gap copies): [start, end) in the text,
// the word's source span and its row role (`literal` for a string or a
// number, else `identifier`), so a consumer maps every word from the
// write itself, never by matching the finished text.
class TypeRenderer {
  constructor(stores, source) {
    this.stores = stores;
    this.source = source;
    this.comments = stores.comments;
    this.text = '';
    this.leaves = [];
  }

  row(n) {
    return this.stores.node(this.stores.idOf(n));
  }

  leaf(text, sourceStart, sourceEnd, role = 'identifier') {
    this.leaves.push([this.text.length, this.text.length + text.length, sourceStart, sourceEnd, role]);
    this.text += text;
  }

  // Does the text at `at` open its line?
  opensLine(at) {
    let i = at - 1;
    while (this.source[i] === ' ' || this.source[i] === '\t') i--;
    return i < 0 || this.source[i] === '\n';
  }

  // The source in [from, to) with its trivia folded; `between` marks the
  // gap between two members of a braced object type. The comments are the
  // lexer's own spans, so every comment form drops.
  gap(from, to, between) {
    const src = this.source;
    const comments = this.comments;
    let c = 0;
    for (let hi = comments.length; c < hi;) {
      const mid = (c + hi) >> 1;
      if (comments[mid].end <= from) c = mid + 1; else hi = mid;
    }
    let out = '';
    const words = [];
    let trivia = false;
    let lineBreak = false;
    let separated = false;
    for (let i = from; i < to; i++) {
      const ch = src[i];
      while (c < comments.length && comments[c].end <= i) c++;
      if (c < comments.length && i >= comments[c].start) { i = comments[c++].end - 1; trivia = true; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { trivia = true; lineBreak ||= ch === '\n'; continue; }
      if (trivia) { out += ' '; trivia = false; }
      const word = identifierRunAt(src, i);
      if (word !== null) {
        words.push([out.length, word.value, i]);
        out += word.value;
        i = word.end - 1;
        continue;
      }
      separated ||= ch === ',';
      out += ch;
    }
    if (trivia) out += ' ';
    if (between && lineBreak && !separated) { this.text += '; '; return; }
    const at = this.text.length;
    for (const [offset, word, start] of words) this.leaves.push([at + offset, at + offset + word.length, start, start + word.length, 'identifier']);
    this.text += out;
  }

  // [from, to) as its children's renders joined by the folded gaps.
  range(from, to, kids, members = false, dropLead = false) {
    let at = from;
    kids.forEach((c, i) => {
      const r = this.row(c);
      if (i > 0 || !dropLead) this.gap(at, r.sourceStart, members && i > 0);
      this.node(c);
      at = r.sourceEnd;
    });
    this.gap(at, to, false);
  }

  node(n) {
    const r = this.row(n);
    switch (n[0]) {
      case 'lit': return this.leaf(n[2], r.sourceStart, r.sourceEnd);
      case 'name': case 'this': return this.leaf(this.source.slice(r.sourceStart, r.sourceEnd), r.sourceStart, r.sourceEnd);
      case 'num': return this.leaf(this.source.slice(r.sourceStart, r.sourceEnd), r.sourceStart, r.sourceEnd, 'literal');
      case 'string': {
        const text = this.source.slice(r.sourceStart, r.sourceEnd);
        return this.leaf(text.startsWith("'''") || text.startsWith('"""') ? heredocString(n[2]) : doubleQuoted(text), r.sourceStart, r.sourceEnd, 'literal');
      }
    }
    const kids = childrenOf(n);
    const object = n[0] === 'type-object';
    if (object && this.source[r.sourceStart] !== '{') {
      this.text += '{ ';
      kids.forEach((m, i) => { if (i > 0) this.text += '; '; this.node(m); });
      this.text += ' }';
      return;
    }
    const lead = n[0] === 'type-union' && this.source[r.sourceStart] === '|' && this.opensLine(r.sourceStart);
    this.range(r.sourceStart, r.sourceEnd, kids, object, lead);
  }

  get rendering() {
    return { text: this.text, leaves: this.leaves };
  }
}

// The rendering ({ text, leaves }) of a type value (["type", {}, raw,
// body]), or of any node of its tree. `raw` is the type's source text, so
// the type spans the last raw.length code units of the value's span
// (which opens at its ':', `as` or `satisfies`). A type the tolerant
// parse could not read is `any`, so it degrades alone.
export const typeRendering = (stores, source, t) => {
  const r = new TypeRenderer(stores, source);
  if (t[0] !== 'type') r.node(t);
  else if (isNone(t[3])) r.text = 'any';
  else {
    const end = r.row(t).sourceEnd;
    r.range(end - t[2].length, end, [t[3]]);
  }
  return r.rendering;
};

export const renderType = (stores, source, t) => typeRendering(stores, source, t).text;

// The head of a declaration a tolerant parse could not read, off its raw
// text (the tree holds no name for it): the export prefix, the keyword,
// the name and the name's offset in `raw`. Null while the head spells no
// name yet.
const unreadDeclHead = (raw) => {
  const head = /^(export\s+)?(type|interface)\s+/.exec(raw);
  const name = head === null ? undefined : identifierRunAt(raw, head[0].length)?.value;
  return name === undefined ? null : { exported: head[1] ?? '', keyword: head[2], name, at: head[0].length };
};

// The name a `type`/`interface` declaration's value declares, with its
// source span: the tree's name node, or the raw head of a declaration a
// tolerant parse could not read. Null while that head spells no name.
export const typeDeclName = (stores, value) => {
  if (!isNone(value[3])) return { name: wordOf(value[3][2]), span: stores.selfSpan(stores.idOf(value[3][2])) };
  const head = unreadDeclHead(value[2]);
  const at = stores.selfSpan(stores.idOf(value))?.[0];
  return head === null ? null : { name: head.name, span: at === undefined ? null : [at + head.at, at + head.at + head.name.length] };
};

// A `type`/`interface` declaration's rendering, its lines joined by `nl`
// (no trailing one; the caller owns layout): a block body prints one
// member per line, and any other alias prints whole on one. A declaration
// a tolerant parse could not read renders its head over an `any` body, so
// importers still resolve the name while it is being typed (an unread
// generic list drops with the body); null while that head spells no name.
export const renderDecl = (stores, source, value, nl = '\n') => {
  const r = new TypeRenderer(stores, source);
  const d = value[3];
  if (isNone(d)) {
    const head = unreadDeclHead(value[2]);
    if (head === null) return null;
    const { span } = typeDeclName(stores, value);
    r.text = `${head.exported}${head.keyword} `;
    if (span === null) r.text += head.name; else r.leaf(head.name, ...span);
    r.text += head.keyword === 'type' ? ' = any;' : ' { [key: string]: any }';
    return r.rendering;
  }
  const kids = childrenOf(d);
  const body = kids.pop();
  const bodyStart = r.row(body).sourceStart;
  if (d[0] !== 'type-interface' && (body[0] !== 'type-object' || source[bodyStart] === '{')) {
    r.node(d);
    r.text += ';';
    return r.rendering;
  }
  r.range(r.row(d).sourceStart, bodyStart, kids);
  r.text = `${r.text.trimEnd()} {`;
  for (const m of childrenOf(body)) {
    r.text += `${nl}  `;
    r.node(m);
    r.text += ';';
  }
  r.text += d[0] === 'type-alias' ? `${nl}};` : `${nl}}`;
  return r.rendering;
};

// Is a type value ARRAY-shaped, a shape a rest parameter's declared type
// may take? A union is array-shaped only when EVERY arm is; otherwise
// `T[]`, `readonly T[]`, a tuple, or an Array/ReadonlyArray application.
export const isArrayShapedType = (t) => {
  if (t[0] === 'type') return isNone(t[3]) || isArrayShapedType(t[3]);
  if (t[0] === 'type-union') return t.slice(2).every(isArrayShapedType);
  if (t[0] === 'type-readonly') return isArrayShapedType(t[2]);
  return t[0] === 'type-array' || t[0] === 'type-tuple' ||
    (t[0] === 'type-apply' && t[2][0] === 'name' && (t[2][2] === 'Array' || t[2][2] === 'ReadonlyArray'));
};

// Is a type value a Promise application (`Promise<T>`)?
const isPromiseType = (t) =>
  t[0] === 'type' ? isPromiseType(t[3]) : t[0] === 'type-apply' && t[2][0] === 'name' && t[2][2] === 'Promise';

// Does a function's return type wrap in a Promise as its caller sees it?
// An async function's does unless its declared type `value` already names
// one. A generator returns its iterator, never a Promise.
export const wrapsInPromise = (value, isAsync, isGen) => isAsync && !isGen && !(value !== null && isPromiseType(value));

export const returnTypeText = (text, value, isAsync, isGen) => (wrapsInPromise(value, isAsync, isGen) ? `Promise<${text}>` : text);

// The names a type value's generic list declares (`<const T, U = V>` →
// T, U), for the self-arguments a generic surface applies.
export const typeVarNames = (value) => (value?.[3]?.[0] === 'type-generics' ? value[3].slice(2).map((v) => v[2][2]) : []);

// ── parameter rendering (signatures) ─────────────────────────────────
// Renders a params array as fully-typed signature text — declaration
// files (every def/assign the dts declares) and TS-face overload
// signatures (def-sig statements). Binding patterns re-render from the
// tree with defaults DROPPED (a parameter initializer is illegal in
// ambient declarations, TS1039, and carries no meaning in an overload
// signature); optionality moves to the declared type instead.
export const renderPattern = (p) => {
  const word = wordOf(p);
  if (word !== undefined) return word;
  if (!isNode(p) || isNone(p)) return '';
  if (p[0] === 'object') {
    const props = p.slice(2).map((pair) => {
      if (pair[0] === ':' && pair[1].shorthand === true) return renderPattern(pair[2]);
      if (pair[0] === ':' && pair[1].void !== true) return `${renderPattern(pair[2])}: ${renderPattern(pair[3])}`;
      if (pair[0] === '=') return renderPattern(pair[2]);
      if (pair[0] === '...') return `...${renderPattern(pair[2])}`;
      throw new TypeTextError(`unsupported object-pattern member '${pair[1].void === true ? 'void pair' : pair[0]}'`);
    });
    return `{${props.join(', ')}}`;
  }
  // A hole renders empty between its separators; a trailing hole takes
  // one more comma, since JavaScript drops a final trailing comma.
  if (p[0] === 'array') return `[${p.slice(2).map(renderPattern).join(', ')}${p.length > 2 && isNone(p[p.length - 1]) ? ',' : ''}]`;
  if (p[0] === '=' || p[0] === 'default') return renderPattern(p[2]);
  throw new TypeTextError(`unsupported pattern element '${p[0]}'`);
};

// The structural type an UNTYPED pattern declares: every leaf is an
// explicit `any`; a rest property widens to a string index of
// unknown (its keys are whatever the pattern did not name).
export const patternType = (p) => {
  if (!isNode(p)) return 'any';
  if (p[0] === 'object') {
    const props = p.slice(2).map((pair) => {
      if (pair[0] === '...') return '[key: string]: unknown';
      const key = renderPattern(pair[2]);
      if (pair[0] === ':' && pair[1].shorthand !== true && pair[1].void !== true) return `${key}: ${patternType(pair[3])}`;
      if (pair[0] === '=') return `${key}?: any`;
      return `${key}: any`;
    });
    return `{${props.join(', ')}}`;
  }
  if (p[0] === 'array') return `[${p.slice(2).map(patternType).join(', ')}]`;
  return 'any';
};

const renderTarget = (target, type, optional) => `${renderPattern(target)}${optional ? '?' : ''}: ${type}`;

// The reader both signature emitters render parameters through: whether
// a parameter is optional, and a type value's text. The `?` is the
// side-band optionalMarker role (the grammar drops the token), so
// answering takes the stores, and BOTH emitters must answer it the same
// way.
//
// This is the single definition, and `renderParams` REQUIRES it: a default of
// "not optional" would make correctness opt-in, and a caller that forgot it
// would emit `b: string` where the other emitter says `b?: string`. Both
// outputs type-check in isolation, so tsc can never catch that class — only
// the two disagreeing can. A forgetful caller throws instead of silently
// dropping the marker.
// The rendered type a node's `role` records, or null when it records
// none or there is no source to render it from.
export const roleType = (stores, source, node, role) => {
  const value = source === null ? null : stores.roleValue(node, role);
  return value === null ? null : renderType(stores, source, value);
};

export const signatureReader = (stores, source) => ({
  optional: (p) => {
    const id = stores.idOf(p);
    return id !== null && !!stores.role(id, 'optionalMarker');
  },
  type: (value) => renderType(stores, source, value),
});

const renderParam = (p, read) => {
  const opt = read.optional(p);
  const word = wordOf(p);
  if (word !== undefined) return `${word}${opt ? '?' : ''}: any`;
  // A bare optional param (`title?`) is a typed-var with no type —
  // default it to `any` (a declaration cannot carry an implicit any).
  if (isTypedWrapper(p)) return renderTarget(p[2], isNone(p[3]) ? 'any' : read.type(p[3]), opt);
  if (p[0] === 'default') {
    const inner = p[2];
    if (isTypedWrapper(inner)) return renderTarget(inner[2], isNone(inner[3]) ? '' : read.type(inner[3]), true);
    const name = wordOf(inner);
    if (name !== undefined) return `${name}?: any`;
    return renderTarget(inner, patternType(inner), true);
  }
  if (p[0] === 'rest') {
    const inner = p[2];
    if (isTypedWrapper(inner)) {
      const type = read.type(inner[3]);
      // A rest parameter's annotation is the WHOLE rest type —
      // `...args: number[]` types `args`, not its elements (the
      // TypeScript reading; there is no element-type spelling). A
      // non-array annotation therefore has no valid declaration
      // (TS2370) and rejects with the accepted shapes named rather
      // than shipping an invalid artifact or silently rewrapping
      // the user's type.
      if (!isArrayShapedType(inner[3])) {
        throw new TypeTextError(
          `a rest parameter's annotation types the whole rest ` +
          `array — '...${renderPattern(inner[2])}: ${type}' needs an array ` +
          `type (T[], [T, U], Array<T>, ReadonlyArray<T>; a union qualifies only when ` +
          `every arm does)`,
        );
      }
      return `...${renderPattern(inner[2])}: ${type}`;
    }
    return `...${renderPattern(inner)}: any[]`;
  }
  if (p[0] === 'expansion') {
    throw new TypeTextError("the '...' expansion parameter has no declaration form");
  }
  return renderTarget(p, patternType(p), opt);
};

// The indices JS ARITY makes optional: the TRAILING run of bare,
// unannotated names. In rip — as in JavaScript — calling with fewer
// arguments is legal and yields `undefined`, and `arguments.length`
// branching on it is idiomatic, so a parameter the author never annotated
// was never promised to be required.
//
// Trailing because TypeScript rejects a required parameter after an
// optional one, so the run has to reach the end. Scanning back, a default
// or a rest is passed OVER — both are already call-site optional, and
// stopping at one would leave `(a, opts = {})` demanding its first
// argument. An ANNOTATED parameter stops the scan: the author said
// something about it, and `x?` is theirs to write.
//
// One definition, both signature emitters — the face reads it through
// `emitParams`, the `.d.ts` through `renderParams` below. It is
// POSITIONAL, so it cannot ride `signatureReader`'s per-param shape, and
// letting each emitter work it out separately is precisely how the `?`
// marker has drifted before, in both directions.
export const jsArityOptional = (params) => {
  const out = new Set();
  for (let i = params.length - 1; i >= 0; i--) {
    const p = params[i];
    if (wordOf(p) !== undefined) { out.add(i); continue; }
    if (isNode(p) && (p[0] === 'default' || p[0] === 'rest')) continue;
    break;
  }
  return out;
};

// Returns the parenthesized parameter list text. `read` is the shared
// signatureReader; `injected` is a type, or per-position types, for bare
// untyped names.
export const renderParams = (params, read, injected = null) => {
  if (typeof read?.optional !== 'function') {
    throw new TypeTextError(
      'renderParams: a signature reader is required (use signatureReader(stores, source)) — ' +
      'omitting it silently drops every `?` marker, which type-checks and so cannot be caught downstream',
    );
  }
  const arity = jsArityOptional(params);
  // An injected type (a hook's params, the event seam) applies by
  // position and only to a bare untyped name — an annotated, defaulted,
  // rest or pattern param is the author's own shape and is never
  // overridden.
  const types = injected === null ? [] : [].concat(injected);
  return `(${params.map((p, i) => {
    const name = wordOf(p);
    return types[i] != null && name !== undefined
      ? `${name}: ${types[i]}`
      : renderParam(p, { ...read, optional: (q) => read.optional(q) || arity.has(i) });
  }).join(', ')})`;
};

// Whether the parameter carries an annotation: a typed wrapper, or a default
// or rest around one.
export const paramTyped = (p) => {
  return isTypedWrapper(p) || (isNode(p) && (p[0] === 'default' || p[0] === 'rest') && isTypedWrapper(p[2]));
};
