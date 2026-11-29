// Types: the compile-time type surface, which is an ERASURE. This pass
// collapses each annotation's token run into a single TYPE, CAST, or
// SATISFIES token the program grammar shifts; the run rides beside it
// (typeTape) for the grammar's types entry to parse. Nothing here survives
// into JavaScript. Like schema.js it is a rewrite pass plus one construct's
// compile-time surface, beside the renderer that turns the result into
// TypeScript text (ts/types.js here, ts/schema.js there), but a schema
// becomes CODE (so schema.js carries a serializer) and a type becomes
// NOTHING.
//
// That is the whole symmetry with schema.js. Both files are a rewrite
// pass plus the compile-time surface of one construct, and both sit
// beside the renderer that turns their result into TypeScript text
// (ts/types.js here, ts/schema.js there). The difference is what
// the construct becomes: a schema becomes CODE, so schema.js carries a
// serializer; a type becomes NOTHING, so this file does not.
//
// `tokenize` imports two things from here, and the split is worth
// naming. `rewriteTypes` is the pass — it runs as a tail pass, after
// the scan. The four predicates below it (typeAliasEq,
// atStatementBoundary, beforeAngleGroupBack, closesTypeGeneric) run
// DURING the scan, because deciding whether a line continues means
// asking whether a trailing `<` opened a type generic or compared two
// values. The scanner cannot answer that; type shape can. The import
// is one-directional — nothing here reaches back into lexer.js.

import { counter } from './counter.js';
import { isIdentifierName } from './ident.js';
import { syntheticToken } from './implicit.js';

// ── Type-annotation collapse pass ───────────────────────────────────
// Rip types are erased annotations: a single-colon
// annotation in a TYPE POSITION (function params, return types,
// statement-level typed declarations) and the postfix `expr as Type`
// cast. Deciding WHERE a type runs is this pass's job, not the
// grammar's: it collapses each annotation's token run into ONE token
// carrying the normalized type string as its value and the
// annotation's full source extent as its span, and records the run's
// tokens (typeTape) in the payload map the parser reads them from:
//   TYPE — `: run` (span from the colon through the type's end)
//   CAST — `as run` (span from `as` through the type's end)
//   SATISFIES — `satisfies run` (the same span shape)
// Runs before implicitBlocks/implicitObjects/implicitCalls:
// a claimed colon can no longer open an implicit object, and a
// claimed `as`/`satisfies` can no longer become an implicit call's
// callee/argument.
// Colons NOT in a type position — object pairs, ternary branches,
// pattern renames — are deliberately untouched.
//
// This is the pipeline's one COLLAPSE pass: it removes each claimed run from
// the tape and mints a fresh token in its place (ids stay stable for every
// surviving token; indices are never stored).

// The postfix type operators, by their contextual word: `expr as T`
// (CAST, an assertion) and `expr satisfies T` (SATISFIES, a check that
// leaves the value's own type in place). Both collapse the same way
// and stop at the same terminals; the grammar and the emitter tell
// them apart by kind. Either word stays an ordinary name anywhere but
// this position (`satisfies = 2`, `{ as: 1 }`).
const POSTFIX_TYPE_KINDS = new Map([['as', 'CAST'], ['satisfies', 'SATISFIES']]);
const isPostfixTypeWord = (t) => t?.kind === 'IDENTIFIER' && POSTFIX_TYPE_KINDS.has(t.value);

// The word heads the operator only with whitespace before its type. A
// TIGHT follower binds to the word as it does after any name — the
// scanner already read `satisfies(1, 2)` as a call, `as[0]` as an
// index, `as-1` as a subtraction — so the word stays that name.
const headsPostfixType = (prev, word, next) =>
  isPostfixTypeWord(word) && next?.spaced === true &&
  prev != null && prev.kind !== '.' && prev.kind !== '?.' && CAST_LHS_ENDERS.has(prev.kind);

// Tokens that can END the left-hand expression of a postfix type
// operator. CAST and SATISFIES are included so chains (`x as A as B`,
// `x satisfies A as B`) collapse one operator at a time.
const CAST_LHS_ENDERS = new Set([
  'IDENTIFIER', 'PROPERTY', 'NUMBER', 'STRING', 'STRING_END', 'REGEX',
  'HEREGEX_END', 'BOOL', 'NULL', 'UNDEFINED', ')', 'CALL_END', 'PARAM_END',
  ']', 'INDEX_END', '}', 'PICK_END', 'THIS', '@', 'SUPER', '?', 'MAYBE_DAMMIT',
  'DAMMIT', 'CAST', 'SATISFIES', 'IMPORT_META',
]);

// Tokens that can BEGIN a type expression. RESERVED covers the TS
// types that spell JS reserved words (`void`, `unknown` is an
// identifier, `typeof` arrives as UNARY). PROPERTY covers a type name
// the scanner key-tagged because a pair colon follows (`x as T: 1`):
// the cast still claims it, so the stray colon rejects at parse instead
// of `as` falling through to a call.
const TYPE_STARTERS = new Set([
  'IDENTIFIER', 'PROPERTY', '(', 'CALL_START', 'PARAM_START', '{', '[',
  'INDEX_START', 'STRING', 'STRING_START', 'NUMBER', 'BOOL', 'NULL', 'UNDEFINED', '-',
  'UNARY', 'RESERVED', 'TYPE_TEMPLATE',
]);

// Does tokens[j] open an object-type member row? A member name
// (namesMember) opening a line does; members on one line separate with a
// comma. The modifier `readonly` does when it opens a line ahead of a
// member name. A `>`-ending member keeps its line break from scanning a
// TERMINATOR, so the row it leaves needs a separator the source never
// spelled.
// A member name is a PROPERTY (the scanner key-tags it before its `:`)
// that the modifier `readonly` does not precede and a `.` does not read
// (also PROPERTY: `Colors.on`).
const isReadonlyWord = (t) => (t?.kind === 'IDENTIFIER' || t?.kind === 'PROPERTY') && t.value === 'readonly';
const namesMember = (tokens, j) =>
  tokens[j].kind === 'PROPERTY' && !isReadonlyWord(tokens[j - 1]) && tokens[j - 1]?.kind !== '.' && tokens[j - 1]?.kind !== '?.';
const opensMemberRow = (tokens, j) => {
  const t = tokens[j];
  if (t.kind === 'PROPERTY') return t.newLine === true && namesMember(tokens, j);
  const after = tokens[j + 1];
  return isReadonlyWord(t) && t.newLine === true && (after?.kind === 'PROPERTY' || after?.kind === 'IDENTIFIER');
};

// Bracket kinds a type run balances (depth counting in collectTypeRun and
// typedDeclEq).
export const RUN_OPENERS = new Set(['(', 'CALL_START', 'PARAM_START', '[', 'INDEX_START', '{', 'PICK_START', 'OPTPICK_START']);
export const RUN_CLOSERS = new Set([')', 'CALL_END', 'PARAM_END', ']', 'INDEX_END', '}', 'PICK_END']);

// Depth-0 enders of every type run. `=` ends a typed declaration's or
// typed default param's annotation — the reactive assign heads (`:=`,
// `~=`), the readonly head (`=!`), and the effect head (`~>`) end one
// the same way (`count: number := 0`, `x: number =! 5`,
// `h: Function ~> body`); `->` is the arrow
// operator (a function TYPE spells `=>`, which stops only in
// arrow-return position).
// The tokens that head a binding or effect: where a bare type run stops.
const BIND_HEADS = ['=', 'COMPOUND_ASSIGN', 'REACTIVE_ASSIGN', 'COMPUTED_ASSIGN', 'READONLY_ASSIGN', 'GATE', 'EFFECT'];
export const RUN_STOPS = new Set(['TERMINATOR', 'INDENT', 'OUTDENT', ',', '->', ...BIND_HEADS]);
const BIND_STOPS = new Set(['INDENT', 'OUTDENT', ...BIND_HEADS]);

// Extra depth-0 stops for the cast's type run: the postfix cast lives
// inside a larger expression, so any binary/relational/ternary operator
// ends it (`|` and `&` are NOT stops — they are the union/intersection
// type operators, so `x as A | B` reads `x as (A | B)`, as in TS) —
// and so does any statement-clause keyword: a trailing clause never
// swallows into the type string, so `y = x as T if c` keeps its
// guard. Depth-0 range dots are code operators too, both spellings
// (`[a as T..b]`, `[a as T...b]`); a tuple's `...` rest sits at
// bracket depth, untouched. Gated against the grammar by
// test/toolchain/cast-stops.test.js: every terminal the parser can
// accept after an Expression must stop the run or be a named
// continuation there.
export const CAST_STOPS = new Set([
  '+', '-', 'MATH', '**', 'SHIFT', 'COMPARE', 'MATCH', '&&', '||', '??',
  '^', 'RELATION', 'TERNARY', '?', 'MAYBE_DAMMIT', ':', '?.', 'DAMMIT',
  'EXTENDS', '..', '...',
  'IF', 'UNLESS', 'ELSE', 'THEN', 'WHILE', 'UNTIL', 'LOOP', 'FOR',
  'WHEN', 'BY', 'SWITCH', 'RETURN', 'THROW', 'CATCH', 'FINALLY',
]);

// Indents whose OPENER expects a value are object-body/argument
// positions, not statement blocks: a `name: T = v` line there is an
// object member, never a typed declaration.
const VALUE_INDENT_OPENERS = new Set([
  '=', ':', 'COMPOUND_ASSIGN', 'REACTIVE_ASSIGN', 'COMPUTED_ASSIGN',
  'READONLY_ASSIGN',
  ',', '[', '(', '{', 'CALL_START',
  'INDEX_START', 'PARAM_START', 'PICK_START', 'OPTPICK_START',
  'RETURN', 'THROW', 'AWAIT', 'YIELD',
]);
const opensStatementBlock = (before) => !(before && VALUE_INDENT_OPENERS.has(before.kind));

// Is the token at index k (the one directly before a candidate `name :`)
// a statement boundary? EXPORT counts (`export x: T = v` — the binding
// starts a statement), and so does a component body's OFFER (`offer
// depth: number := 0`), the same prefix word before a declaration.
// INDENT/OUTDENT boundaries additionally require
// the enclosing block to be a STATEMENT block (see VALUE_INDENT_OPENERS).
export const atStatementBoundary = (tokens, k) => {
  const t = tokens[k];
  if (!t) return true; // start of file
  if (t.kind === 'TERMINATOR' || t.kind === 'EXPORT' || t.kind === 'OFFER' || t.kind === 'PRIVATE') return true;
  if (t.kind !== 'INDENT' && t.kind !== 'OUTDENT') return false;
  // Walk back past balanced INDENT/OUTDENT pairs to the enclosing
  // block's INDENT and inspect its opener.
  let depth = 0;
  for (let j = k; j >= 0; j--) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    if (kd === 'OUTDENT') depth++;
    else if (kd === 'INDENT') {
      if (depth === 0) {
        return opensStatementBlock(tokens[j - 1]);
      }
      depth--;
    }
  }
  return true; // file-top block
};

// Does the `is` at tokens[j] (a comparison anywhere else) make a function
// type's return a predicate: does it follow `this` or one of that type's
// own parameters, right after its `=>` (or `=> asserts`)?
// `(v: any) => v is string` is one type; `(v: any) => w is string` and
// `() => T is 5` compare.
const predicateIs = (tokens, j, from) => {
  if (tokens[j].word !== 'is' || j - 2 < from) return false;
  const subject = tokens[j - 1];
  let arrow = j - 2;
  if (tokens[arrow].value === 'asserts') arrow--;
  if (arrow - 1 < from || tokens[arrow].kind !== '=>') return false;
  if (subject.kind === 'THIS') return true;
  if (subject.kind !== 'IDENTIFIER' && subject.kind !== 'PROPERTY') return false;
  // The parameter names: words opening an entry of the group before `=>`.
  for (let k = arrow - 2, depth = 1; k >= from && depth > 0; k--) {
    const kd = tokens[k].kind;
    if (RUN_CLOSERS.has(kd)) depth++;
    else if (RUN_OPENERS.has(kd)) depth--;
    else if (depth === 1 && tokens[k].value === subject.value && (kd === 'IDENTIFIER' || kd === 'PROPERTY')) {
      const lead = tokens[k - 1]?.kind;
      if (lead === '...' || lead === ',' || RUN_OPENERS.has(lead)) return true;
    }
  }
  return false;
};

// Is the token slice [a, b) shaped like a type rather than a value? A
// claim heuristic, not validation (the types entry judges what a claimed
// run spells): it picks between two readings of one line — whether a
// statement-level `name: (…) => R = value` colon is an annotation (the
// fn-type-valued declaration), a bare typed forward or an implicit
// object, a class field or a pair. A whitelist of type tokens,
// bracket/generic balance, and an adjacency rule (two atoms with no
// separator is a value, which kills the comparison `x < y > z`). The
// grammar cannot stand in: it reads `(err) => error` and `step is 0` as
// types, which here are values.
// A declared type's name (a type variable, an alias, an interface, a
// mapped or inferred key, a class, a component, a schema) is neither one of
// TypeScript's predefined types nor a word it reserves or reads as a type
// operator. The reason a name is refused, or null.
const PREDEFINED_TYPES = new Set(['any', 'unknown', 'never', 'number', 'bigint', 'boolean', 'string', 'symbol', 'void', 'object', 'undefined']);
const RESERVED_TYPE_NAMES = new Set(['in', 'const', 'let', 'var', 'function', 'new', 'with', 'case', 'default', 'enum', 'implements',
  'interface', 'package', 'private', 'protected', 'public', 'static', 'yield', 'keyof', 'readonly', 'infer', 'unique']);
export const typeNameReason = (name) =>
  PREDEFINED_TYPES.has(name) ? `'${name}' is a predefined type, never a declared type's name`
    : RESERVED_TYPE_NAMES.has(name) ? `'${name}' is a reserved word, never a type's name` : null;

