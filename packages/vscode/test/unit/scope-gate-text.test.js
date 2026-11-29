// The declaration-scope gate reads the compile's own token tape, so the
// gate and the face describe one text: a `__DATA__` payload is not code,
// and a tolerant compile's recovered face is gated like any other.
import { describe, test, expect } from 'bun:test';
import { compile } from '../../../../src/compiler.js';
import { isLocalBindingAt, scopeGateOf } from '../../src/scopes.js';

const gateOf = (source, opts = {}) => {
  const result = compile(source, { path: '/g.rip', face: 'ts', runtimeDelivery: 'inline', ...opts });
  return Array.from(scopeGateOf(result.tokens, source, result, null));
};

describe('the gate reads the compile\'s text', () => {
  test('a __DATA__ payload seeds no binding: an annotation spelled in the payload does not type the code above it', () => {
    const code = 'n = 5\nbad = n.toUpperCase()\nconsole.log bad\n';
    expect(gateOf(code)).toEqual([0, 0, 0, 0]);
    // The same code over a payload that, read as code, would annotate `n`.
    expect(gateOf(code + '__DATA__\nn: number = 1\n')).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test('a payload the lexer would refuse leaves the gate defined: the payload is never lexed', () => {
    const code = 'x = 1\ny = x.bar.baz\nz: number = "s"\n';
    expect(gateOf(code + "__DATA__\nit's payload\n")).toEqual([0, 0, 1, 0, 0, 0]);
  });

  test('a tolerant compile gates its recovered face: an unclosed bracket mid-edit does not throw the file open', () => {
    const closed = 'x: number = 1\nfoo(x)\ny = 5\nz = y.nope()\n';
    const open = 'x: number = 1\nfoo(x\ny = 5\nz = y.nope()\n';
    expect(gateOf(closed)).toEqual([1, 1, 0, 0, 0]);
    const recovered = compile(open, { path: '/g.rip', face: 'ts', runtimeDelivery: 'inline', tolerant: true });
    expect(recovered.parseDiagnostics.length).toBeGreaterThan(0);
    expect(Array.from(scopeGateOf(recovered.tokens, open, recovered, null))).toEqual([1, 1, 0, 0, 0]);
  });
});

// isLocalBindingAt names the bindings only their own file can reference —
// the one class a symbol search may answer while another file is broken.
// Every form it does not know answers false.
describe('a lexical binding no other file can reference', () => {
  const source = [
    'import { q } from "./q.rip"',           // q: an import binding
    'total = q + 1',                          // total: top-level, unexported
    'export shown = total',                   // shown: exported
    'def f(a, b = 2)',                        // f, a, b
    '  [m, n] = a',                           // m: destructured
    '  for x in a',                           // x: loop variable
    '    try m catch e then e',               // e: catch binding
    '  g = (c) -> c',                         // g, c
    'o = {foo: 1}',                           // foo: an object key
    'class K',                                // K
    '  m2: -> @z = 1',                        // m2: a member; z: a property
    'C = component',                          // C
    '  v := 0',                               // v: a component member
    '  render',
    '    div v',
    'hidden = 1',                             // hidden: listed in an export
    'export { hidden }',
  ].join('\n') + '\n';
  const result = compile(source, { path: '/l.rip', face: 'ts', runtimeDelivery: 'inline' });
  const at = (word, nth = 0) => {
    const i = [...source.matchAll(new RegExp(`\\b${word}\\b`, 'g'))][nth].index;
    return isLocalBindingAt(result.stores, source, i, i + word.length);
  };
  test('variables, parameters, loop and catch variables, destructured names, defs and classes', () => {
    for (const word of ['total', 'f', 'a', 'b', 'm', 'x', 'e', 'g', 'c', 'o', 'K', 'C']) expect([word, at(word)]).toEqual([word, true]);
  });
  test('an export, an import, a key, a member, a property, a component member: false', () => {
    for (const word of ['shown', 'hidden', 'q', 'foo', 'm2', 'z', 'v']) expect([word, at(word)]).toEqual([word, false]);
  });
  test('a use, not a declaration: false', () => {
    expect(at('total', 1)).toBe(false);
  });
});
