// Guard: the committed src/parser.js is exactly what the current grammar
// and generator produce. Fails when someone edits parser.js by hand or
// forgets to run `bun run parser` after a grammar change (the regeneration rule).
import { test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Generator } from '../../src/grammar/solar.rip';
import grammar from '../../src/grammar/grammar.rip';

test('committed parser.js is current with grammar.rip + solar.rip', () => {
  const generated = new Generator(structuredClone(grammar)).generate();
  const committed = readFileSync(join(import.meta.dir, '../../src/parser.js'), 'utf8');
  expect(committed).toBe(generated);
});

// The tables ship encoded (run-length parse-table values, positional
// semantic rows); decoding at load must rebuild exactly the generator's
// objects, key order included.
test('shipped parse and semantic tables decode to the generator tables', async () => {
  const gen = new Generator(structuredClone(grammar));
  const { parser } = await import('../../src/parser.js');
  const action = (a) => (Array.isArray(a) ? (a[0] === 1 ? a[1] : a[0] === 2 ? -a[1] : 0) : a);
  const rows = gen.parseTable.map((row) => Object.fromEntries(Object.entries(row).filter(([, a]) => a != null).map(([k, a]) => [k, action(a)])));
  expect(JSON.stringify(parser.parseTable)).toBe(JSON.stringify(rows));
  expect(JSON.stringify(parser.semantics)).toBe(JSON.stringify(gen.semantics));
});

test('a semantic row the positional encoding cannot carry rejects', () => {
  const gen = new Generator(structuredClone(grammar));
  const [id] = Object.keys(gen.semantics);
  gen.semantics[id].roles.push({ name: 'x', grammarRef: 1, childSlot: 0 });
  expect(() => gen.generate()).toThrow(/semantics: a role of shape .* has no positional encoding/);
});
