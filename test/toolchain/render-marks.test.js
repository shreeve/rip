// The template-mark inventory: every rewrite the render token pass
// (src/render.js) makes is template-only, so each leaves a mark the
// emitter can see, and the emitter rejects that mark wherever the line
// reads a value. A rewrite without a mark could reach JavaScript as a
// quietly different program (the silent-miscompile class), so a new
// rewrite site must name its mark and the language row that pins the
// mark's rejection under a value reading, or say why no value reading
// can reach it — and then add its row here. A count drift in an existing
// row means a site was added, removed, or reshaped: re-audit its mark
// before updating.
//
// This test scans COMPILER SOURCE (never generated output).
import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const src = readFileSync(join(root, 'src/render.js'), 'utf8');
const rows = readdirSync(join(root, 'test/rip')).filter((f) => f.endsWith('.rip'))
  .map((f) => readFileSync(join(root, 'test/rip', f), 'utf8')).join('\n');

// A rewrite site: a line that mints a token, retags or respells one in
// place, splices a joined token, or flags one for a later pass.
const SITE = /\bgen\(|\.(?:kind|value|children|transitionValue) = |tokens\.splice\(|\{ \.\.\.t, kind: /;

// sigs: byte-exact slices of the site lines, each with its count.
// pin: the `fail` row proving the mark rejects under a value reading;
// reason: why no value reading reaches it.
const INVENTORY = [
  { rewrite: 'element children: a block (`div` + block) or a written arrow, minted or flagged as a children arrow',
    mark: 'the CHILDREN terminal, a `children` node',
    sigs: [["emit(gen('CALL_START', '(', t, { at: next.start }));", 1], ["emit(gen('CALL_END', ')', t));", 1],
      ["emit(gen(',', ',', t, { at: next.start }));", 2], ["children: true }));", 1], ["t.children = true;", 1],
      ["emit(gen(',', ',', out[out.length - 1], { at: t.start }));", 1]],
    pin: 'a loop variable heading a chain takes no `->`, naming the call' },
  { rewrite: '`= expr` → TEXT',
    mark: 'the `text` node',
    sigs: [["t.kind = 'TEXT';", 1]],
    reason: 'TEXT is minted only at a line start, and the grammar builds `text` only as a render statement' },
  { rewrite: '`~name` → `__transition__: "name"`, and the comma before same-line content',
    mark: 'the `__transition__` pair key',
    sigs: [["gen('PROPERTY', '__transition__'", 1], ["emit(gen(':', ':', t));", 1], ["next.kind = 'STRING';", 1],
      ['next.value = `"${next.value}"`;', 1], ['next.transitionValue = true;', 1]],
    pin: 'a transition after a value word heading its line rejects' },
  { rewrite: '`value <=> name` → `__bind_value__: name`',
    mark: 'the `__bind_x__` pair key',
    sigs: [['prev.value = `__bind_${prev.value}__`;', 1], ["emit(gen(':', ':', t));", 1]],
    pin: 'a two-way binding after a render local heading its line rejects' },
  { rewrite: '`.card`, `.`, `. key: v` and `.( … )` at a line start → a minted `div`',
    mark: 'a `div` its source span does not spell',
    sigs: [["emit(gen('IDENTIFIER', 'div', t, { spaced: t.spaced, newLine: t.newLine }));", 2],
      ["t = { ...t, kind: 'IDENTIFIER', value: 'div' };", 2]],
    pin: 'a line starting with a dot builds no div over a render local named div' },
  { rewrite: '`.( … )` → a `__clsx` call',
    mark: 'a minted `__clsx`',
    sigs: [["next.kind = 'CALL_START';", 1], ["t.kind = 'CALL_END';", 1], ["emit(gen('PROPERTY', '__clsx', t));", 2],
      ["emit(gen('IDENTIFIER', '__clsx', t, { spaced: t.spaced, newLine: t.newLine }));", 1]],
    pin: 'a dynamic class on a value rejects' },
  { rewrite: "a line head's `.class` chain joins its tight `-` runs",
    mark: 'a class name no identifier spells',
    sigs: [['tokens.splice(j + 1, k - (j + 1), { ...cls, value: name, end: tokens[k - 1].end });', 1]],
    pin: 'a loop variable named like a tag takes no hyphenated class' },
  { rewrite: "an inline branch's custom element (`then sl-icon`) joins its hyphen run",
    mark: 'a hyphenated word',
    sigs: [['tokens.splice(i, j - i, { ...t, value: name, end: tokens[j - 1].end });', 1]],
    reason: 'a hyphenated word is no identifier, so no binding can give it a value reading' },
  { rewrite: 'a listener key (`@sl-change: h`) joins its hyphen run',
    mark: 'a hyphenated `@` key',
    sigs: [['tokens.splice(i + 1, j - (i + 1), { ...next, value: name, end: tokens[j - 1].end });', 1]],
    pin: 'a listener key on a value line rejects' },
  { rewrite: 'a bare component name ending its line → `Counter()`',
    mark: 'the call',
    sigs: [["emit(gen('CALL_START', '(', t));", 1], ["emit(gen('CALL_END', ')', t));", 1]],
    reason: 'a component spelling mounts whatever binds it (a render local holding a component mounts it), so it has no value reading' },
];

describe('template-mark inventory', () => {
  test('every rewrite site in src/render.js is inventoried', () => {
    const sigs = INVENTORY.flatMap((r) => r.sigs.map(([sig]) => sig));
    const unlisted = src.split('\n').map((l) => l.trim()).filter((l) => SITE.test(l) && !sigs.some((s) => l.includes(s)));
    expect(unlisted).toEqual([]);
  });

  test('every inventoried signature occurs exactly its count of times', () => {
    const counts = new Map();
    for (const r of INVENTORY) for (const [sig, n] of r.sigs) counts.set(sig, (counts.get(sig) ?? 0) + n);
    for (const [sig, n] of counts) expect([sig, src.split(sig).length - 1]).toEqual([sig, n]);
  });

  test('every mark names its pinned rejection or why no value reading reaches it', () => {
    for (const r of INVENTORY) {
      if (r.pin === undefined) expect(r.reason.length).toBeGreaterThan(0);
      else expect([r.pin, rows.includes(`fail '${r.pin.replaceAll("'", "\\'")}'`) || rows.includes(`fail "${r.pin}"`)]).toEqual([r.pin, true]);
    }
  });
});
