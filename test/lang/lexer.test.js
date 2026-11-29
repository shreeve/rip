// Offset-native lexer: span correctness, the loc-freshness contract,
// synthetic-token conventions, trivia retention, and
// call-paren disambiguation.
import { describe, test, expect } from 'bun:test';
import { tokenize, makeParserLexer } from '../../src/lexer.js';
import { identifierRunAt } from '../../src/ident.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageInputs, rowInputs } from '../support/consumer-hashes.js';
import { hashFrontEnd, frontEndFacts, Exact, FRONTEND_FACTS, FRONTEND_MANIFEST } from '../support/frontend-hashes.js';

const kinds = (text) => tokenize(text).tokens.map(t => t.kind);
const values = (text) => tokenize(text).tokens.map(t => t.value);
const spans = (text) => tokenize(text).tokens.map(t => [t.kind, t.start, t.end]);

describe('token spans', () => {
  test('identifierRunAt uses the lexer vocabulary and UTF-16 offsets', () => {
    expect(identifierRunAt('x + Ωmega', 4)).toEqual({ value: 'Ωmega', start: 4, end: 9 });
    expect(identifierRunAt('x + Ωmega', 2)).toBeNull();
  });

  test('simple expression spans', () => {
    expect(spans('x = y + 1')).toEqual([
      ['IDENTIFIER', 0, 1],
      ['=', 2, 3],
      ['IDENTIFIER', 4, 5],
      ['+', 6, 7],
      ['NUMBER', 8, 9],
    ]);
  });

  test('every non-generated token span slices back to its value', () => {
    const text = 'total = obj.compute(3.14, "hi") + f(x)\nif total > 5\n  y = -total\n';
    const { tokens, source } = tokenize(text);
    for (const t of tokens) {
      if (!t.generated) {
        expect(source.slice(t.start, t.end)).toBe(t.value);
      }
    }
  });

  test('astral-plane string literals carry UTF-16 spans', () => {
    const { tokens, source } = tokenize('x = "😀"\ny = 1');
    const str = tokens.find(t => t.kind === 'STRING');
    expect(str.start).toBe(4);
    expect(str.end).toBe(8); // quote + 2-unit emoji + quote
    expect(source.slice(str.start, str.end)).toBe('"😀"');
    const y = tokens.find(t => t.kind === 'IDENTIFIER' && t.value === 'y');
    expect(y.start).toBe(9);
  });
});

describe('loc-freshness contract', () => {
  test('each lex() yields a distinct loc object; mutation cannot alias', () => {
    const lexer = makeParserLexer();
    lexer.setInput('a = b');
    lexer.lex();
    const first = lexer.loc;
    lexer.lex();
    const second = lexer.loc;
    expect(first).not.toBe(second);
    first.start = 999;
    first.end = 999;
    expect(second.start).toBe(2);
    expect(second.end).toBe(3);
  });
});

// origin references stable token IDS, never tape indices.
const byId = (tokens, id) => tokens.find(t => t.id === id);

describe('synthetic tokens', () => {
  test('INDENT/OUTDENT are zero-width, generated, with origin (by ID) at the next real token', () => {
    const { tokens } = tokenize('if x\n  y\nz');
    const indent = tokens.find(t => t.kind === 'INDENT');
    const outdent = tokens.find(t => t.kind === 'OUTDENT');
    expect(indent.start).toBe(indent.end);
    expect(indent.generated).toBe(true);
    expect(byId(tokens, indent.origin).value).toBe('y');
    expect(outdent.start).toBe(outdent.end);
    expect(outdent.generated).toBe(true);
    expect(byId(tokens, outdent.origin).value).toBe('z');
    expect(byId(tokens, outdent.origin).generated).toBe(false);
  });

  // The parser driver closes an implicit call earlier than the layout pass
  // did (parse-error(t)): the tape it returns is the one it read, with the
  // early closer spliced in front of the token and the pass's own gone.
  test('a call the driver closes early leaves the tape the parser read', async () => {
    const { Parser } = await import('../../src/parser.js');
    for (const tolerant of [false, true]) {
      const parser = Parser();
      parser.lexer = makeParserLexer('<probe>', { tolerant });
      const r = parser.parse('x = ok ? f b : c\n', { tolerant });
      expect(r.diagnostics).toEqual([]);
      const kinds = r.tokens.map((t) => t.kind);
      expect(kinds).toEqual(['IDENTIFIER', '=', 'IDENTIFIER', 'TERNARY', 'IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_END', ':', 'IDENTIFIER']);
      const closer = r.tokens[7];
      expect([closer.start, closer.end, closer.generated, byId(r.tokens, closer.origin).value]).toEqual([12, 12, true, 'b']);
      expect(new Set(r.tokens.map((t) => t.id)).size).toBe(r.tokens.length);
    }
  });

  test('stacked OUTDENTs all resolve origin to the first real token of the dedented line', () => {
    const { tokens } = tokenize('if a\n  if b\n    c\nz');
    const outdents = tokens.filter(t => t.kind === 'OUTDENT');
    expect(outdents).toHaveLength(2);
    for (const outdent of outdents) {
      expect(byId(tokens, outdent.origin).value).toBe('z');
      expect(byId(tokens, outdent.origin).generated).toBe(false);
    }
  });

  test('inserted implicit-block tokens carry minted ids and id-based origins', () => {
    const { tokens } = tokenize('f = (x) -> x * 2');
    const maxScanId = Math.max(...tokens.filter(t => !t.generated).map(t => t.id));
    const indent = tokens.find(t => t.kind === 'INDENT');
    const outdent = tokens.find(t => t.kind === 'OUTDENT');
    expect(indent.generated).toBe(true);
    expect(indent.id).toBeGreaterThan(maxScanId); // minted by the insertion pass
    const bodyX = byId(tokens, indent.origin);
    expect([bodyX.value, bodyX.start]).toEqual(['x', 11]); // anchored at the body's first real token
    expect(indent.start).toBe(11);
    expect(indent.end).toBe(11);
    expect(outdent.start).toBe(16); // end of `2`, the last real body token
    expect(outdent.origin).toBeNull(); // nothing follows
    // THEN retags in place: its record (and id) persists as the INDENT.
    const thenCase = tokenize('if a then b');
    const thenIndent = thenCase.tokens.find(t => t.kind === 'INDENT');
    expect(thenIndent.generated).toBe(true);
    expect(byId(thenCase.tokens, thenIndent.origin).value).toBe('b');
  });

  test('OUTDENTs at end of input have no following real token; origin stays null', () => {
    const { tokens } = tokenize('if a\n  b');
    const outdent = tokens.find(t => t.kind === 'OUTDENT');
    expect(outdent.origin).toBeNull();
  });

  test('implicit CALL_START/CALL_END are zero-width generated tokens with minted ids and honest anchors', () => {
    const src = 'f x, y';
    const { tokens } = tokenize(src);
    const maxScanId = Math.max(...tokens.filter(t => !t.generated).map(t => t.id));
    const cs = tokens.find(t => t.kind === 'CALL_START');
    const ce = tokens.find(t => t.kind === 'CALL_END');
    expect(cs.generated).toBe(true);
    expect(cs.id).toBeGreaterThan(maxScanId);
    expect([cs.start, cs.end]).toEqual([2, 2]); // zero-width at the first argument's start
    expect(byId(tokens, cs.origin).value).toBe('x'); // origin = the trigger token
    expect(ce.generated).toBe(true);
    expect([ce.start, ce.end]).toEqual([6, 6]); // zero-width at the last argument's end
    expect(byId(tokens, ce.origin).value).toBe('y'); // origin = last real token before the close
  });

  test('implicit-object braces are zero-width generated tokens with minted ids and honest anchors', () => {
    const src = 'x = a: 1, b: 2';
    const { tokens } = tokenize(src);
    const maxScanId = Math.max(...tokens.filter(t => !t.generated).map(t => t.id));
    const open = tokens.find(t => t.kind === '{');
    const close = tokens.find(t => t.kind === '}');
    expect(open.generated).toBe(true);
    expect(open.id).toBeGreaterThan(maxScanId);
    expect([open.start, open.end]).toEqual([4, 4]); // zero-width at the first key's start
    expect(byId(tokens, open.origin).value).toBe('a'); // origin = the key that triggered it
    expect(close.generated).toBe(true);
    expect([close.start, close.end]).toEqual([14, 14]); // zero-width at the last value's end
    expect(byId(tokens, close.origin).value).toBe('2');
  });

  test('object-in-call: CALL_START anchors through the generated brace to a REAL origin', () => {
    const { tokens } = tokenize('f a: 1');
    const cs = tokens.find(t => t.kind === 'CALL_START');
    const origin = byId(tokens, cs.origin);
    expect(origin.generated).toBe(false);
    expect(origin.value).toBe('a');
  });

  test('indented-object call as an object property value (stash source shape)', () => {
    // v3 cart: `user: source` + indent + `fetch:` stays one outer object
    // with the call wrapping the nested pairs — objects-first must not
    // close the outer object before the call pass inserts CALL_START.
    const src = 'o =\n  a: f\n    x: 1\n  b: 2';
    expect(kinds(src)).toEqual([
      'IDENTIFIER', '=', 'INDENT',
      '{', 'PROPERTY', ':', 'IDENTIFIER', 'CALL_START', 'INDENT',
      '{', 'PROPERTY', ':', 'NUMBER', '}',
      'OUTDENT', 'CALL_END', 'TERMINATOR',
      'PROPERTY', ':', 'NUMBER', '}',
      'OUTDENT',
    ]);
  });

  test('TERMINATOR carries the span of the newline that ended the line', () => {
    const { tokens, source } = tokenize('a = 1\nb = 2');
    const term = tokens.find(t => t.kind === 'TERMINATOR');
    expect(source.slice(term.start, term.end)).toBe('\n');
    expect(term.start).toBe(5);
  });

  test('TERMINATOR span survives intervening comment and blank lines', () => {
    const { tokens, source } = tokenize('a = 1\n# c\n\nb = 2');
    const term = tokens.find(t => t.kind === 'TERMINATOR');
    expect(term.start).toBe(5);
    expect(term.end).toBe(6);
    expect(source.slice(term.start, term.end)).toBe('\n');
  });

  test('open blocks close with OUTDENTs at end of input', () => {
    expect(kinds('if a\n  if b\n    c')).toEqual([
      'IF', 'IDENTIFIER', 'INDENT', 'IF', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT', 'OUTDENT',
    ]);
  });

  test('no TERMINATOR before else', () => {
    expect(kinds('if a\n  b\nelse\n  c')).toEqual([
      'IF', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT', 'ELSE', 'INDENT', 'IDENTIFIER', 'OUTDENT',
    ]);
  });
});

