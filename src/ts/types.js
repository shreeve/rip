// Shared type-text machinery for declaration emission (src/ts/dts.js) and
// the TS face (src/emit/face.js). Both render from the same recorded data
// (side-table annotation spans and the lexer's opaque TYPE_DECL/def-sig
// values), so they cannot drift in declaration STRUCTURE (alias/interface
// bodies, signature shapes, rejection classes). Spelling is a narrower
// guarantee: positions that must map EXACTLY (the face's implementation-param
// and hoist-line annotations) render the SOURCE spelling (annotationText's
// normalized slice), while lexer-value positions (dts params, overload rows)
// render the token value through tidyType, so `number|string` may space
// differently across the two paths.
//
// Pure text/tree work: no stores, builder or I/O. Rejections throw
// TypeTextError with the core message; dts wraps them as DtsError and the
// face as a positioned emitter diagnostic.

import { identifierRunAt, IDENT_SOURCE } from '../ident.js';
import { isNode, isNone, wordOf } from '../sexpr.js';
import { isTypedWrapper } from '../emit/tree.js';

export class TypeTextError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TypeTextError';
  }
}

// Walk type text outside string literals: `visit(c, i)` sees every other
// character, and the first non-undefined answer ends the walk. A bracket
// inside a string-literal type is TEXT, so every depth walk goes through here.
const scanCode = (t, visit) => {
  let inStr = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === inStr) inStr = null;
    } else if (c === '"' || c === "'") inStr = c;
    else {
      const answer = visit(c, i);
      if (answer !== undefined) return answer;
    }
  }
};

// Split type text on a DEPTH-0 delimiter; a '|' inside quotes, brackets or
// generic angles never splits.
export const splitTopLevel = (t, delim) => {
  const parts = [];
  let depth = 0;
  let start = 0;
  scanCode(t, (c, i) => {
    if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && t[i - 1] !== '=')) depth--;
    else if (c === delim && depth === 0) {
      parts.push(t.slice(start, i));
      start = i + 1;
    }
  });
  parts.push(t.slice(start));
  return parts.map((p) => p.trim());
};

// Lexer-normalized type strings (typed-var wrappers, def-sig return types)
// compact `]` against its neighbors, eating the space before a top-level
// union bar (`number[]| string[]`). Span-sliced annotation text never routes
// through here; it keeps the user's spelling.
export const tidyType = (t) => splitTopLevel(t, '|').join(' | ');

// The shapes a rest parameter's declared type may take. A top-level UNION
// is array-shaped only when EVERY arm is.
export const isArrayShapedType = (t) => {
  const arms = splitTopLevel(t, '|');
  if (arms.length > 1) return arms.every(isArrayShapedType);
  return t.endsWith('[]') || t.startsWith('[') || /^(Array|ReadonlyArray)\s*</.test(t);
};

// The boolean spellings a TYPE position lowers (the lexer's BOOL aliases).
// Null-prototype: the table is indexed by USER identifier text, and an
// inherited member (`constructor`, `toString`) must never satisfy the lookup.
const BOOLEAN_WORDS = { __proto__: null, yes: 'true', no: 'false' };

// Whether the identifier run at [start, end) of `raw` is a NAME rather than
// a type, a position the boolean lowering must leave alone. Mirrors the
// lexer's key rule (a word keyed by `:` is a property; a word after `.` is a
// member): object member keys, parameter/index-signature names, mapped-type
// and predicate names, `infer` bindings and qualified segments keep their
// spelling. A conditional's true branch (`T extends U ? on : off`) is the
// one colon-headed TYPE position, and lowers. `outBefore` is the normalized
// text emitted so far.
const isNamePosition = (raw, start, end, outBefore) => {
  const before = outBefore.trimEnd();
  const prev = before[before.length - 1];
  if (prev === '.') return true;
  if (/\binfer$/.test(before)) return true;
  let j = end;
  while (j < raw.length && /\s/.test(raw[j])) j++;
  if (raw[j] === '?') {
    j++;
    while (j < raw.length && /\s/.test(raw[j])) j++;
  }
  if (raw[j] === ':') return prev !== '?';
  const next = identifierRunAt(raw, j)?.value;
  return next === 'is' || next === 'in';
};

