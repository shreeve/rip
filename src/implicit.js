// Layout runs on each program tape, including embedded schema code.
// Single-line blocks make prefix and postfix guards distinguishable.
// With the guards tagged, calls and objects share one nesting stack.

import { counter } from './counter.js';

// The insertion-pass runner — the ONE place the pipeline mutates the
// tape's structure. Insertion passes are COLLECTORS: they walk the
// tape read-only (structurally — retagging kinds in place is the
// retag-pass privilege they may also use), returning `{at, token}`
// pairs against ORIGINAL indices (non-decreasing `at`, the natural
// product of a left-to-right walk; equal-`at` entries keep record
// order). The runner applies the whole list in one backward merge —
// O(tape + insertions), in place; it stops at the first insertion, below
// which every token is already in place. The collector's `{at, token}`
// records refer to ORIGINAL indices, so an in-pass `splice` (O(tape)
// EACH — quadratic for a pass with O(n) insertions) is incoherent with
// the signature: any mid-walk mutation would invalidate every
// subsequent `at` this runner applies.
export function applyInsertions(tokens, insertions) {
  if (insertions.length === 0) return tokens;
  let read = tokens.length - 1;
  let ins = insertions.length - 1;
  tokens.length += insertions.length;
  for (let write = tokens.length - 1; ins >= 0; write--) {
    if (counter.on) counter.n++;
    if (read < 0 || insertions[ins].at > read) {
      tokens[write] = insertions[ins--].token;
    } else {
      tokens[write] = tokens[read--];
    }
  }
  return tokens;
}

// Implicit-block insertion (single-liner normalization), the pipeline's
// first INSERTION pass. It mints fresh ids (continuing the tape's sequence)
// for zero-width tokens anchored inside the construct (INDENT at the first
// real body token, OUTDENT at the last real body token's end), with origin
// set to the anchoring real token's id. Ids are the stable identity
// (indices are never stored), so insertion invalidates nothing.
//
// Triggers:
//   - an arrow not followed by INDENT wraps its single-line body
//   - THEN retags to the block's INDENT when it closes an if/unless
//     (or other control/class) head — otherwise THEN stays a token for
//     the loose-`and` operator (`x = get() then print "ok"`)
//   - ELSE followed by neither INDENT nor IF wraps its single-line body
// A body ends at the first depth-0 TERMINATOR, OUTDENT, ELSE, or
// enclosing closer; brackets and INDENT/OUTDENT pairs track depth.
// Wrapped bodies are OPEN blocks on a pending stack while the walk is inside
// them; each block's OUTDENT is recorded when the walk reaches its end
// index. Nesting holds by construction: an inner body's end never passes an
// enclosing pending end (the inner scan meets the same depth-0 stop at
// greater-or-equal depth and fewer unclaimed inline IFs), so pops are
// innermost-first, which is exactly the token order the tape needs at a
// shared boundary.
// THEN introduces a one-line body only when it sits in an if/unless (or
// when/catch/while/for/class) head. Anywhere else it is the loose `and`
// operator and must reach the parser as THEN.
const BODY_THEN_HEADS = new Set(['IF', 'UNLESS', 'WHILE', 'UNTIL', 'WHEN', 'CATCH', 'FOR', 'LOOP', 'CLASS']);
const GROUP_KEY_END = new Set([']', 'STRING_END', 'HEREGEX_END']);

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

  // A body ends at the first depth-0 LINE end (a newline TERMINATOR —
  // semicolon TERMINATORs separate statements INSIDE the body, for
  // every single-line introducer), enclosing closer, an
  // ELSE that is not claimed by a nested inline IF/UNLESS
  // (nested-inline-branch counting), a line-starting `.`/`?.` (a chain
  // line binds the WHOLE single-liner as its receiver, so the body ends
  // before it), an UNCLAIMED depth-0 INDENT (see below), or a comma the
  // body does not own.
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
    const inlineIfs = [];
    let ternary;
    let pendingBlocks = 0;
    // Only lists opened at the body's own depth can claim its commas.
    // An inline body shields the call taking it as an argument from
    // guards inside it (`f if c then x unless d, 3`).
    let call = false, outerCall = false, pair = false;
    for (let j = start; j < tokens.length; j++) {
      if (counter.on) counter.n++;
      const t = tokens[j];
      const k = t.kind;
      if (depth === 0) {
        if (k === 'INDENT' || k === 'WHILE' || k === 'UNTIL' || k === 'FOR') call = false;
        else if (k === 'THEN') {
          if (inlineIfs.at(-1)) outerCall = true;
          call = false;
        } else if (call && (k === '->' || k === '=>' || k === 'TRY')) {
          outerCall = true;
        } else if (k === 'TERMINATOR') {
          call = outerCall = pair = false;
          ternary = null;
        } else if (k === 'TERNARY') {
          // A call in the true arm cannot claim a comma beyond the
          // colon. A call taking the whole ternary still can.
          ternary ??= { claims: new TernaryClaims(), arms: [] };
          ternary.claims.step(k);
          ternary.arms.push({ call, outerCall, pair });
        } else if (k === ':') {
          const prev = tokens[j - 1]?.kind;
          if (ternary?.claims.step(k)) ({ call, outerCall, pair } = ternary.arms.pop());
          else if (prev === 'PROPERTY' || GROUP_KEY_END.has(prev)) pair = true;
        } else if (!call && startsImplicitCall(tokens, j)) call = true;
      }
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
        if (depth === 0 && !call && startsImplicitCall(tokens, j)) call = true;
      } else if (depth === 0 && (k === 'IF' || k === 'UNLESS')) {
        // A postfix guard ends the call. If a THEN supplies a body,
        // restore only the call taking the conditional as an argument,
        // never a call in its condition (`f if check x then 1, 3`).
        inlineIfs.push(call && j > start && (tokens[j - 1].kind === ',' || startsImplicitCall(tokens, j - 1)));
        call = false;
        pendingBlocks++;
      } else if (depth === 0 && BODY_BLOCK_CLAIMERS.has(k)) {
        pendingBlocks++;
      } else if (depth === 0 && k === 'ELSE') {
        if (!inlineIfs.length) return j;
        inlineIfs.pop();
        call = false;
        pendingBlocks++;
      } else if (depth === 0 && (k === 'TERMINATOR' && t.value !== ';')) {
        return j;
      } else if (depth === 0 && (k === '.' || k === '?.') && t.newLine) {
        return j;
      } else if (depth === 0 && k === ',' &&
                 !call && !outerCall && !(pair && looksObjectishAt(tokens, j + 1))) {
        return j;
      }
    }
    return tokens.length;
  };

  const makeBlockToken = (kind, at, origin) => syntheticToken(mintId(), kind, kind, at, at, origin);

  // Measure the body starting at `start`; return its OUTDENT frame for
  // the pending stack. The anchors and origins read the ORIGINAL tape —
  // identical to what a mutating walk would see (already-open blocks
  // contribute only generated tokens, which anchor/origin scans skip).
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

