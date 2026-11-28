// The three INSERTION passes and the runner that applies them. Everything
// here ADDS tokens to a finished tape; retag passes, which only change
// kinds in place, stay in lexer.js. The pass order (blocks, postfix-
// conditional retagging, objects, calls) is documented with the pipeline
// in lexer.js. Each exported pass applies itself; the collector/runner
// split is module-private.

import { counter } from './counter.js';

// The ONE place the pipeline inserts into the tape. A collector walks the
// tape without changing its structure (retagging kinds is allowed) and
// returns `{at, token}` pairs against ORIGINAL indices (non-decreasing
// `at`; equal-`at` entries keep record order). The runner applies them in
// one backward merge, O(tape + insertions). A mid-walk splice would
// invalidate every later `at` and cost O(tape) each.
function applyInsertions(tokens, collect, mintId, opened) {
  const insertions = collect(tokens, mintId, opened);
  if (insertions.length === 0) return tokens;
  let read = tokens.length - 1;
  let ins = insertions.length - 1;
  tokens.length += insertions.length;
  for (let write = tokens.length - 1; write >= 0; write--) {
    if (counter.on) counter.n++;
    if (ins >= 0 && (read < 0 || insertions[ins].at > read)) {
      tokens[write] = insertions[ins--].token;
    } else {
      tokens[write] = tokens[read--];
    }
  }
  return tokens;
}

// Implicit-block insertion (single-liner normalization). Minted tokens are
// zero-width and anchored inside the construct (INDENT at the first real
// body token, OUTDENT at the last real body token's end), with origin set
// to the anchoring real token's id. Ids are the stable identity (indices are
// never stored), so insertion invalidates nothing.
//
// Triggers:
//   - an arrow not followed by INDENT wraps its single-line body
//   - THEN retags to the block's INDENT when it closes an if/unless
//     (or other control/class) head — otherwise THEN stays a token for
//     the loose-`and` operator (`x = get() then print "ok"`)
//   - ELSE followed by neither INDENT nor IF wraps its single-line body
// A body ends at the first depth-0 TERMINATOR, OUTDENT, ELSE, or
// enclosing closer; brackets and INDENT/OUTDENT pairs track depth.
// Wrapped bodies sit on a pending stack while the walk is inside them; an
// inner body's end never passes an enclosing pending end, so pops are
// innermost-first, the token order the tape needs at a shared boundary.
// THEN introduces a one-line body only when it sits in an if/unless (or
// when/catch/while/for/class) head. Anywhere else it is the loose `and`
// operator and must reach the parser as THEN.
const BODY_THEN_HEADS = new Set(['IF', 'UNLESS', 'WHILE', 'UNTIL', 'WHEN', 'CATCH', 'FOR', 'LOOP', 'CLASS']);

function thenIntroducesBody(tokens, i) {
  let depth = 0, pastElse = false;
  for (let j = i - 1; j >= 0; j--) {
    if (counter.on) counter.n++;
    const k = tokens[j].kind;
    if (NESTING[k] === -1) { depth++; continue; }
    if (NESTING[k] === 1) {
      if (depth === 0) return false;
      depth--;
      continue;
    }
    if (depth > 0) continue;
    if (BODY_THEN_HEADS.has(k)) {
      // Past a depth-0 ELSE, an IF/UNLESS straight after a value is a
      // postfix ternary that ELSE closed, so the THEN opens nothing
      // (`a if c else b then d`); any other head's condition may hold a
      // loose else (`if x else y then z`), and the THEN opens its body.
      return !(pastElse && (k === 'IF' || k === 'UNLESS') && VALUE_END.has(tokens[j - 1]?.kind));
    }
    if (k === 'TERMINATOR') return false;
    if (k === 'ELSE') pastElse = true;
  }
  return false;
}