// ── type-text normalization ──────────────────────────────────────────
// The source slice of a role's span minus its ':' sigil, normalized; null
// when the node has no such span.
export const roleTypeText = (stores, source, id, role) => {
  const row = id === null ? null : stores.role(id, role);
  if (!row || row.sourceStart == null) return null;
  return normalizeTypeText(source.slice(row.sourceStart, row.sourceEnd).replace(/^\s*:\s*/, ''));
};

// Collapses a type's source layout: comments dropped, whitespace runs
// folded, and a newline field separator inside braces rendered as '; '
// (the seam collectTypeRun emits for the token value).
export const normalizeTypeText = (raw) => {
  let out = '';
  let brace = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < raw.length && raw[j] !== ch) j += raw[j] === '\\' ? 2 : 1;
      // String-literal TYPES display double-quoted across TS tooling, and
      // tsgo's hovers echo syntax verbatim, so single quotes normalize here.
      // Content re-escapes: `"` gains a backslash, `\'` loses one.
      if (ch === "'") {
        const body = raw.slice(i + 1, j).replace(/\\'/g, "'").replace(/"/g, '\\"');
        out += `"${body}"`;
      } else {
        out += raw.slice(i, j + 1);
      }
      i = j + 1;
      continue;
    }
    if (ch === '#') {
      // A comment and the whitespace before it are ONE run of trivia: the
      // field-separator rule below reads the character before a newline,
      // and against a stray space it always adds a ';', so a commented
      // braced type would collect one per comment ('{ ; a: T ; ; b: U }').
      out = out.trimEnd();
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    const run = identifierRunAt(raw, i);
    if (run) {
      const lowered = BOOLEAN_WORDS[run.value];
      out += lowered !== undefined && !isNamePosition(raw, run.start, run.end, out) ? lowered : run.value;
      i = run.end;
      continue;
    }
    if (ch === '{') { brace++; out += ch; i++; continue; }
    if (ch === '}') { brace--; out += ch; i++; continue; }
    if (/\s/.test(ch)) {
      let j = i;
      let sawNewline = false;
      while (j < raw.length && /\s/.test(raw[j])) {
        if (raw[j] === '\n') sawNewline = true;
        j++;
      }
      const prev = out[out.length - 1];
      const next = raw[j];
      if (prev !== undefined && next !== undefined) {
        out += sawNewline && brace > 0 && !'{,;|&<('.includes(prev) && next !== '}' ? '; ' : ' ';
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
};

// ── the block-body member grammar ────────────────────────────────────
// The OBJECT-MEMBER shapes a block alias body recognizes, checked on the
// normalized member text:
//   keyed property  — [readonly] KEY[?]: T
//                     KEY = identifier | "string" | 'string' | number
//   index signature — [readonly] [k: K]: T    (the colon after the key's
//                     BALANCED close distinguishes it from a wrapped
//                     TUPLE type; the key's brackets may nest)
//   call signature  — [<T>](…): T             (its return colon
//                     distinguishes it from a parenthesized TYPE)
// Anything else (union bars, intersection lines, bare type text) is not a
// member, and a body mixing the two rejects rather than joining unvetted
// text. Method shorthand and `new` signatures never reach an ALIAS body:
// the lexer rejects both there.
const MEMBER_KEY = String.raw`(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d[\w.]*|${IDENT_SOURCE})`;
const MEMBER_PROPERTY = new RegExp(String.raw`^(?:readonly\s+)?${MEMBER_KEY}\??\s*:`);
const MEMBER_SIGNATURE = /^(?:<.*>\s*)?\(.*\)\s*:/;
// Method shorthand (`addItem(item: CartItem): void`).
const MEMBER_METHOD = new RegExp(String.raw`^${MEMBER_KEY}\??\s*(?:<.*>\s*)?\(.*\)\s*:`);
const isIndexSignature = (m) => {
  const s = m.replace(/^readonly\s+/, '');
  if (s[0] !== '[') return false;
  let depth = 0;
  return scanCode(s, (c, i) => {
    if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return /^\s*:/.test(s.slice(i + 1));
  }) ?? false;
};
const isObjectMember = (m) =>
  MEMBER_PROPERTY.test(m) || isIndexSignature(m) || MEMBER_SIGNATURE.test(m) || MEMBER_METHOD.test(m);

// Whether a line carries a top-level MEMBER colon: a depth-0 ':' that no
// conditional-type '?' opened (an optional marker's '?' glues to ':' and
// leaves the colon a member's). A lone line WITH one is an ATTEMPTED member
// that rejects if the grammar did not recognize it; without one it is a
// wrapped type.
const hasMemberColon = (m) => {
  let depth = 0;
  let ternary = 0;
  return scanCode(m, (c, i) => {
    if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && m[i - 1] !== '=')) depth--;
    else if (depth === 0 && c === '?' && m[i + 1] !== ':') ternary++;
    else if (depth === 0 && c === ':') {
      if (ternary > 0) ternary--;
      else return true;
    }
  }) ?? false;
};