// Postfix `?` and `?!` are callable with a spaced argument. Without
// one, the grammar reads existence and a zero-argument call respectively.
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
  'TERMINATOR', 'THEN', 'ELSE', 'LOOSE_ELSE',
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
// The bracket-nesting vocabulary these passes track: 1 opens a level,
// -1 closes one, and any other kind reads undefined. A null-prototype
// table, because every pass consults it per token and a property read
// costs less than a Set probe. Exported because the retag and layout
// walks in lexer.js track the same nesting; kept here, with its users,
// rather than copied there.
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

// The two token constructors, so every pass mints the same key order. A
// generated token (never a source byte) is anchored at [start, end) and
// tied to the real token it was minted beside.
export const syntheticToken = (id, kind, value, start, end, origin, spaced = false, newLine = false) =>
  ({ id, kind, value, start, end, spaced, newLine, generated: true, origin });
export const sourceToken = (id, kind, value, start, end, spaced, newLine = false) =>
  ({ id, kind, value, start, end, spaced, newLine, generated: false, origin: null });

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

// Both the single-line body and the list stack use this decision.
// `f -1` calls, `f - 1` subtracts.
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
  if (next.kind === '+' || next.kind === '-') {
    const arg = tokens[j + 2];
    return arg != null && !arg.spaced && !arg.newLine;
  }
  return next.kind === '...' && tokens[j + 2] != null && IMPLICIT_CALL_STARTERS.has(tokens[j + 2].kind);
};

// Does the expression starting at j read as a
// `key:` pair? (`@key:`, `token:`, or a balanced bracket group followed
// by `:`.) Shared by implicitBlocks (comma ownership) and
// implicitLists (continuation decisions).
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

// A comma belongs to the innermost list. In `a: f 1, b: 2` that's
// f's call, so b opens a nested object. In `a: 1, b: 2` it's a's
// object, so b continues it. Only the implicit frames can close early
// through the parser's parse-error(t) rule.
const BRACES = new Set(['{', 'PICK_START', 'OPTPICK_START']);
const implicit = (fr) => fr?.kind === 'call' || fr?.kind === 'object';