describe('operator and keyword tokens', () => {
  test('operators tokenize longest-match first with correct spans', () => {
    expect(spans('a **= 2')).toEqual([
      ['IDENTIFIER', 0, 1],
      ['COMPOUND_ASSIGN', 2, 5],
      ['NUMBER', 6, 7],
    ]);
    expect(kinds('a ** b')).toEqual(['IDENTIFIER', '**', 'IDENTIFIER']);
    expect(kinds('a ??= b')).toEqual(['IDENTIFIER', 'COMPOUND_ASSIGN', 'IDENTIFIER']);
    expect(kinds('a ?? b && c || d')).toEqual(['IDENTIFIER', '??', 'IDENTIFIER', '&&', 'IDENTIFIER', '||', 'IDENTIFIER']);
    expect(kinds('!a')).toEqual(['UNARY_MATH', 'IDENTIFIER']);
  });

  test("word compound assignments: 'and='/'or=' are COMPOUND_ASSIGN", () => {
    const { tokens } = tokenize('x and= y\nz or= w');
    const andEq = tokens.find(t => t.kind === 'COMPOUND_ASSIGN' && t.value === '&&=');
    expect([andEq.start, andEq.end]).toEqual([2, 6]); // spans `and=`
    const orEq = tokens.find(t => t.kind === 'COMPOUND_ASSIGN' && t.value === '||=');
    expect([orEq.start, orEq.end]).toEqual([11, 14]); // spans `or=`
  });

  test('word aliases carry the operator VALUE with the word span', () => {
    const { tokens } = tokenize('x = a and b or not c');
    const and = tokens.find(t => t.start === 6);
    expect([and.kind, and.value, and.end]).toEqual(['&&', '&&', 9]);
    const or = tokens.find(t => t.start === 12);
    expect([or.kind, or.value, or.end]).toEqual(['||', '||', 14]);
    const not = tokens.find(t => t.start === 15);
    expect([not.kind, not.value, not.end]).toEqual(['UNARY', '!', 18]); // word-not is UNARY; symbol ! is UNARY_MATH
  });

  test('literal keywords tokenize with their kinds', () => {
    expect(kinds('true false null undefined while until')).toEqual([
      'BOOL', 'BOOL', 'NULL', 'UNDEFINED', 'WHILE', 'UNTIL',
    ]);
  });

  test('numeric literals: radix prefixes, separators, BigInt', () => {
    expect(values('x = 0xff')).toEqual(['x', '=', '0xff']);
    expect(values('x = 0b1010')).toEqual(['x', '=', '0b1010']);
    expect(values('x = 0o755')).toEqual(['x', '=', '0o755']);
    expect(values('x = 1_000_000')).toEqual(['x', '=', '1_000_000']);
    expect(values('x = 2.5e-3')).toEqual(['x', '=', '2.5e-3']);
    expect(values('x = 10n')).toEqual(['x', '=', '10n']);
    expect(() => tokenize('x = 0XFF')).toThrow(/radix prefix.*must be lowercase/);
    expect(() => tokenize('x = 089')).toThrow(/must not be prefixed with '0'/);
    expect(() => tokenize('x = 0755')).toThrow(/octal literal.*must be prefixed with '0o'/);
  });

  test('bitwise and shift operators lex', () => {
    expect(kinds('a & b')).toEqual(['IDENTIFIER', '&', 'IDENTIFIER']);
    expect(kinds('a | b')).toEqual(['IDENTIFIER', '|', 'IDENTIFIER']);
    expect(kinds('a ^ b')).toEqual(['IDENTIFIER', '^', 'IDENTIFIER']);
    expect(kinds('a << 2')).toEqual(['IDENTIFIER', 'SHIFT', 'NUMBER']);
    expect(kinds('a >>> 2')).toEqual(['IDENTIFIER', 'SHIFT', 'NUMBER']);
    expect(kinds('a >>>= 2')).toEqual(['IDENTIFIER', 'COMPOUND_ASSIGN', 'NUMBER']);
    expect(kinds('~a')).toEqual(['UNARY_MATH', 'IDENTIFIER']);
  });
});