// The key before a member colon at `at`, reported as-is.
const memberKeyBefore = (t, at) => {
  let start = 0;
  for (let i = 0; i < at; i++) if ('{;,'.includes(t[i])) start = i + 1;
  return t.slice(start, at).trim();
};

// A member colon with NOTHING after it. Inside brackets an indented run
// beneath it is LAYOUT, not structure (the type run collapses
// INDENT/OUTDENT there), so the colon takes no block and carries no type.
// Returns the offending key, or null.
const untypedMemberColon = (t) => {
  let depth = 0;
  return scanCode(t, (c, i) => {
    if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && t[i - 1] !== '=')) depth--;
    else if (c === ':') {
      let j = i + 1;
      while (j < t.length && t[j] === ' ') j++;
      if (j >= t.length || ';,}'.includes(t[j])) return memberKeyBefore(t, i);
    }
  }) ?? null;
};

// ── type/interface declaration rendering ─────────────────────────────
// The TYPE_DECL text is the raw source of the whole statement; Rip's
// indented bodies become TS braces. Joining respects bracket/angle balance
// so a generic wrapped across body lines stays one member.

// Net bracket/angle depth; both joins use it to merge continuation lines.
const netDepth = (text) => {
  let depth = 0;
  scanCode(text, (c, i) => {
    if ('([{<'.includes(c)) depth++;
    else if (')]}'.includes(c) || (c === '>' && text[i - 1] !== '=')) depth--;
  });
  return depth;
};