const TYPE_OPERATOR_WORDS = new Set(['abstract', 'new', 'const', 'keyof', 'typeof', 'infer', 'readonly', 'unique', 'asserts']);
const typeShaped = (tokens, a, b) => {
  if (b <= a) return false;
  const SEP = new Set(['|', '&', ',', ':', '?', 'TERNARY', '.', '...']);
  let par = 0, brk = 0, brc = 0, gen = 0, atomEnd = false;
  const parInfo = [];          // per-paren-depth: { colon, open }
  let lastClosedParen = null;  // { colon, empty } of the last closed group
  for (let j = a; j < b; j++) {
    if (counter.on) counter.n++;
    const t = tokens[j].kind, v = tokens[j].value;
    // A function-type arrow is valid only after a closed param group
    // that is empty `()` or typed `(x: T)`; an untyped `(e) =>` is a
    // value arrow.
    if (t === '=>') {
      const p = j > a ? tokens[j - 1].kind : null;
      if ((p === ')' || p === 'PARAM_END') && lastClosedParen &&
          (lastClosedParen.colon || lastClosedParen.empty)) { atomEnd = false; continue; }
      return false;
    }
    if (t === '(' || t === 'PARAM_START') { parInfo.push({ colon: false, open: j }); par++; atomEnd = false; continue; }
    if (t === ')' || t === 'PARAM_END') { if (--par < 0) return false; const pi = parInfo.pop(); lastClosedParen = pi ? { colon: pi.colon, empty: j === pi.open + 1 } : null; atomEnd = true; continue; }
    if (t === '[' || t === 'INDEX_START') { brk++; atomEnd = false; continue; }
    if (t === ']' || t === 'INDEX_END') { if (--brk < 0) return false; atomEnd = true; continue; }
    if (t === '{') { brc++; atomEnd = false; continue; }
    if (t === '}') { if (--brc < 0) return false; atomEnd = true; continue; }
    if (t === 'COMPARE') {
      if (predicateIs(tokens, j, a)) { atomEnd = false; continue; }
      if (v === '<') { gen++; atomEnd = false; continue; }
      if (v === '>') { if (gen <= 0) return false; gen--; atomEnd = true; continue; }
      return false; // ==, !=, <=, >= → not a type
    }
    if (t === 'SHIFT') {
      if (v === '>>') { if (gen < 2) return false; gen -= 2; atomEnd = true; continue; }
      if (v === '>>>') { if (gen < 3) return false; gen -= 3; atomEnd = true; continue; }
      return false;
    }
    if (t === '=') { if (gen > 0) { atomEnd = false; continue; } return false; } // generic default only
    if (SEP.has(t)) { if (t === ':' && parInfo.length) parInfo[parInfo.length - 1].colon = true; atomEnd = false; continue; }
    // A type operator word leads the atom after it (`keyof T`,
    // `abstract new () => T`, `<const T>`); `extends` joins two.
    if (!atomEnd && (TYPE_OPERATOR_WORDS.has(v) && (t === 'IDENTIFIER' || t === 'RESERVED' || t === 'UNARY'))) continue;
    if (t === 'EXTENDS' && atomEnd) { atomEnd = false; continue; }
    if (t === 'IDENTIFIER' || t === 'PROPERTY' || t === 'NUMBER' || t === 'RESERVED' ||
        t === 'STRING' || t === 'NULL' || t === 'UNDEFINED' || t === 'BOOL') {
      if (atomEnd) return false; // two atoms, no separator → not a type
      atomEnd = true; continue;
    }
    return false; // any non-type token → value
  }
  return par === 0 && brk === 0 && brc === 0 && gen === 0 && atomEnd;
};

// Collect a type-expression run starting at tokens[j]. Returns
// { consumed, end }; nothing consumed means "no type here" and the
// caller must not claim. Depth counts every bracket kind plus generics
// (`<`/`>`); `>>`/`>>>` close two/three generic levels.
//
// THE BALANCE DISCIPLINE: a `<` claimed as a generic opener
// must meet its `>` inside the run. An unmatched `<` fails LOUDLY
// from its own position — without the check the run would swallow
// the rest of the expression into the type string (`x = a as T < b`
// would emit `x = a;`, the comparison vanishing silently). Balance is
// checked HERE, not left to the types entry, because unbalance changes
// which TOKENS the run consumes — program structure, not type text — so
// it must fail at claim time; what the claimed tokens spell is the
// grammar's to judge.
const collectTypeRun = (tokens, j, opts, fail) => {
  const braceStack = []; // innermost open bracket kind: '{' '[' '(' '<'
  const angleOpens = []; // the open `<` tokens, innermost last
  let depth = 0;
  let literals = 0; // interpolated strings the run opened and has not closed
  const startJ = j;
  let end = tokens[j - 1]?.end ?? 0;

  const unclosedAngle = (tok) => fail(
    "unclosed '<' in a type — the generic argument list never closes" +
    (opts.cast ? "; if the '<' was meant as a comparison, parenthesize the cast: '(x as T) < y'" : ''),
    tok.start,
  );
  // Close n generic levels; anything but an open `<` under the closer
  // is unbalanced.
  const closeAngles = (t, n) => {
    for (let k = 0; k < n; k++) {
      if (braceStack[braceStack.length - 1] !== '<') {
        fail(`unbalanced '${t.value}' in a type — no open '<' pairs with it`, t.start);
      }
      braceStack.pop();
      angleOpens.pop();
      depth--;
    }
  };

  outer: while (j < tokens.length) {
    if (counter.on) counter.n++;
    const t = tokens[j];
    const kd = t.kind;

    // A chained operator: a second `as`/`satisfies` starts a new one
    // on the result.
    if (opts.cast && depth === 0 && isPostfixTypeWord(t)) break;
    // The cast's type lives on one logical line: a depth-0 line break
    // that survived as a plain continuation (a trailing `>` suppresses
    // the TERMINATOR) must not let the run swallow the next line. A line
    // ending in `|` or `&` is the exception: neither can end a type, so
    // the next line is its right operand, as annotation runs read it.
    if (opts.cast && depth === 0 && j > startJ && t.newLine &&
        tokens[j - 1].kind !== '|' && tokens[j - 1].kind !== '&') break;

    // With any `<` open, a shift spelling is a multi-level generic
    // close and must line up exactly — an over-close (`Map<K>> 2`)
    // fails at the SHIFT token, the actual offender, not at a `<`
    // that did meet a close. With no `<` open the spelling falls
    // through to the depth-0 rules (a cast stop; a token the types
    // entry rejects in annotation runs).
    if (kd === 'SHIFT' && (t.value === '>>' || t.value === '>>>') && angleOpens.length > 0) {
      closeAngles(t, t.value === '>>' ? 2 : 3);
      end = t.end; j++;
      continue;
    }

    if (kd === 'COMPARE' && t.value === '>') {
      if (depth === 0) break; // the enclosing construct's closer
      closeAngles(t, 1);
      end = t.end; j++;
      continue;
    }
    const isOpen = RUN_OPENERS.has(kd) || (kd === 'COMPARE' && t.value === '<');
    if (isOpen) {
      depth++;
      const bk = kd === '{' ? '{' : (kd === '[' || kd === 'INDEX_START') ? '[' : (kd === 'COMPARE') ? '<' : '(';
      braceStack.push(bk);
      if (bk === '<') angleOpens.push(t);
      end = t.end; j++;
      continue;
    }
    if (RUN_CLOSERS.has(kd)) {
      if (depth === 0) break; // the enclosing construct's closer
      // A bracket closer arriving over an open `<` means the generic
      // never closed — the closer belongs to the construct around it.
      if (braceStack[braceStack.length - 1] === '<') {
        unclosedAngle(angleOpens[angleOpens.length - 1]);
      }
      depth--;
      braceStack.pop();
      end = t.end; j++;
      continue;
    }
    // An interpolated string the run opened is its own to the end (the
    // types entry rejects it whole); any other literal-context closer
    // belongs to a string around the run and ends it (`"#{n as T}"`).
    if (kd === 'STRING_START' || kd === 'INTERPOLATION_START') literals++;
    else if (kd === 'INTERPOLATION_END' || kd === 'STRING_END' || kd === 'HEREGEX_END') {
      if (literals === 0) break;
      literals--;
    }

    if (literals > 0) {
      // Inside that string nothing ends the run.
    } else if (depth === 0) {
      if (RUN_STOPS.has(kd)) break;
      if (opts.stopAtFatArrow && kd === '=>') break;
      if (opts.stopAtThen && kd === 'THEN') break;
      if (opts.cast && CAST_STOPS.has(kd) && !predicateIs(tokens, j, startJ)) {
        // A cast's numeric literal type may open SIGNED: `x as -1`
        // claims (TypeScript's negative numeric literal type). `+` is
        // not TS type syntax there and rejects with the fix; past the
        // opening position a sign is the arithmetic operator and ends
        // the run (`x as T - 1`).
        if (j === startJ && (kd === '-' || kd === '+') && tokens[j + 1]?.kind === 'NUMBER') {
          if (kd === '+') {
            fail("a numeric literal type spells its sign with '-' (TypeScript has no '+1' type)", t.start, tokens[j + 1].end);
          }
        } else break;
      }
    } else if (kd === 'INDENT' || kd === 'OUTDENT') {
      // Inside brackets, INDENT/OUTDENT are pure layout.
      j++;
      continue;
    }
    end = t.end; j++;
  }

  // A run can only end with `<` still open at end-of-input or a
  // literal-context boundary — every depth-0 stop implies depth 0.
  if (angleOpens.length) unclosedAngle(angleOpens[0]);

  return { consumed: j - startJ, end };
};

// The payload of one claimed run, tokens[from, to): the tokens the
// grammar's types entry parses (TypeAnnotation in grammar.rip), each
// {kind, value, start, end}. A run is a type's tokens as the scanner
// read them, so a few are renamed where a type reads them differently:
//   - `<` and `>` are angle brackets, and a `>>`/`>>>` closes two or
//     three, one token per character;
//   - INDEX_START/INDEX_END are plain brackets (a type has no index
//     operator to tell apart), an optional method's `?(` is a `?`
//     before its paren, and every name is an IDENTIFIER;
//   - a `?` directly before a `:` fuses with it into OPTIONAL_COLON
//     (`a?: T`), so an optional name and an optional tuple element
//     (`[T?]`) need no second token of lookahead;
//   - the contextual type words become terminals of their own where
//     they act as operators: `keyof`, `readonly` before a type or a
//     member, `infer` and `asserts` before a name, `unique symbol`,
//     `abstract new`, `new` before a parameter list or generics, `in`
//     in a mapped type, `typeof`, and the predicate's `is`. Anywhere
//     else the word is the name it spells;
//   - at the start of a member row (directly inside braces, or a
//     declaration's row), `get`/`set` before a key are GET/SET, and any
//     word naming the member (before `:`, `?`, or its parameters:
//     `catch: T`, `delete(k): R`, `true?: T`) is the IDENTIFIER it
//     spells; such a word opening its own line opens a row, whether or
//     not the scanner, which reads `catch`/`else` as continuing the line
//     above, gave it a TERMINATOR;
//   - block layout inside brackets is the collector's: INDENT/OUTDENT
//     drop, a line break separates members unless a comma already did,
//     and a member row a `>` kept from breaking (opensMemberRow) is
//     preceded by one;
//   - a declaration's payload (`layout`) keeps its block layout at
//     bracket depth 0: INDENT, OUTDENT, and a TERMINATOR between rows
//     (none directly inside an INDENT or before an OUTDENT).
// Every other token keeps its kind, so a code-shaped token reaches the
// grammar as itself, and the types entry rejects it there.
const TAPE_NAME_KINDS = new Set(['IDENTIFIER', 'PROPERTY', 'RESERVED']);
const TAPE_TYPE_STARTERS = new Set([
  'IDENTIFIER', 'PROPERTY', 'RESERVED', 'STRING', 'NUMBER', 'BOOL', 'NULL',
  'UNDEFINED', 'THIS', '(', 'PARAM_START', '[', 'INDEX_START', '{', '-',
  'UNARY', 'DYNAMIC_IMPORT', 'TYPE_TEMPLATE',
]);
const TAPE_RENAMES = new Map([['INDEX_START', '['], ['INDEX_END', ']'], ['TERNARY', '?'], ['OPT_MARKER', '?'], ['ES6_OPTIONAL_CALL', '?']]);
const isTapeLayout = (t) => t.kind === 'INDENT' || t.kind === 'OUTDENT';
const TAPE_KEY_STARTS = new Set([...TAPE_NAME_KINDS, 'STRING', 'NUMBER', '[', 'INDEX_START']);
const TAPE_SEPARATED = new Set(['{', ',', 'TERMINATOR', 'INDENT']);
const TAPE_OPTIONAL = new Set(['?', 'TERNARY', 'OPT_MARKER']);
// Tape kinds a type can end with: a member name right after one opens a
// row the source left unseparated.
const TAPE_TYPE_ENDS = new Set(['IDENTIFIER', 'STRING', 'NUMBER', 'BOOL', 'NULL', 'UNDEFINED', 'THIS', 'TYPE_TEMPLATE', ')', ']', '}', '>', 'CALL_END', 'PARAM_END']);
const spelledName = (t) => {
  const w = t.word ?? t.value;
  return typeof w === 'string' && isIdentifierName(w);
};
const opensMethodParams = (t) =>
  t != null && (t.kind === 'CALL_START' || t.kind === 'ES6_OPTIONAL_CALL' || t.kind === '(' || (t.kind === 'COMPARE' && t.value === '<'));

