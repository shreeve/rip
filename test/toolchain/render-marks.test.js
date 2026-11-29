// The template-mark inventory: every rewrite the render token pass
// (src/render.js) makes is template-only, so each leaves a mark the
// emitter can see, and the emitter rejects that mark in every value
// position: a text line, an attribute value (handlers and `class:`
// included), a child component's prop, a loop `key:`, a render condition
// and a loop source. A rewrite without a mark could
// reach JavaScript as a quietly different program (the silent-miscompile
// class), so a new rewrite site must name its mark and the language rows
// that pin the mark's rejection in each value position it can reach, or
// say why no value reading reaches it — and then add its row here. A
// count drift in an existing row means a site was added, removed, or
// reshaped: re-audit its mark before updating.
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
// place, splices a joined token, or flags one for a later pass. (A token
// the pass drops leaves no line to find: there is none today.)
const SITE = /\bgen\(|\.(?:kind|value|children|transitionValue) = |\.splice\(|Object\.assign\(|\{ \.\.\.t, kind: /;

// sigs: byte-exact slices of the site lines, each with its count.
// pins: per value position, the `fail` row proving the mark rejects there
// and a slice of its message; `unreached`: per remaining position, why the
// mark cannot occur there. reason: why no value reading reaches it at all.
const POSITIONS = ['text', 'attribute', 'prop', 'key', 'condition', 'source'];
const DIRECTIVE = 'a template directive has no reading in a value';
const CHILDREN = 'here falls inside a value';
const CLSX = 'sets an element\'s classes, and this line reads a value';
const LINE_START = 'the rewrite applies only to a line head, which no value position holds';
const AFTER_TEXT = (why) => Object.fromEntries(POSITIONS.slice(1).map((pos) => [pos, why]));
const INVENTORY = [
  { rewrite: 'element children: a block (`div` + block) or a written arrow, minted or flagged as a children arrow',
    mark: 'the CHILDREN terminal, a `children` node',
    sigs: [["emit(gen('CALL_START', '(', t, { at: next.start }));", 1], ["emit(gen('CALL_END', ')', t));", 1],
      ["emit(gen(',', ',', t, { at: next.start }));", 2], ["children: true }));", 1], ["t.children = true;", 1],
      ["emit(gen(',', ',', out[out.length - 1], { at: t.start }));", 1]],
    pins: { text: ['a loop variable heading a chain takes no `->`, naming the call', CHILDREN],
      attribute: ['a children block in a value has no reading', CHILDREN], prop: ['a children block in a prop value has no reading', CHILDREN],
      condition: ['a children arrow in a render condition rejects', CHILDREN] },
    unreached: { key: 'an arrow after `key:` reads as a function', source: 'an arrow on a control-flow line reads as a function' } },
  { rewrite: '`= expr` → TEXT',
    mark: 'the `text` node',
    sigs: [["t.kind = 'TEXT';", 1]],
    reason: 'TEXT is minted only at a line start, and the grammar builds `text` only as a render statement' },
  { rewrite: '`~name` → `__transition__: "name"`, and the comma before same-line content',
    mark: 'the `__transition__` pair key',
    sigs: [["gen('PROPERTY', '__transition__'", 1], ["emit(gen(':', ':', t));", 1], ["next.kind = 'STRING';", 1],
      ['next.value = `"${next.value}"`;', 1], ['next.transitionValue = true;', 1]],
    pins: { text: ['a transition after a value word heading its line rejects', DIRECTIVE],
      attribute: ['a transition in an attribute value rejects', DIRECTIVE], prop: ['a transition in a prop value rejects', DIRECTIVE],
      key: ['a transition in a loop key rejects', DIRECTIVE], condition: ['a transition in a render condition rejects', DIRECTIVE] },
    unreached: { source: '`~` in a loop source stands at no element argument, so it stays a bitwise not' } },
  { rewrite: '`value <=> name` → `__bind_value__: name`',
    mark: 'the `__bind_x__` pair key',
    sigs: [['prev.value = `__bind_${prev.value}__`;', 1], ["emit(gen(':', ':', t));", 1]],
    pins: { text: ['a two-way binding after a render local heading its line rejects', DIRECTIVE],
      attribute: ['a two-way binding in an attribute value rejects', DIRECTIVE], prop: ['a two-way binding in a prop value rejects', DIRECTIVE],
      key: ['a two-way binding in a loop key rejects', DIRECTIVE], condition: ['a two-way binding in a render condition rejects', DIRECTIVE],
      source: ['a two-way binding in a loop source rejects', DIRECTIVE] } },
  { rewrite: '`.card`, `.`, `. key: v` and `.( … )` at a line start → a minted `div`',
    mark: 'a `div` its source span does not spell',
    sigs: [["emit(gen('IDENTIFIER', 'div', t, { spaced: t.spaced, newLine: t.newLine }));", 2],
      ["t = { ...t, kind: 'IDENTIFIER', value: 'div' };", 2]],
    pins: { text: ['a line starting with a dot builds no div over a render local named div', 'builds a <div>'] }, unreached: AFTER_TEXT(LINE_START) },
  { rewrite: '`.( … )` → a `__clsx` call',
    mark: 'a minted `__clsx`',
    sigs: [["next.kind = 'CALL_START';", 1], ["t.kind = 'CALL_END';", 1], ["emit(gen('PROPERTY', '__clsx', t));", 2],
      ["emit(gen('IDENTIFIER', '__clsx', t, { spaced: t.spaced, newLine: t.newLine }));", 1]],
    pins: { text: ['a dynamic class on a value rejects', CLSX], attribute: ['a dynamic class on a value in an attribute rejects', CLSX],
      prop: ['a dynamic class on a value in a prop rejects', CLSX], handler: ['a dynamic class on a value in a handler rejects', CLSX],
      key: ['a dynamic class on a value in a loop key rejects', CLSX], condition: ['a dynamic class on a value in a render condition rejects', CLSX],
      source: ['a dynamic class on a value in a loop source rejects', CLSX] } },
  { rewrite: "a line head's `.class` chain joins its tight `-` runs",
    mark: 'a class name no identifier spells',
    sigs: [['tokens.splice(j + 1, k - (j + 1), { ...cls, value: name, end: tokens[k - 1].end });', 1]],
    pins: { text: ['a loop variable named like a tag takes no hyphenated class', 'names no property of it'] }, unreached: AFTER_TEXT(LINE_START) },
  { rewrite: "an inline branch's custom element (`then sl-icon`) joins its hyphen run",
    mark: 'a hyphenated word',
    sigs: [['tokens.splice(i, j - i, { ...t, value: name, end: tokens[j - 1].end });', 1]],
    reason: 'a hyphenated word is no identifier, so no binding can give it a value reading' },
  { rewrite: 'a listener key (`@sl-change: h`) joins its hyphen run',
    mark: 'a hyphenated `@` key',
    sigs: [['tokens.splice(i + 1, j - (i + 1), { ...next, value: name, end: tokens[j - 1].end });', 1]],
    pins: { text: ['a listener key on a value line rejects', '@-keys are only supported in class bodies'] },
    unreached: AFTER_TEXT('inside a value the `@` key is code, so the pass never joins it there') },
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

  test('every mark pins its rejection in each value position it reaches, or says why none', () => {
    const rowText = (name) => {
      const at = Math.max(rows.indexOf(`fail '${name.replaceAll("'", "\\'")}'`), rows.indexOf(`fail "${name}"`));
      return at < 0 ? null : rows.slice(at, rows.indexOf('\n\n', at));
    };
    for (const r of INVENTORY) {
      if (r.pins === undefined) { expect(r.reason.length).toBeGreaterThan(0); continue; }
      for (const pos of POSITIONS) expect([r.rewrite, pos, pos in r.pins || (r.unreached?.[pos]?.length ?? 0) > 0]).toEqual([r.rewrite, pos, true]);
      for (const [name, says] of Object.values(r.pins)) expect([name, rowText(name)?.includes(says)]).toEqual([name, true]);
    }
  });
});