// ── layout nesting: bare-colon heads ─────────────────────────────────
// A body line whose normalized text ends at a depth-0 ':' takes its type
// from the indented block beneath it, as object literals nest at the value
// level. The sub-block classifies like a block alias body, recursively:
// member children become an inline object type, `|` variants a union, one
// other child the wrapped annotation. Anything else rejects, never a silent
// flatten into the parent. Lines normalize FIRST and join bracket
// continuations BEFORE any head reading, so a wrapped `handler: (` never
// donates its interior lines as heads. The bare ':' is the one block opener;
// a bare word `type` above a deeper line rejects with the fix.
const noTypeError = (key) => new TypeTextError(
  `member '${key}' carries no type — write one after ':', or nest an indented block of members beneath it`,
);
const foldNestedBlocks = (body) => {
  const lines = body.split('\n');
  const indentOf = (l) => /^[ \t]*/.exec(l)[0].length;
  const foldFrom = (i0) => {
    let norm = normalizeTypeText(lines[i0]);
    let j = i0 + 1;
    if (norm === '') return { text: '', next: j };
    while (netDepth(norm) > 0 && j < lines.length) {
      const cont = normalizeTypeText(lines[j]);
      j++;
      if (cont !== '') norm += ` ${cont}`;
    }
    const ind = indentOf(lines[i0]);
    if (/:\s*type$/.test(norm)) {
      let k = j;
      while (k < lines.length && normalizeTypeText(lines[k]) === '') k++;
      if (k < lines.length && indentOf(lines[k]) > ind) {
        throw new TypeTextError(
          `the block under '${norm.replace(/:\s*type$/, '').trim()}' opens from the bare ':' — drop the 'type' keyword`,
        );
      }
    }
    if (!norm.endsWith(':')) {
      // Left alone, the block's members would fold into the PARENT as
      // siblings and the face would not parse, blamed on the alias head
      // rather than this line.
      let k = j;
      while (k < lines.length && normalizeTypeText(lines[k]) === '') k++;
      if (k < lines.length && indentOf(lines[k]) > ind) {
        throw new TypeTextError(
          `the block under '${norm}' opens only from a bare ':' — finish the type on this line, or brace the block`,
        );
      }
      return { text: norm, next: j };
    }
    const key = norm.slice(0, -1).trim();
    const parts = [];
    while (j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > ind)) {
      if (lines[j].trim() === '') { j++; continue; }
      const r = foldFrom(j);
      j = r.next;
      if (r.text !== '') parts.push(r.text);
    }
    if (parts.length === 0) throw noTypeError(key);
    const c = classifyMembers(parts);
    if (c.kind === 'union') return { text: `${key}: ${c.arms.join(' | ')}`, next: j };
    if (c.kind === 'object') return { text: `${key}: { ${parts.join('; ')} }`, next: j };
    if (c.kind === 'single') return { text: `${key}: ${parts[0]}`, next: j };
    throw new TypeTextError(
      `unrecognized member '${c.offender}' in the nested block of '${key}' — a nested block is a ` +
      `union (| variants), an object type (keyed properties, index/call signatures), or one wrapped type`,
    );
  };
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const r = foldFrom(i);
    out.push(r.text);
    i = r.next;
  }
  return out.join('\n');
};

// The block-body classification, one judgment at every nesting depth. Exactly
// one of:
//   UNION  — every member after the first starts with `|`; the first is
//            `|`-prefixed too, or a plain leading variant.
//   OBJECT — every member is a recognized OBJECT MEMBER.
//   SINGLE — one member that is no object member AND has no member colon:
//            a type wrapped across lines, never a failed member.
//   reject — everything else, blaming the first line that breaks the
//            dominant reading.
const classifyMembers = (members) => {
  const union =
    members.length > 0 &&
    members.slice(1).every((m) => m.startsWith('|')) &&
    (members[0].startsWith('|') || (members.length > 1 && !isObjectMember(members[0])));
  if (union) return { kind: 'union', arms: members.map((m) => m.replace(/^\|\s*/, '')) };
  if (members.length > 0 && members.every(isObjectMember)) return { kind: 'object' };
  if (members.length === 1 && !hasMemberColon(members[0])) return { kind: 'single' };
  const offender =
    members.find((m) => !isObjectMember(m) && !m.startsWith('|')) ??
    members.find((m) => !isObjectMember(m)) ??
    members[0];
  return { kind: 'reject', offender };
};

const memberLines = (body) => {
  const members = foldNestedBlocks(body).split('\n').filter((l) => l !== '');
  // A member that evaded the fold must reject here rather than ship an
  // empty annotation TypeScript recovers to `any`.
  for (const m of members) {
    if (m.endsWith(':')) throw noTypeError(m.slice(0, -1).trim());
  }
  return members;
};

// Drops a header's trailing comment at the one place the header is read:
// the text lands verbatim in the interface line and a block alias's head,
// and '#' is not TypeScript.
const stripHeaderComment = (text) =>
  scanCode(text, (c, i) => (c === '#' ? text.slice(0, i).trimEnd() : undefined)) ?? text;

// The first depth-0 '=' of an alias header (a generic default's '=' sits
// inside its angles). String-aware: counting a bracket inside `type X<K
// extends "a(b"> = T` would report no '=' and the caller would slice
// against -1.
const aliasEq = (text) => {
  let depth = 0;
  return scanCode(text, (c, i) => {
    if ('<([{'.includes(c)) depth++;
    else if ('>)]}'.includes(c) && text[i - 1] !== '=') depth--;
    else if (c === '=' && depth === 0 && text[i + 1] !== '>') return i;
  }) ?? -1;
};