// The flat token records (kind, value, start, end) of tokens[from, to) that
// a collapsed TYPE/CAST/SATISFIES/TYPE_DECL/TYPE_PARAMS token carries for
// the grammar's types entry; `fail` rejects an unseparated member row (a
// tolerant scan records it, and the tape separates the row anyway) and an
// `infer` outside a conditional's extends clause.
// Layout tokens drop unless `layout` keeps a
// declaration's block layout; `>>`/`>>>` split into single `>`, bracket
// and optional kinds rename to their plain spellings (TAPE_RENAMES), and
// an optional marker before `:` joins it into OPTIONAL_COLON.
export const typeTape = (tokens, from, to, fail, layout = false) => {
  const tape = [];
  const groups = []; // open bracket kinds, innermost last
  const nextAt = (k) => {
    for (let j = k + 1; j < to; j++) if (!isTapeLayout(tokens[j])) return j;
    return -1;
  };
  const next = (k) => tokens[nextAt(k)] ?? null;
  // Does tokens[k] name a member: is it followed by its `:`, an optional
  // marker, or its parameter list?
  const namesMemberAt = (k) => {
    const n = next(k);
    if (n === null) return false;
    if (n.kind === ':' || opensMethodParams(n)) return true;
    const m = TAPE_OPTIONAL.has(n.kind) ? next(nextAt(k)) : null;
    return m !== null && (m.kind === ':' || opensMethodParams(m));
  };
  const push = (kind, t, value = t.value, start = t.start, end = t.end) => tape.push({ kind, value, start, end });
  const lastKind = () => tape[tape.length - 1]?.kind;
  const kept = []; // per open INDENT: whether the tape holds it (its OUTDENT follows suit)
  const mapped = new Set(); // depths of the open brackets holding a mapped type's `in`
  const params = new Set(); // indices of the `)` closing a function type's parameters
  const extendsClauses = []; // [extends, ?] token indices of the conditionals opened so far
  // Does the `extends` at tokens[k] open a conditional's extends clause:
  // does its `?` follow at the same bracket depth before the type ends?
  const noteConditional = (k) => {
    let depth = 0;
    for (let j = k + 1; j < to; j++) {
      const kd = tokens[j].kind;
      if (RUN_OPENERS.has(kd) || (kd === 'COMPARE' && tokens[j].value === '<')) depth++;
      else if (RUN_CLOSERS.has(kd) || (kd === 'COMPARE' && tokens[j].value === '>')) { if (--depth < 0) return; }
      else if (depth === 0 && (kd === '?' || kd === 'TERNARY')) { extendsClauses.push([k, j]); return; }
      else if (depth === 0 && [',', '=', ':', 'TERMINATOR', 'INDENT', 'OUTDENT'].includes(kd)) return;
    }
  };
  const inExtendsClause = (k) => extendsClauses.some(([from, until]) => from < k && k < until);
  // A plain `(` whose `)` an `=>` follows opens a function type's
  // parameters (the scanner tags only an arrow's own as PARAM_START).
  const opensFunctionType = (k) => {
    let depth = 0;
    for (let j = k; j < to; j++) {
      const kd = tokens[j].kind;
      if (RUN_OPENERS.has(kd)) depth++;
      else if (RUN_CLOSERS.has(kd) && --depth === 0) {
        if (next(j)?.kind !== '=>') return false;
        params.add(j);
        return true;
      }
    }
    return false;
  };
  for (let k = from; k < to; k++) {
    if (counter.on) counter.n++;
    const t = tokens[k];
    const kd = t.kind;
    if (isTapeLayout(t)) {
      const keep = kd === 'INDENT' ? kept[kept.push(layout && groups.length === 0) - 1] : kept.pop();
      if (keep) {
        if (kd === 'OUTDENT' && lastKind() === 'TERMINATOR') tape.pop();
        push(kd, t, '', t.start, t.start);
      }
      continue;
    }
    const members = groups.length === 0 ? layout : groups[groups.length - 1] === '{';
    const keywordName = members && !TAPE_NAME_KINDS.has(kd) && spelledName(t) && namesMemberAt(k) &&
      !((kd === 'DYNAMIC_IMPORT' || kd === 'IMPORT') && next(nextAt(k))?.kind === 'STRING');
    if (keywordName && t.newLine && TAPE_TYPE_ENDS.has(lastKind())) {
      tape.push({ kind: 'TERMINATOR', value: '', start: t.start, end: t.start });
    }
    const rowStart = members && TAPE_SEPARATED.has(lastKind());
    if (keywordName && (rowStart || lastKind() === 'GET' || lastKind() === 'SET')) {
      push('IDENTIFIER', t, t.word ?? t.value);
      continue;
    }
    if (kd === 'COMPARE' && t.value === '<') { groups.push('<'); push('<', t); continue; }
    if (kd === 'COMPARE' && t.value === '>') { groups.pop(); push('>', t); continue; }
    if (kd === 'SHIFT' && (t.value === '>>' || t.value === '>>>')) {
      for (let c = 0; c < t.value.length; c++) { groups.pop(); push('>', t, '>', t.start + c, t.start + c + 1); }
      continue;
    }
    if (kd === '(' && opensFunctionType(k)) { groups.push(kd); push('PARAM_START', t); continue; }
    if (params.has(k)) { groups.pop(); push('PARAM_END', t); continue; }
    if (RUN_CLOSERS.has(kd)) mapped.delete(groups.length);
    if (RUN_OPENERS.has(kd)) groups.push(kd === '{' ? '{' : kd);
    else if (RUN_CLOSERS.has(kd)) groups.pop();
    if (kd === '?' || kd === 'TERNARY' || kd === 'OPT_MARKER') {
      const at = nextAt(k);
      if (at !== -1 && tokens[at].kind === ':') {
        push('OPTIONAL_COLON', t, '?:', t.start, tokens[at].end);
        k = at;
        continue;
      }
      push('?', t);
      continue;
    }
    if (t.word === 'is') { push('IS', t, t.word); continue; }
    if (kd === 'UNARY' && t.value === 'typeof') { push('TYPEOF', t); continue; }
    if (kd === 'RELATION' && t.value === 'in') { mapped.add(groups.length); push('IN', t); continue; }
    if (kd === 'EXTENDS' && lastKind() === 'IDENTIFIER' && tape[tape.length - 2]?.kind === 'INFER') { push('INFER_EXTENDS', t); continue; }
    if (kd === 'EXTENDS') noteConditional(k);
    // A line break separates members directly inside braces (or a
    // declaration's rows) and nowhere else: never after a comma
    // (collectTypeRun), at a block's opening, or inside other brackets.
    if (kd === 'TERMINATOR' &&
        (lastKind() === ',' || lastKind() === 'TERMINATOR' || lastKind() === 'INDENT' ||
         (groups.length > 0 && groups[groups.length - 1] !== '{'))) continue;
    if (TAPE_NAME_KINDS.has(kd)) {
      const after = next(k);
      // The member-row seam the collector marks with ';' (collectTypeRun);
      // a member name left unseparated on its row's line rejects.
      const prev = tape[tape.length - 1];
      if (members && prev && TAPE_TYPE_ENDS.has(prev.kind)) {
        if (opensMemberRow(tokens, k)) tape.push({ kind: 'TERMINATOR', value: '', start: t.start, end: t.start });
        else if (namesMember(tokens, k)) {
          fail("members on one line separate with ','", t.start);
          tape.push({ kind: 'TERMINATOR', value: '', start: t.start, end: t.start });
        }
      }
      const word = t.value;
      const startsType = after != null && TAPE_TYPE_STARTERS.has(after.kind);
      // The scanner reads `this:` as a key; opening a parameter list it is
      // the `this` parameter (`m(this: W)`).
      if (word === 'this' && (lastKind() === 'CALL_START' || lastKind() === '(' || lastKind() === 'PARAM_START')) {
        push('THIS', t);
        continue;
      }
      if ((word === 'get' || word === 'set') && rowStart && after != null && (TAPE_KEY_STARTS.has(after.kind) || spelledName(after))) {
        push(word === 'get' ? 'GET' : 'SET', t);
        continue;
      }
      // A type variable's modifier leads it in a generic list; before
      // `extends` it is the modifier still (TypeScript reads it so), and
      // the variable it leads is missing.
      const varStart = groups[groups.length - 1] === '<' && (lastKind() === '<' || lastKind() === ',' || lastKind() === 'IN');
      if (varStart && (word === 'const' || word === 'out') && after != null && (TAPE_NAME_KINDS.has(after.kind) || after.kind === 'EXTENDS')) {
        push(word === 'const' ? 'CONST' : 'OUT', t);
        continue;
      }
      // `as` after a mapped type's constraint opens its key remapping.
      if (word === 'as' && mapped.has(groups.length) && TAPE_TYPE_ENDS.has(lastKind())) { push('AS', t); continue; }
      if (word === 'keyof' && startsType) { push('KEYOF', t); continue; }
      if (word === 'readonly' && startsType) { push('READONLY', t); continue; }
      if (word === 'infer' && after != null && TAPE_NAME_KINDS.has(after.kind)) {
        if (!inExtendsClause(k)) fail("'infer' declares a type only inside a conditional type's extends clause", t.start, t.end);
        push('INFER', t);
        continue;
      }
      if (word === 'asserts' && after != null && (TAPE_NAME_KINDS.has(after.kind) || after.kind === 'THIS')) { push('ASSERTS', t); continue; }
      if (word === 'unique' && after?.value === 'symbol') { push('UNIQUE', t); continue; }
      if (word === 'abstract' && after?.kind === 'RESERVED' && after.value === 'new') { push('ABSTRACT', t); continue; }
      if (kd === 'RESERVED' && word === 'new' && after != null && lastKind() !== 'GET' && lastKind() !== 'SET' &&
          (after.kind === 'PARAM_START' || after.kind === '(' || (after.kind === 'COMPARE' && after.value === '<'))) {
        push('NEW', t);
        continue;
      }
      push('IDENTIFIER', t);
      continue;
    }
    push(TAPE_RENAMES.get(kd) ?? kd, t);
  }
  return tape;
};

// Skip a balanced, unspaced generic group starting at tokens[j]
// (`<…>`; `>>`/`>>>` close two/three levels), returning the index
// AFTER the close — j unchanged when no group opens there, -1 when
// the group breaks its line (generic HEADS are one-line; bodies wrap
// through the scanner's `type` mode frame instead).
const skipAngleGroup = (tokens, j) => {
  if (!(tokens[j]?.kind === 'COMPARE' && tokens[j].value === '<' && !tokens[j].spaced)) return j;
  let depth = 0;
  while (j < tokens.length) {
    if (counter.on) counter.n++;
    const t = tokens[j];
    if (t.kind === 'COMPARE' && t.value === '<') depth++;
    else if (t.kind === 'COMPARE' && t.value === '>') depth--;
    else if (t.kind === 'SHIFT' && t.value === '>>') depth -= 2;
    else if (t.kind === 'SHIFT' && t.value === '>>>') depth -= 3;
    else if (t.kind === 'TERMINATOR' || t.kind === 'INDENT' || t.kind === 'OUTDENT') return -1;
    j++;
    if (depth === 0) break;
  }
  return depth === 0 ? j : -1;
};

// The backward twin: tokens[k] closing a balanced `<…>` group rewinds
// to the index BEFORE its opener (`interface P<T>` → the name); a
// non-close k returns unchanged; -1 when the walk crosses a line
// boundary or never balances.
export const beforeAngleGroupBack = (tokens, k) => {
  if (k < 0 || !tokens[k] || angleWeight(tokens[k]) >= 0) return k;
  let depth = 0;
  while (k >= 0) {
    if (counter.on) counter.n++;
    const t = tokens[k];
    if (t.kind === 'TERMINATOR' || t.kind === 'INDENT' || t.kind === 'OUTDENT') return -1;
    depth += angleWeight(t);
    k--;
    if (depth === 0) break;
  }
  return depth === 0 ? k : -1;
};

// Is tokens[eqIdx] the `=` of a `type Name [<params>] =` alias head at
// a statement boundary? Skips a balanced generic-parameter list back
// to the name.
export const typeAliasEq = (tokens, eqIdx) => {
  // A param list ending in nested generics closes with a merged
  // `>>`/`>>>` token — the rewind must weigh those, so it shares
  // beforeAngleGroupBack rather than counting single `>`s itself.
  const k = beforeAngleGroupBack(tokens, eqIdx - 1);
  if (k < 0 || tokens[k]?.kind !== 'IDENTIFIER') return false;
  const head = tokens[k - 1];
  if (!(head?.kind === 'IDENTIFIER' && head.value === 'type')) return false;
  return atStatementBoundary(tokens, k - 2);
};

// Does the tape end with a '>'/'>>'/'>>>' that closes a GENERIC in a
// type position? Those tokens are UNFINISHED-set members (comparison/
// shift operators normally want a right operand on the next line),
// but a generic close in a type run ends its logical line.
//
// Two answers, cheapest first:
//   BLOCK BODIES — `inTypeBody` (the scanner's `type` mode frame): at
//     or beyond the indent a verified `type … =` / `interface Name`
//     head opened, EVERYTHING is type text, so a trailing generic
//     close always ends its line — O(1), no walk. This is the only
//     correct answer for a generic WRAPPED across body lines
//     (`Map<K,` + `V>`): its angle imbalance makes any backward walk
//     unclassifiable at the line boundary. Ending the line is safe by
//     construction — the follower either sits at/beyond the body
//     indent (a body-internal TERMINATOR the collector treats as
//     layout) or dedents out structurally; the vocabulary check owns
//     the content either way.
//   ONE-LINE HEADS — classify the head the generic hangs off, at the
//     angle level the trailing close returns to:
//       ':' after a param-list close or a def name — a RETURN type
//         (`def f(a): Map<K, V>` / `(a): Promise<T> ->`);
//       ':' after a name at a statement boundary — a typed
//         DECLARATION or class FIELD line (`r: Map<K, V>`);
//       '=' of a `type Name [<params>] =` head — a one-line ALIAS.
//     A non-matching ':' is transparent (a structural field's colon
//     or a conditional type's else-branch sits INSIDE the run); any
//     line boundary (TERMINATOR/INDENT/OUTDENT) bounds the answer to
//     the logical line. Value-position generics (`x = {k: Map<K, V>`,
//     `foo a<b,` + `c>`) match no head and keep the unfinished-line
//     continuation.
//
//     Computed INCREMENTALLY: a
//     logical line of chained trailing-angle physical lines asks this
//     question once per line, and a backward walk would re-read
//     the whole accumulated line each time — O(n²) over the chain
//     (legal comparison chains included). The memo processes every
//     token ONCE, keyed by the running angle level relative to the
//     line's last boundary: a head token records its decisive answer
//     at its level (later events overwrite — backward-first-match
//     order), transparent colons record nothing, boundaries reset.
//     The query is then one map lookup at the level the trailing
//     close returns to — identical to the walk's depth-0 condition,
//     since a backward walk from the tape end reaches depth 0 exactly
//     at tokens whose running level equals the end's. Bracket closers
//     pop trailing TERMINATORs off the tape; the identity guard
//     detects any such shift and rebuilds from the nearest boundary
//     (one bounded rescan, never a per-line re-walk).
const angleWeight = (t) =>
  t.kind === 'COMPARE' && t.value === '<' ? 1 :
  t.kind === 'COMPARE' && t.value === '>' ? -1 :
  t.kind === 'SHIFT' && t.value === '>>' ? -2 :
  t.kind === 'SHIFT' && t.value === '>>>' ? -3 : 0;

