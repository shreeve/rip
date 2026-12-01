// classifyCompleteness(source) — the REPL's continue/report decision,
// owned by the lexer+parser (never a bracket-counting heuristic over
// text). Verdicts: complete (parses clean), incomplete (more input
// can complete it), error (no continuation fixes it; the underlying
// positioned CompileError rides along). The structured facts: a lexer
// rejection whose delimiter was still open at end of input is
// incomplete (any other lexer rejection is hard); a parse diagnostic
// got 'end of input' is incomplete; any other diagnostic classifies
// by the single owned probe — an indented continuation line.
import { describe, test, expect } from 'bun:test';
import { classifyCompleteness, CompileError } from '../../src/compiler.js';

const status = (src) => classifyCompleteness(src).status;

describe('incomplete: open delimiters thrown by the lexer', () => {
  test('unclosed call paren', () => expect(status('f(1,')).toBe('incomplete'));
  test('unclosed array bracket', () => expect(status('[1, 2')).toBe('incomplete'));
  test('unclosed object brace', () => expect(status('{a: 1')).toBe('incomplete'));
  test('open heredoc', () => expect(status('"""\nline one')).toBe('incomplete'));
  test('open raw heredoc', () => expect(status("'''\nline one")).toBe('incomplete'));
  test('open interpolation', () => expect(status('"a#{b')).toBe('incomplete'));
});

describe('incomplete: end-of-input parse diagnostics', () => {
  test('dangling binary operator', () => expect(status('x +')).toBe('incomplete'));
  test('dangling reactive declaration', () => expect(status('a := ')).toBe('incomplete'));
  test('bodiless while', () => expect(status('while x')).toBe('incomplete'));
  test('bodiless arrow', () => expect(status('->')).toBe('incomplete'));
  test('bodiless try', () => expect(status('try')).toBe('incomplete'));
  test('dangling else', () => expect(status('if x\n  1\nelse')).toBe('incomplete'));
});

describe('incomplete: bodiless block headers (the POST_IF retag class)', () => {
  test('if with a name condition', () => expect(status('if x')).toBe('incomplete'));
  test('if with a literal condition', () => expect(status('if true')).toBe('incomplete'));
  test('unless', () => expect(status('unless x')).toBe('incomplete'));
  test('a complete line followed by an open one', () => {
    expect(status('x := 5\nif x')).toBe('incomplete');
  });
  test('a bodiless header nested under real indentation', () => {
    expect(status('def f()\n  if x')).toBe('incomplete');
  });
});

describe('complete', () => {
  test('a plain expression', () => expect(status('1 + 2')).toBe('complete'));
  test('a prefix-complete class header', () => expect(status('class Foo')).toBe('complete'));
  test('a reactive declaration', () => expect(status('x := 5')).toBe('complete'));
  test('a multi-line block', () => expect(status('if x\n  1\nelse\n  2')).toBe('complete'));
  test('empty input', () => expect(status('')).toBe('complete'));
});

describe('error: no continuation fixes it', () => {
  test('a doubled assignment reports the positioned diagnostic', () => {
    const r = classifyCompleteness('x = = 3');
    expect(r.status).toBe('error');
    expect(r.error).toBeInstanceOf(CompileError);
    expect(r.error.message).toContain("Unexpected '='");
    expect(r.error.line).toBe(1);
  });

  // `do` takes its function on its own line, so a line break after it
  // can never complete the entry.
  for (const src of ['x = do', 'g do', 'h = ->\n  do']) {
    test(`a trailing do: ${JSON.stringify(src)}`, () => {
      const r = classifyCompleteness(src);
      expect(r.status).toBe('error');
      expect(r.error.message).toContain('`do` invokes a function literal');
    });
  }

  test('an unmatched closer is a lexer hard error', () => {
    const r = classifyCompleteness('f(1))');
    expect(r.status).toBe('error');
    expect(r.error).toBeInstanceOf(CompileError);
    expect(r.error.message).toContain("unmatched ')'");
  });

  test('a mid-input error under a trailing complete line stays an error', () => {
    const r = classifyCompleteness('x = = 3\ny = 1');
    expect(r.status).toBe('error');
  });

  test('a newline-broken single-line string is a hard error', () => {
    // More input can never close it — the string may not contain a
    // newline, so continuation lines cannot help.
    expect(classifyCompleteness('x = "abc\ny = 1').status).toBe('error');
  });

  // The same fact at end of input: a delimiter that closes only on its
  // own line is not waiting for another one, so the REPL reports it at
  // once instead of swallowing the next entry into it.
  for (const [src, message] of [
    ['x = `abc', "unclosed '`' — Rip strings are quote-based"],
    ['x = "abc', 'unterminated string'],
    ["x = 'abc", 'unterminated string'],
    ['x = "a #{b}c', 'unterminated string'],
    ['type T = `a', "unclosed '`' — the template-literal type never closes"],
    ['type T = `a${', "unclosed '${' — the interpolation never closes"],
  ]) {
    test(`a line-bound delimiter open at end of input is a hard error: ${JSON.stringify(src)}`, () => {
      const r = classifyCompleteness(src);
      expect(r.status).toBe('error');
      expect(r.error.message.split('\n')[0]).toEndWith(message);
    });
  }
});

describe('API guard', () => {
  test('a non-string source rejects loudly', () => {
    expect(() => classifyCompleteness(null)).toThrow(/source must be a string/);
  });
});