// A TYPE_DECL statement's raw text → rendered TS declaration lines (the
// caller owns layout). Throws TypeTextError on any body that does not classify.
export const renderTypeDecl = (rawText) => {
  const lines = [];
  let text = rawText;
  let exp = '';
  if (text.startsWith('export ')) {
    exp = 'export ';
    text = text.slice('export '.length);
  }
  const nl = text.indexOf('\n');
  const header = stripHeaderComment((nl === -1 ? text : text.slice(0, nl)).trimEnd());
  const body = nl === -1 ? null : text.slice(nl + 1);

  if (header.startsWith('interface')) {
    lines.push(`${exp}${header} {`);
    for (const m of memberLines(body ?? '')) lines.push(`  ${m};`);
    lines.push('}');
    return lines;
  }

  // The alias '=' is the ONE block opener. A header with type text PAST the
  // '=' has begun the type, and what follows is that expression WRAPPED
  // across lines (an open bracket, `= A & {` … `}`, or a trailing operator,
  // `= A &` …), rejoined as a single-line alias. Reading the wrapped forms as
  // members would classify them by CONTENT, rendering one shape three ways:
  // `= A &` over `| B` joined as a union, over `b: B` braced into an object,
  // over `B &` rejected.
  const eq = aliasEq(header);
  // Slicing against -1 would silently emit a truncated, doubled declaration.
  if (eq === -1) throw new TypeTextError(`a type alias needs '=' — '${header}' declares no type`);
  const headRhs = normalizeTypeText(header.slice(eq + 1));
  if (body === null || headRhs !== '') {
    const wrapped = body === null ? headRhs : normalizeTypeText(text.slice(eq + 1));
    // The block-body remedy does not apply inside a wrap, so the message
    // names the rule the wrap obeys.
    const untyped = untypedMemberColon(wrapped);
    if (untyped !== null) {
      throw new TypeTextError(
        `member '${untyped}' carries no type — write one after ':'; an indented block ` +
        'beneath it opens a type only in a brace-free block body',
      );
    }
    // A type EXPRESSION has no depth-0 member colon (a conditional's else is
    // spoken for by its '?'); one left means block members were written under
    // a head that already carries a type, and joining them would not parse.
    if (hasMemberColon(wrapped)) {
      throw new TypeTextError(body === null
        ? `a type alias takes a type after '=', and '${wrapped}' is a member — brace it as ` +
          `'{ ${wrapped} }'`
        : `the block under '${header}' opens only from the alias '=' — ` +
          'finish the type on this line, or brace the block');
    }
    lines.push(`${exp}${text.slice(0, eq).trimEnd()} = ${wrapped};`);
    return lines;
  }

  const members = memberLines(body);
  const head = header; // ends AT the alias '='

  const c = classifyMembers(members);
  if (c.kind === 'union') {
    lines.push(`${exp}${head} ${c.arms.join(' | ')};`);
    return lines;
  }
  if (c.kind === 'object') {
    lines.push(`${exp}${head} {`);
    for (const m of members) lines.push(`  ${m};`);
    lines.push('};');
    return lines;
  }
  if (c.kind === 'single') {
    lines.push(`${exp}${head} ${members[0]};`);
    return lines;
  }
  throw new TypeTextError(
    `unrecognized member '${c.offender}' in the block body of ` +
    `'${head.replace(/\s*=$/, '')}' — a block alias body is a union (| variants), an ` +
    `object type (keyed properties, index/call signatures), or one wrapped type`,
  );
};

// ── parameter rendering (signatures) ─────────────────────────────────
// Renders a params array as fully-typed signature text, for declaration
// files (every def/assign the dts declares) and TS-face overload signatures
// (def-sig statements). Binding patterns re-render from the tree with defaults DROPPED (illegal in
// ambient declarations, TS1039, and meaningless in an overload signature);
// optionality moves to the declared type instead.
// A typed wrapper's annotation text; '' for a bare optional (`title?`).
const typeTextOf = (x) => (isNone(x[3]) ? '' : x[3][2]);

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

// The structural type an UNTYPED pattern declares: every leaf `any`; a rest
// property is a string index of unknown (its keys are unnamed).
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