describe('collection tokens', () => {
  test("unspaced '[' after an indexable token indexes; otherwise array literal", () => {
    expect(kinds('a[0]')).toEqual(['IDENTIFIER', 'INDEX_START', 'NUMBER', 'INDEX_END']);
    // Spaced: an array-literal ARGUMENT of an implicit call.
    expect(kinds('a [0]')).toEqual(['IDENTIFIER', 'CALL_START', '[', 'NUMBER', ']', 'CALL_END']);
    expect(kinds('[1]')).toEqual(['[', 'NUMBER', ']']);
    expect(kinds('f(1)[0]')).toEqual(['IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END', 'INDEX_START', 'NUMBER', 'INDEX_END']);
    expect(kinds('[1][0]')).toEqual(['[', 'NUMBER', ']', 'INDEX_START', 'NUMBER', 'INDEX_END']);
    expect(kinds('"s"[0]')).toEqual(['STRING', 'INDEX_START', 'NUMBER', 'INDEX_END']);
    expect(kinds('a[0](x)')).toEqual(['IDENTIFIER', 'INDEX_START', 'NUMBER', 'INDEX_END', 'CALL_START', 'IDENTIFIER', 'CALL_END']);
  });

  test('braces and pairs tokenize; range dots longest-match before dot', () => {
    expect(kinds('{a: 1}')).toEqual(['{', 'PROPERTY', ':', 'NUMBER', '}']); // key-position identifiers are properties
    expect(spans('a[1..3]')).toEqual([
      ['IDENTIFIER', 0, 1], ['INDEX_START', 1, 2], ['NUMBER', 2, 3],
      ['..', 3, 5], ['NUMBER', 5, 6], ['INDEX_END', 6, 7],
    ]);
    expect(kinds('[1...5]')).toEqual(['[', 'NUMBER', '...', 'NUMBER', ']']);
    expect(kinds('a.b')).toEqual(['IDENTIFIER', '.', 'PROPERTY']);
  });

  test("spaced 'x [0]' is an implicit call with an array-literal argument", async () => {
    const { default: parser } = await import('../../src/parser.js');
    parser.lexer = makeParserLexer();
    const r = parser.parse('x [0]');
    expect(r.diagnostics).toEqual([]);
    expect(JSON.stringify(r.sexpr)).toBe(JSON.stringify(['program', {}, ['call', {}, ['name', {}, 'x'], ['array', {}, ['num', {}, '0']]]]));
  });

  test('mismatched closers fail loudly', () => {
    expect(() => tokenize('a = 1]')).toThrow(/unmatched/);
    expect(() => tokenize('a = 1}')).toThrow(/unmatched/);
    expect(() => tokenize('f(a]')).toThrow(/unmatched/);
    expect(() => tokenize('x = [1, 2')).toThrow(/unclosed/);
    expect(() => tokenize('x = {a: 1')).toThrow(/unclosed/);
  });
});

describe('arrow parameter retagging', () => {
  test('arrow params retag to PARAM_START/PARAM_END (retag-only: indices stable)', () => {
    const before = tokenize('f = (a, b) ->\n  a').tokens;
    expect(before.map(t => t.kind)).toEqual([
      'IDENTIFIER', '=', 'PARAM_START', 'IDENTIFIER', ',', 'IDENTIFIER', 'PARAM_END', '->',
      'INDENT', 'IDENTIFIER', 'OUTDENT',
    ]);
    // Spans are the original paren spans — retagged, not re-lexed.
    const open = before.find(t => t.kind === 'PARAM_START');
    expect([open.start, open.end, open.value]).toEqual([4, 5, '(']);
  });

  test('a call before a bare arrow does NOT retag; the arrow becomes an implicit-call argument', () => {
    expect(kinds('f(a) ->\n  1')).toEqual([
      'IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_END',
      'CALL_START', '->', 'INDENT', 'NUMBER', 'OUTDENT', 'CALL_END',
    ]);
  });

  test('grouping parens not followed by an arrow stay parens', () => {
    expect(kinds('x = (a)')).toEqual(['IDENTIFIER', '=', '(', 'IDENTIFIER', ')']);
  });

  test("'@prop' is a property; spaced '@ name' is an implicit call on this", () => {
    expect(kinds('@count')).toEqual(['@', 'PROPERTY']);
    expect(kinds('@ count')).toEqual(['@', 'CALL_START', 'IDENTIFIER', 'CALL_END']); // this(count)
    expect(kinds('this')).toEqual(['THIS']);
  });

  test("spaced '?' is TERNARY; unspaced '?' is the postfix existence token", () => {
    expect(kinds('a ? b : c')).toEqual(['IDENTIFIER', 'TERNARY', 'IDENTIFIER', ':', 'IDENTIFIER']);
    expect(kinds('a?')).toEqual(['IDENTIFIER', '?']);
    expect(kinds('f(x)?')).toEqual(['IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_END', '?']);
    // With no value before it, an unspaced '?' is nothing.
    expect(() => tokenize('x =? 1')).toThrow(/unspaced '\?' needs a value/);
  });

  test("'?.', '++', '--', '->', '=>' tokenize with correct spans", () => {
    expect(spans('a?.b')).toEqual([
      ['IDENTIFIER', 0, 1], ['?.', 1, 3], ['PROPERTY', 3, 4],
    ]);
    expect(kinds('i++')).toEqual(['IDENTIFIER', '++']);
    expect(kinds('--i')).toEqual(['--', 'IDENTIFIER']);
    expect(kinds('=>')).toEqual(['=>']);
  });
});