// One ':' head classification: true (a return-type/declaration head),
// false (start of file — decisively no head), or null (transparent —
// a colon inside the type run). Reads earlier tokens only, so the
// answer is immutable once computed.
// tokens[k] is a def's name: `def name` (IDENTIFIER, or PROPERTY when
// a keys-colon follows — `def g: T`) or the static `def @name`.
const isDefName = (tokens, k) => {
  const t = tokens[k];
  if (!t || (t.kind !== 'IDENTIFIER' && t.kind !== 'PROPERTY')) return false;
  if (tokens[k - 1]?.kind === 'DEF') return true;
  return t.kind === 'PROPERTY' && tokens[k - 1]?.kind === '@' && tokens[k - 2]?.kind === 'DEF';
};

// tokens[k] ends a def's head short of its params: the name, then an
// optional VOID_MARKER, then an optional TYPE_PARAMS — in that order
// (`def f`, `def f!`, `def f<T>`, `def f!<T>`).
const endsDefHead = (tokens, k) => {
  if (tokens[k]?.kind === 'TYPE_PARAMS') k--;
  if (tokens[k]?.kind === 'VOID_MARKER') k--;
  return isDefName(tokens, k);
};

// Does tokens[k] end a `for` head's variable list? Walks back over one
// ForValue — a name, `@name`, or a balanced pattern — then an optional
// `, ForValue`, then `own`/`await`, and requires FOR. A colon right
// after such a list annotates a loop variable.
const endsLoopVariables = (tokens, k) => {
  const skipValue = (j) => {
    const t = tokens[j];
    if (!t) return -1;
    if (t.kind === 'IDENTIFIER' || t.kind === 'PROPERTY') return tokens[j - 1]?.kind === '@' ? j - 2 : j - 1;
    if (t.kind === '}' || t.kind === ']') {
      let depth = 0;
      for (let i = j; i >= 0; i--) {
        if (RUN_CLOSERS.has(tokens[i].kind)) depth++;
        else if (RUN_OPENERS.has(tokens[i].kind) && --depth === 0) return i - 1;
      }
    }
    return -1;
  };
  let j = skipValue(k);
  if (j < 0) return false;
  if (tokens[j]?.kind === ',') {
    j = skipValue(j - 1);
    if (j < 0) return false;
  }
  if (tokens[j]?.kind === 'OWN' || tokens[j]?.kind === 'AWAIT') j--;
  return tokens[j]?.kind === 'FOR';
};

const classifyTypeColon = (tokens, j) => {
  const before = tokens[j - 1];
  if (!before) return false;
  if (before.kind === ')' || before.kind === 'CALL_END' || before.kind === 'PARAM_END') return true;
  if (before.kind === 'IDENTIFIER' || before.kind === 'PROPERTY') {
    // Parameterless def return type: `def g: Map<K, V>` / `def @g: T`.
    if (isDefName(tokens, j - 1)) return true;
    // Typed declaration / class field: the name sits at a
    // statement boundary (`@`-static names look one further back).
    const nameAt = tokens[j - 2]?.kind === '@' ? j - 3 : j - 2;
    if (atStatementBoundary(tokens, nameAt)) return true;
  }
  // Parameterless VOID def return type: `def tick!: Map<K, V>`.
  if (before.kind === 'VOID_MARKER' && isDefName(tokens, j - 2)) return true;
  return null;
};

const isLineBoundary = (t) => t.kind === 'TERMINATOR' || t.kind === 'INDENT' || t.kind === 'OUTDENT';

// Advance the memo over tokens it has not seen. `memo` is
// { upTo, ref, level, answers } — tokenize() owns one per run.
const syncTypeGenericMemo = (tokens, memo) => {
  if (memo.upTo > tokens.length || (memo.upTo > 0 && tokens[memo.upTo - 1] !== memo.ref)) {
    // The tape shifted under the memo (a closer popped trailing
    // TERMINATORs): rebuild from the nearest boundary.
    memo.answers.clear();
    memo.level = 0;
    let from = tokens.length - 1;
    while (from >= 0 && !isLineBoundary(tokens[from])) {
      if (counter.on) counter.n++;
      from--;
    }
    memo.upTo = from + 1;
  }
  for (let j = memo.upTo; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    const t = tokens[j];
    if (isLineBoundary(t)) {
      memo.answers.clear();
      memo.level = 0;
      continue;
    }
    const w = angleWeight(t);
    if (w !== 0) memo.level += w;
    else if (t.kind === ':') {
      const a = classifyTypeColon(tokens, j);
      if (a !== null) memo.answers.set(memo.level, a);
    } else if (t.kind === '=') {
      memo.answers.set(memo.level, typeAliasEq(tokens, j));
    } else if (t.kind === 'RESERVED' && t.value === 'interface' && atStatementBoundary(tokens, j - 1)) {
      // A generic interface HEAD ends its line at the head's own
      // angle level (`interface P<T>` / `… extends Q<T>` — the
      // trailing close must end the line so the body INDENT forms).
      memo.answers.set(memo.level, true);
    } else if (headsPostfixType(tokens[j - 1], t, tokens[j + 1])) {
      // A postfix-cast head (`expr as Map<K, V>`): the trailing close
      // ends the line the same way a return-type or declaration head
      // does — otherwise the next line continues this one and its
      // statement silently nests into the wrong block.
      memo.answers.set(memo.level, true);
    }
  }
  memo.upTo = tokens.length;
  memo.ref = tokens[tokens.length - 1] ?? null;
};

// Does the trailing `>`/`>>`/`>>>` on the tape close a type generic (so the
// line ends there) rather than compare? True inside a type body; elsewhere
// answered from `memo`, the per-run incremental state tokenize() owns.
export const closesTypeGeneric = (tokens, inTypeBody, memo) => {
  const last = tokens[tokens.length - 1];
  if (!last) return false;
  const closer =
    (last.kind === 'COMPARE' && last.value === '>') ||
    (last.kind === 'SHIFT' && (last.value === '>>' || last.value === '>>>'));
  if (!closer) return false;
  if (inTypeBody) return true;
  syncTypeGenericMemo(tokens, memo);
  return memo.answers.get(memo.level) ?? false;
};

// The forward decision for a statement-level `name : …` colon: the
// index of the binding `=` when this is a typed declaration, -1
// otherwise. The reactive assign heads, the readonly head, and the
// effect head bind the same way — `count: number := 0`,
// `total: number ~= e`, `x: number =! 5`, and
// `h: Function ~> body` are typed declarations too (their
// annotations erase identically). A depth-0 `->` before any
// binding token means the value is a function (a method-style binding,
// not a declaration); a depth-0 `=>` switches to the validated
// fn-type-valued form (`get: (p: T) => R = v`), where every candidate
// `=` is accepted only if the slice before it is a complete type
// expression (a generic default's `=` fails the check and the scan
// continues).
const typedDeclEq = (tokens, i) => {
  let depth = 0, sawFatArrow = false;
  for (let j = i + 1; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    if (RUN_OPENERS.has(kd)) depth++;
    else if (RUN_CLOSERS.has(kd)) {
      if (depth === 0) return -1;
      depth--;
    } else if (depth === 0) {
      if (kd === 'TERMINATOR' || kd === 'INDENT' || kd === 'OUTDENT' || kd === '->') return -1;
      if (kd === '=>') sawFatArrow = true;
      else if (kd === '=' || kd === 'REACTIVE_ASSIGN' || kd === 'COMPUTED_ASSIGN' || kd === 'READONLY_ASSIGN' || kd === 'GATE' || kd === 'EFFECT') {
        if (!sawFatArrow || typeShaped(tokens, i + 1, j)) return j;
      }
    }
  }
  return -1;
};

// The names a destructuring pattern spanning tokens (open, close) binds:
// an identifier at one of the pattern's own `[`/`{` levels that ends its
// element (a `,`, `=`, `...`, line break or closer follows), never a key (`k:`), a
// member or index root (`a.b`, `a[0]`), a name inside a default's value
// (after `=` up to the element's `,` or line break), or one inside any other bracket
// (a call, a computed key `[k]:`), where a name is a read.
const patternBindingTokens = (tokens, open, close, bind) => {
  // Per pattern level: inside a default's value; an object level.
  const levels = [{ value: false, object: tokens[open].kind === '{' }];
  for (let k = open + 1; k < close; k++) {
    if (counter.on) counter.n++;
    const kd = tokens[k].kind;
    const top = levels[levels.length - 1];
    if (RUN_OPENERS.has(kd)) {
      const prev = tokens[k - 1].kind;
      const key = top.object && (prev === '{' || prev === ',' || prev === 'TERMINATOR' || prev === 'INDENT');
      if (!top.value && !key && (kd === '[' || kd === '{')) { levels.push({ value: false, object: kd === '{' }); continue; }
      for (let depth = 1; depth > 0 && k + 1 < close;) {
        k++;
        if (RUN_OPENERS.has(tokens[k].kind)) depth++;
        else if (RUN_CLOSERS.has(tokens[k].kind)) depth--;
      }
    } else if (RUN_CLOSERS.has(kd)) levels.pop();
    else if (kd === ',' || kd === 'TERMINATOR') top.value = false;
    else if (kd === '=') top.value = true;
    else if (kd === 'IDENTIFIER' && !top.value) {
      const next = tokens[k + 1].kind;
      if (next === ',' || next === '=' || next === '...' || next === 'TERMINATOR' || next === 'OUTDENT' || RUN_CLOSERS.has(next)) bind(k);
    }
  }
};

// A bare typed forward declaration (`r: T` alone on its line)
// needs POSITIVE
// evidence that the name is a runtime binding: the same identifier is
// ASSIGNED later in the same block — as a plain target (`r = …`) or as
// a name a statement-level destructuring pattern binds (`[r, s] = …`,
// `{ r, k: s } = …`) — at any nesting depth reachable
// without crossing a CLOSURE boundary. The boundary is INDENT-based
// (an INDENT directly after `->`/`=>`): a MULTI-LINE arrow body is a
// closure and its assignments never count — but a SINGLE-LINE arrow
// body carries no INDENT at this stage (implicitBlocks runs later),
// so `f = -> r = 5` assigns at the enclosing statement level and DOES
// count. Both spellings are pinned in test/types.test.js.
//
// Built as a LINEAR index over the whole tape (one pass, on the first
// candidate — type-free programs never pay): each block gets a map of
// name → LAST `name =` index, and every assignment registers in its
// own block and each enclosing block up to the nearest closure
// boundary. A candidate is then one lookup: evidence iff the block's
// last assignment of the name sits at or after the scan start. (A
// per-candidate forward scan here would be O(block) each — n
// far-assigned declarations make the pass quadratic.)
const buildAssignIndex = (tokens) => {
  const blockMaps = [new Map()];
  const blockIdAt = new Array(tokens.length);
  // Each frame links UP to its enclosing block, severed at closure
  // boundaries — an assignment registers along its up-chain only. A
  // frame's floor is the bracket depth its statements sit at (see
  // blockFloors in rewriteTypes): `f(r = 1)` is not a statement.
  const stack = [{ id: 0, up: null, floor: 0 }];
  const register = (j) => {
    for (let f = stack[stack.length - 1]; f; f = f.up) {
      if (counter.on) counter.n++;
      blockMaps[f.id].set(tokens[j].value, j);
    }
  };
  const opens = [];
  let bracket = 0;
  for (let j = 0; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    blockIdAt[j] = stack[stack.length - 1].id;
    if (kd === 'INDENT') {
      const id = blockMaps.push(new Map()) - 1;
      const p = tokens[j - 1]?.kind;
      const closure = p === '->' || p === '=>';
      const top = stack[stack.length - 1];
      const floor = opensStatementBlock(tokens[j - 1]) ? bracket : top.floor;
      stack.push({ id, up: closure ? null : top, floor });
    } else if (kd === 'OUTDENT') {
      if (stack.length > 1) stack.pop();
    } else if (RUN_OPENERS.has(kd)) {
      opens.push(j);
      bracket++;
    } else if (RUN_CLOSERS.has(kd)) {
      const open = opens.pop();
      bracket--;
      if (bracket === stack[stack.length - 1].floor && tokens[j + 1]?.kind === '=' &&
          open !== undefined && (tokens[open].kind === '[' || tokens[open].kind === '{')) {
        patternBindingTokens(tokens, open, j, register);
      }
    } else if (bracket === stack[stack.length - 1].floor && (kd === 'IDENTIFIER' || kd === 'PROPERTY') &&
        tokens[j + 1]?.kind === '=') {
      register(j);
    }
  }
  return { blockMaps, blockIdAt };
};

// The literal tokens a bare class-field type cannot be on its own.
const BARE_LITERALS = new Set(['NUMBER', 'STRING', 'BOOL', 'NULL', 'UNDEFINED']);

// Does a depth-0 `->`/`=>` appear before this line ends? Then a
// class-body `name: value` is a METHOD pair, never a typed field.
const methodValueAhead = (tokens, j) => {
  let depth = 0;
  for (; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    if (RUN_OPENERS.has(kd)) depth++;
    else if (RUN_CLOSERS.has(kd)) {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0) {
      if (kd === '->' || kd === '=>') return true;
      if (kd === 'TERMINATOR' || kd === 'INDENT' || kd === 'OUTDENT') return false;
    }
  }
  return false;
};

// The end of a candidate bare-declaration line: the index of the
// depth-0 TERMINATOR that closes it, or -1 when the line opens a
// block, carries a binding `=`, or runs to EOF — none of which is
// the bare form. A class field's line also ends at the OUTDENT that closes
// its block (`outdentEnds`).
const bareDeclLineEnd = (tokens, i, outdentEnds = false) => {
  let depth = 0;
  for (let j = i + 1; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    if (RUN_OPENERS.has(kd)) depth++;
    else if (RUN_CLOSERS.has(kd)) {
      if (depth === 0) return -1;
      depth--;
    } else if (depth === 0) {
      if (kd === 'TERMINATOR' || (outdentEnds && kd === 'OUTDENT')) return j;
      if (BIND_STOPS.has(kd)) return -1;
    }
  }
  return -1;
};