function collectBlocks(tokens, mintId) {
  const insertions = []; // {at, token} against original indices
  const pending = []; // open generated blocks: {end, closeAt, afterId}

  // A depth-0 comma inside the body belongs to an implicit CALL or OBJECT
  // opened WITHIN the body, so the body extends past it. The scan walks the
  // original tape, bounded at the body's start, using the call pass's start
  // predicate: implicitBlocks runs first, so those frames do not exist yet.
  const commaInImplicitCall = (start, i) => {
    let levels = 0;
    for (let j = i - 1; j >= start; j--) {
      if (counter.on) counter.n++;
      const k = tokens[j].kind;
      if (NESTING[k] === -1) { levels++; continue; }
      if (NESTING[k] === 1) {
        // A block whose OUTDENT sat at the body's own level is a control
        // block (`if f x` + block): calls in its head closed at its
        // INDENT and own no comma after it. An INDENT nested in brackets
        // (`f [` + indented elements + `], 2`) is only layout.
        if (k === 'INDENT' && levels <= 1) return false;
        levels--;
        if (levels < 0) return false;
        continue;
      }
      if (levels > 0) continue;
      if (startsImplicitCall(tokens, j)) return true;
    }
    return false;
  };

  const commaInImplicitObject = (start, i) => {
    let levels = 0;
    for (let j = i - 1; j >= start; j--) {
      if (counter.on) counter.n++;
      const k = tokens[j].kind;
      if (NESTING[k] === -1) { levels++; continue; }
      if (NESTING[k] === 1) {
        levels--;
        if (levels < 0) return false;
        continue;
      }
      if (levels > 0) continue;
      if (k === ':' && tokens[j - 1]?.kind === 'PROPERTY') return looksObjectishAt(tokens, i + 1);
      if (k === 'TERMINATOR') return false;
    }
    return false;
  };

  // A body ends at the first depth-0 LINE end (a newline TERMINATOR —
  // semicolon TERMINATORs separate statements INSIDE the body, for
  // every single-line introducer), enclosing closer, an
  // ELSE that is not claimed by a nested inline IF/UNLESS
  // (nested-inline-branch counting), a line-starting `.`/`?.` (a chain
  // line binds the WHOLE single-liner as its receiver, so the body ends
  // before it), an UNCLAIMED depth-0 INDENT (see below), or a comma the
  // body does not own (see above).
  //
  // INDENT claiming: a control construct opened at depth 0 INSIDE the
  // body owns its block INDENT — `m = -> f switch a` + indented arms
  // keeps the switch (blocks and all) in the body — while an INDENT no
  // body construct claims belongs to the ENCLOSING statement and ends
  // the body (`if xs.every (s) => f s` + indented then-block: the
  // block is the if's, not the arrow's). An ELSE claimed by an inline
  // IF re-arms the claim for its own block.
  const BODY_BLOCK_CLAIMERS = new Set(['IF', 'UNLESS', 'TRY', 'CATCH', 'FINALLY', 'SWITCH', 'FOR', 'CLASS']);
  const bodyEnd = (start) => {
    let depth = 0;
    let inlineIfs = 0;
    let pendingBlocks = 0;
    for (let j = start; j < tokens.length; j++) {
      if (counter.on) counter.n++;
      const t = tokens[j];
      const k = t.kind;
      if (k === 'INDENT') {
        // An arrow owns the block right after it (`-> (b) ->` + an
        // indented body): the block is that inner function's body, so
        // the outer body runs through it.
        if (depth === 0 && j > start && (tokens[j - 1].kind === '->' || tokens[j - 1].kind === '=>')) {
          depth++;
          continue;
        }
        if (depth === 0) {
          if (pendingBlocks === 0) return j;
          pendingBlocks--;
        }
        depth++;
      } else if (NESTING[k] === 1) {
        depth++;
      } else if (NESTING[k] === -1) {
        if (depth === 0) return j;
        depth--;
      } else if (depth === 0 && (k === 'IF' || k === 'UNLESS')) {
        inlineIfs++;
        pendingBlocks++;
      } else if (depth === 0 && BODY_BLOCK_CLAIMERS.has(k)) {
        pendingBlocks++;
      } else if (depth === 0 && k === 'ELSE') {
        if (inlineIfs === 0) return j;
        inlineIfs--;
        pendingBlocks++;
      } else if (depth === 0 && (k === 'TERMINATOR' && t.value !== ';')) {
        return j;
      } else if (depth === 0 && (k === '.' || k === '?.') && t.newLine) {
        return j;
      } else if (depth === 0 && k === ',' &&
                 !commaInImplicitCall(start, j) && !commaInImplicitObject(start, j)) {
        return j;
      }
    }
    return tokens.length;
  };

  const makeBlockToken = (kind, at, origin) => syntheticToken(mintId(), kind, kind, at, at, origin);

  // Anchors and origins read the ORIGINAL tape: already-open blocks add only
  // generated tokens, which those scans skip.
  const measureBody = (start) => {
    const end = bodyEnd(start);
    let firstReal = null;
    for (let j = start; j < end; j++) {
      if (counter.on) counter.n++;
      if (!tokens[j].generated) { firstReal = tokens[j]; break; }
    }
    let lastReal = null;
    for (let j = end - 1; j >= start; j--) {
      if (counter.on) counter.n++;
      if (!tokens[j].generated) { lastReal = tokens[j]; break; }
    }
    // The first real token after the body — the OUTDENT's origin. Bounded
    // scan: a whole-tail slice here is O(tape) per body, quadratic overall.
    let afterReal = null;
    for (let j = end; j < tokens.length; j++) {
      if (counter.on) counter.n++;
      if (!tokens[j].generated) { afterReal = tokens[j]; break; }
    }
    const openAt = firstReal ? firstReal.start : (tokens[start - 1]?.end ?? 0);
    return {
      end,
      firstReal,
      openAt,
      closeAt: lastReal ? lastReal.end : openAt,
      afterId: afterReal ? afterReal.id : null,
    };
  };

  let lastClosedAt = -1; // where the most recent generated block ended
  const closePendingAt = (i) => {
    while (pending.length && pending[pending.length - 1].end === i) {
      const b = pending.pop();
      insertions.push({ at: i, token: makeBlockToken('OUTDENT', b.closeAt, b.afterId) });
      lastClosedAt = i;
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    if (counter.on) counter.n++;
    closePendingAt(i);
    const t = tokens[i];
    // An arrow's single-line body, or the inline else-body of a closed
    // block: only an ELSE that follows a closed block is one (the OUTDENT
    // guard). A postfix conditional's ELSE (`b if c else d`) follows a
    // plain expression and stays unwrapped — it belongs to the
    // postfix-ternary grammar rule.
    if ((t.kind === '->' || t.kind === '=>' || t.kind === 'ELSE') && tokens[i + 1] && tokens[i + 1].kind !== 'INDENT' &&
        (t.kind !== 'ELSE' || (tokens[i + 1].kind !== 'IF' && (lastClosedAt === i || tokens[i - 1]?.kind === 'OUTDENT')))) {
      const body = measureBody(i + 1);
      insertions.push({ at: i + 1, token: makeBlockToken('INDENT', body.openAt, body.firstReal ? body.firstReal.id : null) });
      pending.push(body);
    } else if (t.kind === 'THEN' && thenIntroducesBody(tokens, i)) {
      // THEN becomes the block's INDENT in place (id and record persist)
      // — a retag, not an insertion; only its OUTDENT is recorded.
      const body = measureBody(i + 1);
      t.kind = 'INDENT';
      t.value = 'INDENT';
      t.generated = true;
      t.start = t.end = body.firstReal ? body.firstReal.start : t.end;
      t.origin = body.firstReal ? body.firstReal.id : null;
      pending.push(body);
    }
  }
  closePendingAt(tokens.length);
  return insertions;
}

// Implicit function calls, run AFTER tagPostfixConditionals so a postfix IF
// never looks like a call argument (`f if x` guards f; `f x if y` ends the
// call before the guard).
//
// Start rule: a spaced IMPLICIT_FUNC token followed by an
// IMPLICIT_CALL-able token opens a call — plus the unspaced +/- form
// (`f -1` calls, `f - 1` subtracts). End rule: an implicit call closes
// at IMPLICIT_END tokens (statement/guard boundaries; logical operators
// are the exception — like `+` they continue the argument and never
// close the call, so `f a, b or c` reads `f(a, b or c)`), at any
// enclosing closer, at INDENT unless the previous
// token can carry a block argument, and at end of tape. Control-flow
// constructs opening INSIDE an implicit call (CONTROL_IN_IMPLICIT)
// push a CONTROL frame so their block INDENT never closes the call —
// `f if a then 1 else 2` stays one call spanning the whole conditional.
// FOR is the one control token with a postfix form and no dedicated
// POST_ token: after a value-completing token on the same line it is a
// postfix comprehension and falls through to IMPLICIT_END, closing the
// call so the comprehension wraps it. Inserted CALL_START/CALL_END are
// generated zero-width tokens anchored at the argument extent's edges,
// so call spans stay honest.
// Postfix existence `?` and maybe dammit `?!` are callable the same
// way DAMMIT is: a spaced argument after either opens an implicit call
// (`f? x` is optional; `f?! x` also awaits). Without an argument `?`
// is the postfix existence check and `?!` is the call with none. The
// grammar productions own both forks.
export const IMPLICIT_FUNC = new Set(['IDENTIFIER', 'PROPERTY', 'SUPER', ')', 'CALL_END', ']', 'INDEX_END', '@', 'THIS', 'DAMMIT', '?', 'MAYBE_DAMMIT']);
const IMPLICIT_CALL_STARTERS = new Set([
  'IDENTIFIER', 'PROPERTY', 'NUMBER', 'STRING', 'STRING_START', 'REGEX', 'HEREGEX_START', 'SYMBOL', 'MAP_START',
  'PARAM_START', 'IF', 'TRY', 'SWITCH', 'CLASS', 'THIS', 'SUPER',
  'UNDEFINED', 'NULL', 'IMPORT_META', 'NEW_TARGET', 'DYNAMIC_IMPORT',
  'BOOL', 'UNARY', 'DO', 'UNARY_MATH', 'AWAIT', 'YIELD', 'THROW', '@', '->', '=>', '[', '(', '{', 'SCHEMA',
  '--', '++',
]);
// The boundaries an implicit call or object cannot see past by itself:
// each one is a token the parser WOULD take inside the argument or value
// (`f a if c` would read `f(a if c)`), so the layout pass decides. A token
// the parser cannot take there (`when`, `by`, `catch`, a ternary's `:`)
// needs no entry: the parser driver closes the construct in front of it.
const IMPLICIT_END = new Set([
  'POST_IF', 'POST_UNLESS', 'FOR', 'WHILE', 'UNTIL',
  'TERMINATOR', '||', '&&', '??', 'THEN', 'ELSE', 'LOOSE_ELSE',
]);
// A CONTROL frame comes off at its construct's block INDENT. One still on
// top at a TERMINATOR belongs to a construct that finished on its line —
// a bodiless class, an inline `try g()` or `try g() finally h()` — because
// the lexer drops the TERMINATOR before a next-line `catch`/`finally`/
// `else`, and every other block opens with an INDENT. The TERMINATOR
// retires it and the enclosing close proceeds; shielding there would carry
// the call or object onto the next line.
const CONTROL_IN_IMPLICIT = new Set(['IF', 'TRY', 'FINALLY', 'CATCH', 'SWITCH', 'FOR', 'CLASS']);
const VALUE_END = new Set([
  'IDENTIFIER', 'PROPERTY', 'NUMBER', 'STRING', 'STRING_END', 'REGEX', 'HEREGEX_END',
  ')', 'CALL_END', ']', 'INDEX_END', '}', 'PICK_END',
  'BOOL', 'NULL', 'UNDEFINED', 'THIS', '@',
]);
// 1 opens a bracket level, -1 closes one, any other kind reads undefined.
// A null-prototype table because every pass consults it per token and a
// property read costs less than a Set probe. Exported for lexer.js's walks.
export const NESTING = {
  __proto__: null,
  '(': 1, '[': 1, '{': 1, PICK_START: 1, OPTPICK_START: 1, CALL_START: 1, INDEX_START: 1, PARAM_START: 1,
  STRING_START: 1, INTERPOLATION_START: 1, HEREGEX_START: 1, INDENT: 1,
  ')': -1, ']': -1, '}': -1, PICK_END: -1, CALL_END: -1, INDEX_END: -1, PARAM_END: -1,
  STRING_END: -1, INTERPOLATION_END: -1, HEREGEX_END: -1, OUTDENT: -1,
};

// The index of the closer matching the opener at tokens[i], or
// tokens.length when none does.
export const closerOf = (tokens, i) => {
  let depth = 1;
  while (++i < tokens.length) {
    if (counter.on) counter.n++;
    const n = NESTING[tokens[i].kind];
    if (n === 1) depth++;
    else if (n === -1 && --depth === 0) break;
  }
  return i;
};

// A generated token (never a source byte): anchored at [start, end) and
// tied to the real token it was minted beside. The one literal, so every
// pass mints the same key order.
export const syntheticToken = (id, kind, value, start, end, origin, spaced = false, newLine = false) =>
  ({ id, kind, value, start, end, spaced, newLine, generated: true, origin });

// The ONE judgment of whether a `:` is a ternary's ELSE, shared by the
// scanner and every pass that tells a ternary colon from a key colon.
// Each `?` claims the next `:` at ITS bracket depth — nested and
// sequential ternaries pair innermost-first, and a bracketed inner
// ternary never leaks its claim outward; a statement boundary clears
// that depth's unconsumed claims. `step` feeds one token kind and
// answers whether it was a claimed `:`.
export class TernaryClaims {
  #depths = [0];
  get pending() { return this.#depths[this.#depths.length - 1] > 0; }
  step(kind) {
    const d = this.#depths;
    const top = d.length - 1;
    if (kind === 'TERNARY') d[top]++;
    else if (kind === ':') {
      if (d[top] > 0) { d[top]--; return true; }
    } else if (kind === 'TERMINATOR') d[top] = 0;
    else {
      const n = NESTING[kind];
      if (n === 1) d.push(0);
      else if (n === -1 && top > 0) d.pop();
    }
    return false;
  }
}

// Will the call pass open a call after token j? A spaced call-starter
// argument (or a spread of one) following a callable token, minus the
// closer-before-arrow exclusion. Shared by the call pass and every
// cross-pass reconstruction site (implicitBlocks' comma ownership,
// implicitObjects' startsLine and open-call scans). The unspaced `+`/`-`
// form (`f -1`) belongs to the call pass's start site ONLY, which keeps
// the reconstruction sites consistent.
const startsImplicitCall = (tokens, j) => {
  const t = tokens[j];
  const next = tokens[j + 1];
  if (!t || !next || !next.spaced || !IMPLICIT_FUNC.has(t.kind)) return false;
  if ((t.kind === ']' || t.kind === '}') && (next.kind === '->' || next.kind === '=>')) return false;
  // Infinity and NaN are value LITERALS spelled as identifiers — they
  // never head a call, so an arrow after one is the NEXT argument
  // (`handle Infinity -> fn` — the commaless bridge), never a callee.
  if (t.kind === 'IDENTIFIER' && (t.value === 'Infinity' || t.value === 'NaN') &&
      (next.kind === '->' || next.kind === '=>')) return false;
  if (IMPLICIT_CALL_STARTERS.has(next.kind)) return true;
  return next.kind === '...' && tokens[j + 2] != null && IMPLICIT_CALL_STARTERS.has(tokens[j + 2].kind);
};

// Does the expression starting at j read as a `key:` pair (`@key:`, `token:`,
// or a balanced bracket group followed by `:`)?
const looksObjectishAt = (tokens, j) => {
  // A class-member modifier is transparent: `private fn: ->` is the
  // pair after it.
  if (tokens[j]?.kind === 'PRIVATE') j++;
  if (!tokens[j]) return false;
  // A void-method key reads objectish too (`fn!:` / `@fn!:`) — the
  // bang is still DAMMIT on forward looks (the `:` handler retags it
  // when the walk arrives) and VOID_MARKER after.
  const bangColon = (a) =>
    (tokens[a]?.kind === 'DAMMIT' || tokens[a]?.kind === 'VOID_MARKER') && tokens[a + 1]?.kind === ':';
  if (tokens[j].kind === '@' && (tokens[j + 2]?.kind === ':' || bangColon(j + 2))) return true;
  if (tokens[j + 1]?.kind === ':' || bangColon(j + 1)) return true;
  return NESTING[tokens[j].kind] === 1 && tokens[closerOf(tokens, j) + 1]?.kind === ':';
};
const BLOCK_ARG_CARRIERS = new Set(['->', '=>', '[', '(', ',', '{', 'ELSE', 'LOOSE_ELSE', '=']);
const LINE_BREAK_KINDS = new Set(['INDENT', 'OUTDENT', 'TERMINATOR']);

// Control-flow heads that OWN a following INDENT: an IMPLICIT_FUNC token
// at the end of such a header line (`if f` + indented pairs) is part of
// the header, so the indented object is the construct's block body, not
// a call argument. DEF belongs here too — a def's INDENT is its body,
// and wrapping it as a call argument would miscompile the def.
const CALL_BLOCKING_HEADS = new Set(['CLASS', 'EXTENDS', 'IF', 'CATCH', 'SWITCH', 'WHEN', 'FOR', 'WHILE', 'UNTIL', 'DEF']);

// Does the current line (scanning backward from j at bracket level 0)
// carry a control-flow head? MATCHED bracket pairs are skipped entirely —
// a head to the left of a balanced pair still owns the INDENT (`def m()`:
// the DEF must be visible past the params' parens). An UNMATCHED real
// opener or a line-break token bounds the line; unmatched generated
// braces (implicit-object wrappers) pass through.
const controlHeadBackwards = (tokens, j) => {
  let depth = 0;
  for (; j >= 0; j--) {
    if (counter.on) counter.n++;
    const k = tokens[j].kind;
    if (depth === 0 && CALL_BLOCKING_HEADS.has(k)) return true;
    if (NESTING[k] === -1) {
      depth++;
      continue;
    }
    if (NESTING[k] === 1) {
      if (depth > 0) {
        depth--;
        continue;
      }
      if (!tokens[j].generated || LINE_BREAK_KINDS.has(k)) return false;
      continue;
    }
    if (depth === 0 && LINE_BREAK_KINDS.has(k)) return false;
  }
  return false;
};

// Implicit objects, run BEFORE implicitCalls: the object pass wraps `key:`
// runs in generated `{`/`}`, real brace tokens by the time the call pass
// runs, so its bracket-frame discipline handles every interleaving for free
// (`f a: 1 && 2` keeps the call open because the `&&` sits inside the
// object's brace frame). Calls-first would have to reconstruct
// not-yet-inserted object state at every boundary. The one fact imported
// from the call pass is call-before-key precedence (a call opening at the
// key's own position takes the key as its first argument): `startsLine` is
// false when the call pass WILL open a call before the key.
//
// Start rule: a non-ternary `:` starts an implicit object at its
// key (`@`-prefixed keys start at the `@`; a closer before the `:`
// starts at the enclosing frame's start) — unless the pair is already
// inside a brace context (explicit `{`, the current implicit object,
// or a brace's INDENT block). End rule: single-line objects
// (sameLine) close at IMPLICIT_END boundaries except logical operators
// (`a: 1 && 2` binds the value) and except a POST_IF/POST_UNLESS whose
// property list continues (the guard binds the first line's value —
// objectContinues below). That exception is gated on startsLine for the
// same reason the TERMINATOR rule below is: objectContinues looks PAST a
// line break, and only a line-starting object may span one. A key that
// opens an implicit call is never line-starting, so in `f a: 1 if c` the
// guard belongs to the STATEMENT: ungated, a following `x: 1` line would
// make the pair look like a continuing property list and collapse the guard
// into the argument as `f({a: c ? 1 : undefined})`. Multi-line objects
// (startsLine) stay open across TERMINATOR while the next line looks
// objectish; a comma whose next element is not objectish closes (`x = a: 1,
// b` is an object then a syntax error), but a TRAILING comma before an
// indented objectish line CONTINUES the list (`f x: 1,` + indent + `y: 2`
// is one object, not a second argument nobody wrote a parameter for).
// Enclosing closers and INDENT close it, unless the previous token is `:`
// (an indented VALUE), a block-argument carrier, or an IMPLICIT_FUNC whose
// indented body looks objectish (the pending indented-object call); end of
// tape closes. CONTROL_IN_IMPLICIT frames shield an object from a control
// construct's block INDENT as in the call pass. Inserted `{`/`}` are
// zero-width: `{` at the key's start, `}` at the last real token's end, so
// object spans are the real source extent.
function collectObjects(tokens, mintId, opened) {
  // Frames: openers/'INDENT' {kind, at}; implicit objects {kind: 'object',
  // at, sameLine, startsLine}; 'CONTROL' {kind}.
  const stack = [];
  const insertions = []; // {at, token} against original indices
  const ternary = new TernaryClaims();
  const claimedColons = new Set(); // indices of the colons ternaries claimed
  let lastReal = null;
  // Index of a comma that kept its property list open for an indented
  // continuation line; the very next INDENT consumes it.
  let continuationComma = -1;

  const top = () => stack[stack.length - 1];

  const makeBrace = (kind, at, origin, flags = {}) =>
    syntheticToken(mintId(), kind, kind, at, at, origin, flags.spaced, flags.newLine);

  // A line break: the objects still open at the top of the stack are no
  // longer same-line.
  const leaveLine = () => {
    for (let d = stack.length - 1; d >= 0; d--) {
      const fr = stack[d];
      if (fr.kind !== 'object' && fr.kind !== 'CONTROL') break;
      if (fr.kind === 'object') fr.sameLine = false;
    }
  };

  const closeObject = (at) => {
    stack.pop();
    insertions.push({ at, token: makeBrace('}', lastReal ? lastReal.end : 0, lastReal ? lastReal.id : null) });
  };

  const looksObjectish = (j) => looksObjectishAt(tokens, j);

  // The open property list, seen THROUGH the INDENT frames that earlier
  // trailing-comma continuations pushed (`a: 1,` / indent / `b: 2,` /
  // indent / `c: 3`). Those INDENTs are transparent to the list: the
  // pairs under them belong to the object below, so the comma and `:`
  // rules have to look past them to find the frame they act on.
  const listObjectFrame = () => {
    for (let d = stack.length - 1; d >= 0; d--) {
      if (counter.on) counter.n++;
      const fr = stack[d];
      if (fr.kind === 'object') return fr;
      if (!(fr.kind === 'INDENT' && fr.listContinuation)) return null;
    }
    return null;
  };

  // Does a `...` at `j` continue the object frame `fr`? Not when the object
  // is an element of an explicit bracket list: inside `[…]` or `f(…)` the
  // spread is the list's next ELEMENT (`[x: 1, ...opts]` is two elements).
  // At statement level, in plain parens, or under an implicit call (even
  // inside a bracket list: `[1, g a, x: 1, ...opts]`) it spreads into the
  // object, as the braced form reads. A multi-line list (`[` then INDENT)
  // keeps the continuation reading: its lines are pairs.
  const spreadContinues = (fr, j) => {
    if (tokens[j]?.kind !== '...') return false;
    const below = stack[stack.indexOf(fr) - 1];
    if (!below || !(below.kind === '[' || below.kind === 'CALL_START')) return true;
    return openCallBetween(below.at, fr.at);
  };

  // Is an implicit CALL open between tape position `from` (exclusive) and
  // `i`? The call pass runs later, so this reconstructs backward at bracket
  // level 0 from its start pattern (spaced IMPLICIT_FUNC + call-starter); a
  // TERMINATOR or level-0 INDENT means any such call already closed. It
  // decides whether a `,` or `key:` sits inside the pair's VALUE call (the
  // comma feeds the call, the key starts a NESTED object) or at the object's
  // own level. A pending indented-object call (`f` + INDENT + `key:` body,
  // `a: source` / indent / `fetch:`) gets its CALL_START before that INDENT,
  // so the outer object stays open and keys under it nest in the call.
  const pendingIndentedObjectCallAt = (indentAt) => {
    const before = tokens[indentAt - 1];
    return Boolean(
      before &&
      IMPLICIT_FUNC.has(before.kind) &&
      looksObjectish(indentAt + 1) &&
      !controlHeadBackwards(tokens, indentAt - 1),
    );
  };

  const openCallBetween = (from, i) => {
    let levels = 0;
    for (let j = i - 1; j > from; j--) {
      if (counter.on) counter.n++;
      const k = tokens[j].kind;
      if (NESTING[k] === -1) { levels++; continue; }
      if (NESTING[k] === 1) {
        if (k === 'INDENT' && levels === 0) {
          // A level-0 INDENT ends in-scope spaced calls — unless it is
          // the indented-object call argument (callee before INDENT).
          return pendingIndentedObjectCallAt(j);
        }
        levels--;
        if (levels < 0) return false;
        continue;
      }
      if (levels > 0) continue;
      if (k === 'TERMINATOR') return false;
      if (startsImplicitCall(tokens, j)) return true;
    }
    return false;
  };

  // From j, does the property list reach a depth-0 TERMINATOR followed by
  // another objectish line?
  const objectContinues = (j) => {
    for (let d = 0; j < tokens.length; j++) {
      if (counter.on) counter.n++;
      const k = tokens[j].kind;
      if (NESTING[k] === 1) d++;
      else if (NESTING[k] === -1) {
        if (d === 0) return false;
        d--;
      } else if (k === 'TERMINATOR' && d === 0) {
        return looksObjectish(j + 1);
      }
    }
    return false;
  };

  for (let i = 0; i < tokens.length; i++) {
    if (counter.on) counter.n++;
    const t = tokens[i];
    const k = t.kind;
    const prev = tokens[i - 1];
    if (prev && !prev.generated) lastReal = prev;

    // A control construct opening directly inside an implicit object
    // becomes part of the pair's VALUE: its CONTROL frame shields the
    // object from the construct's block INDENT. Postfix FOR falls
    // through to IMPLICIT_END (the comprehension wraps the object).
    if (top()?.kind === 'object' && CONTROL_IN_IMPLICIT.has(k) &&
        !(k === 'FOR' && !t.newLine && prev && VALUE_END.has(prev.kind))) {
      stack.push({ kind: 'CONTROL' });
      continue;
    }

    if (k === 'INDENT') {
      // INDENT closes a same-line object — except after `:` (the pair's
      // value is the indented block), a block-argument carrier, or a
      // pending indented-object call (`user: source` + indent + pairs)
      // — and consumes the CONTROL frame whose block this is.
      if (prev && !BLOCK_ARG_CARRIERS.has(prev.kind) && !pendingIndentedObjectCallAt(i)) {
        while (top()?.kind === 'object' && prev.kind !== ':') closeObject(i);
      }
      if (top()?.kind === 'CONTROL') stack.pop();
      // A trailing comma before this INDENT means the indented pairs
      // CONTINUE the open property list rather than starting a fresh
      // object (the trailing-comma continuation; see the `,` rule).
      const listContinuation = continuationComma === i - 1 && Boolean(listObjectFrame());
      stack.push({ kind: 'INDENT', at: i, listContinuation });
      ternary.step(k);
      continue;
    }
    if (NESTING[k] === 1) {
      stack.push({ kind: k, at: i });
      ternary.step(k);
      continue;
    }
    if (NESTING[k] === -1) {
      while (top()?.kind === 'object' || top()?.kind === 'CONTROL') {
        if (top().kind === 'object') closeObject(i);
        else stack.pop();
      }
      stack.pop();
      ternary.step(k);
      // A dedent is a line break: objects still open below the popped
      // block are no longer same-line.
      if (k === 'OUTDENT') {
        leaveLine();
      }
      continue;
    }

    if (k === 'TERNARY') ternary.step(k);

    if (k === ':') {
      if (ternary.step(k)) {
        claimedColons.add(i);
        continue;
      }
      // A non-ternary colon whose key carries a trailing bang is a
      // VOID-METHOD pair (`fn!: ->`): this is the context that resolves
      // the scanner's DAMMIT into VOID_MARKER (a ternary's colon was
      // consumed above, so `c ? f!: g` keeps its call-site dammit).
      // A colon with nothing before it on its line has no key: it opens
      // no object, and the stray `:` rejects at parse.
      if (!prev || LINE_BREAK_KINDS.has(prev.kind)) continue;
      if (prev.kind === 'DAMMIT') prev.kind = 'VOID_MARKER';
      const bang = prev.kind === 'VOID_MARKER' ? 1 : 0;

      // The previous token (one further back past a void marker); an
      // `@`-prefixed key starts at the `@`; a closer before the `:` starts the
      // pair at the enclosing frame's start. Forms beyond the grammar still
      // produce a consistent tape and reject loudly at parse.
      let s = NESTING[prev?.kind] === -1 ? (top()?.at ?? i - 1) : i - 1 - bang;
      if (tokens[i - 2 - bang]?.kind === '@') s = i - 2 - bang;
      // A class-member modifier belongs to its pair: the brace opens
      // before it, and the pair after it continues an open object.
      if (tokens[s - 1]?.kind === 'PRIVATE') s--;

      // A key OPENING an implicit call is never line-starting; the call pass
      // runs later, so evaluate its start predicate directly.
      const before = tokens[s - 1];
      const callWillOpen = startsImplicitCall(tokens, s - 1);
      const startsLine = !callWillOpen &&
        (s <= 0 || LINE_BREAK_KINDS.has(before?.kind) || Boolean(before?.newLine));

      // Already inside a brace context: an explicit `{`, the current
      // implicit object, or a brace's INDENT block — this `:` is a
      // continuing pair, not a new object —
      // UNLESS an implicit call opened since the enclosing pair
      // boundary: then this key sits inside the pair's VALUE and
      // starts a NESTED object fed to that call
      // (`x = a: 1, b: f 2, c: 3` is {a: 1, b: f(2, {c: 3})};
      // `a: source` + indent + `fetch:` is the indented-object form).
      const f = top();
      const under = stack[stack.length - 2];
      const isBraceFrame = (fr) => fr && (fr.kind === '{' || fr.kind === 'PICK_START' || fr.kind === 'OPTPICK_START' || fr.kind === 'object');
      const isBraceKind = (kd) => kd === '{' || kd === 'PICK_START' || kd === 'OPTPICK_START';
      // When the top frame is an INDENT under a brace, search from the
      // brace — openCallBetween's walk starts after `from`, so starting
      // at the INDENT itself would never see the callee before it.
      const listFrame = f?.kind === 'INDENT' && f.listContinuation ? listObjectFrame() : null;
      const underContinuedList = Boolean(listFrame);
      const callFrom = listFrame ? listFrame.at : (f?.kind === 'INDENT' && under) ? under.at : f?.at;
      if (f && (isBraceFrame(f) || (f.kind === 'INDENT' && (isBraceKind(under?.kind) || underContinuedList))) &&
          !(callFrom != null && openCallBetween(callFrom, s)) &&
          (startsLine || before?.kind === ',' || isBraceKind(before?.kind) || tokens[s]?.kind === '{')) {
        continue;
      }

      // A key straight after a ternary's ELSE colon (`ok ? a : b : c`)
      // is a second colon on a finished ternary, not an object: it opens
      // none, and the stray `:` rejects at parse. `ok ? a : f k: d`
      // (a call's pairs) and `ok ? a : {b: c}` stay legal.
      if (claimedColons.has(s - 1)) continue;

      const opener = makeBrace('{', tokens[s].start, tokens[s].id, { spaced: tokens[s].spaced, newLine: tokens[s].newLine });
      opened.add(opener);
      stack.push({ kind: 'object', at: s, sameLine: true, startsLine });
      insertions.push({ at: s, token: opener });
      continue;
    }

    // A line-starting `.`/`?.` (a chain line) closes a same-line object
    // exactly like a non-TERMINATOR boundary: the chain's receiver is the
    // completed object (`x = a: b` + `.c` line reads `({a: b}).c`).
    if (IMPLICIT_END.has(k) || ((k === '.' || k === '?.') && t.newLine)) {
      // Logical operators never close an implicit object — the operator
      // binds the pair's value (`x = a: 1 && 2` is {a: (1 && 2)}).
      // ELSE stays open too: postfix `a: 1 if c else 2` is one pair,
      // and loose `a: x else y` binds the value like `||`.
      if (k === '||' || k === '&&' || k === '??' || k === 'ELSE' || k === 'LOOSE_ELSE') continue;
      if (k === 'TERMINATOR') {
        // A statement boundary clears unconsumed ternary claims at
        // this depth and un-samelines every open implicit frame.
        ternary.step(k);
        leaveLine();
      }
      while (top()?.kind === 'object' ||
             (k === 'TERMINATOR' && top()?.kind === 'CONTROL')) {
        const fr = top();
        // An unconsumed CONTROL frame at a statement boundary retires
        // (see CONTROL_IN_IMPLICIT) and the close proceeds beneath it.
        if (fr.kind === 'CONTROL') {
          stack.pop();
          continue;
        }
        if (k === 'TERMINATOR') {
          if (prev?.kind !== ',' && !(fr.startsLine && (looksObjectish(i + 1) || spreadContinues(fr, i + 1)))) closeObject(i);
          else break;
        } else {
          if (fr.sameLine && prev?.kind !== ':' &&
              !((k === 'POST_IF' || k === 'POST_UNLESS') && fr.startsLine && objectContinues(i + 1))) closeObject(i);
          else break;
        }
      }
      continue;
    }

    // A comma whose next element is not objectish ends the property list
    // (the close lands after the comma when an OUTDENT follows, before it
    // otherwise), unless an implicit call opened inside the current pair's
    // value: the comma feeds that call (`x = a: g 1, 2` is {a: g(1, 2)}).
    //
    // A TRAILING comma before an indented objectish line continues THIS
    // list. Closing would make the indented pairs a second argument, so the
    // continuation line would vanish at run time with no error anywhere. The
    // INDENT rule takes it from there (`,` is a block-argument carrier), and
    // the `:` rule reads keys under a continuation INDENT as pairs of the
    // object below. A spread after the comma stays IN the list unless the
    // object is an element of an explicit bracket list (spreadContinues).
    if (k === ',') {
      const list = listObjectFrame();
      const continues = (j) => looksObjectish(j) || spreadContinues(list, j);
      if (list && !openCallBetween(list.at, i) &&
          !continues(i + 1) &&
          (tokens[i + 1]?.kind !== 'TERMINATOR' || !continues(i + 2))) {
        if (tokens[i + 1]?.kind === 'INDENT' && continues(i + 2)) {
          continuationComma = i;
        } else if (top()?.kind === 'object') {
          const offset = tokens[i + 1]?.kind === 'OUTDENT' ? 1 : 0;
          while (top()?.kind === 'object') closeObject(i + offset);
        }
        // Otherwise the list is open UNDER a continuation INDENT and
        // there is nothing to close here — the OUTDENT/TERMINATOR that
        // ends the continuation closes it, as it already does.
      }
    }
  }

  if (tokens.length && !tokens[tokens.length - 1].generated) lastReal = tokens[tokens.length - 1];
  while (top()?.kind === 'object' || top()?.kind === 'CONTROL') {
    if (top().kind === 'object') closeObject(tokens.length);
    else stack.pop();
  }
  return insertions;
}

function collectCalls(tokens, mintId, opened) {
  const stack = []; // 'call' markers interleaved with bracket frames
  const insertions = []; // {at, token} against original indices
  // The INDENT that carries a just-opened indented-object call argument
  // (`f` + indented `a: 1` pairs): it belongs to the call, so the INDENT
  // handler must not close it.
  let callIndentAt = -1;

  const makeCallToken = (kind, at, origin) =>
    syntheticToken(mintId(), kind, kind === 'CALL_START' ? '(' : ')', at, at, origin);

  // The most recent non-generated token before the walk position — the
  // CALL_END anchor (a close's argument extent ends at the last REAL
  // token, never at a synthetic INDENT/OUTDENT).
  let lastReal = null;

  const closeCall = (at) => {
    stack.pop();
    insertions.push({ at, token: makeCallToken('CALL_END', lastReal ? lastReal.end : 0, lastReal ? lastReal.id : null) });
  };
  const openCall = (at, start, origin) => {
    const opener = makeCallToken('CALL_START', start, origin);
    opened.add(opener);
    stack.push('call');
    insertions.push({ at, token: opener });
  };

  for (let i = 0; i < tokens.length; i++) {
    if (counter.on) counter.n++;
    const t = tokens[i];
    const next = tokens[i + 1];
    const k = t.kind;
    if (i > 0 && !tokens[i - 1].generated) lastReal = tokens[i - 1];

    // A control-flow construct opening directly inside an implicit call
    // becomes the call's argument: its CONTROL frame shields the call
    // from the construct's own INDENT and boundary tokens. Postfix FOR
    // (a value-completing token precedes it on the same line) is the
    // exception — it falls through to IMPLICIT_END so the comprehension
    // wraps the call instead of feeding it.
    if (stack[stack.length - 1] === 'call' && CONTROL_IN_IMPLICIT.has(k) &&
        !(k === 'FOR' && !t.newLine && tokens[i - 1] && VALUE_END.has(tokens[i - 1].kind))) {
      stack.push('CONTROL');
      continue;
    }

    // INDENT: closes open implicit calls unless the previous token can
    // carry a block argument (`run ->` + block stays one call) or the
    // INDENT carries a just-opened indented-object argument — and
    // consumes the CONTROL frame whose block this is.
    if (k === 'INDENT') {
      if (i === callIndentAt) {
        stack.push('INDENT');
        continue;
      }
      const prev = tokens[i - 1];
      if (!prev || !BLOCK_ARG_CARRIERS.has(prev.kind)) {
        while (stack[stack.length - 1] === 'call') closeCall(i);
      }
      if (stack[stack.length - 1] === 'CONTROL') stack.pop();
      stack.push('INDENT');
      continue;
    }
    if (NESTING[k] === 1) {
      stack.push(k);
      // No continue: '(' etc. are never IMPLICIT_FUNC, and falling
      // through keeps one code path.
    } else if (NESTING[k] === -1) {
      while (stack[stack.length - 1] === 'call' || stack[stack.length - 1] === 'CONTROL') {
        if (stack[stack.length - 1] === 'call') closeCall(i);
        else stack.pop();
      }
      stack.pop();
      // No continue: a closer (CALL_END, ')', ']', INDEX_END) is itself
      // an IMPLICIT_FUNC — `f(1) 2` starts a new implicit call.
    }

    // A line-starting `.`/`?.` closes open implicit calls: the chain
    // binds the completed call as its receiver (`f x` + `.g y` line
    // reads `f(x).g(y)`).
    if (IMPLICIT_END.has(k) || ((k === '.' || k === '?.') && t.newLine)) {
      // Logical operators never close an implicit call — the operator
      // binds its operand into the argument (`f a, b or c` reads
      // `f(a, b or c)`), exactly as they bind a pair's value in the
      // object pass. They are ordinary continuing operators like `+`.
      if (k === '||' || k === '&&' || k === '??') continue;
      // If-tail ELSE follows the then-body OUTDENT; CONTROL was already
      // consumed at that INDENT, so the call must stay open through the
      // else-body (`f if a then b else c`). Loose `f a else b` has no
      // OUTDENT and still closes, like `then`.
      if (k === 'ELSE' && tokens[i - 1]?.kind === 'OUTDENT') continue;
      if (tokens[i - 1]?.kind !== ',') {
        // A CONTROL frame on top shields the call: the boundary token
        // belongs to the control construct, not the call — except at a
        // TERMINATOR, which retires an unconsumed frame (see
        // CONTROL_IN_IMPLICIT) so the close proceeds.
        while (stack[stack.length - 1] === 'call' ||
               (k === 'TERMINATOR' && stack[stack.length - 1] === 'CONTROL')) {
          if (stack[stack.length - 1] === 'call') closeCall(i);
          else stack.pop();
        }
      }
      continue;
    }

    if (
      startsImplicitCall(tokens, i) ||
      (IMPLICIT_FUNC.has(k) && next && next.spaced &&
        (next.kind === '+' || next.kind === '-') && tokens[i + 2] && !tokens[i + 2].spaced && !tokens[i + 2].newLine)
    ) {
      // Origins resolve to REAL tokens: when the argument opens with a
      // generated token (an implicitObjects `{`), anchor through it.
      openCall(i + 1, next.start, next.generated ? next.origin : next.id);
    } else if (IMPLICIT_FUNC.has(k) && next?.kind === 'INDENT' &&
               tokens[i + 2]?.kind === '{' && tokens[i + 2].generated &&
               !controlHeadBackwards(tokens, i)) {
      // Indented-object call argument: a callable at the end of its line
      // with an indented `key:` body calls it (`f` / `r = m()` + indented
      // pairs). The object pass has already wrapped the pairs in a
      // generated brace, which is the objectish evidence; a control-flow
      // head on the line owns the INDENT instead (its block body). The
      // call opens BEFORE the INDENT — the block is the argument — and
      // the INDENT is marked as call-owned so the INDENT handler keeps
      // the call open.
      openCall(i + 1, tokens[i + 2].start, tokens[i + 2].origin);
      callIndentAt = i + 1;
    }
  }

  if (tokens.length && !tokens[tokens.length - 1].generated) lastReal = tokens[tokens.length - 1];
  while (stack[stack.length - 1] === 'call' || stack[stack.length - 1] === 'CONTROL') {
    if (stack[stack.length - 1] === 'call') closeCall(tokens.length);
    else stack.pop();
  }
  return insertions;
}

// The pipeline surface: one call per pass, applied in place.
export const implicitBlocks = (tokens, mintId) => applyInsertions(tokens, collectBlocks, mintId);
// The object and call passes add each opener they place to `opened`: the
// parser driver's parse-error(t) rule closes only a construct the layout
// pass opened, and these are those.
export const implicitObjects = (tokens, mintId, opened) => applyInsertions(tokens, collectObjects, mintId, opened);
export const implicitCalls = (tokens, mintId, opened) => applyInsertions(tokens, collectCalls, mintId, opened);