describe('the tagPostfixConditionals pass', () => {
  test('postfix IF/UNLESS retag; prefix forms stay (retag-only pass)', () => {
    expect(kinds('b = 1 if a')).toEqual(['IDENTIFIER', '=', 'NUMBER', 'POST_IF', 'IDENTIFIER']);
    expect(kinds('b = 1 unless a')).toEqual(['IDENTIFIER', '=', 'NUMBER', 'POST_UNLESS', 'IDENTIFIER']);
    expect(kinds('if a\n  b')).toEqual(['IF', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT']);
    expect(kinds('unless a\n  b')).toEqual(['UNLESS', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT']);
    // Mid-line prefix if with a block still counts as prefix.
    expect(kinds('x = if a\n  1')).toEqual(['IDENTIFIER', '=', 'IF', 'IDENTIFIER', 'INDENT', 'NUMBER', 'OUTDENT']);
  });

  test("`in`/`of` are FORIN/FOROF after FOR on the line, RELATION elsewhere (the `for` mode frame)", () => {
    expect(kinds('for x in arr\n  x')).toEqual(['FOR', 'IDENTIFIER', 'FORIN', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT']);
    expect(kinds('for k of obj\n  k')).toEqual(['FOR', 'IDENTIFIER', 'FOROF', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT']);
    expect(kinds('x = a in b')).toEqual(['IDENTIFIER', '=', 'IDENTIFIER', 'RELATION', 'IDENTIFIER']);
    // Only the FIRST in/of after FOR is the connector.
    expect(kinds('for x in a in b\n  x')).toEqual(['FOR', 'IDENTIFIER', 'FORIN', 'IDENTIFIER', 'RELATION', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT']);
  });

  test('`when` is WHEN wherever it stands: the grammar tells a switch arm from a guard', () => {
    const tape = tokenize('switch x\n  when 1\n    y\nfor a in b when a\n  a').tokens.map(t => t.kind);
    expect(tape.filter(k => k === 'WHEN').length).toBe(2);
  });

  test('statement keywords carry their word as the token value', () => {
    const { tokens } = tokenize('break\ncontinue\ndebugger');
    const stmts = tokens.filter(t => t.kind === 'STATEMENT').map(t => t.value);
    expect(stmts).toEqual(['break', 'continue', 'debugger']);
  });

  test('catch/finally continue the enclosing try (no TERMINATOR before them)', () => {
    expect(kinds('try\n  a\ncatch e\n  b')).toEqual([
      'TRY', 'INDENT', 'IDENTIFIER', 'OUTDENT', 'CATCH', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', 'OUTDENT',
    ]);
  });
});

describe('the scanner mode stack', () => {
  test('a FOR with no connector on its line ends at the next logical line outside its brackets', () => {
    expect(kinds('f(for)\nz in w')).toEqual(['IDENTIFIER', 'CALL_START', 'FOR', 'CALL_END', 'TERMINATOR', 'IDENTIFIER', 'RELATION', 'IDENTIFIER']);
  });

  test('a module statement\'s contextual words end with its line, outside every bracket', () => {
    // `from` before a string is the module keyword only inside the
    // import or export statement; the next line reads it as a name.
    expect(kinds('import a from "m"\nlog from "s"')).toEqual(['IMPORT', 'IDENTIFIER', 'FROM', 'STRING', 'TERMINATOR', 'IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_START', 'STRING', 'CALL_END', 'CALL_END']);
    expect(kinds('export x = 1\nlog from "s"')).toEqual(['EXPORT', 'IDENTIFIER', '=', 'NUMBER', 'TERMINATOR', 'IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_START', 'STRING', 'CALL_END', 'CALL_END']);
    expect(kinds('import {\n  a\n} from "m"')).toEqual(['IMPORT', '{', 'INDENT', 'IDENTIFIER', 'OUTDENT', '}', 'FROM', 'STRING']);
  });
});

describe('trivia channel', () => {
  test('comments and blank lines are retained with spans, not tokenized', () => {
    const text = '# leading comment\nx = 1\n\ny = 2  # trailing\n';
    const { tokens, trivia, source } = tokenize(text);
    expect(tokens.some(t => t.kind === 'COMMENT')).toBe(false);
    const comments = trivia.filter(t => t.kind === 'comment');
    expect(comments).toHaveLength(2);
    expect(source.slice(comments[0].start, comments[0].end)).toBe('# leading comment');
    expect(source.slice(comments[1].start, comments[1].end)).toBe('# trailing');
    expect(trivia.some(t => t.kind === 'blank')).toBe(true);
  });
});

describe('call-paren disambiguation', () => {
  test("'(' after a callable with no space opens a call", () => {
    expect(kinds('f(1)')).toEqual(['IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END']);
  });

  test("'(' after space or at expression start groups", () => {
    expect(kinds('(1)')).toEqual(['(', 'NUMBER', ')']);
    expect(kinds('x = (1)')).toEqual(['IDENTIFIER', '=', '(', 'NUMBER', ')']);
  });

  test('nested and chained calls pair correctly', () => {
    expect(kinds('f(g(1), (2))')).toEqual([
      'IDENTIFIER', 'CALL_START', 'IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END',
      ',', '(', 'NUMBER', ')', 'CALL_END',
    ]);
    expect(kinds('h()()')).toEqual(['IDENTIFIER', 'CALL_START', 'CALL_END', 'CALL_START', 'CALL_END']);
  });

  test('identifier after dot is a PROPERTY, even for keywords', () => {
    expect(kinds('a.if')).toEqual(['IDENTIFIER', '.', 'PROPERTY']);
  });

  test('a word directly followed by `:` is a PROPERTY key before it is a keyword (colon capture)', () => {
    expect(kinds('x = {when: 1, if: 2, for: 3}')).toEqual([
      'IDENTIFIER', '=', '{', 'PROPERTY', ':', 'NUMBER', ',',
      'PROPERTY', ':', 'NUMBER', ',', 'PROPERTY', ':', 'NUMBER', '}',
    ]);
    expect(kinds('x = {and: 1, break: 2, is: 3}').filter(k => k === 'PROPERTY')).toHaveLength(3);
    // Ternary branches stay guarded; `::`/`:=` never key.
    expect(kinds('x = a ? b: 1')).toEqual(['IDENTIFIER', '=', 'IDENTIFIER', 'TERNARY', 'IDENTIFIER', ':', 'NUMBER']);
  });
});

describe('a dangling member dot ends its line', () => {
  // A trailing '.' continues its line, which is what a member chain
  // wrapped across lines needs. The exception is the shape that cannot
  // be a chain: past the line break, a word followed by ANOTHER word on
  // the same line opens a new construct, and continuing there swallows
  // that construct into the chain. Rip carries a guard TypeScript does
  // not need — `bar baz` IS a property call here, implicit parens making
  // two words a call — so only a line at or above the current indent,
  // outside any bracket, can dangle.
  // The trailing dot is the first '.' in each fixture below. A dot that
  // CONTINUES takes the next line's word as its PROPERTY; a dot left
  // dangling is followed by whatever closes the line instead — which is
  // a TERMINATOR at statement level but a CALL_END first inside a render
  // block's implicit call, so the property is what the check reads.
  const terminated = (text) => {
    const ts = tokenize(text).tokens;
    const i = ts.findIndex((t) => t.kind === '.' || t.kind === '?.');
    return i >= 0 && ts[i + 1]?.kind !== 'PROPERTY';
  };

  test('a word followed by a word at or above the indent dangles', () => {
    for (const text of [
      'x = foo.\n\nexport type T =\n  a?: string\n',   // keyword, keyword
      'x = foo.\n\nexport y = 1\n',                    // keyword, identifier
      'x = foo.\n\nexport def g(n)\n  n\n',
      'x = foo?.\n\nexport y = 1\n',                   // the soft-access spelling too
      // No keyword in sight: two plain identifiers at the statement's own
      // indent. This spelling USED to lower to `foo.bar(baz)`, and it is
      // the one the indent guard decides — narrow that guard and the old
      // reading comes back silently.
      'baz = 1\nx = foo.\nbar baz\n',
    ]) expect(terminated(text), text).toBe(true);
  });

  test('anything a chain can continue with keeps continuing', () => {
    for (const text of [
      'x = foo.\n  bar baz\n',        // the implicit-paren call Rip allows
      'x = foo.\n  bar baz, qux\n',
      'x = foo.\n  bar()\n',          // a word then '(' — never two words
      'x = foo.\n  bar\n',            // a word and nothing after it
      'x = foo.\n  bar.qux baz\n',    // a word then '.'
      'x = foo.\nbar\n',              // same indent, but still one word
    ]) expect(terminated(text), text).toBe(false);
  });

  test('a render block keeps its own reading of a trailing dot', () => {
    // A line-leading identifier is an ELEMENT there, so two words at the
    // same indent are a sibling element and its argument — the shape the
    // dangling test would otherwise claim. The leading-dot rule excludes
    // render blocks for the same reason.
    for (const text of [
      'App = component\n  render\n    div\n      = items.\n      span foo\n',
      'App = component\n  render\n    div\n      = items.\n        map foo\n',
    ]) expect(terminated(text), text).toBe(false);
  });

  test('inside a bracket the indent carries nothing, so nothing dangles', () => {
    // A continuation inside brackets needs no indent, so the indent
    // guard cannot tell one from a new construct — and a bracket is not
    // where a construct begins.
    for (const text of [
      'x = f(foo.\nbar baz)\n',
      'x = f(foo.\n  bar baz)\n',
    ]) expect(terminated(text), text).toBe(false);
  });
});

describe('indentation is a literal prefix (tabs, spaces, consistent mixes)', () => {
  test('tab-indented blocks nest by textual containment', () => {
    expect(kinds('if a\n\tx = 1\n\ty = 2')).toEqual([
      'IF', 'IDENTIFIER', 'INDENT', 'IDENTIFIER', '=', 'NUMBER',
      'TERMINATOR', 'IDENTIFIER', '=', 'NUMBER', 'OUTDENT',
    ]);
    expect(kinds('if a\n\tif b\n\t\tc(1)\n\td(2)')).toEqual([
      'IF', 'IDENTIFIER', 'INDENT', 'IF', 'IDENTIFIER', 'INDENT',
      'IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END', 'OUTDENT', 'TERMINATOR',
      'IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END', 'OUTDENT',
    ]);
  });

  test('a mixed prefix nests when it EXTENDS the enclosing prefix', () => {
    expect(kinds('if a\n\tif b\n\t  c(1)')).toEqual([
      'IF', 'IDENTIFIER', 'INDENT', 'IF', 'IDENTIFIER', 'INDENT',
      'IDENTIFIER', 'CALL_START', 'NUMBER', 'CALL_END', 'OUTDENT', 'OUTDENT',
    ]);
  });

  test('INDENT/OUTDENT anchors are unchanged by how indentation is measured', () => {
    const src = 'if a\n\tx = 1\n';
    const { tokens } = tokenize(src);
    const indent = tokens.find(t => t.kind === 'INDENT');
    const outdent = tokens.find(t => t.kind === 'OUTDENT');
    expect([indent.start, indent.end]).toEqual([6, 6]);   // first real token of the block: `x`
    expect([outdent.start, outdent.end]).toEqual([11, 11]); // end of `1`, the block's last real token
    expect(byId(tokens, indent.origin).value).toBe('x');
  });

  test('inconsistent mixing rejects loudly, naming both prefixes', () => {
    // The classic trap: a tab and spaces that LOOK equal at some
    // editor tab width.
    expect(() => tokenize('if a\n\tif b\n  c 1')).toThrow(/inconsistent indentation: "  " neither extends the enclosing block's "\\t"/);
    expect(() => tokenize('if a\n        x = 1\n\ty = 2')).toThrow(/inconsistent indentation: "\\t"/);
    expect(() => tokenize('if a\n\tif b\n\t\tc 1\n\t    d 2')).toThrow(/inconsistent indentation: "\\t {4}"/);
  });

  test('mid-line tabs are plain whitespace', () => {
    expect(kinds('x =\t1')).toEqual(['IDENTIFIER', '=', 'NUMBER']);
    const { tokens } = tokenize('x =\t1');
    expect(tokens[2].spaced).toBe(true);
  });

  test('class bodies work per indentation style: spaces, tabs, consistent-mixed, CRLF', () => {
    const spaces = 'class A\n  m: -> 1\n  n: -> 2';
    const tabs = 'class A\n\tm: -> 1\n\tn: -> 2';
    const mixed = 'class A\n\t m: -> 1\n\t n: -> 2';
    const expected = kinds(spaces);
    expect(expected[0]).toBe('CLASS');
    expect(kinds(tabs)).toEqual(expected);
    expect(kinds(mixed)).toEqual(expected);
    expect(kinds(spaces.replace(/\n/g, '\r\n'))).toEqual(expected);
  });

  test('destructuring works per indentation style: spaces, tabs, consistent-mixed, CRLF', () => {
    const spaces = 'try\n  f()\ncatch {message}\n  g message';
    const tabs = 'try\n\tf()\ncatch {message}\n\tg message';
    const expected = kinds(spaces);
    expect(expected).toContain('CATCH');
    expect(kinds(tabs)).toEqual(expected);
    expect(kinds(spaces.replace(/\n/g, '\r\n'))).toEqual(expected);
  });

  test('indented implicit objects work per indentation style: spaces, tabs, consistent-mixed', () => {
    // Layout-interacting features get fixtures per indentation
    // style. The token stream must be identical across all three.
    const spaces = 'x =\n  a: 1\n  b: 2';
    const tabs = 'x =\n\ta: 1\n\tb: 2';
    const mixed = 'x =\n\t a: 1\n\t b: 2';
    const expected = kinds(spaces);
    expect(expected).toContain('{');
    expect(expected).toContain('}');
    expect(kinds(tabs)).toEqual(expected);
    expect(kinds(mixed)).toEqual(expected);
    // CRLF twin: identical stream too.
    expect(kinds(spaces.replace(/\n/g, '\r\n'))).toEqual(expected);
  });
});

describe('CRLF line endings', () => {
  test('\\r\\n is one line terminator; TERMINATOR spans both characters', () => {
    const src = 'a = 1\r\nb = 2';
    const { tokens } = tokenize(src);
    const term = tokens.find(t => t.kind === 'TERMINATOR');
    expect([term.start, term.end]).toEqual([5, 7]); // [start of \r, end of \n)
    expect(term.value).toBe('\r\n');
    expect(kinds(src)).toEqual(kinds('a = 1\nb = 2'));
  });

  test('layout across CRLF matches the LF twin; spans stay raw-source offsets', () => {
    const crlf = 'if a\r\n  x = 1\r\ny = 2';
    const lf = 'if a\n  x = 1\ny = 2';
    expect(kinds(crlf)).toEqual(kinds(lf));
    const { tokens } = tokenize(crlf);
    const x = tokens.find(t => t.value === 'x');
    expect(crlf.slice(x.start, x.end)).toBe('x'); // offsets index the RAW source
  });

  test('blank-line and comment trivia spans cover the full \\r\\n', () => {
    const src = 'a = 1\r\n\r\n# note\r\nb = 2';
    const { trivia } = tokenize(src);
    const blank = trivia.find(t => t.kind === 'blank');
    expect(src.slice(blank.start, blank.end)).toBe('\r\n');
    const comment = trivia.find(t => t.kind === 'comment');
    expect(src.slice(comment.start, comment.end)).toBe('# note'); // the \r is line ending, not comment text
  });

  test('heredoc VALUES normalize \\r\\n to \\n; spans stay raw', () => {
    const src = 'x = """\r\n  a\r\n  b\r\n  """';
    const { tokens } = tokenize(src);
    const str = tokens.find(t => t.kind === 'STRING');
    expect(str.value).toBe('`a\nb`');
    expect(src.slice(str.start, str.end)).toBe('"""\r\n  a\r\n  b\r\n  """');
  });

  test('an INTERPOLATED heredoc dedents identically under CRLF and LF', () => {
    // The closer's indentation is read from the closer's own source
    // line, so a CRLF file must dedent exactly as the LF file does —
    // the line-terminator spelling is not part of the baseline.
    const chunks = (src) => tokenize(src).tokens.filter(t => t.kind === 'STRING').map(t => t.value);
    expect(chunks('x = """\r\n  a#{v}b\r\n  c\r\n  """'))
      .toEqual(chunks('x = """\n  a#{v}b\n  c\n  """'));
    expect(chunks('x = """\n  a#{v}b\n  c\n  """')).toEqual(['"a"', '"b\nc"']);
  });

  test('bare \\r (not followed by \\n) rejects loudly', () => {
    expect(() => tokenize('x = 1\ry = 2')).toThrow(/bare carriage return/);
    expect(() => tokenize('x = "a\rb"')).toThrow(/unterminated string/);
  });
});

describe('rejection', () => {

  test('unterminated strings fail loudly', () => {
    expect(() => tokenize('x = "abc')).toThrow(/unterminated string/);
  });

  test('unmatched parens fail loudly', () => {
    expect(() => tokenize('f(1')).toThrow(/unclosed/);
    expect(() => tokenize('f 1)')).toThrow(/unmatched/);
  });

  test('unclosed brackets reject at the OUTERMOST opener with its glyph and span, not at end of input', () => {
    const rejectsAt = (src, glyph, start) => {
      let err = null;
      try { tokenize(src); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.reason).toBe(`unclosed '${glyph}' — never closed by end of input`);
      expect(err.start).toBe(start);
      // The span covers the opener's own glyph — an editor squiggle
      // lands on the bracket, never zero-width.
      expect(err.end).toBe(start + glyph.length);
    };
    rejectsAt('x = 1\ny = f(a, b\nz = 3\n', '(', 11);
    rejectsAt('a = [1, 2\nb = 4\n', '[', 4);
    rejectsAt('o = {a: 1\nc = 5\n', '{', 4);
    rejectsAt('x = "a#{b\n', '#{', 6);
    // Every openBracket site owns its offset — the heregex interp,
    // pick brace, and optional call/index forms open frames at
    // positions the plain forms never exercise.
    rejectsAt('x = ///a#{b\n', '#{', 8);
    rejectsAt('y = o.{a\n', '{', 6);
    rejectsAt('y = a?.(1\n', '(', 7);
    rejectsAt('y = a?.[1\n', '[', 7);
    // Nested unclosed: the outermost opener is the FIRST in source
    // order that never finds its closer — everything still open at
    // EOF nests inside it.
    rejectsAt('y = f(a, [b\n', '(', 5);
    // Inner brackets that DID close never shadow the open outer frame.
    rejectsAt('y = f(g(1), h(2)\nz = 1\n', '(', 5);
  });

  test('inconsistent dedent fails loudly', () => {
    expect(() => tokenize('if a\n    b\n  c')).toThrow(/inconsistent indentation/);
  });

  test('malformed bracket-interior layout fails loudly', () => {
    // A dedent inside a bracket must return to an exact open prefix.
    expect(() => tokenize('x = [\n    1\n  2\n]')).toThrow(/inconsistent indentation/);
    // A dedent can never cross the innermost bracket's indentation
    // floor — the closer must sit at or above the indent its bracket
    // opened at.
    expect(() => tokenize('def f()\n  x = [\n    1\n]')).toThrow(/crosses the enclosing bracket's indentation floor/);
    // A comma-continuation line must sit at an exact open prefix too.
    expect(() => tokenize('f 1, ->\n    2\n  , 3')).toThrow(/inconsistent indentation/);
    // Brackets left open across indentation still fail at end of input.
    expect(() => tokenize('x = [\n  1\n')).toThrow(/unclosed/);
  });

  test('bracket-interior INDENT/OUTDENT anchor inside the construct with resolving origins', () => {
    const src = 'x = [\n  1\n  2\n]';
    const { tokens } = tokenize(src);
    const indent = tokens.find((t) => t.kind === 'INDENT');
    const outdent = tokens.find((t) => t.kind === 'OUTDENT');
    // INDENT: zero-width at the first element; OUTDENT: zero-width at
    // the last element's end — never on the brackets or whitespace.
    expect([indent.start, indent.end]).toEqual([src.indexOf('1'), src.indexOf('1')]);
    expect([outdent.start, outdent.end]).toEqual([src.indexOf('2') + 1, src.indexOf('2') + 1]);
    // Origins resolve to real tokens (the element and the closer).
    const byId = new Map(tokens.map((t) => [t.id, t]));
    expect(byId.get(indent.origin).value).toBe('1');
    expect(byId.get(outdent.origin).value).toBe(']');
    // The separator TERMINATOR carries the newline it stands for.
    const sep = tokens.find((t) => t.kind === 'TERMINATOR');
    expect(src.slice(sep.start, sep.end)).toBe('\n');
  });

  test('unicode identifiers tokenize with UTF-16 spans', () => {
    expect(spans('café = 1')).toEqual([
      ['IDENTIFIER', 0, 4], ['=', 5, 6], ['NUMBER', 7, 8],
    ]);
    // Astral identifiers: the emoji is two UTF-16 units.
    expect(spans('😀x = 2')).toEqual([
      ['IDENTIFIER', 0, 3], ['=', 4, 5], ['NUMBER', 6, 7],
    ]);
  });

  test('interpolation produces the interpolation token shapes with REAL source spans', () => {
    const { tokens } = tokenize('x = "Hello #{who}!"');
    expect(tokens.map(t => t.kind)).toEqual([
      'IDENTIFIER', '=', 'STRING_START', 'STRING', 'INTERPOLATION_START',
      'IDENTIFIER', 'INTERPOLATION_END', 'STRING', 'STRING_END',
    ]);
    const who = tokens.find(t => t.value === 'who');
    expect([who.start, who.end]).toEqual([13, 16]); // honest offsets into the source
    // Escaped \#{ and single-quoted #{ remain literal text.
    const esc = tokenize('x = "a\\#{b}c"').tokens.find(t => t.kind === 'STRING');
    expect(esc.value).toBe('"a\\#{b}c"');
    const single = tokenize("x = 'lit #{a}'").tokens.find(t => t.kind === 'STRING');
    expect(single.value).toBe('"lit #{a}"');
  });
});

describe('large inputs', () => {
  test('rewriteTypes writes back multi-million-token tapes (no argument-spread copy)', async () => {
    // `tokens.push(...out)` would pass every token as a CALL
    // ARGUMENT and overflow the stack past ~1.2M tokens — on
    // ALL input, type-free included. The write-back must be an indexed
    // copy. 2.5M synthetic pass-through tokens exercise exactly that
    // path without paying for a scan.
    const { rewriteTypes } = await import('../../src/types.js');
    const tokens = [];
    for (let i = 0; i < 1_250_000; i++) {
      tokens.push(
        { id: 2 * i, kind: 'IDENTIFIER', value: `v${i}`, start: 0, end: 2, spaced: false, newLine: true, generated: false, origin: null },
        { id: 2 * i + 1, kind: 'TERMINATOR', value: '\n', start: 2, end: 3, spaced: false, newLine: false, generated: true, origin: null },
      );
    }
    let next = tokens.length;
    const out = rewriteTypes(tokens, () => next++, '', () => { throw new Error('unreachable'); });
    expect(out).toBe(tokens); // same array identity — callers hold the reference
    expect(out.length).toBe(2_500_000);
    expect(out[2_499_998].kind).toBe('IDENTIFIER');
  });

  test('tokenize survives a ~1.6M-token program end to end', () => {
    const src = Array.from({ length: 400_000 }, (_, i) => `a${i} = ${i}`).join('\n');
    const { tokens } = tokenize(src);
    expect(tokens.length).toBeGreaterThan(1_500_000);
  });
});

describe('mutation-audit pins — src/types.js', () => {
  test("a '+1' cast type rejects spanning the sign and its number", () => {
    let err = null;
    try { tokenize('r = x as +1'); } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(err.message).toContain("TypeScript has no '+1' type");
    expect(err.start).toBe(9);
    expect(err.end).toBe(11);
  });
});

// Every real token's span, written as the source text it covers and its
// start offset: the side tables key on these, so a token that covers the
// wrong bytes misplaces every mapping and diagnostic built on it.
const realSpans = (src, opts) => tokenize(src, '<t>', opts).tokens
  .filter((t) => !t.generated)
  .map((t) => `${t.end < t.start ? '<reversed>' : src.slice(t.start, t.end)}@${t.start}`)
  .join(' ');

// A rejection's structured span (what an editor squiggles) and reason.
const rejection = (src) => {
  try { tokenize(src, 'f.rip'); } catch (e) { return [e.reason, e.start, e.end]; }
  return null;
};

describe('operator and literal spans', () => {
  test('word arrays: the opener, each word, the gaps between words, the closer', () => {
    expect(realSpans('%w[a b  c]')).toBe('%w[@0 a@3  @4 b@5   @6 c@8 ]@9');
  });

  test('multi-character operators cover exactly their characters', () => {
    expect(realSpans('a >>>= b + c')).toBe('a@0 >>>=@2 b@7 +@9 c@11');
    expect(realSpans('a === b')).toBe('a@0 ===@2 b@6');
    expect(realSpans('a ?= b')).toBe('a@0 ?=@2 b@5');
    expect(realSpans('m = *{a: 1}')).toBe('m@0 =@2 *@4 {@5 a@6 :@7 1@9 }@10');
    expect(realSpans('a & b | c ^ d')).toBe('a@0 &@2 b@4 |@6 c@8 ^@10 d@12');
  });

  test('module stars, yield delegation, and postfix existence cover one character', () => {
    expect(realSpans('import * as ns from "m"')).toBe('import@0 *@7 as@9 ns@12 from@15 "m"@20');
    expect(realSpans('export * from "m"')).toBe('export@0 *@7 from@9 "m"@14');
    expect(realSpans('-> yield* g')).toBe('->@0 yield@3 *@8 g@10');
    expect(realSpans('x = a? @b')).toBe('x@0 =@2 a@4 ?@5 @@7 b@8');
  });

  test('brackets, picks, and interpolation closers cover one character', () => {
    expect(realSpans('f(x)[1]')).toBe('f@0 (@1 x@2 )@3 [@4 1@5 ]@6');
    expect(realSpans('a?.(1)')).toBe('a@0 ?.@1 (@3 1@4 )@5');
    expect(realSpans('a?.[1]')).toBe('a@0 ?.@1 [@3 1@4 ]@5');
    expect(realSpans('o.{a}')).toBe('o@0 {@2 a@3 }@4');
    expect(realSpans('o?.{a}')).toBe('o@0 {@3 a@4 }@5');
    // Keys lex as properties only when the brace sits tight against them.
    expect(kinds('o.{ a }')).toEqual(['IDENTIFIER', 'PICK_START', 'IDENTIFIER', 'PICK_END']);
    expect(kinds('o.{a }')).toEqual(['IDENTIFIER', 'PICK_START', 'PROPERTY', 'PICK_END']);
    expect(kinds('o.{\ta }')).toEqual(['IDENTIFIER', 'PICK_START', 'IDENTIFIER', 'PICK_END']);
    expect(realSpans('x = {a: 1}')).toBe('x@0 =@2 {@4 a@5 :@6 1@8 }@9');
    expect(realSpans('"a#{b}c"')).toBe('"@0 a@1 #{@2 b@4 }@5 c@6 "@7');
  });

  test('prototype access: every minted token covers the two colons', () => {
    expect(realSpans('A::b + c')).toBe('A@0 ::@1 ::@1 ::@1 b@3 +@5 c@7');
    // The soak form widens the existence token over the colons.
    expect(realSpans('a?::b')).toBe('a@0 ?::@1 ::@2 ::@2 b@4');
    const soak = tokenize('a?::b').tokens[1];
    expect([soak.kind, soak.value]).toEqual(['?.', '?.']);
  });
});

describe('rejection spans', () => {
  test('operator rejections cover the offending characters', () => {
    expect(rejection('a !~ b')).toEqual([expect.stringContaining("no '!~' operator"), 2, 4]);
    expect(rejection('x .= 1')).toEqual([expect.stringContaining('`.=` is not an operator'), 2, 4]);
    expect(rejection('f(a)?!')).toEqual([expect.stringContaining("maybe dammit '?!' follows a name"), 4, 6]);
    expect(rejection('a :: b')).toEqual([expect.stringContaining("not '::'"), 2, 4]);
    expect(rejection('a is not b')).toEqual([expect.stringContaining("'is not' compares against a negation"), 2, 8]);
  });

  test('literal rejections point into the literal', () => {
    expect(rejection('x = %w[a b')).toEqual([expect.stringContaining('unclosed %w['), 4, 7]);
    expect(rejection('x = /ab#{c}/')).toEqual([expect.stringContaining('a slash regex does not interpolate'), 7, 9]);
    expect(rejection('x = 0X1F')).toEqual([expect.stringContaining('radix prefix'), 5, 5]);
  });

  test('a direct tokenize() rejection message carries path, line, and column', () => {
    expect(() => tokenize('x = 1\ny !~ z', 'f.rip')).toThrow(/^f\.rip:2:3: Rip has no '!~' operator/);
  });
});

describe('tolerant end-of-input repair', () => {
  const repair = (src) => {
    const { tokens, lexDiagnostics } = tokenize(src, '<t>', { tolerant: true });
    return {
      tape: tokens.map((t) => `${t.kind}@${t.start}${t.generated ? 'g' : ''}`).join(' '),
      diagnostics: lexDiagnostics.map((d) => [d.message, d.start, d.end]),
    };
  };

  test('an empty call or index keeps its argument slot as a zero-width hole', () => {
    expect(repair('add(').tape).toBe('IDENTIFIER@0 CALL_START@3 IDENTIFIER@4g CALL_END@4g');
    expect(repair('items[').tape).toBe('IDENTIFIER@0 INDEX_START@5 IDENTIFIER@6g INDEX_END@6g');
    expect(repair('items[').diagnostics).toEqual([["unclosed '[' — never closed by end of input", 5, 6]]);
  });

  test('a trailing comma keeps its slot; a bare element or empty literal gets none', () => {
    expect(repair('f(a, ').tape).toBe('IDENTIFIER@0 CALL_START@1 IDENTIFIER@2 ,@3 IDENTIFIER@5g CALL_END@5g');
    expect(repair('f(a').tape).toBe('IDENTIFIER@0 CALL_START@1 IDENTIFIER@2 CALL_END@3g');
    expect(repair('items[0').tape).toBe('IDENTIFIER@0 INDEX_START@5 NUMBER@6 INDEX_END@7g');
    expect(repair('x = [').tape).toBe('IDENTIFIER@0 =@2 [@4 ]@5g');
    expect(repair('x = (1').tape).toBe('IDENTIFIER@0 =@2 (@4 NUMBER@5 )@6g');
    expect(repair('o = {a: 1').tape).toBe('IDENTIFIER@0 =@2 {@4 PROPERTY@5 :@6 NUMBER@8 }@9g');
  });

  test('repairs anchor before trailing newlines, LF or CRLF', () => {
    expect(repair('x = [1,\n\n').tape).toBe('IDENTIFIER@0 =@2 [@4 NUMBER@5 ,@6 IDENTIFIER@7g ]@7g');
    expect(repair('x = [1,\r\n').tape).toBe('IDENTIFIER@0 =@2 [@4 NUMBER@5 ,@6 IDENTIFIER@7g ]@7g');
  });

  test('a multiline call keeps its slot inside the argument block', () => {
    expect(repair('f(\n  a,\n').tape).toBe('IDENTIFIER@0 CALL_START@1 INDENT@5g IDENTIFIER@5 ,@6 IDENTIFIER@7g OUTDENT@7g CALL_END@7g');
  });

  test('the hole is a generated, unspaced token with its own id', () => {
    const { tokens } = tokenize('f(a, ', '<t>', { tolerant: true });
    const hole = tokens.find((t) => t.kind === 'IDENTIFIER' && t.value === '');
    expect([hole.spaced, hole.newLine, hole.generated]).toEqual([false, false, true]);
    expect(new Set(tokens.map((t) => t.id)).size).toBe(tokens.length);
  });
});

describe('line starts and trivia', () => {
  const trivia = (src) => tokenize(src).trivia.map((t) => [t.kind, t.start, t.end]);

  test('the first token follows no whitespace, even under leading indentation', () => {
    const first = tokenize('  x').tokens.find((t) => !t.generated);
    expect(first.spaced).toBe(false);
  });

  test('a comment that ends the file stops at the last character', () => {
    expect(trivia('x\n# c')).toEqual([['comment', 2, 5]]);
    expect(trivia('x = 1 # c')).toEqual([['comment', 6, 9]]);
  });

  test('a `#` line back at the render statement\'s own indent is a comment line', () => {
    expect(trivia('Foo = component\n  render\n    div\n      p "a"\n  #note\n')).toEqual([['comment', 47, 52], ['blank', 52, 53]]);
  });

  test('a mid-line comment stops before a CRLF', () => {
    expect(trivia('x = 1 # c\r\ny = 2')).toEqual([['comment', 6, 9]]);
  });

  test('an unclosed block comment rejects over its opener', () => {
    expect(rejection('x = 1\n###\nwords')).toEqual([expect.stringContaining('unclosed `###` block comment'), 6, 9]);
  });

  test('a dollar template tag covers its one character', () => {
    expect(realSpans('sh $"cmd"')).toBe('sh@0 $@3 "cmd"@4');
  });

  test('a tolerant schema rejection records its bare reason and offset', () => {
    const { lexDiagnostics } = tokenize('X = schema :shape\n  name! string\n  greet: str', '<t>', { tolerant: true });
    expect(lexDiagnostics.map((d) => [d.message, d.start, d.end])).toEqual([
      ["schema fields use 'name type' (space, no colon) — got 'greet:'; for methods/computed use 'name: -> body' or 'name: ~> body'", 40, 40],
    ]);
  });
});

describe('template-literal type scanning', () => {
  const alias = (src) => tokenize(`${src}\nw = 1`, 'f.rip').tokens[0].value;

  test('braces and escapes inside a literal or its interpolation are skipped exactly', () => {
    expect(alias('type T = `x${keyof {a: 1}}`')).toBe('type T = `x${keyof {a: 1}}`');
    expect(alias('type T = `x${keyof {}}`')).toBe('type T = `x${keyof {}}`');
    expect(alias('type T = `a\\``')).toBe('type T = `a\\``');
    expect(alias('type T = `a${"x\\""}`')).toBe('type T = `a${"x\\""}`');
  });

  test('an interpolation body is tokenized as type syntax', () => {
    const { tokens, payloads } = tokenize('x: `a${B}c${D}` = 1', 'f.rip');
    expect(payloads.get(tokens[1]).map((t) => `${t.kind} ${t.value}`)).toEqual(['TYPE_TEMPLATE_HEAD `a${', 'IDENTIFIER B', 'TYPE_TEMPLATE_MIDDLE }c${', 'IDENTIFIER D', 'TYPE_TEMPLATE_TAIL }`']);
    expect(rejection('type T = `a${A\\b}`\nw = 1')).toEqual(["cannot tokenize '\\'", 14, 14]);
    expect(rejection('type T = `a${B # c}`\nw = 1')).toEqual(["a template-literal type's '${…}' holds a type, never a comment", 15, 15]);
  });

  test('an escape never steps over a line break', () => {
    expect(rejection('type T = `a\\b\nz`\nw = 1')).toEqual([expect.stringContaining('stays on one line'), 9, 13]);
    expect(rejection('type T = `a${"\\x\nz"}`\nw = 1')).toEqual(['unterminated string', 13, 14]);
  });

  test('rejections point at the literal, the interpolation, or the string', () => {
    expect(rejection('type T = `a${B}\nz = 1')).toEqual([expect.stringContaining('stays on one line'), 9, 15]);
    expect(rejection('type T = `a${B\nz = 1')).toEqual([expect.stringContaining('stays on one line'), 11, 14]);
    expect(rejection('type T = `a${"x"\nz = 1')).toEqual([expect.stringContaining('stays on one line'), 11, 16]);
    expect(rejection('type T = `a${"x')).toEqual(['unterminated string', 13, 14]);
    expect(rejection('type T = `abc')).toEqual([expect.stringContaining('never closes'), 9, 10]);
  });
});

describe('dedent across a bracket floor', () => {
  test('the rejection names the indentation the bracket opened at', () => {
    expect(rejection('if x\n  y = [\n1]')).toEqual(['dedent to "" crosses the enclosing bracket\'s indentation floor "  "', 13, 13]);
  });
});

describe('heregex interpolation spans', () => {
  test('the opener and the interpolation start cover their own characters', () => {
    expect(realSpans('x = ///a#{b}c///')).toBe('x@0 =@2 ///@4 a@7 #{@8 b@10 }@11 c@12 ///@13');
  });
});

describe('scan-time block tokens', () => {
  test('a scanned INDENT or OUTDENT is unspaced and starts no line', () => {
    const blocks = tokenize('if x\n  y\nz').tokens.filter((t) => t.kind === 'INDENT' || t.kind === 'OUTDENT');
    expect(blocks.map((t) => [t.kind, t.spaced, t.newLine])).toEqual([['INDENT', false, false], ['OUTDENT', false, false]]);
  });

  test('a block opened inside a pending ternary starts its own claim level', () => {
    const when = tokenize('x = c ? f\n  when: 1\n: 0').tokens.find((t) => t.value === 'when');
    expect(when.kind).toBe('PROPERTY');
  });

  test('every token id stays unique after the insertion passes', () => {
    const { tokens } = tokenize('f a, b: -> c d');
    expect(new Set(tokens.map((t) => t.id)).size).toBe(tokens.length);
  });

  test('a string opener and an interpolation start cover their own characters', () => {
    expect(realSpans('x = "a#{b}c"')).toBe('x@0 =@2 "@4 a@5 #{@6 b@8 }@9 c@10 "@11');
    expect(realSpans('x = """a#{b}c"""')).toBe('x@0 =@2 """@4 a@7 #{@8 b@10 }@11 c@12 """@13');
  });
});

// The front-end corpus gate: every consumer-corpus program lexes, parses,
// parses tolerantly and classifies to the facts test/corpus/frontend.json
// pins (test/support/frontend-hashes.js says what each hash covers). A
// change that moves a token, a tree, a store row, a repair or a REPL verdict
// is accepted only by `bun run corpus`, after its diff is reviewed
// (`bun scripts/frontend-diff.mjs <ref>` shows each moved program against
// another revision's front end).
describe('the front-end corpus manifest', () => {
  const ROOT = join(import.meta.dir, '../..');
  const manifest = JSON.parse(readFileSync(join(ROOT, FRONTEND_MANIFEST), 'utf8'));

  function report(got, prefix) {
    const pinned = Object.fromEntries(Object.entries(manifest).filter(([k]) => k.startsWith(prefix)));
    const moved = [], missing = [], unpinned = [];
    for (const [k, v] of Object.entries(got)) {
      if (!(k in pinned)) { unpinned.push(k); continue; }
      const facts = FRONTEND_FACTS.filter((f) => v[f] !== pinned[k][f]);
      if (facts.length) moved.push(`${k} [${facts.join(', ')}]`);
    }
    for (const k of Object.keys(pinned)) if (!(k in got)) missing.push(k);
    return [
      moved.length && `front end moved (${moved.length}):\n  ${moved.slice(0, 40).join('\n  ')}`,
      unpinned.length && `not in the manifest (${unpinned.length}):\n  ${unpinned.slice(0, 20).join('\n  ')}`,
      missing.length && `in the manifest but gone (${missing.length}):\n  ${missing.slice(0, 20).join('\n  ')}`,
    ].filter(Boolean).join('\n');
  }

  const HINT = '\n\nReview the moved programs (bun scripts/frontend-diff.mjs <ref>), then accept them with bun run corpus.';

  test('package modules keep the pinned front-end facts', () => {
    const r = report(hashFrontEnd(packageInputs(ROOT)), 'pkg ');
    expect(r, r + HINT).toBe('');
  }, 120_000);

  test('language-suite rows keep the pinned front-end facts', async () => {
    const r = report(hashFrontEnd(await rowInputs(ROOT)), 'row ');
    expect(r, r + HINT).toBe('');
  }, 120_000);

  // The facts must see what JSON would lose, or the gate passes changes it
  // should catch. Each probe changes one thing JSON cannot see, and the facts
  // must change with it.
  test('the facts see what JSON serialization drops', () => {
    const facts = (src) => frontEndFacts(src, 'probe.rip');
    // A schema descriptor's own toJSON returns only its kind; the facts read
    // the fields.
    const a = facts('User = schema :model\n  name! string\n');
    const b = facts('User = schema :model\n  name? string\n');
    expect(a.tokens.join('\n')).not.toBe(b.tokens.join('\n'));
    // A RegExp constraint is a value, not {}.
    const c = facts('User = schema :model\n  name! string, /^a$/\n');
    const d = facts('User = schema :model\n  name! string, /^b$/\n');
    expect(c.tokens.join('\n')).not.toBe(d.tokens.join('\n'));
    // `.parenthesized` is an array property, invisible to JSON.
    const e = facts('x = (f 1)\n');
    const f = facts('x = f 1\n');
    expect(e.tree.at(-1)).toContain('parenthesized:true');
    expect(f.tree.at(-1)).not.toContain('parenthesized');
  });

  // Token ids are minting order: renumbering every id, tape or nested, prints
  // the same text; moving a token does not.
  test('token ids print as labels, never as numbers', () => {
    const tape = (base) => [
      { id: base + 1, kind: 'IDENTIFIER', value: 'f', start: 0, end: 1, origin: null },
      { id: base + 2, kind: 'CALL_START', value: '(', start: 1, end: 1, origin: base + 3 },
      { id: base + 3, kind: 'SCHEMA_BODY', value: { argTokens: [{ id: base + 9, kind: 'NUMBER', start: 2, origin: base + 1 }] }, start: 2, end: 3, origin: null },
    ];
    const print = (t) => { const x = new Exact({ tape: t }); return t.map((tok) => x.text(tok)).join('\n'); };
    expect(print(tape(0))).toBe(print(tape(1_000_000)));
    expect(print(tape(0))).not.toMatch(/id:\d/);
    const moved = tape(0);
    moved[1].origin = 1;
    expect(print(moved)).not.toBe(print(tape(0)));
  });

  // A value reached twice is pinned as shared: copying it instead changes the
  // text, and so does sharing what was distinct.
  test('shared references, -0 and cycles are exact', () => {
    const a = {};
    expect(new Exact().text([a, a])).not.toBe(new Exact().text([{}, {}]));
    expect(new Exact().text(-0)).not.toBe(new Exact().text(0));
    const loop = [];
    loop.push(loop);
    expect(() => new Exact().text(loop)).toThrow('cycle');
  });

  // Comments and blank-line runs are the lexer's trivia channel, which the
  // emitter reads.
  test('the tokens fact pins trivia', () => {
    const a = frontEndFacts('x = 1 # one\n', 'probe.rip');
    const b = frontEndFacts('x = 1 # two\n', 'probe.rip');
    expect(a.tokens.join('\n')).not.toBe(b.tokens.join('\n'));
  });

  // A program that lexes and then fails to parse keeps its tape: the parse
  // error is the tree fact, and the tape is still watched.
  test('a parse that throws keeps its tape', () => {
    const f = frontEndFacts('x unless c else y\n', 'probe.rip');
    expect(f.tokens[0]).not.toBe('<no tape>');
    expect(f.tree[0]).toMatch(/^ERR /);
  });

  // Both faces parse alike, so the tree fact holds one strict parse.
  test('the tree fact holds the strict parse', () => {
    const { tree } = frontEndFacts('x = f 1\n', 'probe.rip');
    expect(tree.filter((l) => l.startsWith('sexpr '))).toHaveLength(1);
    expect(tree.some((l) => l.startsWith('node '))).toBe(true);
  });
});