// Statement-clause keywords that can trail a `name: value` line
// (postfix if/unless/while/until/for — rewriteTypes runs before
// tagPostfixConditionals, so a postfix `if` still carries kind IF
// here). A depth-0 clause on a sibling-run member means the line is
// a GUARDED object statement, never a bare typed forward: the member
// disqualifies its whole run from claiming AND from the
// partial-evidence rejection — the guarded reading is legal, not
// ambiguous.
const POSTFIX_CLAUSES = new Set(['IF', 'UNLESS', 'WHILE', 'UNTIL', 'FOR']);
const clauseInLine = (tokens, a, b) => {
  let depth = 0;
  for (let j = a; j < b; j++) {
    if (counter.on) counter.n++;
    const kd = tokens[j].kind;
    if (RUN_OPENERS.has(kd)) depth++;
    else if (RUN_CLOSERS.has(kd)) depth--;
    else if (depth === 0 && POSTFIX_CLAUSES.has(kd)) return true;
  }
  return false;
};

// The matching OUTDENT for the INDENT at tokens[at] (the scanner
// guarantees balance).
const matchingOutdent = (tokens, at) => {
  let depth = 0;
  for (let j = at; j < tokens.length; j++) {
    if (counter.on) counter.n++;
    if (tokens[j].kind === 'INDENT') depth++;
    else if (tokens[j].kind === 'OUTDENT' && --depth === 0) return j;
  }
  return tokens.length - 1;
};

// Value heads inside a param DEFAULT that own a following INDENT — the
// block after them is the default's BODY, not parameter-list layout:
// its separators must not reset the segment and its colons are never
// param annotations. Two disjoint claims, each airtight by grammar
// shape (an over-broad claim exempts the NEXT param's annotation,
// whose un-erased type then falls to implicitObjects as a
// destructuring pattern — a silent miscompile):
//
//   IMMEDIATE heads (`->`/`=>`, do, try, loop) own an INDENT only when
//   it is the literally NEXT surviving token — the head ended its line
//   expecting a block. Any intervening token means the body sat inline
//   (`= -> 5`) and a later INDENT is a new parameter line.
//
//   CONDITION heads (if/unless/switch/while/until/for/class) own a
//   following INDENT only when they open the default's VALUE (directly
//   after the segment's `=` — anywhere else the keyword is postfix)
//   and only until their THEN: a then-form is inline, so its INDENT is
//   layout; a then-less head has NO inline form — the INDENT is
//   necessarily its body.
//
// Only scanner indents exist at this stage (implicitBlocks runs later).
const IMMEDIATE_BODY_HEADS = new Set(['->', '=>', 'DO', 'TRY', 'LOOP']);
const CONDITION_BODY_HEADS = new Set(['IF', 'UNLESS', 'SWITCH', 'WHILE', 'UNTIL', 'FOR', 'CLASS']);
// Tokens that introduce a single-line BODY within a segment: after one
// of these, a ';' statement separator continues the body (the
// only-a-newline-ends-one rule, mirrored by implicitBlocks), so it
// must not end the parameter segment.
const INLINE_BODY_INTRODUCERS = new Set(['->', '=>', 'THEN', 'ELSE']);
// Clause heads that continue a construct whose body block just closed.
// Right after that OUTDENT, `else` and `finally` claim an indent that
// follows them directly, `else if c`/`else unless c` hand the claim to
// their condition, and `catch e` claims the next indent on its line —
// each the clause's own body, as the construct's head claimed its first.
// Read as parameter layout instead, a `key: value` line in that block
// would claim as an annotation and erase. An inline clause body
// (`else 3`) leaves nothing to claim: the next indented line is the
// parameter list's.
const CLAUSE_IMMEDIATE_HEADS = new Set(['ELSE', 'FINALLY']);

// Tokens that END a class HEAD's armed window (the class-generics
// rejection): statement layout, the body/clause keywords that follow
// a head, operators that take the finished class expression as an
// operand, separators, and string boundaries (interpolation tokens
// carry no RUN depth, so a head can otherwise appear to continue
// across one). EXTENDS, '.', and PROPERTY are deliberately absent —
// they extend the head's parent spine, where `Base<T>` is the same
// misparse.
const CLASS_HEAD_ENDERS = new Set([
  'TERMINATOR', 'INDENT', 'OUTDENT', 'THEN', 'ELSE',
  'IF', 'UNLESS', 'POST_IF', 'POST_UNLESS', 'WHILE', 'UNTIL', 'LOOP',
  'FOR', 'WHEN', 'BY', 'SWITCH', 'RETURN', 'THROW',
  ',', '=', 'COMPOUND_ASSIGN',
  '&&', '||', '??', 'TERNARY', '?', ':', 'RELATION',
  '+', '-', 'MATH', '**', 'SHIFT', '&', '|', '^',
  'STRING_START', 'STRING_END', 'INTERPOLATION_START', 'INTERPOLATION_END',
]);

// Words whose bare READ always lowers to a value token — the BOOL
// aliases plus the literal keywords — mapped to what the read
// becomes. rewriteTypes consults this to reject a binding NAMED for
// one (rejectValueWordBinding): the binding would be unreachable,
// since no read can ever resolve to it.
const VALUE_WORDS = new Map([
  ['yes', 'true'], ['no', 'false'],
  ['true', 'true'], ['false', 'false'],
  ['null', 'null'], ['undefined', 'undefined'], ['this', 'this'],
]);

// A declaration tape's blocks whose first row is one bare type rather
// than a member or a `|` line: an INDENT the alias `=` or a member's bare
// colon opens, over a first row that leads with no `|` or GET/SET and
// holds no member colon at bracket depth 0 (a conditional's `:` answers
// its `?`; the `?(` of a row-leading optional method asks nothing), any
// later row leading with `|` (`type T =` ⏎ `A` ⏎ `| B`). Each is the
// tape indices of its INDENT, row TERMINATORs and OUTDENT.
// The grammar reads a block as member rows or `|` lines only, so the
// declaration site joins a union's rows into the one type they spell,
// on the line that opens the block; a block of one bare type rejects,
// since that type belongs on the opening line.
const OPENS_PARAMS = new Set(['(', 'CALL_START', '<']);
const bareTypeBlocks = (tape) => {
  const found = [];
  for (let i = 0; i < tape.length; i++) {
    const opener = tape[i - 1]?.kind;
    if (tape[i].kind !== 'INDENT' || (opener !== '=' && opener !== ':' && opener !== 'OPTIONAL_COLON')) continue;
    const layout = [i];
    let bare = !['|', 'GET', 'SET'].includes(tape[i + 1]?.kind);
    let depth = 0;
    let asks = 0;
    let j = i + 1;
    for (; bare && tape[j].kind !== 'OUTDENT'; j++) {
      const k = tape[j].kind;
      if (k === 'INDENT' || (depth === 0 && k === 'OPTIONAL_COLON' && layout.length === 1)) bare = false;
      else if (depth === 0 && k === 'TERMINATOR') {
        layout.push(j);
        bare = tape[j + 1].kind === '|';
      } else if (k === '<' || RUN_OPENERS.has(k)) depth++;
      else if (k === '>' || RUN_CLOSERS.has(k)) depth--;
      else if (depth === 0 && k === '?' && !(j === i + 2 && OPENS_PARAMS.has(tape[j + 1].kind))) asks++;
      else if (depth === 0 && k === ':' && layout.length === 1) {
        if (asks === 0) bare = false;
        else asks--;
      }
    }
    if (bare) found.push([...layout, j]);
  }
  return found;
};

// An arrow's return written as a bare function type: the arrow's own `=>`
// ends the run after the type's parameter list (`(x): (a: T) => R => x`),
// so the payload is RETURNS and one parenthesized group that no type
// spells — empty, or holding a parameter: a `name:`, a `...`, or a braced
// or bracketed pattern before its `:`. The index of the last token that
// tells (the types entry rejects the payload at or before it), else -1.
export const bareParamsAt = (text, token, payload) => {
  if (token.kind !== 'TYPE' || payload[0].kind !== 'RETURNS' || payload[1]?.kind !== '(' ||
      !/^\s*[-=]>/.test(text.slice(token.end))) return -1;
  if (payload.length === 3 && payload[2].kind === ')') return 2;
  let tells = -1;
  const entries = []; // per open bracket: whether it opens a parameter entry
  for (let k = 2, depth = 1; k < payload.length - 1; k++) {
    const kd = payload[k].kind, lead = payload[k - 1].kind;
    const entryStart = depth === 1 && (lead === '(' || lead === ',');
    const colon = (at) => payload[at]?.kind === ':' || payload[at]?.kind === 'OPTIONAL_COLON';
    if (RUN_OPENERS.has(kd) || kd === '<') { entries.push(entryStart && (kd === '{' || kd === '[')); depth++; }
    else if (RUN_CLOSERS.has(kd) || kd === '>') {
      if (--depth === 0) return -1;
      if (entries.pop() && colon(k + 1)) tells = k + 1;
    } else if (entryStart && kd === '...') tells = k;
    else if (entryStart && kd === 'IDENTIFIER' && colon(k + 1)) tells = k + 1;
  }
  return tells;
};

// The fix for a payload the types entry rejects at `at`, or null to keep
// the parser's own message, for the mistakes that message would mislead
// on: an arrow's return written as a bare function type, an interpolated
// string, a predicate outside a return type or on a getter, an accessor's
// `this` parameter, a signed readonly outside a mapped row, a type
// variable's modifier where it does not belong, a `unique symbol` that is
// not a constant's or readonly member's whole type, a trailing comma in
// type arguments, a generic left unclosed, and in a declaration an alias
// with no type, a member written where an alias takes its type
// (`type T = a: number`) or a block opened from a member annotated with
// the bare word `type`.
export const explainTypeReject = (text, token, payload, at) => {
  const [t, p1, p2] = [payload[at], payload[at - 1], payload[at - 2]];
  const fix = (message, from = t, to = from) => ({ message, start: from.start, end: to.end });
  if (at >= 2 && at <= bareParamsAt(text, token, payload)) {
    return fix('a function-type return on an arrow must be parenthesized as a whole — ' +
      '`(x): ((a: T) => R) => body`, not `(x): (a: T) => R => body`', payload[1], payload[payload.length - 1]);
  }
  if (t?.kind === 'STRING_START') return fix('an interpolated string in a type — a string literal type is a plain string');
  if ((t?.kind === 'IS' && (p1?.kind === 'IDENTIFIER' || p1?.kind === 'THIS')) || t?.kind === 'ASSERTS') {
    let row = at - 1;
    while (row >= 0 && !['GET', 'TERMINATOR', 'INDENT', '{', ','].includes(payload[row].kind)) row--;
    if (payload[row]?.kind === 'GET') return fix("a getter's return is never a type predicate", t.kind === 'IS' ? p1 : t);
    return fix("a type predicate ('v is T') is only a return type");
  }
  // A type variable's modifier, or `in` written as its name (`<in>`).
  const names = (k) => ['>', ',', '=', 'EXTENDS'].includes(payload[k]?.kind);
  const varStart = (k) => payload[k - 1]?.kind === '<' || payload[k - 1]?.kind === ',';
  if (t?.kind === 'IN' && varStart(at) && names(at + 1)) return fix(typeNameReason('in'));
  if (p1?.kind === 'IN' && varStart(at - 1) && names(at)) return fix(typeNameReason('in'), p1);
  if (['CONST', 'IN', 'OUT'].includes(t?.kind) && varStart(at) && payload[0].kind === 'COMPONENT_GENERICS') {
    return fix("a component's type parameter takes no modifier");
  }
  if (t?.kind === 'CONST' && varStart(at)) return fix("'const' marks only a function's or method's type parameter");
  if ((t?.kind === 'IN' || t?.kind === 'OUT') && (varStart(at) || (t.kind === 'OUT' && p1?.kind === 'IN'))) {
    return fix("'in'/'out' mark only a type alias's or interface's own type parameter");
  }
  const unique = t?.kind === 'UNIQUE' ? t : p2?.kind === 'UNIQUE' ? p2 : null;
  if (unique) return fix("'unique symbol' is only a readonly member's or a constant's whole type", unique, payload[payload.indexOf(unique) + 1]);
  if (t?.kind === '>' && p1?.kind === ',') return fix('type arguments take no trailing comma', p1);
  // Inside an accessor's parameter list: a getter takes none, a setter one.
  let open = at - 1;
  while (open > 0 && !['(', 'CALL_START', ')', 'CALL_END'].includes(payload[open].kind)) open--;
  const accessor = open > 0 && (payload[open].kind === '(' || payload[open].kind === 'CALL_START')
    ? payload.slice(Math.max(0, open - 4), open - 1).find((p) => p.kind === 'GET' || p.kind === 'SET') : undefined;
  const key = accessor === undefined ? '' : text.slice(payload[payload.indexOf(accessor) + 1].start, payload[open - 1].end);
  if (accessor?.kind === 'GET' && open === at - 1) return fix(`a getter takes no parameter — 'get ${key}(): T'`);
  if (accessor?.kind === 'SET' && t?.kind === 'THIS') return fix("an accessor declares no 'this' parameter");
  if (accessor?.kind === 'SET' && [')', 'CALL_END', ',', 'OPTIONAL_COLON', '...', '?'].includes(t?.kind)) {
    return fix(`a setter takes exactly one parameter, never optional and never a rest — 'set ${key}(v: T)'`);
  }
  // A member's type parameters open a method, so its parameter list follows.
  if (p1?.kind === '>' && ['TERMINATOR', 'OUTDENT', '}', ','].includes(t?.kind)) {
    let k = at - 1;
    for (let depth = 0; k >= 0; k--) if (payload[k].kind === '>') depth++; else if (payload[k].kind === '<' && --depth === 0) break;
    const name = payload[k - 1];
    if (name?.kind === 'IDENTIFIER' && ['INDENT', 'TERMINATOR', '{', ','].includes(payload[k - 2]?.kind)) {
      const head = text.slice(name.start, p1.end);
      return fix(`'${head}' declares a method's type parameters — its parameter list follows: '${head}(…)'`, name, p1);
    }
  }
  const sign = p1?.kind === 'READONLY' ? p2 : t?.kind === ':' && p2?.kind === '[' && payload[at - 3]?.kind === 'READONLY' ? payload[at - 4] : null;
  if (sign?.kind === '-' || sign?.kind === '+') return fix(`only a mapped type's 'readonly' takes a sign — drop the '${sign.kind}'`, sign);
  if (at === payload.length) {
    const opens = [];
    for (const p of payload) if (p.kind === '<') opens.push(p); else if (p.kind === '>') opens.pop();
    if (opens.length) return fix("unclosed '<' in a type — the generic argument list never closes", opens[0]);
    if (token.kind === 'TYPE_DECL' && p1?.kind === '=') return fix("a type alias needs a type after '='", p1);
  }
  if (token.kind !== 'TYPE_DECL') return null;
  if (t?.kind === ':' && p1?.kind === 'IDENTIFIER' && p2?.kind === '=') {
    let e = at;
    while (e + 1 < payload.length && !['TERMINATOR', 'INDENT', 'OUTDENT'].includes(payload[e + 1].kind)) e++;
    const member = text.slice(p1.start, payload[e].end);
    return { message: `'${member}' is a member, and an alias takes a type — brace it as '{ ${member} }'`, start: t.start, end: t.end };
  }
  // A `|` line under an alias whose type began on the head line.
  if (t?.kind === 'INDENT' && payload[at + 1]?.kind === '|' && p1?.kind !== '=') {
    return fix("a block of '|' lines opens from the alias '=' — move the first variant down under it, or keep the union on one line", payload[at + 1]);
  }
  if (t?.kind === 'INDENT' && p1?.kind === 'IDENTIFIER' && p1.value === 'type' && (p2?.kind === ':' || p2?.kind === 'OPTIONAL_COLON')) {
    return { message: "a member's block opens from its bare ':' — drop the 'type' keyword", start: p1.start, end: p1.end };
  }
  return null;
};