const renderTarget = (target, type, optional) => {
  const name = renderPattern(target);
  return `${name}${optional ? '?' : ''}: ${tidyType(type)}`;
};

// The `?` is the side-band optionalMarker role (the grammar drops the
// token), so both signature emitters must read it through the stores the same
// way. `renderParam` REQUIRES this reader: a default of "not optional" would
// let a forgetful caller ship `b: string` where the other emitter says
// `b?: string`, and both type-check alone.
export const optionalReader = (stores) => (p) => {
  const id = stores.idOf(p);
  return id !== null && !!stores.role(id, 'optionalMarker');
};

export const renderParam = (p, isOptional) => {
  if (typeof isOptional !== 'function') {
    throw new TypeTextError(
      'renderParam: an optionality reader is required (use optionalReader(stores)) — ' +
      'omitting it silently drops every `?` marker, which type-checks and so cannot be caught downstream',
    );
  }
  const opt = isOptional(p);
  const word = wordOf(p);
  if (word !== undefined) return `${word}${opt ? '?' : ''}: any`;
  if (isTypedWrapper(p)) {
    // A bare optional param (`title?`) has no type; a declaration cannot
    // carry an implicit any.
    return renderTarget(p[2], typeTextOf(p) || 'any', opt);
  }
  if (p[0] === 'default') {
    const inner = p[2];
    if (isTypedWrapper(inner)) return renderTarget(inner[2], typeTextOf(inner), true);
    const name = wordOf(inner);
    if (name !== undefined) return `${name}?: any`;
    return renderTarget(inner, patternType(inner), true);
  }
  if (p[0] === 'rest') {
    const inner = p[2];
    if (isTypedWrapper(inner)) {
      const type = typeTextOf(inner);
      // A rest annotation is the WHOLE rest type (`...args: number[]` types
      // `args`), so a non-array one has no valid declaration (TS2370) and
      // rejects rather than being silently rewrapped.
      if (!isArrayShapedType(type)) {
        throw new TypeTextError(
          `a rest parameter's annotation types the whole rest ` +
          `array — '...${renderPattern(inner[2])}: ${tidyType(type)}' needs an array ` +
          `type (T[], [T, U], Array<T>, ReadonlyArray<T>; a union qualifies only when ` +
          `every arm does)`,
        );
      }
      return `...${renderPattern(inner[2])}: ${tidyType(type)}`;
    }
    return `...${renderPattern(inner)}: any[]`;
  }
  if (p[0] === 'expansion') {
    throw new TypeTextError("the '...' expansion parameter has no declaration form");
  }
  return renderTarget(p, patternType(p), opt);
};

// The indices JS ARITY makes optional: the TRAILING run of bare, unannotated
// names, since calling with fewer arguments is legal and yields `undefined`.
// Trailing because TypeScript rejects a required parameter after an optional
// one. Scanning back passes OVER a default or rest (already call-site
// optional; stopping would leave `(a, opts = {})` demanding `a`). An
// ANNOTATED parameter stops the scan: `x?` is the author's to write.
//
// Shared by both signature emitters (`emitParams`, `renderParams`); it is
// POSITIONAL, so it cannot ride `optionalReader`'s per-param shape.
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

// Returns the parenthesized parameter list text. `isOptional(param)` is the
// shared optionality reader; `injected` is a type, or per-position types,
// for bare untyped names.
export const renderParams = (params, isOptional, injected = null) => {
  const arity = jsArityOptional(params);
  // An injected type applies by position and only to a bare untyped name;
  // any other param is the author's own shape.
  const types = injected === null ? [] : [].concat(injected);
  return `(${params.map((p, i) => {
    const name = wordOf(p);
    return types[i] != null && name !== undefined
      ? `${name}: ${types[i]}`
      : renderParam(p, (q) => isOptional(q) || arity.has(i));
  }).join(', ')})`;
};

export const paramTyped = (p) => {
  return isTypedWrapper(p) || (isNode(p) && (p[0] === 'default' || p[0] === 'rest') && isTypedWrapper(p[2]));
};