export function implicitLists(tokens, mintId, opened) {
  const stack = [];
  const insertions = [];
  let closed, needsOrdering = false;
  const ternary = new TernaryClaims();
  let claimedColon = -1;
  let lastReal = null;
  let continuation = null;
  // A header owns the next block at its own depth. Opening a written
  // group suspends the decision; closing it restores it (`def m()`).
  let header = false;
  const top = () => stack.length ? stack[stack.length - 1] : null;

  const open = (at, frame, anchor) => {
    const call = frame.kind === 'call';
    const token = call
      ? syntheticToken(mintId(), 'CALL_START', '(', anchor.start, anchor.start, anchor.id)
      : syntheticToken(mintId(), '{', '{', anchor.start, anchor.start, anchor.id, anchor.spaced, anchor.newLine);
    // All contiguous implicit frames share the outermost options
    // object's boundary. A block, bracket or control head breaks it.
    frame.options = top()?.options ?? (call ? null : stack.length);
    opened.add(token);
    stack.push(frame);
    if (insertions.length && insertions[insertions.length - 1].at > at) needsOrdering = true;
    insertions.push({ at, token });
  };
  const close = (at) => {
    const call = stack.pop().kind === 'call';
    const end = lastReal?.end ?? 0;
    const token = syntheticToken(mintId(), call ? 'CALL_END' : '}', call ? ')' : '}', end, end, lastReal?.id ?? null);
    insertions.push({ at, token });
  };
  const closeLists = (at) => {
    while (implicit(top()) || top()?.kind === 'CONTROL') {
      if (top().kind === 'CONTROL') stack.pop();
      else close(at);
    }
  };
  const leaveLine = () => {
    for (let d = stack.length - 1; d >= 0; d--) {
      const fr = stack[d];
      if (!implicit(fr) && fr.kind !== 'CONTROL') break;
      if (fr.kind === 'object') fr.sameLine = false;
    }
  };

  // A spread in `[x: 1, ...opts]` or `f(x: 1, ...opts)` belongs to
  // the explicit list; in `f x: 1, ...opts` it belongs to the object.
  const continues = (fr, j) => looksObjectishAt(tokens, j) || (fr.spread && tokens[j]?.kind === '...');

  // objectContinues: from j, does the current property list reach
  // a depth-0 TERMINATOR followed by another objectish line (i.e. the
  // multi-line object continues past this point)?
  const objectContinues = (j) => {
    for (let d = 0; j < tokens.length; j++) {
      if (counter.on) counter.n++;
      const k = tokens[j].kind;
      if (NESTING[k] === 1) d++;
      else if (NESTING[k] === -1) {
        if (d === 0) return false;
        d--;
      } else if (k === 'TERMINATOR' && d === 0) {
        return looksObjectishAt(tokens, j + 1);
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
    if (CALL_BLOCKING_HEADS.has(k)) header = true;

    // A control head inside a list owns its block. Postfix FOR
    // wraps the list instead of becoming another value in it.
    if (implicit(top()) && CONTROL_IN_IMPLICIT.has(k) &&
        !(k === 'FOR' && !t.newLine && VALUE_END.has(prev?.kind))) {
      // `try h 1 catch then ...` has one block to protect. A call in
      // the try expression must not make the catch claim a second one.
      if (k === 'CATCH' || k === 'FINALLY') {
        let d = stack.length - 1;
        while (implicit(stack[d])) {
          if (counter.on) counter.n++;
          d--;
        }
        if (stack[d]?.head === 'TRY') continue;
      }
      stack.push({ kind: 'CONTROL', head: k });
      continue;
    }

    if (k === 'INDENT') {
      // `user: source` followed by indented pairs: the call owns the
      // INDENT, and its argument is nested inside the user pair.
      if (!header && IMPLICIT_FUNC.has(prev?.kind) && looksObjectishAt(tokens, i + 1)) {
        open(i, { kind: 'call', at: i }, tokens[i + 1]);
      } else if (!BLOCK_ARG_CARRIERS.has(prev?.kind)) {
        while (implicit(top()) && !(prev?.kind === ':' && top().kind === 'object')) close(i);
      }
      if (top()?.kind === 'CONTROL') stack.pop();
      stack.push({ kind: k, at: i, continuation, header });
      header = false;
      continuation = null;
      ternary.step(k);
      continue;
    }
    if (NESTING[k] === 1) {
      stack.push({ kind: k, at: i, header });
      if (!t.generated) header = false;
      ternary.step(k);
      continue;
    }
    if (NESTING[k] === -1) {
      closeLists(i);
      closed = stack.pop();
      header = closed?.header ?? false;
      ternary.step(k);
      if (k === 'OUTDENT') leaveLine();
      // A closer may itself be callable: `f(1) 2`.
    }

    if (k === 'TERNARY') ternary.step(k);
    if (k === ':') {
      if (ternary.step(k)) {
        claimedColon = i;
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

      // A computed or interpolated key starts at its own opener, not
      // the first argument of the surrounding call (`g x, [k]: 1`).
      let s = GROUP_KEY_END.has(prev.kind) ? (closed?.at ?? i - 1) : i - 1 - bang;
      if (tokens[s - 1]?.kind === '@') s--;
      // A class-member modifier belongs to its pair: the brace opens
      // before it, and the pair after it continues an open object.
      if (tokens[s - 1]?.kind === 'PRIVATE') s--;

      const before = tokens[s - 1];
      const frame = top();
      const firstArg = frame?.kind === 'call' && frame.at === s;
      const startsLine = !firstArg && (s <= 0 || LINE_BREAK_KINDS.has(before?.kind) || Boolean(before?.newLine));
      const inBrace = frame?.kind === 'object' || BRACES.has(frame?.kind) ||
        (frame?.kind === 'INDENT' && (frame.continuation || BRACES.has(stack[stack.length - 2]?.kind)));
      if (inBrace && (startsLine || before?.kind === ',' || BRACES.has(before?.kind) || tokens[s]?.kind === '{')) continue;

      // A key straight after a ternary's ELSE colon (`ok ? a : b : c`)
      // is a second colon on a finished ternary, not an object: it opens
      // none, and the stray `:` rejects at parse. `ok ? a : f k: d`
      // (a call's pairs) and `ok ? a : {b: c}` stay legal.
      if (claimedColon >= 0 && claimedColon === s - 1) continue;

      // The brace is an argument even when the key alone can't start
      // one (`x as T: 1` rejects at the cast, inside the object).
      if (!firstArg && tokens[s].spaced && IMPLICIT_FUNC.has(before?.kind)) {
        open(s, { kind: 'call', at: s }, tokens[s]);
      }
      const spread = top()?.kind !== '[' && top()?.kind !== 'CALL_START';
      open(s, { kind: 'object', at: s, sameLine: true, startsLine, spread }, tokens[s]);
      continue;
    }

    // Logical operators continue the value. A chain on its own line
    // takes the completed list as its receiver. An if-tail ELSE belongs
    // to its block; loose ELSE ends a call but binds into a pair.
    if (IMPLICIT_END.has(k) || ((k === '.' || k === '?.') && t.newLine)) {
      if (k === 'TERMINATOR') {
        header = false;
        ternary.step(k);
        leaveLine();
      }
      while (implicit(top()) || (k === 'TERMINATOR' && top()?.kind === 'CONTROL')) {
        const fr = top();
        if (fr.kind === 'CONTROL') {
          stack.pop();
          continue;
        }
        if (fr.kind === 'call') {
          if (prev?.kind === ',' || (k === 'ELSE' && prev?.kind === 'OUTDENT')) break;
        } else if (k === 'TERMINATOR') {
          if (prev?.kind === ',' || (fr.startsLine && continues(fr, i + 1))) break;
        } else {
          if (!fr.sameLine || prev?.kind === ':' || k === 'ELSE' || k === 'LOOSE_ELSE') break;
          if ((k === 'POST_IF' || k === 'POST_UNLESS') && fr.startsLine && objectContinues(i + 1)) break;
        }
        close(i);
      }
      continue;
    }

    if (k === ',') {
      // A trailing comma + indented pairs continues ONE options
      // object. Each continuation indent points at the same list.
      const list = top()?.kind === 'object' ? top() : top()?.continuation;
      if (list && !continues(list, i + 1) &&
          !(tokens[i + 1]?.kind === 'TERMINATOR' && continues(list, i + 2))) {
        if (tokens[i + 1]?.kind === 'INDENT' && continues(list, i + 2)) {
          continuation = list;
        } else if (top().kind === 'object') {
          // A positional argument after nested pairs leaves the whole
          // options list: `g a: f b: 1, 2` is `g({a: f({b: 1})}, 2)`.
          // A written bracket or block bounds that list.
          const at = tokens[i + 1]?.kind === 'OUTDENT' ? i + 1 : i;
          while (stack.length > list.options) close(at);
        }
      }
      continue;
    }

    if (startsImplicitCall(tokens, i)) open(i + 1, { kind: 'call', at: i + 1 }, tokens[i + 1]);
  }

  if (tokens.length && !tokens[tokens.length - 1].generated) lastReal = tokens[tokens.length - 1];
  closeLists(tokens.length);
  // A computed key can itself contain insertions (`[h 1]: 2`). Its
  // opening brace is discovered last but must precede them. Only such
  // tapes need a stable bucket pass before the backward merge.
  if (needsOrdering) {
    const buckets = [];
    for (const item of insertions) (buckets[item.at] ??= []).push(item);
    insertions.length = 0;
    for (const bucket of buckets) {
      if (counter.on) counter.n++;
      if (bucket) for (const item of bucket) insertions.push(item);
    }
  }
  return applyInsertions(tokens, insertions);
}

export const implicitBlocks = (tokens, mintId) => applyInsertions(tokens, collectBlocks(tokens, mintId));