// `payloads` receives each minted TYPE, CAST, SATISFIES, TYPE_DECL and
// TYPE_PARAMS token's tape (typeTape), keyed by the token. `bodyKinds` is
// the scanner's answer to which INDENTs open a class or component body
// (by token id). `recover` rejects what a tolerant scan records and reads
// past (a one-row block, an unseparated member row); `tolerant` says the
// scan is one.
export function rewriteTypes(tokens, mintId, text, fail, payloads, bodyKinds = new Map(), recover = fail, tolerant = false) {
  const out = [];
  // Bracket frames over SURVIVING tokens: 'param' (arrow param list),
  // 'defparam' (a def's CALL_START list), 'other'. Param frames carry
  // per-segment state: a segment's colon is an annotation only
  // before its `=` and only once. A segment ends at ANY
  // separator — `,` or the TERMINATOR/layout INDENT/OUTDENT of
  // newline- and semicolon-separated lists — except
  // inside a default-value BODY block (bodyDepth), whose separators
  // belong to the value.
  const frames = [];
  const defParamEnds = new WeakSet(); // CALL_END tokens that close a def param list
  const frameTop = () => frames[frames.length - 1] ?? null;

  // The frame depth each open block's statements sit at, one entry per
  // INDENT. A statement block (a function, class, or clause body)
  // starts at the depth of the brackets around it, so its lines claim
  // exactly as they would outside every bracket: `{ f: -> x: T = v }`
  // reads `x: T = v` as the typed declaration it is in the unbraced
  // `f: -> x: T = v`. A value block inherits its enclosing floor.
  const blockFloors = [];
  const floor = () => blockFloors[blockFloors.length - 1] ?? 0;
  const atStatementLevel = () => frames.length === floor();

  // Class-body tracking, one entry per open INDENT: the body it opens,
  // as the scanner's class and component frames decided (bodyKinds), or
  // false for any other block (method bodies, switch arms, defaults).
  // Typed FIELDS claim only when the innermost indent is a class body.
  // Entries carry the body's KIND ('class' | 'component' | false): a
  // class field is read through `@`/`this.` (a property access), but a
  // component member is read BARE in render and methods — so the
  // value-word rejection below must tell them apart.
  const classIndents = [];
  const inClassBody = () => classIndents.length > 0 && !!classIndents[classIndents.length - 1];
  const classBodyKind = () => classIndents[classIndents.length - 1] ?? false;

  // A bare read of a VALUE WORD lowers to its token before scope
  // exists (`off` → BOOL false, `null` → NULL), so a binding under
  // one of these names is unreachable: every read is the literal,
  // silently. Reject at the site that mints the binding NAME — the
  // annotated-declaration claims below, where key capture is what
  // let the word past classification. Property keys (`{ on: 1 }`),
  // class fields (read `@off`), and promoted params stay legal:
  // their reads are property accesses, which never consult the
  // word tables.
  const rejectValueWordBinding = (nameTok) => {
    const lowered = VALUE_WORDS.get(nameTok.value);
    if (lowered === undefined) return;
    fail(`'${nameTok.value}' cannot name a binding — every read of '${nameTok.value}' ` +
      `lowers to \`${lowered}\`, so the binding would be unreachable`,
      nameTok.start, nameTok.end);
  };
  // A claimed annotation retypes the key-colon's PROPERTY name to the
  // binding it is, unless the site keeps reads as property accesses.
  const nameBinding = (nameTok, rejects = true) => {
    if (rejects) rejectValueWordBinding(nameTok);
    nameTok.kind = 'IDENTIFIER';
  };

  // Class-HEAD generic tracking: armed at CLASS with the bracket
  // depth the head lives at; a `<` at that depth before the head
  // ends is the class-generics misparse and rejects loudly.
  let classHeadDepth = -1;
  let classHeadRunDepth = 0;

  // Statement-level `name:`-shaped line tracking (outside every
  // bracket its block opened): a bare typed declaration never claims
  // NEXT TO another `key:` line — adjacent key lines are an implicit
  // OBJECT (the sibling guard).
  let prevSiblingKV = false, curLineKV = false;

  // The bare-declaration claim's assigned-later evidence: the linear
  // per-block index (buildAssignIndex), built once on the first
  // candidate — every candidate afterwards is one map lookup.
  let assignIndex = null;
  const assignedLater = (start, name) => {
    // A line ending the tape (`a: 1;` as the last statement) has nothing
    // after it to assign anything.
    if (start >= tokens.length) return false;
    assignIndex ??= buildAssignIndex(tokens);
    const m = assignIndex.blockMaps[assignIndex.blockIdAt[start]];
    return (m.get(name) ?? -1) >= start;
  };

  // The sibling-run claim: a RUN is the maximal sequence of
  // adjacent statement-level `name:` lines starting at the first bare
  // candidate; typed-declaration lines (typedDeclEq) end the run as
  // separators without joining it. The run decides ALL-OR-NOTHING —
  // splitting it would tear the object reading into fragments:
  //   - every member a bare complete-TYPE line whose name is ASSIGNED
  //     later in the block, and the run's last line NON-TAIL (a
  //     block's last expression stays an implicit-return object) →
  //     every member claims as a typed forward declaration;
  //   - PARTIAL evidence — at least one member type-shaped and at
  //     least one member assigned later, but not every member both —
  //     REJECTS loudly from the first evidence-less member: neither
  //     reading is trustworthy there (the object reading is a
  //     discarded statement reading type names as values; the forward
  //     reading lacks its evidence);
  //   - anything else (no type-shaped member, no assigned name, a
  //     tail run, a non-bare or clause-guarded member) keeps the
  //     implicit-object reading. Requiring an assigned name before
  //     rejecting is
  //     load-bearing: call-argument object blocks sit at statement
  //     boundaries and their evidence is block-scoped, so they can
  //     never bind a run name — without the requirement every
  //     type-shaped call-block object would reject.
  // Decisions are memoized per colon (runClaims), so each run walks
  // once regardless of length.
  let runClaims = null;
  const decideBareRun = (firstColon) => {
    const members = [];
    let colon = firstColon;
    let allBare = true;
    let lastEnd = -1;
    for (;;) {
      if (counter.on) counter.n++;
      const end = bareDeclLineEnd(tokens, colon);
      if (end < 0) {
        if (typedDeclEq(tokens, colon) >= 0) break;
        members.push({ colon, shaped: false, assigned: false });
        allBare = false;
        lastEnd = -1;
        break;
      }
      // A clause-guarded line (`a: number if c`) is a legal guarded
      // object statement — it disqualifies the run without joining
      // the evidence (object reading, never a rejection).
      if (clauseInLine(tokens, colon + 1, end)) {
        members.push({ colon, shaped: false, assigned: false });
        allBare = false;
        lastEnd = -1;
        break;
      }
      members.push({
        colon,
        shaped: end > colon + 1 && typeShaped(tokens, colon + 1, end),
        assigned: assignedLater(end + 1, tokens[colon - 1].value),
      });
      lastEnd = end;
      const nk = tokens[end + 1];
      if (nk && (nk.kind === 'IDENTIFIER' || nk.kind === 'PROPERTY') &&
          tokens[end + 2]?.kind === ':') {
        colon = end + 2;
        continue;
      }
      break;
    }
    const nk = lastEnd >= 0 ? tokens[lastEnd + 1] : null;
    const eligible = allBare && nk != null && nk.kind !== 'OUTDENT';
    const full = eligible && members.every((m) => m.shaped && m.assigned);
    if (!full && eligible &&
        members.some((m) => m.shaped) && members.some((m) => m.assigned)) {
      const m = members.find((x) => !(x.shaped && x.assigned));
      const name = tokens[m.colon - 1];
      const why = m.shaped
        ? `'${name.value}' is never assigned in this block`
        : `the value after '${name.value}:' is not a type`;
      fail(
        `these adjacent 'name:' lines are ambiguous — with every line a type and every ` +
        `name assigned later they would all claim as typed forward declarations, but ${why}; ` +
        `for typed forwards, assign every name in this block or add an initializer ` +
        `('${name.value}: T = value'); for an implicit object, parenthesize the literal ` +
        `or assign it to a target`,
        name.start,
      );
    }
    runClaims ??= new Map();
    for (const m of members) runClaims.set(m.colon, full);
    return full;
  };

  const mint = (kind, value, start, end, like) => ({
    id: mintId(),
    kind, value, start, end,
    spaced: like.spaced,
    newLine: like.newLine,
    generated: false,
    origin: null,
  });

  // Claim a type run starting at tokens[runStart]; the collapsed token
  // spans from `from.start` (the colon or the `as`) through the run's
  // end. Returns the index the main loop resumes AFTER (the last
  // consumed input index), or -1 when there is nothing to claim.
  const claim = (kind, from, runStart, opts) => {
    // A claim whose run BEGINS with another colon (`x: : number`) is
    // the doubled-colon mistake in spaced form — the run would swallow
    // the stray colon as leading type text and emit an invalid face.
    if (tokens[runStart]?.kind === ':') {
      fail("type annotations use a single ':' (e.g. `x: number`), not '::'",
        from.start, tokens[runStart].end);
    }
    const run = collectTypeRun(tokens, runStart, opts, fail);
    if (run.consumed === 0) return -1;
    // A doubled colon INSIDE the claimed text (`x: typeof Array::slice
    // = v`) rejects at its own position: the scanner's prototype
    // expansion is unmistakable in the run — a `prototype` PROPERTY
    // whose source slice is the two `::` bytes — and type text spells
    // member chains with `.` (a REAL `.prototype.` in the source spans
    // its own nine bytes and never trips this).
    for (let k = runStart; k < runStart + run.consumed; k++) {
      if (counter.on) counter.n++;
      const t = tokens[k];
      if (t.kind === 'PROPERTY' && t.value === 'prototype' && text.slice(t.start, t.end) === '::') {
        fail("type annotations use a single ':' (e.g. `x: number`), not '::'", t.start, t.end);
      }
    }
    // The value is the type's source text (renderType reads its extent
    // off the token's span); the types entry parses the payload.
    const token = mint(kind, text.slice(tokens[runStart].start, run.end), from.start, run.end, from);
    const tape = typeTape(tokens, runStart, runStart + run.consumed, recover);
    // Only a return type may be a predicate (`v is T`) and only a
    // constant's a `unique symbol`; the zero-width RETURNS or CONSTANT
    // tells the types entry which it reads.
    if (opts.returns || opts.constant) {
      const at = tokens[runStart].start;
      tape.unshift({ kind: opts.returns ? 'RETURNS' : 'CONSTANT', value: '', start: at, end: at });
    }
    payloads.set(token, tape);
    out.push(token);
    return runStart + run.consumed - 1;
  };

  // `type Name [<generics>] = …` — the alias claim. Returns the last
  // consumed index, or -1 when the shape is not an alias (a variable
  // named `type` stays an ordinary identifier: no name, or no `=`). The
  // declaration runs through its block body or to the end of its logical
  // line, and the types entry reads every token of it: a trailing clause
  // (`type X = T if c`) or comma rejects at its own position, never
  // vanishing into the type or leaving the line an implicit call.
  const typeAliasEnd = (i) => {
    if (tokens[i + 1]?.kind !== 'IDENTIFIER') return -1;
    let j = skipAngleGroup(tokens, i + 2);
    if (j < 0 || tokens[j]?.kind !== '=') return -1;
    if (tokens[j + 1]?.kind === 'INDENT') return matchingOutdent(tokens, j + 1);
    const column = (at) => at - text.lastIndexOf('\n', at - 1) - 1;
    const headColumn = column(tokens[i].start);
    let lineEnd = -1, lastEnd = tokens[j].end, brackets = 0;
    for (let depth = 0; j + 1 < tokens.length; j++) {
      if (counter.on) counter.n++;
      const t = tokens[j + 1], kd = t.kind;
      const opensLine = text.lastIndexOf('\n', t.start - 1) >= lastEnd;
      if (kd !== 'INDENT' && kd !== 'OUTDENT') lastEnd = t.end;
      if (depth === 0 && (kd === 'TERMINATOR' || kd === 'OUTDENT' || RUN_CLOSERS.has(kd))) break;
      // While the buffer is being typed, an alias keeps to its own lines:
      // a bracket only the tolerant scan closed (at the buffer's end) is
      // still open as typed, and a line no deeper than the alias's own
      // after a trailing `|` or `,` is the next statement.
      if (tolerant && brackets === 0 && opensLine && column(t.start) <= headColumn) break;
      if (t.generated && RUN_CLOSERS.has(kd) && lineEnd >= 0) return lineEnd;
      if (lineEnd < 0 && depth > 0 && (kd === 'TERMINATOR' || kd === 'INDENT')) lineEnd = j;
      if (RUN_OPENERS.has(kd)) brackets++;
      else if (RUN_CLOSERS.has(kd)) brackets--;
      if (RUN_OPENERS.has(kd) || kd === 'INDENT') depth++;
      else if (RUN_CLOSERS.has(kd) || kd === 'OUTDENT') depth--;
    }
    return j;
  };

  // `interface Name[<params>] [extends Name[<args>]] INDENT … OUTDENT`
  // — the interface claim. Generic name/parent groups are balanced
  // one-line `<…>` runs (the alias head's treatment). Bodiless or
  // otherwise malformed shapes return -1: the RESERVED token survives
  // the pass and rejects loudly from its own position.
  const interfaceEnd = (i) => {
    if (tokens[i + 1]?.kind !== 'IDENTIFIER') return -1;
    let j = skipAngleGroup(tokens, i + 2);
    if (j === -1) return -1;
    if (tokens[j]?.kind === 'EXTENDS') {
      if (tokens[j + 1]?.kind !== 'IDENTIFIER') return -1;
      j = skipAngleGroup(tokens, j + 2);
      if (j === -1) return -1;
    }
    if (tokens[j]?.kind !== 'INDENT') return -1;
    return matchingOutdent(tokens, j);
  };

  for (let i = 0; i < tokens.length; i++) {
    if (counter.on) counter.n++;
    const tok = tokens[i];
    const kd = tok.kind;
    const prev = out[out.length - 1] ?? null;

    // ── `type Name = …` / `interface Name` — whole-statement type
    // declarations. The entire declaration collapses into ONE
    // TYPE_DECL token whose payload is the declaration's tape (heads
    // TYPE_WORD/INTERFACE, an EXPORT before them), which the grammar's
    // types entry parses (TypeDeclaration); the grammar reduces the
    // token to an erased statement node carrying the span. An `export`
    // prefix folds in — the whole exported declaration erases.
    if (atStatementLevel() &&
        ((kd === 'IDENTIFIER' && tok.value === 'type') ||
         (kd === 'RESERVED' && tok.value === 'interface')) &&
        (!prev || prev.kind === 'TERMINATOR' || prev.kind === 'INDENT' ||
         prev.kind === 'OUTDENT' || prev.kind === 'EXPORT')) {
      const last = kd === 'IDENTIFIER' ? typeAliasEnd(i) : interfaceEnd(i);
      if (last >= 0) {
        const from = prev?.kind === 'EXPORT' ? out.pop() : tok;
        const end = tokens[last].end;
        const token = mint('TYPE_DECL', text.slice(from.start, end), from.start, end, tok);
        const tape = typeTape(tokens, i, last + 1, recover, true);
        tape[0].kind = kd === 'IDENTIFIER' ? 'TYPE_WORD' : 'INTERFACE';
        if (from !== tok) tape.unshift({ kind: 'TYPE_EXPORT', value: from.value, start: from.start, end: from.end });
        const bare = bareTypeBlocks(tape);
        const single = bare.find((block) => block.length === 2);
        if (single) {
          recover("a type block holds member rows or '|' lines — write a single type on the line that opens the block", tape[single[0] + 1].start);
        }
        for (const at of bare.flat().reverse()) tape.splice(at, 1);
        payloads.set(token, tape);
        out.push(token);
        i = last;
        // An alias a tolerant scan kept to its lines may stop where the
        // scanner saw a continuation: the declaration still ends its
        // statement.
        const follow = tokens[i + 1];
        if (follow && follow.kind !== 'TERMINATOR' && follow.kind !== 'INDENT' && follow.kind !== 'OUTDENT' &&
            !RUN_CLOSERS.has(follow.kind) && text.lastIndexOf('\n', follow.start - 1) >= tokens[i].end) {
          out.push(syntheticToken(mintId(), 'TERMINATOR', '', follow.start, follow.start, null));
        }
        continue;
      }
    }

    // ── `expr as Type` / `expr satisfies Type` — the postfix type operators ──
    if (headsPostfixType(prev, tok, tokens[i + 1]) &&
        (TYPE_STARTERS.has(tokens[i + 1].kind) ||
          // A generic function type opens with its tight `<T`.
          (tokens[i + 1].kind === 'COMPARE' && tokens[i + 1].value === '<' && tokens[i + 2]?.kind === 'IDENTIFIER' && !tokens[i + 2].spaced) ||
          // A signed numeric literal enters the cast reading too:
          // `-1` claims, `+1` rejects inside the run with the fix.
          (tokens[i + 1].kind === '+' && tokens[i + 2]?.kind === 'NUMBER'))) {
      const last = claim(POSTFIX_TYPE_KINDS.get(tok.value), tok, i + 1, { cast: true });
      // The trigger committed the operator reading (a value ender, the
      // word, a type starter); a run that then claims NOTHING must
      // reject here — falling through would read the word as a plain
      // identifier and emit a CALL of the left operand.
      if (last < 0) {
        fail(`'${tok.value}' takes a type — \`x ${tok.value} T\``, tok.start, tok.end);
      }
      if (last >= 0) {
        i = last;
        // A type ending in `>` (COMPARE — an unfinished-line kind)
        // suppressed the statement's TERMINATOR at scan time; once the
        // run is collapsed the next line would collide with this one.
        // Restore the separator the scanner ate.
        const follow = tokens[i + 1];
        const cast = out[out.length - 1];
        if (follow && follow.newLine &&
            follow.kind !== 'TERMINATOR' && follow.kind !== 'INDENT' && follow.kind !== 'OUTDENT' &&
            !isPostfixTypeWord(follow)) {
          const gap = text.slice(cast.end, follow.start);
          const nl = gap.indexOf('\n');
          if (nl >= 0) {
            const crlf = gap[nl - 1] === '\r';
            const at = cast.end + nl - (crlf ? 1 : 0);
            const len = crlf ? 2 : 1;
            out.push(syntheticToken(mintId(), 'TERMINATOR', text.slice(at, at + len), at, at + len, null));
          }
        }
        continue;
      }
    }

    // Generic parameter list: an
    // unspaced `<` after a DEF's name or its void bang
    // (`def wrap<T extends string>(…)`, `def run!<T>(…)`) or on a
    // component declaration's target (`Select<T> = component…`)
    // collapses its balanced angle run into ONE TYPE_PARAMS token, whose
    // payload the types entry reads (TypeGenerics) and the grammar keeps
    // as the side-band typeParams role; the TS face re-emits it after
    // the name, type-level only.
    const voidDefHead = prev?.kind === 'VOID_MARKER' && isDefName(out, out.length - 2);
    if (kd === 'COMPARE' && tok.value === '<' && !tok.spaced &&
        prev && (prev.kind === 'IDENTIFIER' || isDefName(out, out.length - 1) || voidDefHead)) {
      const beforeName = out[out.length - 2] ?? null;
      // skipAngleGroup's -1 also covers a list left unclosed at end of
      // input, where no token past the tape has an `.end` to slice to.
      const afterGroup = skipAngleGroup(tokens, i);
      if (afterGroup > i) {
        const j = afterGroup - 1;
        const afterClose = tokens[j + 1]?.kind;
        const defHead = beforeName?.kind === 'DEF' || isDefName(out, out.length - 1) || voidDefHead;
        const isComponentTarget = afterClose === '=' && tokens[j + 2]?.kind === 'COMPONENT';
        if (defHead || isComponentTarget) {
          // The def's param paren scanned PLAIN (the scanner mints
          // CALL_START only directly after a name) — retype it and
          // its mate so the defparam frame and the return-type claim
          // see the ordinary shapes.
          if (defHead && afterClose === '(') {
            let d = 0;
            for (let k = j + 1; k < tokens.length; k++) {
              const t = tokens[k];
              if (t.kind === '(' || t.kind === 'CALL_START' || t.kind === 'PARAM_START') d++;
              else if (t.kind === ')' || t.kind === 'CALL_END' || t.kind === 'PARAM_END') {
                if (--d === 0) { tokens[j + 1].kind = 'CALL_START'; t.kind = 'CALL_END'; break; }
              }
            }
          }
          const token = mint('TYPE_PARAMS', text.slice(tok.start, tokens[j].end), tok.start, tokens[j].end, tok);
          // A generic list alone opens with a zero-width GENERICS (a
          // def's, whose variables `const` may lead) or COMPONENT_GENERICS
          // (a component's, which no modifier leads): no annotation reads
          // as one (`x: <T> = 2`).
          const tape = typeTape(tokens, i, j + 1, recover);
          tape.unshift({ kind: defHead ? 'GENERICS' : 'COMPONENT_GENERICS', value: '', start: tok.start, end: tok.start });
          payloads.set(token, tape);
          out.push(token);
          i = j;
          continue;
        }
      }
    }

    // Bare optional parameter: `title?` directly
    // before a list separator or close in a param frame — the `?` is
    // the optional marker, not postfix existence (which would test a
    // parameter that cannot have a value yet). Retype so the grammar's
    // OPT_MARKER production claims it.
    if (kd === '?' && prev && (prev.kind === 'PROPERTY' || prev.kind === 'IDENTIFIER')) {
      const f = frameTop();
      const nk = tokens[i + 1]?.kind;
      if (f && (f.kind === 'param' || f.kind === 'defparam') &&
          !f.sawEq && f.bodyDepth === 0 && !f.inlineBody &&
          (nk === ',' || nk === 'PARAM_END' || nk === 'CALL_END' || nk === ')' || nk === 'TERMINATOR' || nk === 'OUTDENT')) {
        tok.kind = 'OPT_MARKER';
        if (prev.kind === 'PROPERTY') prev.kind = 'IDENTIFIER';
      }
    }

    // ── single-colon annotations ───────────────────────────────────
    if (kd === ':' && prev) {
      const f = frameTop();
      const beforePrev = out[out.length - 2] ?? null;

      // Return type on an arrow: `(params): T ->` / `(params): T =>`.
      // The trailing arrow is the arrow OPERATOR, so the run stops at
      // a depth-0 `=>` too (and the bare-function-type guard applies).
      if (prev.kind === 'PARAM_END') {
        const last = claim('TYPE', tok, i + 1, { stopAtFatArrow: true, returns: true });
        if (last >= 0) { i = last; continue; }
      }

      // Return type on a def with parameters (`def f(…): T`) or on a
      // parameterless GENERIC or VOID def (`def g<T>: T`, `def tick!: T`,
      // `def g!<T>: T`).
      if ((prev.kind === 'CALL_END' && defParamEnds.has(prev)) ||
          ((prev.kind === 'TYPE_PARAMS' || prev.kind === 'VOID_MARKER') && endsDefHead(out, out.length - 1))) {
        const last = claim('TYPE', tok, i + 1, { returns: true });
        if (last >= 0) { i = last; continue; }
      }

      // Return type on a parameterless def: `def f: T` / `def @f: T`.
      if (isDefName(out, out.length - 1)) {
        const last = claim('TYPE', tok, i + 1, { returns: true });
        if (last >= 0) {
          // The keys-colon read the name as a PROPERTY; a plain def
          // name is an identifier (the static `@name` keeps PROPERTY —
          // that is the ThisProperty shape).
          if (prev.kind === 'PROPERTY' && beforePrev?.kind === 'DEF') nameBinding(prev);
          i = last;
          continue;
        }
      }

      // A catch binding's annotation: `catch error: any`. Claimed here,
      // before implicitObjects, which would otherwise read the line as
      // the pattern `{error: any}`. TypeScript admits `any` and
      // `unknown` there and reports any other spelling at the annotation.
      if (atStatementLevel() && (prev.kind === 'PROPERTY' || prev.kind === 'IDENTIFIER') &&
          beforePrev?.kind === 'CATCH') {
        // The inline handler (`catch e: any then …`) ends the run at `then`.
        const last = claim('TYPE', tok, i + 1, { stopAtThen: true });
        if (last >= 0) {
          if (prev.kind === 'PROPERTY') nameBinding(prev);
          i = last;
          continue;
        }
      }

      // A loop variable's colon: `for x: T in xs`, in any slot of the
      // head (`for x, i: T in xs`, a pattern, `@name`, `own`, `await`,
      // the postfix and comprehension forms). The plain `for x in xs`
      // lowers to an ES for-of, whose binding TypeScript forbids
      // annotating, so no loop shape takes an annotation: the typed
      // spelling is a cast on the iterable. Rejected here because
      // implicitObjects would otherwise read `x: T, i` as the pattern
      // `{x: T}, i` — a destructuring RENAME binding T — which parses.
      if ((prev.kind === 'PROPERTY' || prev.kind === 'IDENTIFIER' || prev.kind === '}' || prev.kind === ']') &&
          endsLoopVariables(out, out.length - 1)) {
        fail('a loop variable does not take a type annotation — type the iterable instead ' +
          '(`for x in xs as T[]`)', tok.start, tok.end);
      }

      // Parameter annotation: `(a: T)`, `(a: T = d)`, `def f(a: T)`,
      // and the root-pattern form `({a, b}: T)` (the pattern's own
      // brackets already popped, so a rename's colon inside the
      // pattern never reaches here with a param frame on top). First
      // colon per segment, before the segment's `=`, never inside a
      // default's body block (indented or inline).
      if (f && (f.kind === 'param' || f.kind === 'defparam') &&
          !f.sawEq && !f.sawType && f.bodyDepth === 0 && !f.inlineBody) {
        const namable = prev.kind === 'PROPERTY' || prev.kind === 'IDENTIFIER';
        const patternClose = prev.kind === '}' || prev.kind === ']';
        // Optional parameter: `title?: string` — in
        // param position the scanner minted the unspaced `?` as the
        // existence operator (the OPT_MARKER name-slot rule sees
        // statement/member positions only); a following annotation
        // colon disambiguates, so retype it here and claim the type.
        const optMarker = prev.kind === '?' &&
          (beforePrev?.kind === 'PROPERTY' || beforePrev?.kind === 'IDENTIFIER');
        if (namable || patternClose || optMarker) {
          const last = claim('TYPE', tok, i + 1, {});
          if (last >= 0) {
            if (optMarker) {
              prev.kind = 'OPT_MARKER';
              if (beforePrev.kind === 'PROPERTY') beforePrev.kind = 'IDENTIFIER';
            } else if (prev.kind === 'PROPERTY' && tokens[i - 2]?.kind !== '@') {
              // A promoted parameter's name stays PROPERTY — the
              // ThisProperty grammar reads `@ Property` (`(@url:
              // string)`); every other annotated param name reads
              // as a plain Identifier.
              nameBinding(prev);
            }
            f.sawType = true;
            i = last;
            continue;
          }
        }
      }

      // Track `name:`-shaped statement lines for the bare-declaration
      // sibling logic below — set BEFORE any claim; a line that CLAIMS
      // (typed declaration or bare forward) resets it, so claimed
      // lines never count as object siblings and bare forwards
      // interleave freely with annotated assignments. An
      // OPT_MARKER between the name and its colon is TRANSPARENT to
      // the typed claims (`@name?: string := v` — the declaration
      // rows drop the real token as a side-band role).
      const marker = prev.kind === 'OPT_MARKER' ? 1 : 0;
      const nameTok = marker ? (out[out.length - 2] ?? null) : prev;
      const isAtName = (out[out.length - 2 - marker] ?? null)?.kind === '@';
      const nameBoundaryAt = out.length - (isAtName ? 3 : 2) - marker;
      const namedColon = nameTok !== null && (nameTok.kind === 'PROPERTY' || nameTok.kind === 'IDENTIFIER') &&
        atStatementBoundary(out, nameBoundaryAt);
      // A STRING name takes annotations too — the typed string-named
      // class field (`"data-src": string = "v"`) — but ONLY for the
      // full `: T =` claim below: a bare `"lit": v` line stays the
      // implicit object it always was.
      const stringNamedColon = nameTok !== null && nameTok.kind === 'STRING' &&
        atStatementBoundary(out, nameBoundaryAt);
      if (atStatementLevel() && namedColon && !isAtName) curLineKV = true;

      // Typed prototype member: `X.prototype.m: T = v` (the `::`
      // spelling reads identically after the scanner's expansion) at a
      // statement boundary. The chain shape is exact — head
      // identifier, `prototype`, member — and the annotation drives
      // the face's interface augmentation, so hovers and calls of the
      // added member resolve to the declared type. The member keeps
      // its PROPERTY tag (the member-chain grammar shape requires it).
      // The SOAK form (`X?::m: T = v`) declares that the member EXISTS
      // on the type, which a conditional write cannot carry: it rejects,
      // naming the fix.
      const protoLink = out[out.length - 4]?.kind;
      if (atStatementLevel() && prev.kind === 'PROPERTY' &&
          out[out.length - 2]?.kind === '.' &&
          out[out.length - 3]?.kind === 'PROPERTY' && out[out.length - 3].value === 'prototype' &&
          (protoLink === '.' || protoLink === '?.') &&
          out[out.length - 5]?.kind === 'IDENTIFIER' &&
          atStatementBoundary(out, out.length - 6) &&
          typedDeclEq(tokens, i) >= 0) {
        if (protoLink === '?.') {
          fail('an annotated prototype member requires the unconditional chain (`X::m: T = v`) — ' +
            'the soak form cannot carry the annotation', tok.start, tok.end);
        }
        const last = claim('TYPE', tok, i + 1, {});
        if (last >= 0) { i = last; continue; }
      }

      // Statement-level typed declaration: `name: T = v` at a
      // statement boundary, outside every bracket its block opened,
      // with the binding `=` decided by the forward scan (typedDeclEq).
      // `@`-prefixed names claim too (`@x: T = v` — the target is the
      // ThisProperty) and keep their PROPERTY tag, as the `@ Property`
      // grammar shape requires.
      const declEq = atStatementLevel() && (namedColon || stringNamedColon) ? typedDeclEq(tokens, i) : -1;
      if (declEq >= 0) {
        // A readonly declaration outside a class or component body is a
        // constant (`s: unique symbol =! Symbol()` → `const s`).
        const constant = tokens[declEq].kind === 'READONLY_ASSIGN' && namedColon && !isAtName && !inClassBody();
        const last = claim('TYPE', tok, i + 1, { constant });
        if (last >= 0) {
          if (nameTok.kind === 'PROPERTY' && !isAtName) {
            // A class FIELD so named stays reachable (`@off` reads it);
            // a component member's reads are bare, a statement
            // binding's always are — both reject.
            nameBinding(nameTok, classBodyKind() !== 'class');
          }
          curLineKV = false;
          i = last;
          continue;
        }
      }

      // Class-body bare typed FIELD: `name: T` / `@name: T`
      // with no initializer claims when the line is a complete TYPE
      // and the value is not a method. Initializer forms claim through
      // the statement-declaration branch above. Only type-shaped lines
      // claim — a value there (`x: f()`) stays an object pair and
      // rejects loudly at the emitter. A component's `@name:` line is
      // a prop and never a method pair (a class's `@name:` is a static
      // method), so a depth-0 `=>` there is a function TYPE —
      // `@onPick?: (item: Item) => void` — not an arrow value.
      if (atStatementLevel() && inClassBody() && namedColon &&
          ((isAtName && classBodyKind() === 'component') || !methodValueAhead(tokens, i + 1))) {
        const end = bareDeclLineEnd(tokens, i, true);
        // A required class field or component prop typed by one bare
        // literal reads as a value with its `=` or `:=` forgotten (`y: 1`
        // would erase to `y;`), so it rejects. An optional member (`y?: 1`)
        // can only be a type, and a literal union, a parenthesized literal
        // or an initializer (`y: 1 = 1`) states the type on purpose.
        const lit = tokens[i + 1];
        const negative = lit?.kind === '-' && tokens[i + 2]?.kind === 'NUMBER' && end === i + 3;
        const prop = isAtName && classBodyKind() === 'component';
        if (!marker && (prop || classBodyKind() === 'class') && (negative || (end === i + 2 && BARE_LITERALS.has(lit.kind)))) {
          const name = (isAtName ? '@' : '') + nameTok.value, field = name + (marker ? '?' : '');
          const written = negative ? '-' + text.slice(tokens[i + 2].start, tokens[i + 2].end) : text.slice(lit.start, tokens[end - 1].end);
          // A heredoc shows its first line only.
          const value = written.includes('\n') ? written.slice(0, written.indexOf('\n')) + ' …' : written;
          fail(prop
            ? `a component prop \`${field}: ${value}\` types the prop as the literal ${value} and gives it no default — write \`${field} := ${value}\` for a default, or \`${field}: T\` for a type`
            : `a class field \`${field}: ${value}\` types the field as the literal ${value} and gives it no value — write \`${name} = ${value}\` for a value, or \`${field}: T\` for a type`,
          lit.start, tokens[end - 1].end);
        }
        if (end > i + 1 && typeShaped(tokens, i + 1, end)) {
          const last = claim('TYPE', tok, i + 1, {});
          if (last >= 0) {
            if (nameTok.kind === 'PROPERTY' && !isAtName) {
              // Same split as the initializer claim above: a class
              // field's reads are property accesses; a component
              // member's are bare.
              nameBinding(nameTok, classBodyKind() === 'component');
            }
            i = last;
            continue;
          }
        }
      }

      // Bare typed forward declarations (`r: T` alone on its line):
      // plain names at a statement boundary decide
      // as a sibling RUN (decideBareRun) — every member a
      // complete TYPE line whose name is ASSIGNED later in the block,
      // the run's last line NON-TAIL → every member claims; partial
      // evidence rejects loudly; otherwise the run keeps its
      // implicit-object reading. The claim erases to NOTHING at
      // emission.
      if (atStatementLevel() && !inClassBody() && namedColon && !isAtName && !marker) {
        const cached = runClaims?.get(i);
        const decision = cached !== undefined ? cached
          : (!prevSiblingKV && decideBareRun(i));
        if (decision) {
          const last = claim('TYPE', tok, i + 1, {});
          if (last >= 0) {
            if (prev.kind === 'PROPERTY') nameBinding(prev);
            curLineKV = false;
            i = last;
            continue;
          }
        }
      }
    }

    // ── class-HEAD generic rejection ───────────────────────────────
    // A `<` at the head's own bracket depth — `class Box<T>`, the
    // parent form `extends Base<T>`, the anonymous `class <T>` —
    // parses as a COMPARISON, and the chained-comparison lowering
    // makes the head compile to garbage
    // (`(class Box {} < T) && (T > {…})`): a silent miscompile.
    // Class generics are unsupported (types erase — a generic list
    // has no runtime meaning), so the `<` rejects loudly from its
    // own position. No legal `<` lives at head depth: the head
    // grammar is `class [Name] [extends Parent]`, brackets carry
    // their own depth, and every token that can legally follow a
    // class head (statement layout, clause keywords, operators that
    // take the class expression as an operand, string boundaries)
    // ends the armed window first.
    if (RUN_OPENERS.has(kd)) classHeadRunDepth++;
    else if (RUN_CLOSERS.has(kd)) {
      classHeadRunDepth--;
      if (classHeadDepth >= 0 && classHeadRunDepth < classHeadDepth) classHeadDepth = -1;
    }
    if (kd === 'CLASS') classHeadDepth = classHeadRunDepth;
    else if (classHeadDepth >= 0 && classHeadRunDepth === classHeadDepth) {
      if (kd === 'COMPARE' && tok.value === '<') {
        fail(
          "class generics are not supported — the class head's '<' parses as a comparison " +
          'and the statement miscompiles silently (`class Box<T>` compiles to ' +
          '`(class Box {} < T) && …`); remove the generic list',
          tok.start,
        );
      }
      if (CLASS_HEAD_ENDERS.has(kd)) classHeadDepth = -1;
    }

    // ── class-body and statement-line tracking ─────────────────────
    // A component body takes bare typed FIELDS by the class rule
    // (`@size: number` is a required typed prop — the claim builds the
    // typed-var wrapper the member categorizer reads). Consumed claims
    // never reach here, but every run they eat is INDENT/OUTDENT-
    // balanced, so the stacks (this one and blockFloors) stay true.
    if (kd === 'INDENT') classIndents.push(bodyKinds.get(tok.id) ?? false);
    else if (kd === 'OUTDENT') classIndents.pop();
    // An INDENT or OUTDENT resets the line tracking when the block it
    // bounds sits at statement level — judged by that block's own floor,
    // so the floor is pushed before the test and popped after it.
    if (kd === 'INDENT') blockFloors.push(opensStatementBlock(prev) ? frames.length : floor());
    const lineAtStatementLevel = atStatementLevel();
    if (kd === 'OUTDENT') blockFloors.pop();
    if (lineAtStatementLevel) {
      if (kd === 'TERMINATOR') {
        prevSiblingKV = curLineKV;
        curLineKV = false;
      } else if (kd === 'INDENT' || kd === 'OUTDENT') {
        prevSiblingKV = false;
        curLineKV = false;
      }
    }

    // ── frame maintenance over surviving tokens ────────────────────
    if (RUN_OPENERS.has(kd)) {
      let fk = 'other';
      if (kd === 'PARAM_START') fk = 'param';
      else if (kd === 'CALL_START' && endsDefHead(out, out.length - 1)) fk = 'defparam';
      frames.push({
        kind: fk, sawEq: false, sawType: false, bodyDepth: 0,
        pendingImmediate: false, pendingCond: false, inlineBody: false, afterBody: false, clauseElse: false,
      });
    } else if (RUN_CLOSERS.has(kd)) {
      const open = frames.pop();
      if (open?.kind === 'defparam' && kd === 'CALL_END') defParamEnds.add(tok);
    } else {
      const f = frameTop();
      if (f && (f.kind === 'param' || f.kind === 'defparam')) {
        // A segment ends at any list separator: `,`, the newline
        // TERMINATOR of newline-separated params, or a layout
        // INDENT/OUTDENT (a deeper continuation line starts a new
        // segment).
        const segmentReset = () => {
          f.sawEq = false;
          f.sawType = false;
          f.pendingImmediate = false;
          f.pendingCond = false;
          f.inlineBody = false;
          f.afterBody = false;
          f.clauseElse = false;
        };
        const afterBody = f.afterBody;
        f.afterBody = false;
        if (f.bodyDepth > 0) {
          // Inside a default's body block: its INDENT/OUTDENT nest and
          // its separators belong to the value, not the list.
          if (kd === 'INDENT') f.bodyDepth++;
          else if (kd === 'OUTDENT' && --f.bodyDepth === 0) f.afterBody = true;
        } else if (kd === 'INDENT') {
          // A pending head claims THIS indent as its body; any other
          // indent is parameter-list layout.
          if (f.pendingImmediate || f.pendingCond) {
            f.bodyDepth = 1;
            f.pendingImmediate = false;
            f.pendingCond = false;
            f.inlineBody = false;
          } else {
            segmentReset();
          }
        } else if (kd === ',' || kd === 'OUTDENT') {
          segmentReset();
        } else if (kd === 'TERMINATOR') {
          // A ';' after an inline body CONTINUES the body (the
          // only-a-newline-ends-a-single-liner rule, which
          // implicitBlocks applies later): `(a = -> 5; b: 1)` keeps
          // `b: 1` inside the arrow's returned object. A newline
          // TERMINATOR ends both the body and the segment.
          if (f.inlineBody && tok.value === ';') {
            f.pendingImmediate = false;
            f.pendingCond = false;
          } else {
            segmentReset();
          }
        } else {
          // The immediate claim survives ONLY to the very next token.
          f.pendingImmediate = IMMEDIATE_BODY_HEADS.has(kd) || (afterBody && CLAUSE_IMMEDIATE_HEADS.has(kd));
          if (afterBody && kd === 'CATCH') f.pendingCond = true;
          else if (CONDITION_BODY_HEADS.has(kd) && (prev?.kind === '=' || (f.clauseElse && prev?.kind === 'ELSE'))) f.pendingCond = true;
          else if (kd === 'THEN') f.pendingCond = false;
          f.clauseElse = afterBody && kd === 'ELSE';
          if (INLINE_BODY_INTRODUCERS.has(kd)) f.inlineBody = true;
          if (kd === '=') f.sawEq = true;
        }
      }
    }

    out.push(tok);
  }

  // Same array identity — callers hold the reference. Indexed copy,
  // never a spread: `push(...out)` passes every token as a CALL
  // ARGUMENT and overflows the stack past ~1.2M tokens.
  tokens.length = out.length;
  for (let i = 0; i < out.length; i++) {
    if (counter.on) counter.n++;
    tokens[i] = out[i];
  }
  return tokens;
}
