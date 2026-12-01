// The editor's FEATURES driven over real LSP stdio against the real
// server + tsgo, per-feature acceptance plus the recorded negatives:
//
//   COMPLETIONS: member items land with resolve-lazy detail; scaffolding
//     labels never surface; auto-import edits arrive on resolve as idiomatic
//     Rip in both spellings; staleness respected.
//   DEFINITION: same-doc, cross-file into an UNOPENED dependency, and
//     pass-through into a real .ts sibling.
//   SIGNATURE HELP, SEMANTIC TOKENS, DOCUMENT / WORKSPACE SYMBOLS, DOCUMENT
//     LINKS, REFERENCES (three files, two never opened).
//   RENAME: coincident-span dedup, cross-file edits reach unopened files,
//     out-of-closure files stay untouched, a broken buffer refuses whole.
//     Plus the render loop variables.
//   CODE ACTIONS: source.* actions map their edits onto Rip source; TS
//     directives reach the editor; write-site hover enrichment crosses
//     files; the auto-import quickfix maps its edit onto Rip source.
//
// Same availability guard as the other live suites: dependencies absent →
// skip; the package's `bun run test` preflight turns a missing tsgo into a
// hard failure first (tsgo-broker.test.js owns the loud skip notice).
//
// Every test opens its own server over its own workspace, so the describes
// run CONCURRENT (`bun test` runs a file's tests in series otherwise, and
// this file is one server per test); test:editor sets how many run at once
// (harness.mjs says why).
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCAFFOLD_FAMILIES } from '../../src/translate.js';

// The harness wrapper and fixtures. linkSupport mirrors VS Code: a definition may answer
// LocationLink, and the specifier-origin test depends on it. Identifier
// definitions still answer plain locations either way.
import { tsgoAvailable, inWorkspace as inHarness, decodeSemanticTokens } from './support/harness.mjs';


const inWorkspace = (files, fn) => inHarness(files, fn, {
  prefix: 'rip-feat-',
  capabilities: { workspace: { configuration: true }, textDocument: { definition: { linkSupport: true } } },
});

// Apply LSP TextEdits to a text (bottom-up, so earlier offsets stay valid).
function applyEdits(text, edits) {
  const ls = (() => {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
    return starts;
  })();
  const toOff = ({ line, character }) =>
    line >= ls.length ? text.length : Math.min(ls[line] + character, text.length);
  const ordered = [...edits].sort((a, b) => toOff(b.range.start) - toOff(a.range.start));
  let out = text;
  for (const e of ordered) {
    out = out.slice(0, toOff(e.range.start)) + e.newText + out.slice(toOff(e.range.end));
  }
  return out;
}

// Semantic-token decoding is LSP wire format, shared from the tsgo client

// (`decodeSemanticTokens`) rather than hand-rolled per consumer.
const decodeTokens = decodeSemanticTokens;

const CompletionItemKind = { Field: 5, Property: 10 };

const UTIL = 'export def shout(s: string): string\n  s.toUpperCase()\nexport answer = 42\n';

// Three files around one symbol: util defines `answer`; a and b import
// and use it; app imports a and b (so both join the program unopened).
const THREE_FILES = {
  'util.rip': 'export answer = 42\n',
  'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
  'b.rip': 'import { answer } from "./util.rip"\nexport bb = answer + 2\n',
};
const APP_AB = 'import { aa } from "./a.rip"\nimport { bb } from "./b.rip"\nk = aa + bb\n';

describe.concurrent.skipIf(!tsgoAvailable)('completions', () => {
  // A member ask the face cannot answer runs the dot probe, which swaps the
  // buffer's face document under tsgo. Asks arriving meanwhile wait for the
  // probe to restore: a hover never answers through the probe text, where
  // the lines below the ask sit one statement off.
  test('a completion probe holds tsgo alone: concurrent hovers answer the buffer\'s own face', async () => {
    const good = 'obj = { alpha: 1, beta: "s" }\ncount := 1\nfirst = 10\nsecond = "text"\nconsole.log first, second, count\n';
    const asking = 'obj = { alpha: 1, beta: "s" }\nq = obj.\ncount := 1\nfirst = 10\nsecond = "text"\nconsole.log first, second, count\n';
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', good);
      await api.change('app.rip', asking);
      const hoverText = async (line) => (await api.hover('app.rip', line, 1))?.contents?.value ?? null;
      const alone = [await hoverText(2), await hoverText(3), await hoverText(4)];
      expect(alone[1]).toContain('first: number');
      expect(alone[2]).toContain('second: string');
      for (let round = 0; round < 3; round++) {
        const [completion, ...hovers] = await Promise.all([api.completion('app.rip', 1, 8), hoverText(2), hoverText(3), hoverText(4)]);
        expect(completion.items.map((i) => i.label)).toEqual(expect.arrayContaining(['alpha', 'beta']));
        expect(hovers).toEqual(alone);
      }
    });
  }, 30000);

  test('member completion serves with resolve-lazy detail; scaffolding labels never surface', async () => {
    await inWorkspace({}, async (api) => {
      // A reactive declaration brings the __ runtime into the face —
      // its exports (and the _ref temp family) are compiler territory
      // and must never appear as completion items.
      await api.open('app.rip', 'count := 0\nmsg = "hi"\nk = msg.sub\n');
      const completion = await api.completion('app.rip', 2, 11); // msg.sub‸
      expect(completion.items.length).toBeGreaterThan(0);
      const substring = completion.items.find((i) => i.label === 'substring');
      expect(substring).toBeDefined();
      expect(substring.detail).toBeUndefined(); // detail is resolve-lazy
      const resolved = await api.resolveItem(substring);
      expect(resolved.detail).toContain('substring');

      expect(completion.items.some((i) => i.label.startsWith('__'))).toBe(false);
      expect(completion.items.some((i) => /^_ref\d*$/.test(i.label))).toBe(false);
    });
  }, 30000);

  test('auto-import inserts a NEW idiomatic Rip import line at the top (no semicolon, .rip specifier)', async () => {
    // Auto-import candidates come from the ACTIVE PROGRAM (the demand-driven
    // corollary): util.rip is in the program because a.rip imports it —
    // app.rip itself has no import line yet, which is the point.
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      await api.open('app.rip', 'import { aa } from "./a.rip"\ny = shout\n');
      const completion = await api.completion('app.rip', 1, 9); // shout‸
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      expect(candidate.labelDetails.description).toBe('./util.rip'); // never the mirror's .rip.ts
      const resolved = await api.resolveItem(candidate);
      expect(resolved.additionalTextEdits).toHaveLength(1);
      const edit = resolved.additionalTextEdits[0];
      // A whole new import line, after the existing import block — the
      // between-constructs insertion anchor.
      expect(edit.range.start).toEqual({ line: 1, character: 0 });
      expect(edit.range.end).toEqual({ line: 1, character: 0 });
      expect(edit.newText).toMatch(/^import \{ shout \} from ['"]\.\/util\.rip['"]\n$/);
      expect(edit.newText).not.toContain(';');
      expect(edit.newText).not.toContain('.rip.ts');
    });
  }, 30000);

  test('auto-import MERGES into an existing import clause at the exact brace position', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      const src = 'import { answer } from "./util.rip"\ny = shout\n';
      await api.open('app.rip', src);
      const completion = await api.completion('app.rip', 1, 9);
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      const resolved = await api.resolveItem(candidate);
      expect(resolved.additionalTextEdits).toHaveLength(1);
      const edit = resolved.additionalTextEdits[0];
      // Inside the source import clause, right after `answer` — the
      // verbatim-verified cover-row insertion.
      expect(edit.range.start).toEqual({ line: 0, character: 15 });
      expect(edit.range.end).toEqual({ line: 0, character: 15 });
      expect(edit.newText).toBe(', shout');
    });
  }, 30000);

  test('auto-import never demotes a file-level directive: `# @ts-nocheck` stays first; shebangs pinned alongside', async () => {
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      // The directive suppresses everything (the deliberate violation
      // AND the unresolved `shout` draw nothing).
      const SRC = '# @ts-nocheck\ncount: number = 42\ncount = "nope"\ny = shout\n';
      await api.open('helper.rip', 'import { aa } from "./a.rip"\nk = aa\n'); // pulls util into the program
      await api.open('app.rip', SRC);
      expect(api.diagnostics('app.rip')).toEqual([]);

      const completion = await api.completion('app.rip', 3, 9); // shout‸
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      const resolved = await api.resolveItem(candidate);
      expect(resolved.additionalTextEdits).toHaveLength(1);
      const edit = resolved.additionalTextEdits[0];
      // AFTER the directive line, never at (0,0) — inserting above
      // `# @ts-nocheck` would demote it and resurrect every suppressed
      // error.
      expect(edit.range.start).toEqual({ line: 1, character: 0 });
      expect(edit.range.end).toEqual({ line: 1, character: 0 });

      // Apply the edit: the directive stays first and still governs —
      // the violation stays suppressed with the import in place.
      const lines = SRC.split('\n');
      lines.splice(1, 0, edit.newText.replace(/\n+$/, ''));
      await api.change('app.rip', lines.join('\n'));
      expect(api.diagnostics('app.rip')).toEqual([]);

      // The shebang twin: no directive row, but the insertion anchor
      // must land after the shebang line the same way.
      const SHEBANG = '#!/usr/bin/env bun\ny = shout\n';
      await api.open('run.rip', SHEBANG);
      const completion2 = await api.completion('run.rip', 1, 9);
      const candidate2 = completion2.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate2).toBeDefined();
      const resolved2 = await api.resolveItem(candidate2);
      expect(resolved2.additionalTextEdits[0].range.start).toEqual({ line: 1, character: 0 });
    });
  }, 30000);

  test('auto-import never splits a next-line-attached directive: the insertion hoists ABOVE `# @ts-expect-error` (the attached-directive neighbor rule)', async () => {
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      // The file's FIRST LINE is a next-line-attached directive: it
      // governs the deliberate violation directly beneath. Inserting a
      // new import BETWEEN them would split the pair — TS2578 and the
      // suppressed TS2322 both resurface. The fix inserts ABOVE the
      // directive (the opposite of the nocheck push).
      const SRC = '# @ts-expect-error\ncount: number = "nope"\ny = shout\nconsole.log count, y\n';
      await api.open('helper.rip', 'import { aa } from "./a.rip"\nk = aa\n'); // pulls util into the program
      await api.open('app.rip', SRC);
      // Only the unresolved `shout` reports; the violation is suppressed.
      expect(api.diagnostics('app.rip').map((d) => d.code)).toEqual([2304]);

      const completion = await api.completion('app.rip', 2, 9); // shout‸
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      const resolved = await api.resolveItem(candidate);
      expect(resolved.additionalTextEdits).toHaveLength(1);
      const edit = resolved.additionalTextEdits[0];
      // ABOVE the directive line — never between it and its statement.
      expect(edit.range.start).toEqual({ line: 0, character: 0 });
      expect(edit.range.end).toEqual({ line: 0, character: 0 });

      // Apply it: the directive stays attached to its governed line —
      // the violation stays suppressed, no TS2578, shout resolves.
      // (The split would be visible as errors: 2578 and 2322.)
      await api.change('app.rip', edit.newText + SRC);
      expect(api.diagnostics('app.rip').filter((d) => d.severity === 1)).toEqual([]);
    });
  }, 30000);

  test('the HOIST-FREE flavor: an attached directive whose face row opens the face still hoists (the #67 review round)', async () => {
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      // No declarations anywhere: nothing hoists, so the attached
      // directive's row sits at GENERATED OFFSET 0 — the shape a
      // nocheck test keyed on offset would wrongly exempt. tsgo
      // anchors the import insertion AFTER a leading comment line,
      // exactly between the pair.
      const SRC = '# @ts-expect-error\nconsole.log("x".missing)\nconsole.log(shout("hi"))\n';
      await api.open('helper.rip', 'import { aa } from "./a.rip"\nk = aa\n'); // pulls util into the program
      await api.open('app.rip', SRC);
      expect(api.diagnostics('app.rip').map((d) => d.code)).toEqual([2304]); // only the unresolved shout

      const completion = await api.completion('app.rip', 2, 17); // shout‸
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      const resolved = await api.resolveItem(candidate);
      const edit = resolved.additionalTextEdits[0];
      expect(edit.range.start).toEqual({ line: 0, character: 0 });

      await api.change('app.rip', edit.newText + SRC);
      expect(api.diagnostics('app.rip')).toEqual([]);
    });
  }, 30000);

  test('auto-import never names a module under the mirror\'s __external__ tree: the app runtime\'s internals stay unoffered, its entry stays offered', async () => {
    // A route's gate pulls the app runtime into the program; tsgo then
    // offers every exported type it can reach as an auto-import, the
    // runtime's internal files included — under the mirror's own path.
    await inWorkspace({
      'index.rip': "console.log 'serve'\n",
      'package.json': '{}',
      'app/stash.rip': "export type Todo =\n  id: number\n  label: string\n\ntodos: Todo[] = []\n\nexport stash =\n  todos: todos\n",
    }, async (api) => {
      await api.open('app/routes/page.rip', "export Page = component\n  todos <~ @stash.todos\n  q ~= @router.query.q ?? ''\n  shout ~= q.toUpperCase()\n  n = Number.parseInt('4')\n  render null\n");
      await api.open('app/stash.rip', "export type Todo =\n  id: number\n  label: string\n\ntodos: Todo[] = []\n\nexport stash =\n  todos: todos\n");
      let items = [];
      for (let i = 0; i < 20; i++) {
        const c = await api.completion('app/stash.rip', 1, 13); // id: number‸
        items = Array.isArray(c) ? c : c?.items ?? [];
        if (items.some((it) => it.labelDetails?.description === 'rip/app')) break;
        await api.sleep(200);
      }
      expect(items.some((it) => it.labelDetails?.description === 'rip/app')).toBe(true);
      const leaked = items.filter((it) => /__external__/.test(`${it.labelDetails?.description ?? ''} ${it.detail ?? ''}`));
      expect(leaked.map((it) => it.label)).toEqual([]);
    });
  }, 30000);

  test('the plain-comment control: a first-line ordinary comment does not hoist the insertion anchor', async () => {
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      const SRC = '# just a note about shout\ny = shout\n';
      await api.open('helper.rip', 'import { aa } from "./a.rip"\nk = aa\n');
      await api.open('app.rip', SRC);
      const completion = await api.completion('app.rip', 1, 9); // shout‸
      const candidate = completion.items.find((i) => i.label === 'shout' && i.labelDetails?.description);
      expect(candidate).toBeDefined();
      const resolved = await api.resolveItem(candidate);
      expect(resolved.additionalTextEdits).toHaveLength(1);
      // Comments do not emit and are not directives: the standing
      // between-constructs anchor (below the comment) holds, and the
      // applied edit resolves shout with no new diagnostics.
      expect(resolved.additionalTextEdits[0].range.start).toEqual({ line: 1, character: 0 });
      const lines = SRC.split('\n');
      lines.splice(1, 0, resolved.additionalTextEdits[0].newText.replace(/\n+$/, ''));
      await api.change('app.rip', lines.join('\n'));
      expect(api.diagnostics('app.rip').filter((d) => d.severity === 1)).toEqual([]);
    });
  }, 30000);

  test('staleness: a broken buffer answers null in the changed region, serves at aligned positions', async () => {
    await inWorkspace({}, async (api) => {
      const GOOD = 'msg = "hi"\nk = msg.sub\n';
      await api.open('app.rip', GOOD);
      // Break the compile by INSERTING a line at file start. The breakage
      // must be one the TOLERANT face compile cannot recover — a
      // newline-broken string can never be completed by more input — or
      // the buffer compiles, the face is CURRENT, and the staleness
      // protocol this test guards never engages (an unclosed bracket no
      // longer qualifies: tolerance closes it).
      await api.change('app.rip', 'oops = "broken\n' + GOOD);
      expect(api.diagnostics('app.rip')[0].source).toBe('rip');

      // The inserted (changed) line has no aligned twin: null.
      expect(await api.completion('app.rip', 0, 6)).toBeNull();
      // msg.sub moved down one line; its position aligns and serves.
      const completion = await api.completion('app.rip', 2, 11);
      expect(completion.items.some((i) => i.label === 'substring')).toBe(true);
    });
  }, 30000);

  // An object-literal key completes from the CONTEXTUAL type, whatever
  // context the ask carries. What a declined ask costs here is the
  // whole session, not one answer: the editor opens a suggest session
  // on a trigger character, and one that opens with nothing from this
  // server lives on the editor's own word matches for the rest of the
  // word, every later keystroke refiltering it rather than asking
  // again. The space before an option name is exactly that moment. So
  // `retry` reaching the list is not the contract — reaching it as a
  // PROPERTY, beside its siblings and with no identifier of the
  // surrounding scope for company, is.
  test('an object-literal key completes from the contextual type whatever context the ask carries', async () => {
    const DEP = [
      // Module-private, never exported: no completion in a consumer can
      // legally name these, so their presence would prove an identifier
      // scrape rather than a member request.
      "RETRY_METHODS =! ['GET', 'PUT']",
      'RETRY_LIMIT   =! 2',
      '',
      'type Options =',
      '  prefixUrl?: string',
      '  retry?: number | false | { limit?: number }',
      '  referrer?: string',
      '  referrerPolicy?: string',
      '  redirect?: string',
      '',
      'export def create(options: Options): string',
      '  return options.prefixUrl ?? RETRY_METHODS[RETRY_LIMIT] ?? \'\'',
      '',
    ].join('\n');
    await inWorkspace({ 'dep.rip': DEP }, async (api) => {
      const HEAD = 'import { create } from \'./dep.rip\'\n\n';
      // ‸ marks the cursor; the whole call line varies, because what
      // the face carries at the key depends on what follows it.
      const SPACE = { triggerKind: 2, triggerCharacter: ' ' };
      const INVOKED = { triggerKind: 1 };
      const asks = [
        // Typing the key: bytes sit at or before the cursor.
        ["export api = create({ prefixUrl: '/api', ‸retry: 0 })", SPACE],
        ["export api = create({ prefixUrl: '/api', ret‸retry: 0 })", INVOKED],
        // Asking at an EMPTY key slot — an explicit invoke, the
        // editor's ctrl+space. The emission drops the trailing comma
        // and the slot with it, so no byte of the face stands where
        // the cursor is; the landing comes from the construct instead.
        ["export api = create({ prefixUrl: '/api', ‸ })", INVOKED],
        ["export api = create({ prefixUrl: '/api',‸ })", INVOKED],
        ["export api = create({ prefixUrl: '/api', ‸})", INVOKED],
        // The same slot in a literal with nothing in it yet.
        ['export api = create({ ‸ })', INVOKED],
      ];

      await api.open('use.rip', HEAD + asks[0][0].replace('‸', '') + '\n');
      for (const [marked, context] of asks) {
        const what = marked.slice('export api = create('.length);
        await api.change('use.rip', HEAD + marked.replace('‸', '') + '\n');
        const result = await api.completion('use.rip', 2, marked.indexOf('‸'), context);
        const items = result?.items ?? result ?? [];
        const labels = items.map((i) => i.label.replace(/\?$/, ''));

        // The option the user is reaching for, as a member of the
        // parameter's type — Field or Property, never a Variable the
        // scope happened to offer.
        const retry = items.find((i) => i.label.replace(/\?$/, '') === 'retry');
        expect(retry, `${what}: 'retry' must be offered`).toBeDefined();
        expect([CompletionItemKind.Field, CompletionItemKind.Property],
          `${what}: 'retry' must arrive as a property of the contextual type`).toContain(retry.kind);

        // Its siblings come with it — one lucky label could be a
        // coincidence, a set of them cannot.
        for (const sibling of ['referrer', 'referrerPolicy', 'redirect']) {
          expect(labels, `${what}: '${sibling}' belongs to the same option set`).toContain(sibling);
        }

        // And nothing from the surrounding scope: a member request
        // answers members only.
        expect(items.filter((i) => i.kind !== CompletionItemKind.Field && i.kind !== CompletionItemKind.Property),
          `${what}: an object-literal key answers members only`).toEqual([]);
        for (const secret of ['RETRY_METHODS', 'RETRY_LIMIT']) {
          expect(labels, `${what}: '${secret}' is module-private to the dependency`).not.toContain(secret);
        }
      }

      // The other side of the same rule: the editor is never invited to
      // open a session on the space at all. The space-triggered ask
      // above is the defensive twin — a trigger this server does not
      // advertise is served on its position, never relayed.
      expect(api.capabilities.completionProvider.triggerCharacters).not.toContain(' ');
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('definition', () => {
  test('same-doc definition lands on the Rip declaration', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', 'total = 41\nnext = total + 1\n');
      const defs = await api.definition('app.rip', 1, 9); // total at its read
      expect(defs).toHaveLength(1);
      expect(defs[0].uri).toBe(api.uriOf('app.rip'));
      expect(defs[0].range).toEqual({
        start: { line: 0, character: 0 }, end: { line: 0, character: 5 },
      });
    });
  }, 30000);

  test('cross-file definition reaches an UNOPENED dependency with an exact Rip range', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\ndouble = answer * 2\n');
      const defs = await api.definition('app.rip', 1, 12); // answer at its use
      expect(defs).toHaveLength(1);
      expect(defs[0].uri).toBe(api.uriOf('util.rip')); // the SOURCE, not the mirror
      // `export answer = 42` — line 2, `answer` at chars 7..13.
      expect(defs[0].range).toEqual({
        start: { line: 2, character: 7 }, end: { line: 2, character: 13 },
      });
    });
  }, 30000);

  // The stdlib sits OUTSIDE the workspace, so its face mirrors under
  // __external__ — and a definition answer is only as good as the
  // inverse that spells the mirror back as a source. The stdlib's rel
  // IS its source path, so both the symbol and the specifier must land
  // on the real `.rip`; the sanitized (non-file uri) __external__
  // spellings are the ones with no inverse.
  test('definition crosses into the stdlib, naming the real .rip source', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', 'import { check } from "rip/validate"\nk = check("1", "int")\n');

      const defs = await api.definition('app.rip', 1, 6); // check at its use
      expect(defs).toHaveLength(1);
      expect(defs[0].uri.endsWith('/packages/validate/validate.rip')).toBe(true);
      // The SOURCE, not the mirror face it resolved through.
      expect(defs[0].uri).not.toContain('__external__');
      // An exact Rip range: the answer names the declaration's own span.
      const source = fs.readFileSync(fileURLToPath(defs[0].uri), 'utf8').split('\n');
      const { start, end } = defs[0].range;
      expect(start.line).toBe(end.line);
      expect(source[start.line].slice(start.character, end.character)).toBe('check');

      // The specifier answers the same file, at its start.
      const spec = await api.definition('app.rip', 0, 28);
      expect(spec.length).toBeGreaterThanOrEqual(1);
      expect(spec[0].targetUri.endsWith('/packages/validate/validate.rip')).toBe(true);
    });
  }, 30000);

  // Cmd-hover underlines what the definition answer names as its origin.
  // Left to the editor's word pattern, a specifier like './util.rip'
  // underlines one path segment at a time (words break at '/', '-', '.');
  // TypeScript underlines the whole path. The answer is a LocationLink
  // whose originSelectionRange spans the whole string literal, quotes
  // included — what TypeScript underlines.
  test('definition from inside an import specifier names the whole path as its origin', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nconsole.log answer\n');
      const defs = await api.definition('app.rip', 0, 28); // inside 'util' — one word of the path
      expect(defs.length).toBeGreaterThanOrEqual(1);
      expect(defs[0].targetUri).toBe(api.uriOf('util.rip'));
      // Quotes included — TypeScript underlines the whole string literal.
      expect(defs[0].originSelectionRange).toEqual({
        start: { line: 0, character: 23 }, end: { line: 0, character: 35 },
      });

      // Both quote spellings answer, through different mappings: the
      // single-quoted specifier is the face's own quote style and maps
      // EXACTLY; the double-quoted one above has no verbatim twin (the
      // face normalizes quotes) and rides the specifier-scoped lenient
      // fallback. Same origin either way.
      await api.change('app.rip', "import { answer } from './util.rip'\nconsole.log answer\n");
      const single = await api.definition('app.rip', 0, 28);
      expect(single.length).toBeGreaterThanOrEqual(1);
      expect(single[0].originSelectionRange).toEqual({
        start: { line: 0, character: 23 }, end: { line: 0, character: 35 },
      });
    });
  }, 30000);

  // A specifier answer names the MODULE — by URI, pinned to file start.
  // tsgo reports the target in face coordinates (an empty range at
  // offset 0, or the whole file); a target whose face opens with a
  // synthetic runtime preamble has no source twin for either shape, so
  // a range-mapped answer drops exactly those targets. UTIL above dodges
  // the trap by accident (no helper references, so its face starts with
  // authored bytes) — this target references `p` and does not. Both
  // target states answer: unopened (mirror inversion) and open (the
  // buffer's own uri).
  test('specifier definition reaches a target whose face opens with the runtime preamble — unopened and open', async () => {
    const HELPERS = "export def loud(s: string): string\n  p(s)\n  s.toUpperCase()\n";
    await inWorkspace({ 'helpers.rip': HELPERS }, async (api) => {
      await api.open('app.rip', "import { loud } from './helpers.rip'\nconsole.log(loud('hi'))\n");
      const fileStart = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
      const cold = await api.definition('app.rip', 0, 25); // inside the specifier
      expect(cold.length).toBeGreaterThanOrEqual(1);
      expect(cold[0].targetUri).toBe(api.uriOf('helpers.rip'));
      expect(cold[0].targetSelectionRange).toEqual(fileStart);

      // The open-target branch: the same ask answers the buffer's uri.
      await api.open('helpers.rip', HELPERS);
      const open = await api.definition('app.rip', 0, 25);
      expect(open.length).toBeGreaterThanOrEqual(1);
      expect(open[0].targetUri).toBe(api.uriOf('helpers.rip'));
      expect(open[0].targetSelectionRange).toEqual(fileStart);

      // Type definition at a specifier takes the same module treatment
      // (tsgo answers the module file whole — a span the range map-back
      // cannot serve).
      const typeDef = await api.typeDefinition('app.rip', 0, 25);
      expect(typeDef.length).toBeGreaterThanOrEqual(1);
      expect(typeDef[0].uri).toBe(api.uriOf('helpers.rip'));
      expect(typeDef[0].range).toEqual(fileStart);
    });
  }, 30000);

  // A specifier answer into a REAL TypeScript file keeps tsgo's own
  // range: an ambient `declare module` answer points mid-file at the
  // declaration, which a file-start pin would erase.
  test('specifier definition into an ambient declare module keeps the declaration position', async () => {
    const TYPES = "// ambient module declarations\ndeclare module 'virt' {\n  export const v: number\n}\n";
    await inWorkspace({ 'types.d.ts': TYPES }, async (api) => {
      await api.open('app.rip', "import { v } from 'virt'\nconsole.log(v)\n");
      const defs = await api.definition('app.rip', 0, 20); // inside 'virt'
      expect(defs.length).toBeGreaterThanOrEqual(1);
      expect(defs[0].targetUri).toBe(api.uriOf('types.d.ts'));
      expect(defs[0].targetSelectionRange.start.line).toBe(1);
    });
  }, 30000);

  // The byte verification runs on EVERY ask, cache hits included — and a
  // mismatch HEALS rather than stranding: the canonical face of a closed
  // file is exactly what a re-materialization writes, so the mirror is
  // rewritten. The ask that found the drift refuses — tsgo answered it
  // from the bytes just replaced — and the next ask answers. The two real
  // drift sources are a crash-partial write and a PINNED face outliving
  // its session (an open buffer's refresh writes its pin-annotated face
  // for importers; pins are per-session probe answers, so the pin-less
  // recompile can never reproduce those bytes).
  test('a mirror drifted AFTER the face warmed heals: the ask that finds it refuses, the next one answers', async () => {
    await inWorkspace(THREE_FILES, async (api) => {
      await api.open('app.rip', APP_AB); // pulls a, b, util into the program
      // WARM the mirror face: a cross-file definition into unopened a.rip.
      const defs = await api.definition('app.rip', 2, 5); // aa at its use
      expect(defs).toHaveLength(1);
      expect(defs[0].uri).toBe(api.uriOf('a.rip'));

      // Drift the MIRROR with the source unchanged — a source-hash memo
      // alone would keep serving the stale face.
      const mirror = path.join(api.ws, '.rip', 'editor', 'a.rip.ts');
      const good = fs.readFileSync(mirror, 'utf8');
      fs.writeFileSync(mirror, good + '\n// drifted\n');

      // The next ask detects the drift, re-materializes and refuses; the
      // mirror on disk is the canonical face again, and the ask after
      // answers.
      await expect(api.definition('app.rip', 2, 5)).rejects.toThrow(/^definition refused: the generated file for a\.rip was out of date and has been rebuilt — retry$/);
      expect(fs.readFileSync(mirror, 'utf8')).toBe(good);
      expect(api.logs.some((l) => /re-materialized/.test(l))).toBe(true);
      const healed = await api.definition('app.rip', 2, 5);
      expect(healed).toHaveLength(1);
      expect(healed[0].uri).toBe(api.uriOf('a.rip'));

      // References and rename serve across the healed file too.
      await api.open('util.rip', THREE_FILES['util.rip']);
      const refs = await api.references('util.rip', 0, 10); // answer at its declaration
      expect(refs.some((r) => r.uri === api.uriOf('a.rip'))).toBe(true);
      expect(refs.some((r) => r.uri === api.uriOf('b.rip'))).toBe(true);
    });
  }, 30000);

  // A closed file's SOURCE changing on disk before its watch event arrives
  // drifts its mirror the same way, and tsgo's answer in hand names the old
  // coordinates: mapped through the new face, a rename of `o.total` would
  // edit `count`, which now sits there.
  test('a source changed on disk before its event refuses the rename once, then renames the right name', async () => {
    const models = 'export Order = schema :model\n  total! integer\n';
    const app = "import { Order } from './models.rip'\nf = (o: Order) -> o.total\n";
    await inWorkspace({ 'models.rip': models }, async (api) => {
      await api.open('app.rip', app);
      const use = app.split('\n')[1].indexOf('o.total') + 2;
      const before = await api.rename('app.rip', 1, use, 'amount');
      expect(before.changes[api.uriOf('models.rip')].map((e) => e.range.start)).toEqual([{ line: 1, character: 2 }]);

      fs.writeFileSync(path.join(api.ws, 'models.rip'), 'export Thing = schema :model\n  count! integer\n  other! integer\n\n' + models);
      await expect(api.rename('app.rip', 1, use, 'amount')).rejects.toThrow(/^rename refused: the generated file for models\.rip was out of date/);
      const after = await api.rename('app.rip', 1, use, 'amount');
      expect(after.changes[api.uriOf('models.rip')].map((e) => e.range.start)).toEqual([{ line: 5, character: 2 }]);
    });
  }, 30000);

  // The watch event usually arrives while the rename is in flight: the
  // mirror is rewritten and tsgo told AFTER it answered from the old bytes,
  // so source and mirror agree by the time the answer maps. The tick at
  // which tsgo learned the mirror, not a byte compare, makes it stale.
  test('a rename racing its file\'s watch event never edits the name the old coordinates now name', async () => {
    const models = 'export Order = schema :model\n  total! integer\n';
    const app = "import { Order } from './models.rip'\nf = (o: Order) -> o.total\n";
    const next = 'export Thing = schema :model\n  count! integer\n  other! integer\n\n' + models;
    await inWorkspace({ 'models.rip': models }, async (api) => {
      await api.open('app.rip', app);
      const use = app.split('\n')[1].indexOf('o.total') + 2;
      await api.rename('app.rip', 1, use, 'amount');
      fs.writeFileSync(path.join(api.ws, 'models.rip'), next);
      const racing = api.rename('app.rip', 1, use, 'amount');
      api.watched([['models.rip', 2]]);
      const starts = (edit) => edit.changes[api.uriOf('models.rip')].map((e) => e.range.start);
      const raced = await racing.then(starts, (err) => err.message);
      if (typeof raced === 'string') expect(raced).toMatch(/^rename refused: the generated file for models\.rip/);
      else expect(raced).toEqual([{ line: 5, character: 2 }]);
      expect(starts(await api.rename('app.rip', 1, use, 'amount'))).toEqual([{ line: 5, character: 2 }]);
    });
  }, 30000);

  // A change that leaves the generated code alone (a comment) rewrites
  // nothing, so tsgo learns nothing new and the racing answer still holds.
  test('a comment-only change racing its watch event still answers, at the moved position', async () => {
    const models = 'export Order = schema :model\n  total! integer\n';
    const app = "import { Order } from './models.rip'\nf = (o: Order) -> o.total\n";
    await inWorkspace({ 'models.rip': models }, async (api) => {
      await api.open('app.rip', app);
      const use = app.split('\n')[1].indexOf('o.total') + 2;
      const inModels = (refs) => refs.filter((r) => r.uri === api.uriOf('models.rip')).map((r) => r.range.start);
      expect(inModels(await api.references('app.rip', 1, use))).toEqual([{ line: 1, character: 2 }]);
      fs.writeFileSync(path.join(api.ws, 'models.rip'), '# a note\n' + models);
      const racing = api.references('app.rip', 1, use);
      api.watched([['models.rip', 2]]);
      expect(inModels(await racing)).toEqual([{ line: 2, character: 2 }]);
    });
  }, 30000);

  // Every drifted file an answer touches is rewritten during the one walk,
  // so the request refuses once, naming them all, and the next ask answers.
  test('a request touching several drifted files refuses once, naming each', async () => {
    const files = {
      'util.rip': 'export answer = 42\n',
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
      'b.rip': 'import { answer } from "./util.rip"\nexport bb = answer + 2\n',
      'c.rip': 'import { answer } from "./util.rip"\nexport cc = answer + 3\n',
    };
    await inWorkspace(files, async (api) => {
      await api.open('app.rip', 'import { aa } from "./a.rip"\nimport { bb } from "./b.rip"\nimport { cc } from "./c.rip"\nk = aa + bb + cc\n');
      await api.open('util.rip', files['util.rip']);
      const sites = (refs) => [...new Set(refs.map((r) => r.uri.split('/').pop()))].sort();
      expect(sites(await api.references('util.rip', 0, 8))).toEqual(['a.rip', 'b.rip', 'c.rip', 'util.rip']);
      for (const f of ['a.rip', 'b.rip', 'c.rip']) {
        const mirror = path.join(api.ws, '.rip', 'editor', f + '.ts');
        fs.writeFileSync(mirror, fs.readFileSync(mirror, 'utf8') + '\n// drifted\n');
      }
      await expect(api.references('util.rip', 0, 8)).rejects.toThrow(/^references refused: the generated file for (?=.*a\.rip)(?=.*b\.rip)(?=.*c\.rip)/);
      expect(sites(await api.references('util.rip', 0, 8))).toEqual(['a.rip', 'b.rip', 'c.rip', 'util.rip']);
    });
  }, 30000);

  test('typeDefinition resolves class- and interface-typed values to their Rip declarations', async () => {
    await inWorkspace({
      'shapes.rip': 'export class Point\n  x: number = 0\n  move: (dx: number) ->\n    @x = @x + dx\n',
    }, async (api) => {
      const SRC = [
        'import { Point } from "./shapes.rip"',
        'interface Config',
        '  depth: number',
        'p = Point.new()',
        'cfg: Config = { depth: 1 }',
        'k = cfg',
        'w = p.x',
        '',
      ].join('\n');
      await api.open('app.rip', SRC);

      // A class-typed value at a READ site: its type declaration lives
      // in the UNOPENED shapes.rip (recompile-for-mappings maps it back).
      const classTargets = await api.typeDefinition('app.rip', 6, 4); // p in p.x
      expect(classTargets).toHaveLength(1);
      expect(classTargets[0].uri).toBe(api.uriOf('shapes.rip'));
      expect(classTargets[0].range).toEqual({
        start: { line: 0, character: 13 }, end: { line: 0, character: 18 },
      });

      // An interface-typed value resolves same-doc onto the Rip
      // interface head.
      const ifaceTargets = await api.typeDefinition('app.rip', 5, 4); // cfg at its read
      expect(ifaceTargets).toHaveLength(1);
      expect(ifaceTargets[0].uri).toBe(api.uriOf('app.rip'));
      expect(ifaceTargets[0].range.start.line).toBe(1);

      // A primitive-typed value has no type-declaration site: empty is
      // the honest answer.
      await api.change('app.rip', SRC + 'n = 42\nm = n\n');
      expect(await api.typeDefinition('app.rip', 8, 4)).toEqual([]);
    });
  }, 30000);

  test('a real .ts sibling target passes through untouched', async () => {
    await inWorkspace({ 'helper.ts': 'export const helper = (n: number) => n * 2;\n' }, async (api) => {
      await api.open('app.rip', 'import { helper } from "./helper.ts"\nk = helper(2)\n');
      const defs = await api.definition('app.rip', 1, 6);
      expect(defs).toHaveLength(1);
      expect(defs[0].uri).toBe(api.uriOf('helper.ts')); // the real file, never a mirror
      expect(defs[0].range.start.line).toBe(0);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('signature help', () => {
  test('active parameter indices hold across bodiless overload rows', async () => {
    await inWorkspace({}, async (api) => {
      const src = [
        'def pick(a: number, b: number): number',
        'def pick(a: string, b: string): string',
        'def pick(a, b)',
        '  a',
        'k = pick(1, 2)',
        '',
      ].join('\n');
      await api.open('app.rip', src);
      const help = await api.signatureHelp('app.rip', 4, 12); // inside the second argument
      expect(help).not.toBeNull();
      // Both overload rows arrive (tsgo numbers the list itself).
      expect(help.signatures.length).toBeGreaterThanOrEqual(2);
      const labels = help.signatures.map((s) => s.label);
      expect(labels.some((l) => l.includes('a: number, b: number'))).toBe(true);
      expect(labels.some((l) => l.includes('a: string, b: string'))).toBe(true);
      // The number overload is active (the call passes numbers), on
      // parameter 1 (the cursor sits in the second argument).
      const active = help.signatures[help.activeSignature ?? 0];
      expect(active.label).toContain('a: number');
      expect(active.activeParameter ?? help.activeParameter).toBe(1);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('semantic tokens', () => {
  const SRC = [
    'interface Point',
    '  x: number',
    'p: Point = { x: 1 }',
    'k = p.x',
    '',
  ].join('\n');

  test('tokens land on Rip spans — annotation tokens map, hoist duplicates dedup', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', SRC);
      const legend = api.capabilities.semanticTokensProvider.legend;
      const result = await api.semanticTokens('app.rip');
      const tokens = decodeTokens(result.data, legend);
      expect(tokens.length).toBeGreaterThan(0);

      // The interface declaration's name token, on Rip source.
      expect(tokens.some((t) => t.line === 0 && t.character === 10 && t.length === 5 && t.type === 'interface')).toBe(true);
      // The ANNOTATION's type token (`p: Point`) — the face marks
      // annotation bytes exact, so the token has a real Rip span.
      expect(tokens.some((t) => t.line === 2 && t.character === 3 && t.length === 5 && t.type === 'interface')).toBe(true);
      // The hoist line duplicates `p` and `k` in generated space; the
      // mapped tokens DEDUP — no two tokens share a source position.
      const seen = new Set();
      for (const t of tokens) {
        const key = `${t.line}:${t.character}:${t.length}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    });
  }, 30000);

  test('range requests answer exactly the requested Rip range', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', SRC);
      const legend = api.capabilities.semanticTokensProvider.legend;
      const range = { start: { line: 3, character: 0 }, end: { line: 4, character: 0 } };
      const result = await api.semanticTokensRange('app.rip', range);
      const tokens = decodeTokens(result.data, legend);
      expect(tokens.length).toBeGreaterThan(0);
      for (const t of tokens) expect(t.line).toBe(3);
      // And strictly fewer than the full document's tokens.
      const full = decodeTokens((await api.semanticTokens('app.rip')).data, legend);
      expect(tokens.length).toBeLessThan(full.length);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('document and workspace symbols', () => {
  test('the outline lands on Rip spans: hierarchy kept, hoist manifestations deduped, scaffolding dropped', async () => {
    await inWorkspace({}, async (api) => {
      const SRC = [
        'class Greeter',                    // 0
        '  name: string = "hi"',            // 1
        '  greet: (who: string): string ->', // 2
        '    who',                           // 3
        'count: number = 42',                // 4
        'tick := 0',                         // 5 (reactive: injects __ runtime scaffolding)
        '',
      ].join('\n');
      await api.open('app.rip', SRC);
      const symbols = await api.documentSymbol('app.rip');
      const names = symbols.map((s) => s.name);

      // The class, at its Rip site, with its members as children.
      const greeter = symbols.find((s) => s.name === 'Greeter');
      expect(greeter).toBeDefined();
      expect(greeter.selectionRange).toEqual({
        start: { line: 0, character: 6 }, end: { line: 0, character: 13 },
      });
      expect(greeter.range.start.line).toBe(0);
      const memberNames = greeter.children.map((c) => c.name);
      expect(memberNames).toContain('name');
      expect(memberNames).toContain('greet');
      const nameField = greeter.children.find((c) => c.name === 'name');
      expect(nameField.selectionRange.start).toEqual({ line: 1, character: 2 });

      // The typed declaration hoists (let line + assignment): one
      // symbol, positioned at the Rip declaration.
      expect(names.filter((n) => n === 'count')).toHaveLength(1);
      const count = symbols.find((s) => s.name === 'count');
      expect(count.selectionRange).toEqual({
        start: { line: 4, character: 0 }, end: { line: 4, character: 5 },
      });

      // The reactive's injected __ runtime never surfaces as symbols.
      expect(names.some((n) => n.startsWith('__'))).toBe(false);
      for (const s of symbols) {
        expect(s.children.every((c) => !c.name.startsWith('__'))).toBe(true);
      }
    });
  }, 30000);

  test('the outline answers the request that arrives before the first compile', async () => {
    await inWorkspace({}, async (api) => {
      api.openNoWait('cold.rip', 'class Greeter\n  greet: (who: string): string ->\n    who\ncount: number = 42\n');
      // The editor asks once on open and caches; a null here is an
      // outline that stays empty for the life of the buffer version.
      const symbols = await api.documentSymbol('cold.rip');
      expect(symbols).not.toBeNull();
      expect(symbols.map((s) => s.name).sort()).toEqual(['Greeter', 'count']);
    });
  }, 30000);

  test('document links answer the request that arrives before the first compile', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      api.openNoWait('cold-links.rip', '# see ./util.rip for the answer\nx = 1\n');
      const links = await api.documentLink('cold-links.rip');
      expect(links).not.toBeNull();
      expect(links).toHaveLength(1);
      expect(links[0].target).toBe(api.uriOf('util.rip'));
    });
  }, 30000);

  test('workspace symbols reach unopened closure members with Rip positions', async () => {
    await inWorkspace({
      'util.rip': UTIL,
      'a.rip': 'import { answer } from "./util.rip"\nexport aa = answer + 1\n',
    }, async (api) => {
      await api.open('app.rip', 'import { aa } from "./a.rip"\nk = aa\n');
      const symbols = await api.workspaceSymbol('shout');
      // `shout` is declared in util.rip — in the program via a.rip,
      // never opened; the location lands on the Rip declaration.
      const shout = symbols.find((s) => s.name === 'shout' && s.location.uri === api.uriOf('util.rip'));
      expect(shout).toBeDefined();
      expect(shout.location.range.start).toEqual({ line: 0, character: 11 }); // export def shout(
      expect(symbols.every((s) => !s.location.uri.includes('.rip.ts'))).toBe(true);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('document links (the trivia channel serves)', () => {
  test('relative paths in COMMENTS linkify; strings that look like paths and missing files do not', async () => {
    await inWorkspace({
      'NOTES.md': '# notes\n<a id="setup"></a>\nsetup here\n',
      'docs/guide.md': '## 1. intro\n',
    }, async (api) => {
      const SRC = [
        '# see ./NOTES.md#setup for the walkthrough',   // 0: links, with anchor
        'p = "./NOTES.md"',                              // 1: a STRING, not a comment — no link
        'k = p',                                         // 2
        '# ./docs/guide.md and ./missing.md',            // 3: one real, one absent
        '',
      ].join('\n');
      await api.open('app.rip', SRC);
      const links = await api.documentLink('app.rip');
      expect(links).toHaveLength(2);

      // The anchored link: range on the comment's path bytes, target
      // carrying the resolved line fragment (the id="setup" anchor
      // sits on line 2 of NOTES.md).
      expect(links[0].range).toEqual({
        start: { line: 0, character: 6 }, end: { line: 0, character: 22 },
      });
      expect(links[0].target).toBe(api.uriOf('NOTES.md') + '#L2');
      expect(links[0].tooltip).toBe('Open ./NOTES.md#setup');

      // The second comment: only the existing file linkifies.
      expect(links[1].range.start.line).toBe(3);
      expect(links[1].target).toBe(api.uriOf('docs/guide.md'));

      // The string on line 1 produced nothing — links come from the
      // compiler's trivia channel, never from scanning code lines.
      expect(links.some((l) => l.range.start.line === 1)).toBe(false);
    });
  }, 30000);
});


describe.concurrent.skipIf(!tsgoAvailable)('references', () => {
  test('a reference list spans three files, two of them never opened', async () => {
    await inWorkspace(THREE_FILES, async (api) => {
      await api.open('app.rip', APP_AB); // pulls a, b, util into the program
      await api.open('util.rip', THREE_FILES['util.rip']);
      const refs = await api.references('util.rip', 0, 10); // `answer` at its declaration
      const byUri = new Map();
      for (const r of refs) byUri.set(r.uri, [...(byUri.get(r.uri) ?? []), r]);

      expect(byUri.has(api.uriOf('util.rip'))).toBe(true);
      expect(byUri.has(api.uriOf('a.rip'))).toBe(true); // never opened
      expect(byUri.has(api.uriOf('b.rip'))).toBe(true); // never opened

      // The unopened file's USE site lands exactly on `answer`
      // (line 1: `export aa = answer + 1`, chars 12..18) — the broker mapped
      // it through the recompiled face.
      const aRefs = byUri.get(api.uriOf('a.rip'));
      expect(aRefs.some((r) =>
        r.range.start.line === 1 && r.range.start.character === 12 && r.range.end.character === 18,
      )).toBe(true);
    });
  }, 30000);

  // A member that does not compile has an older face in tsgo's program, or
  // none, so an answer that can reach it would miss its sites: the request
  // refuses, naming it, until it compiles. A broken file outside the
  // program does not count.
  const BROKEN = 'export answer = 42\nexport def twice(n: number) n * 2\n';
  const FIXED = 'export answer = 42\nexport def twice(n: number)\n  n * 2\n';
  const refused = (what, file = 'util') => new RegExp(`^${what} refused: ${file}\\.rip does not compile`);
  const where = (refs) => (refs ?? []).map((r) => `${r.uri.split('/').pop()}:${r.range.start.line}:${r.range.start.character}`).sort();
  // A rebuilt mirror refuses its first ask once (staleness); the retry answers.
  const settled = (ask) => ask().catch((e) => { if (/— retry$/.test(e.message)) return ask(); throw e; });

  test('a program member that does not compile refuses until it compiles, an unreported fix included', async () => {
    await inWorkspace({ ...THREE_FILES, 'util.rip': BROKEN, 'stray.rip': BROKEN }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nimport { aa } from "./a.rip"\nz = answer + aa\n');
      await expect(api.references('app.rip', 2, 5)).rejects.toThrow(refused('references'));
      await expect(api.definition('app.rip', 2, 5)).rejects.toThrow(refused('definition'));
      await expect(api.rename('app.rip', 2, 5, 'total')).rejects.toThrow(refused('rename'));
      await expect(api.workspaceSymbol('answer')).rejects.toThrow(refused('workspace symbols'));

      // Fixed with no watch event (the stdlib is never watched): each ask
      // re-judges the source, so a refusal never outlives the breakage.
      const sites = async () => where(await settled(() => api.references('app.rip', 2, 5)));
      const whole = ['a.rip:0:9', 'a.rip:1:12', 'app.rip:0:9', 'app.rip:2:4', 'util.rip:0:7'];
      fs.writeFileSync(path.join(api.ws, 'util.rip'), FIXED);
      expect(await sites()).toEqual(whole);

      // Broken and fixed again, each with its watch event.
      fs.writeFileSync(path.join(api.ws, 'util.rip'), BROKEN);
      api.watched([['util.rip', 2]]);
      await expect(api.references('app.rip', 2, 5)).rejects.toThrow(refused('references'));
      fs.writeFileSync(path.join(api.ws, 'util.rip'), FIXED);
      api.watched([['util.rip', 2]]);
      expect(await sites()).toEqual(whole);

      // An open buffer no compile has succeeded on refuses the same way.
      await api.open('c.rip', 'import { answer } from "./util.rip"\ncc = new Thing(answer)\n');
      await expect(api.references('app.rip', 2, 5)).rejects.toThrow(refused('references', 'c'));
      api.close('c.rip');
      expect(await sites()).toEqual(whole);
    });
  }, 30000);

  // Definition reaches only through the asking file's imports; a search
  // reaches the whole program, so it refuses whatever name it asks about.
  test('what a broken member can reach: definition by import closure, every search', async () => {
    await inWorkspace({ 'util.rip': BROKEN, 'leaf.rip': 'export q = 1\n' }, async (api) => {
      await api.open('app.rip', 'import { q } from "./leaf.rip"\ntotal = q + 1\n\n');
      await api.open('b.rip', 'import { answer } from "./util.rip"\nexport bb = answer\n');
      expect(where(await api.definition('app.rip', 1, 9))).toEqual(['leaf.rip:0:7']);
      await expect(api.definition('b.rip', 1, 13)).rejects.toThrow(refused('definition'));
      expect(await api.definition('app.rip', 2, 0)).toBeNull(); // nothing asked, nothing to miss
      await expect(api.references('app.rip', 1, 1)).rejects.toThrow(refused('references'));
      await expect(api.rename('app.rip', 1, 1, 'sum')).rejects.toThrow(refused('rename'));
    });
  }, 30000);

  // A member whose compile state is not yet known — just closed while
  // another buffer settles, or forgotten by a discovery change — is
  // materialized at the ask, never answered around.
  test('a member closed while another buffer settles is judged at the ask', async () => {
    await inWorkspace({ 'util.rip': BROKEN, 'b.rip': 'export bx = 1\n' }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nimport { bx } from "./b.rip"\nz = answer + bx\n');
      await api.open('util.rip', 'import { bx } from "./b.rip"\nexport answer = new Thing(bx)\n');
      api.openNoWait('other.rip', 'w = 1\n');
      api.close('util.rip');
      await expect(api.references('app.rip', 2, 14)).rejects.toThrow(refused('references'));
      await expect(api.rename('app.rip', 2, 14, 'by')).rejects.toThrow(refused('rename'));
    });
  }, 30000);

  test('a discovery change forgets no broken member', async () => {
    await inWorkspace({ 'util.rip': FIXED }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nz = answer\n');
      expect(where(await api.definition('app.rip', 1, 5))).toEqual(['util.rip:0:7']);
      fs.writeFileSync(path.join(api.ws, 'util.rip'), BROKEN);
      api.watched([['util.rip', 2]]);
      await api.change('app.rip', 'import { answer } from "./util.rip"\nz = answer\nt = new Thing(1)\n');
      await expect(api.definition('app.rip', 1, 5)).rejects.toThrow(refused('definition'));
      fs.writeFileSync(path.join(api.ws, 'index.rip'), '');
      api.watched([['index.rip', 1]]);
      await expect(api.definition('app.rip', 1, 5)).rejects.toThrow(refused('definition'));
      await expect(api.typeDefinition('app.rip', 1, 5)).rejects.toThrow(refused('type definition'));
    });
  }, 30000);

  // An open buffer whose newest text fails keeps an older face: a search
  // would miss whatever was written since, so it refuses; definition still
  // maps through the older face as every mid-edit request does.
  test('an open buffer whose newest compile failed refuses searches', async () => {
    await inWorkspace({ 'util.rip': 'export answer = 42\n' }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nz = answer\n');
      await api.open('util.rip', 'export answer = 42\n');
      expect(where(await api.references('app.rip', 1, 5))).toEqual(['app.rip:0:9', 'app.rip:1:4', 'util.rip:0:7']);
      await api.change('util.rip', 'export answer = 42\ny = answer\nt = new Thing(1)\n');
      await expect(api.references('app.rip', 1, 5)).rejects.toThrow(refused('references'));
      await expect(api.rename('app.rip', 1, 5, 'total')).rejects.toThrow(refused('rename'));
      expect(where(await api.definition('app.rip', 1, 5))).toEqual(['util.rip:0:7']);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('rename', () => {
  test('the coincident-span dedup: a hoisted declaration renames as ONE edit, never coincident duplicates', async () => {
    await inWorkspace({}, async (api) => {
      // `count: number = 42` emits a typed hoist line AND an assignment
      // — two generated manifestations of the IDENTICAL source span.
      await api.open('app.rip', 'count: number = 42\nz = count\n');
      const edit = await api.rename('app.rip', 0, 2, 'total');
      const edits = edit.changes[api.uriOf('app.rip')];
      // Exactly two: the declaration (deduped from its two generated
      // manifestations) and the read.
      expect(edits).toHaveLength(2);
      expect(edits[0].range).toEqual({ start: { line: 0, character: 0 }, end: { line: 0, character: 5 } });
      expect(edits[1].range).toEqual({ start: { line: 1, character: 4 }, end: { line: 1, character: 9 } });
      for (const e of edits) expect(e.newText).toBe('total');
    });
  }, 30000);

  test('renaming an imported name at its USE aliases the import locally (tsgo semantics, mapped onto Rip)', async () => {
    await inWorkspace(THREE_FILES, async (api) => {
      await api.open('a.rip', THREE_FILES['a.rip']);
      const edit = await api.rename('a.rip', 1, 15, 'total'); // answer at its use
      // TypeScript renames the LOCAL binding: the import clause gains
      // the alias form (legal Rip) and the use site renames; the
      // exporting file is untouched from a use site.
      expect(Object.keys(edit.changes)).toEqual([api.uriOf('a.rip')]);
      const aEdits = edit.changes[api.uriOf('a.rip')];
      expect(aEdits.some((e) => e.newText === 'answer as total' && e.range.start.line === 0)).toBe(true);
      expect(aEdits.some((e) => e.newText === 'total' && e.range.start.line === 1)).toBe(true);
    });
  }, 30000);

  test('renaming at the DECLARATION edits unopened importers; out-of-closure files stay untouched', async () => {
    await inWorkspace({
      ...THREE_FILES,
      // c.rip imports `answer` too, but nothing open reaches it — it is
      // OUTSIDE the program, so the active-program scope keeps the rename away from it.
      'c.rip': 'import { answer } from "./util.rip"\nexport cc = answer + 3\n',
    }, async (api) => {
      await api.open('app.rip', APP_AB); // pulls a, b, util into the program
      await api.open('util.rip', THREE_FILES['util.rip']);
      const edit = await api.rename('util.rip', 0, 10, 'total'); // answer at its declaration
      const uris = Object.keys(edit.changes).sort();
      expect(uris).toEqual([api.uriOf('a.rip'), api.uriOf('b.rip'), api.uriOf('util.rip')].sort());

      // The declaration edit, exact.
      const utilEdits = edit.changes[api.uriOf('util.rip')];
      expect(utilEdits).toHaveLength(1);
      expect(utilEdits[0].range).toEqual({ start: { line: 0, character: 7 }, end: { line: 0, character: 13 } });

      // The UNOPENED importers: the clause name and the use site, both
      // landing exactly on Rip source, no overlapping edits.
      for (const rel of ['a.rip', 'b.rip']) {
        const edits = edit.changes[api.uriOf(rel)];
        expect(edits).toHaveLength(2);
        expect(edits.some((e) => e.range.start.line === 0 && e.range.start.character === 9 && e.range.end.character === 15)).toBe(true);
        expect(edits.some((e) => e.range.start.line === 1 && e.range.start.character === 12 && e.range.end.character === 18)).toBe(true);
        for (const e of edits) expect(e.newText).toBe('total');
      }
    });
  }, 30000);

  test('prepareRename serves on identifiers and refuses unmappable positions', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', '# a comment about total\ntotal = 41\n');
      const onName = await api.prepareRename('app.rip', 1, 2);
      expect(onName).not.toBeNull();
      expect(onName.placeholder ?? '').toBe('total');
      expect(onName.range.start.line).toBe(1);

      // Comment bytes emit nothing — no verbatim generated twin, so the
      // position refuses (the exact flavor).
      expect(await api.prepareRename('app.rip', 0, 20)).toBeNull();
    });
  }, 30000);

  test('a declaration the face COPIES renames whole: a schema derivation, the names its companion spells, and a component prop\'s alias', async () => {
    // Every generated copy of a declared name is a copy the rename must
    // reach; ONE copy the face spells on its own refuses the whole
    // rename. The forms here are the ones a real app spells and the
    // fixture corpus does not: a derived schema's own alias head
    // (`UserPublic = User.pick(…)`), another schema named inside a
    // companion's body (`items: OrderItem[]`), the descriptor's own
    // registered `name:`, and a type alias annotating a component prop
    // (the constructor and `_init` both restate the props type).
    await inWorkspace({}, async (api) => {
      await api.open('models.rip', [
        'export Item = schema :shape',
        '  sku! string',
        '',
        'export Order = schema :model',
        '  total! integer, 0..',
        '  items! Item[]',
        '',
        'export OrderBrief = Order.pick(\'id\', \'total\')',
        '',
      ].join('\n'));

      // The derivation's own head — its span opens on its own name.
      // prepareRename is what the EDITOR gates on: it needs a verbatim
      // twin at the position, so an unmarked head shows "The element
      // can't be renamed" and rename is never sent.
      expect(await api.prepareRename('models.rip', 7, 8)).not.toBeNull();
      const brief = await api.rename('models.rip', 7, 8, 'OrderDigest');
      expect(Object.keys(brief.changes ?? {}).length).toBeGreaterThan(0);

      // A schema the companion body names, and the descriptor's `name:`.
      const item = await api.rename('models.rip', 0, 8, 'Sku');
      expect(Object.keys(item.changes ?? {}).length).toBeGreaterThan(0);

      const order = await api.rename('models.rip', 3, 8, 'Purchase');
      expect(Object.keys(order.changes ?? {}).length).toBeGreaterThan(0);
    });

    await inWorkspace({}, async (api) => {
      await api.open('button.rip', [
        "type Variant = 'primary' | 'secondary'",
        '',
        'export Button = component',
        "  @variant?: Variant := 'primary'",
        '  render',
        '    button variant',
        '',
      ].join('\n'));
      const edit = await api.rename('button.rip', 0, 5, 'Kind');
      const edits = Object.values(edit.changes ?? {}).flat();
      expect(edits.length).toBeGreaterThan(0);
      // Every edit names the alias itself, never a neighbour.
      for (const e of edits) expect(e.newText).toBe('Kind');
    });

    // An IMPORTED alias annotating a prop: its copies mark a USE, so the
    // rename agrees whichever end it starts from — the specifier's own
    // bytes take the alias form when the LOCAL binding is renamed, and a
    // copy marked there would demand two texts over one span.
    await inWorkspace({ 'tone.rip': "export type Tone = 'info' | 'warn'\n" }, async (api) => {
      await api.open('tone.rip', "export type Tone = 'info' | 'warn'\n");
      await api.open('tag.rip', [
        "import { Tone } from './tone.rip'",
        '',
        'export Tag = component',
        "  @tone?: Tone := 'info'",
        '  render',
        '    span tone',
        '',
      ].join('\n'));
      const atUse = await api.rename('tag.rip', 0, 9, 'Shade'); // the import specifier
      expect(Object.values(atUse.changes ?? {}).flat().length).toBeGreaterThan(0);
      const atDecl = await api.rename('tone.rip', 0, 12, 'Hue');
      expect(Object.keys(atDecl.changes ?? {}).length).toBe(2); // both files
    });

    // Its only use inside a template literal type is a use like any other.
    await inWorkspace({ 'tone.rip': "export type Tone = 'info' | 'warn'\n" }, async (api) => {
      await api.open('tone.rip', "export type Tone = 'info' | 'warn'\n");
      await api.open('tag.rip', [
        "import { Tone } from './tone.rip'",
        '',
        'export Tag = component',
        "  @tone?: `on${Tone}` := 'oninfo'",
        '  render',
        '    span tone',
        '',
      ].join('\n'));
      // The use inside the template (3:15-19) renames from either end.
      const inTemplate = (edit) => Object.values(edit.changes ?? {}).flat().some((e) =>
        e.range.start.line === 3 && e.range.start.character === 15 && e.range.end.line === 3 && e.range.end.character === 19);
      expect(inTemplate(await api.rename('tag.rip', 0, 9, 'Shade'))).toBe(true);
      const atDecl = await api.rename('tone.rip', 0, 12, 'Hue');
      expect(Object.keys(atDecl.changes ?? {}).length).toBe(2);
      expect(inTemplate(atDecl)).toBe(true);
    });
  }, 30000);

  test('a derived schema\'s member defines and renames through the field it copies, across modules', async () => {
    // A derivation's companion restates its source's members; each is a
    // copy of the field, so a use typed by a derivation reaches the field,
    // and a rename from any end edits every use, whichever schema types it
    // and whichever module holds it.
    const models = [
      'export Order = schema :model',
      '  total! integer, 0..',
      '  note? string',
      '',
      "export Brief = Order.pick('total').partial()",
      "export Tiny = Brief.required('total')",
      '',
      'export sum = (b: Brief, o: Order) -> b.total + o.total',
      '',
    ].join('\n');
    const app = "import { Order, Brief, Tiny } from './models.rip'\nf = (t: Tiny, b: Brief, o: Order) -> [t.total, b.total, o.total]\n";
    const uses = (text, line) => [...text.split('\n')[line].matchAll(/\.total/g)].map((m) => [line, m.index + 1]);
    const expected = {
      'models.rip': [[1, 2], ...uses(models, 7)],
      'app.rip': uses(app, 1),
    };
    const edited = (edit) => Object.fromEntries(Object.entries(edit.changes).map(([uri, edits]) => [
      uri.split('/').pop(),
      edits.map((e) => (expect(e.newText).toBe('amount'), [e.range.start.line, e.range.start.character])).sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    ]));
    await inWorkspace({ 'models.rip': models }, async (api) => {
      await api.open('app.rip', app);
      const [t, b] = uses(app, 1);
      const defs = await api.definition('app.rip', ...t);
      expect(defs.map((d) => [d.uri, d.range.start])).toEqual([[api.uriOf('models.rip'), { line: 1, character: 2 }]]);
      expect(edited(await api.rename('app.rip', ...t, 'amount'))).toEqual(expected);
      expect(edited(await api.rename('app.rip', ...b, 'amount'))).toEqual(expected);
      await api.open('models.rip', models);
      expect(edited(await api.rename('models.rip', 1, 2, 'amount'))).toEqual(expected);
    });
  }, 30000);

  test('a name with more copies than a request asks at refuses the rename', async () => {
    // Each derivation's member is one more symbol to ask at; past the
    // limit an answer would be a partial rename.
    const lines = ['export Order = schema :model', '  total! integer', ''];
    for (let i = 0; i < 40; i++) lines.push(`export D${i} = Order.pick('total')`, `f${i} = (d: D${i}) -> d.total`);
    await inWorkspace({}, async (api) => {
      await api.open('models.rip', lines.join('\n') + '\n');
      await expect(api.rename('models.rip', 1, 2, 'amount')).rejects.toThrow(/^rename refused: .*generated copies/);
    });
  }, 30000);

  test('a field\'s references stay with its schema when another schema in another module shares its name', async () => {
    // The runtime descriptor spells each field as a string (`name: "total"`);
    // a copy there names no symbol, and asking at it would answer every
    // equal string in the program.
    const order = 'export Order = schema :model\n  total! integer\n';
    const invoice = 'export Invoice = schema :model\n  total! integer\n\nexport due = (i: Invoice) -> i.total\n';
    const app = "import { Order } from './order.rip'\nimport { Invoice } from './invoice.rip'\nf = (o: Order, i: Invoice) -> [o.total, i.total]\n";
    await inWorkspace({ 'order.rip': order, 'invoice.rip': invoice }, async (api) => {
      await api.open('app.rip', app);
      const use = app.split('\n')[2].indexOf('o.total') + 2;
      const at = (refs) => refs.map((r) => [r.uri.split('/').pop(), r.range.start.line, r.range.start.character]).sort();
      expect(at(await api.references('app.rip', 2, use))).toEqual([['app.rip', 2, use], ['order.rip', 1, 2]]);
      await api.open('order.rip', order);
      expect(at(await api.references('order.rip', 1, 2))).toEqual([['app.rip', 2, use], ['order.rip', 1, 2]]);
    });
  }, 30000);

  test('an imported alias renames from a default import, and from a named list after one', async () => {
    // Every import spelling that binds a type name is copied alike.
    for (const [head, at] of [["import Tone from './tone.rip'", 7], ["import tones, { Tone } from './tone.rip'", 16]]) {
      await inWorkspace({ 'tone.rip': "type Tone = 'info' | 'warn'\nexport default Tone\nexport { Tone }\n" }, async (api) => {
        await api.open('tag.rip', [head, '', 'export Tag = component', "  @tone?: Tone := 'info'", '  render', '    span tone', ''].join('\n'));
        const edit = await api.rename('tag.rip', 0, at, 'Shade');
        expect(Object.values(edit.changes ?? {}).flat().length).toBeGreaterThan(0);
      });
    }
  }, 30000);

  test('a class field\'s declared type renames whole and defines from every copy: a promoted parameter, an assigned field', async () => {
    // The face declares each field the constructor promotes or assigns
    // (`seed: Foo; slot: Foo | undefined;`), a second copy of the author's
    // annotation; every word in it maps to the word it copies.
    await inWorkspace({}, async (api) => {
      await api.open('holder.rip', [
        'type Foo = { n: number }',
        'class Holder',
        '  constructor: (@seed: Foo) ->',
        '    @slot: Foo | undefined = undefined',
        '',
      ].join('\n'));
      const edit = await api.rename('holder.rip', 0, 5, 'Bar');
      const edits = Object.values(edit.changes ?? {}).flat();
      expect(edits.map((e) => [e.range.start.line, e.range.start.character])).toEqual([[0, 5], [2, 23], [3, 11]]);
      for (const e of edits) expect(e.newText).toBe('Bar');
      for (const [line, character] of [[2, 23], [3, 11]]) {
        const defs = await api.definition('holder.rip', line, character);
        expect(defs).toHaveLength(1);
        expect(defs[0].range.start).toEqual({ line: 0, character: 5 });
      }
    });
  }, 30000);

  test('a rename edit inside a face ECHO is dropped, not refused — the real copy carries the source', async () => {
    // A component's behavior object restates its computed bodies as a
    // TS-only echo. tsgo returns an edit in that restatement too; the
    // real copy's edit already carries the author's bytes, so the echo's
    // is redundant. Refusing it would lose a rename that is entirely
    // well-formed in the source.
    await inWorkspace({ 'lib.rip': 'export const scale = (n) => n * 2\n' }, async (api) => {
      await api.open('lib.rip', 'export scale = (n) -> n * 2\n');
      await api.open('app.rip', [
        'import { scale } from "./lib.rip"',
        '',
        'export Panel = component',
        '  count := 3',
        '  doubled ~= scale(count)',
        '  render',
        '    p doubled',
        '',
      ].join('\n'));
      const edit = await api.rename('lib.rip', 0, 7, 'twice');
      const edits = Object.values(edit.changes ?? {}).flat();
      expect(edits.length).toBeGreaterThan(0);
      for (const e of edits) expect(e.newText).toBe('twice');
    });
  }, 30000);

  test('a render loop renames whole: the iterable\'s names across plain, keyed, call, and nested loops, and the loop variable from any of its uses', async () => {
    // Every loop row's face type restates its iterable — a `typeof` over
    // a path, or a thunk over a call — and a restatement is no place a
    // rename may land or be refused over. The loop variable is a separate
    // TypeScript symbol in its keyed callback and in each nested block,
    // and renames as the one name the author wrote wherever it starts.
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', [
        "ROWS = [{ id: 1, tags: ['p'] }]",          // 0
        'export Panel = component',                 // 1
        '  render',                                 // 2
        '    ul',                                   // 3
        '      for row in ROWS',                    // 4
        '        li key: row.id, row.id',           // 5
        '      for row in ROWS.slice(0)',           // 6
        '        li row.id',                        // 7
        '      for row in ROWS',                    // 8
        '        for tag in row.tags.map((t) -> t)', // 9
        '          li tag',                         // 10
        '      for row in ROWS',                    // 11
        '        if row.id',                        // 12
        '          li row.id',                      // 13
        '',
      ].join('\n'));
      const spans = async (line, character) => {
        const edit = await api.rename('app.rip', line, character, 'renamed');
        const edits = edit.changes[api.uriOf('app.rip')];
        for (const e of edits) expect(e.newText).toBe('renamed');
        return edits.map((e) => [e.range.start.line, e.range.start.character, e.range.end.character])
          .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      };
      expect(await spans(0, 1)).toEqual([[0, 0, 4], [4, 17, 21], [6, 17, 21], [8, 17, 21], [11, 17, 21]]);
      const keyed = [[4, 10, 13], [5, 16, 19], [5, 24, 27]];
      for (const [line, character] of [[4, 10], [5, 16], [5, 24]]) expect(await spans(line, character)).toEqual(keyed);
      expect(await spans(6, 10)).toEqual([[6, 10, 13], [7, 11, 14]]);
      expect(await spans(8, 10)).toEqual([[8, 10, 13], [9, 19, 22]]);
      const branched = [[11, 10, 13], [12, 11, 14], [13, 13, 16]];
      for (const [line, character] of [[11, 10], [12, 11], [13, 13]]) expect(await spans(line, character)).toEqual(branched);
    });
  }, 60000);

  test('the cursor at a name\'s END boundary renames it — double-click then F2 leaves the caret exactly there', async () => {
    // Mapping rows are end-exclusive, so the position one past a name's
    // last character sits in no row. Every editor gesture that selects a
    // word leaves the caret there, and a symbol request must resolve
    // through the identifier that ENDS at the position, not decline.
    await inWorkspace({}, async (api) => {
      const SRC = 'export total = 41\nnext = total + 1\n';
      await api.open('app.rip', SRC);
      const end = 'export total'.length; // one past the final 'l'
      expect(await api.prepareRename('app.rip', 0, end)).not.toBeNull();
      const edit = await api.rename('app.rip', 0, end, 'sum');
      const edits = Object.values(edit.changes ?? {}).flat();
      expect(edits.length).toBe(2);
      for (const e of edits) expect(e.newText).toBe('sum');
      // The relaxation is about end-exclusivity only: a comment's word
      // has no verbatim twin and still declines.
      await api.change('app.rip', `# a note here\n${SRC}`);
      expect(await api.prepareRename('app.rip', 0, '# a note'.length)).toBeNull();
    });
  }, 30000);

  test('a path with uri-reserved characters keeps its own answers: a route group and a dynamic route', async () => {
    // tsgo percent-encodes what a uri reserves, so a result in
    // `(app)/page.rip` returns as `%28app%29`. Attribution compares
    // PATHS, not uri strings — a string comparison misses exactly the
    // shapes a rip app routes with, and the buffer loses every answer
    // about itself: its own references vanish from its own list.
    await inWorkspace({
      'lib.rip': 'export shared = 1\n',
    }, async (api) => {
      await api.open('lib.rip', 'export shared = 1\n');
      await api.open('app/routes/(app)/page.rip', 'import { shared } from "../../../lib.rip"\ng = shared + 1\nh = shared + 2\n');
      await api.open('app/routes/[id].rip', 'import { shared } from "../../lib.rip"\nk = shared + 3\n');

      for (const rel of ['app/routes/(app)/page.rip', 'app/routes/[id].rip']) {
        const refs = await api.references(rel, 0, 9); // the import specifier
        const own = (refs ?? []).filter((l) => decodeURIComponent(l.uri).endsWith(rel));
        expect(own.length).toBeGreaterThan(0);
      }
      // The plain path is the control — it never depended on the fix.
      const plain = await api.references('lib.rip', 0, 7);
      expect((plain ?? []).length).toBeGreaterThan(0);
    });
  }, 30000);

  test('a rename in a broken buffer refuses whole with a clear message (fail-safe)', async () => {
    await inWorkspace({}, async (api) => {
      const GOOD = 'total = 41\nnext = total + 1\n';
      await api.open('app.rip', GOOD);
      await api.change('app.rip', GOOD + 'oops = (\n'); // parse breaks; lastGood stays
      expect(api.diagnostics('app.rip')[0].source).toBe('rip');
      expect(api.rename('app.rip', 0, 2, 'sum')).rejects.toThrow(/rename refused.*does not compile/);
    });
  }, 30000);

  test('a rename TOUCHING a broken buffer refuses whole — never a partial apply (fail-safe)', async () => {
    await inWorkspace({ 'util.rip': 'export answer = 42\n' }, async (api) => {
      const IMPORTER = 'import { answer } from "./util.rip"\nk = answer * 2\n';
      await api.open('util.rip', 'export answer = 42\n');
      await api.open('app.rip', IMPORTER);
      // Break the IMPORTER's buffer; its lastGood overlay keeps serving.
      await api.change('app.rip', IMPORTER + 'oops = (\n');
      expect(api.diagnostics('app.rip')[0].source).toBe('rip');
      // Rename at the DECLARATION (util is healthy) touches the broken
      // importer's edits too: the whole rename refuses, naming the
      // broken file — no file receives a partial application.
      expect(api.rename('util.rip', 0, 10, 'total')).rejects.toThrow(/rename refused.*app\.rip/);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('render loop variables', () => {
  test('references answer for the loop variable from any of its uses: a keyed callback and a nested block', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', [
        'ROWS = [{ id: 1 }]',           // 0
        'export Panel = component',     // 1
        '  render',                     // 2
        '    ul',                       // 3
        '      for row in ROWS',        // 4
        '        li key: row.id, row.id', // 5
        '      for item in ROWS',       // 6
        '        if item.id',           // 7
        '          li item.id',         // 8
        '',
      ].join('\n'));
      const spans = async (line, character, includeDeclaration) => (await api.references('app.rip', line, character, includeDeclaration))
        .map((l) => [l.range.start.line, l.range.start.character, l.range.end.character])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const keyed = [[4, 10, 13], [5, 16, 19], [5, 24, 27]];
      for (const [line, character] of [[4, 10], [5, 16], [5, 24]]) expect(await spans(line, character)).toEqual(keyed);
      expect(await spans(4, 10, false)).toEqual(keyed.slice(1));
      const branched = [[6, 10, 14], [7, 11, 15], [8, 13, 17]];
      for (const [line, character] of [[6, 10], [7, 11], [8, 13]]) expect(await spans(line, character)).toEqual(branched);
    });
  }, 60000);

  test('names the lowering spells into several places still answer exactly their own references and rename edits', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', [
        'export Field = component',                          // 0
        '  count := 0',                                      // 1
        "  value := ''",                                     // 2
        '  doubled ~= count * 2',                            // 3
        '  render',                                          // 4
        '    div',                                           // 5
        '      input value <=> value',                       // 6
        '      button @click: (-> count += 1), doubled',     // 7
        'total = 1',                                         // 8
        'total = total + 1',                                 // 9
        '',
      ].join('\n'));
      const order = (a, b) => a[0] - b[0] || a[1] - b[1];
      const refs = async (line, character) => (await api.references('app.rip', line, character))
        .map((l) => [l.range.start.line, l.range.start.character, l.range.end.character]).sort(order);
      const renames = async (line, character) => (await api.rename('app.rip', line, character, 'renamed')).changes[api.uriOf('app.rip')]
        .map((e) => [e.range.start.line, e.range.start.character, e.range.end.character]).sort(order);
      const names = {
        count: { at: [[1, 2], [7, 26]], spans: [[1, 2, 7], [3, 13, 18], [7, 25, 30]] },
        value: { at: [[2, 2], [6, 22]], spans: [[2, 2, 7], [6, 22, 27]] },
        doubled: { at: [[3, 2], [7, 39]], spans: [[3, 2, 9], [7, 38, 45]] },
        total: { at: [[8, 0], [9, 8]], spans: [[8, 0, 5], [9, 0, 5], [9, 8, 13]] },
      };
      for (const { at, spans } of Object.values(names)) {
        for (const [line, character] of at) {
          expect(await refs(line, character)).toEqual(spans);
          expect(await renames(line, character)).toEqual(spans);
        }
      }
    });
  }, 60000);

  test('the unused fade marks a loop variable the source never reads, never one a nested block merely receives', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', [
        'ROWS = [{ id: 1, tags: [\'p\'] }]', // 0
        "OTHER = ['x']",                  // 1
        'export Panel = component',       // 2
        '  render',                       // 3
        '    ul',                         // 4
        '      for row in ROWS',          // 5
        '        li row.id',              // 6
        '        for x in OTHER',         // 7
        '          li x',                 // 8
        '      for row in ROWS',          // 9
        '        picked = row.tags',      // 10
        '        for early in picked',    // 11
        '          li early',             // 12
        '      for row, k in ROWS',       // 13
        '        li key: k, row.id',      // 14
        '      for unused in ROWS',       // 15
        "        li 'flat'",              // 16
        '      for idle in ROWS',         // 17
        '        for y in OTHER',         // 18
        '          li y',                 // 19
        '      for shadowed in ROWS',     // 20
        "        button @click: ((shadowed) -> console.log(shadowed)), 'go'", // 21
        '        for z in OTHER',         // 22
        '          li z',                 // 23
        '',
      ].join('\n'));
      const faded = api.diagnostics('app.rip')
        .filter((d) => d.tags?.includes(1))
        .map((d) => [d.range.start.line, d.range.start.character, d.range.end.character])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      expect(faded).toEqual([[15, 10, 16], [17, 10, 14], [20, 10, 18]]);
    });
  }, 60000);
});

describe.concurrent.skipIf(!tsgoAvailable)('source.* code actions', () => {
  const WHOLE_DOC = { start: { line: 0, character: 0 }, end: { line: 99, character: 0 } };

  // The tolerant face made READ surfaces work on an incomplete buffer,
  // and the first cut of the edit guard refused the whole FILE whenever
  // one existed — which silently removed every quick fix for as long as
  // the user was mid-expression, the editor's most-used edit surface,
  // for an incompleteness that cannot reach the edit. An import inserted
  // at offset 0 is settled text; the unclosed call three lines below it
  // is not. The boundary is positional, so both halves are asserted in
  // one session: offered before the incompleteness, refused at it.
  test('a quick fix before an incomplete expression still applies; one at it is refused', async () => {
    await inWorkspace({ 'zed.rip': 'export zz = 1\n' }, async (api) => {
      const SRC = "console.log 'x'\nv = zz\nr = zz(1,\n";
      await api.open('app.rip', SRC);
      // An incomplete buffer publishes TWICE: rip's own rejection lands first,
      // ahead of the tsgo pull so it survives tsgo being dead, and the mapped TS
      // set follows. `open()` resolves on the first, so the 2304 the quick fix
      // is keyed to is not there yet — poll for it rather than reading whichever
      // publication happened to arrive.
      let diags = [];
      for (let i = 0; i < 60; i++) {
        diags = api.diagnostics('app.rip');
        if (diags.some((d) => d.code === 2304)) break;
        await api.sleep(100);
      }
      expect(diags.some((d) => /unclosed '\('/.test(d.message ?? ''))).toBe(true);
      expect(diags.some((d) => d.code === 2304), 'the unresolved name is reported').toBe(true);

      const at = { start: { line: 1, character: 4 }, end: { line: 1, character: 4 } };
      const actions = await api.codeAction('app.rip', at, diags.filter((d) => d.code === 2304));
      const add = (actions ?? []).find((a) => /Add import/.test(a.title ?? ''));
      expect(add, 'the import quick fix survives an incompleteness below it').toBeTruthy();

      // And it lands where it should — at the top, not beside the hole.
      const edits = add.edit.changes[api.uriOf('app.rip')];
      expect(edits).toHaveLength(1);
      expect(edits[0].range.start.line).toBe(0);
      expect(edits[0].newText).toContain("from './zed.rip'");

      // Rename is the reference for the other half: it refuses outright
      // on a recovered face, and must keep refusing.
      const renamed = await api.rename('app.rip', 1, 4, 'zzz')
        .catch((e) => ({ error: String(e.message ?? e) }));
      expect(JSON.stringify(renamed)).toMatch(/does not compile|error/i);
    });
  }, 30000);

  test('organize imports drops the unused import and keeps the survivor in the USER\'s spelling', async () => {
    await inWorkspace({ 'util.rip': UTIL, 'zed.rip': 'export zz = 1\n' }, async (api) => {
      // zz is unused; the kept import spells with DOUBLE quotes and no
      // semicolon — the applied rewrite must preserve those bytes.
      const SRC = 'import { zz } from "./zed.rip"\nimport { answer } from "./util.rip"\nexport k = answer + 1\n';
      await api.open('app.rip', SRC);
      const actions = await api.codeAction('app.rip', WHOLE_DOC, [], ['source.organizeImports']);
      expect(actions).toHaveLength(1);
      expect(actions[0].kind).toBe('source.organizeImports');
      const edits = actions[0].edit.changes[api.uriOf('app.rip')];
      expect(edits.length).toBeGreaterThan(0);
      // Apply bottom-up; the result keeps the user's own import bytes.
      const applied = applyEdits(SRC, edits);
      expect(applied).toBe('import { answer } from "./util.rip"\nexport k = answer + 1\n');
      await api.change('app.rip', applied);
      expect(api.diagnostics('app.rip')).toEqual([]);
    });
  }, 30000);

  test('clause NARROWING keeps the user\'s quote style: only the removed specifier changes bytes (the #67 review MAJOR)', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      // `shout` is unused; narrowing rewrites the clause, and the
      // rewritten line has no whole-line face twin — the fallback must
      // re-quote the specifier to the user's DOUBLE quotes instead of
      // shipping the face's single-quote spelling.
      const SRC = 'import { answer, shout } from "./util.rip"\nexport k = answer + 1\n';
      await api.open('app.rip', SRC);
      const actions0 = await api.codeAction('app.rip', WHOLE_DOC, [], ['source.organizeImports']);
      expect(actions0).toHaveLength(1);
      expect(applyEdits(SRC, actions0[0].edit.changes[api.uriOf('app.rip')]))
        .toBe('import { answer } from "./util.rip"\nexport k = answer + 1\n');
      // The subsets of organize and the fix-all batch are not offered:
      // an ask for those kinds alone answers nothing, though tsgo would
      // rewrite for each of them.
      for (const kind of ['source.removeUnusedImports', 'source.sortImports', 'source.fixAll']) {
        expect(await api.codeAction('app.rip', WHOLE_DOC, [], [kind])).toEqual([]);
      }
      // The single-quote control: the user's style already matches the
      // face's spelling and survives identically.
      const SINGLE = "import { answer, shout } from './util.rip'\nexport k = answer + 1\n";
      await api.change('app.rip', SINGLE);
      const actions = await api.codeAction('app.rip', WHOLE_DOC, [], ['source.organizeImports']);
      expect(applyEdits(SINGLE, actions[0].edit.changes[api.uriOf('app.rip')]))
        .toBe("import { answer } from './util.rip'\nexport k = answer + 1\n");
      // Backtick specifiers are not the third style to cover: the
      // lexer rejects them (`cannot tokenize '\u0060'`) — '/" are the
      // only import spellings Rip has.
    });
  }, 30000);

  test('import COMBINING takes the FIRST source statement\'s quote style (the deterministic first-statement rule)', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      // Two same-module imports, both used: organize merges them into
      // one clause — a line with no face twin. The merged specifier
      // takes the FIRST source import's double quotes.
      const SRC = 'import { answer } from "./util.rip"\nimport { shout } from \'./util.rip\'\nexport k = shout("x") + answer\n';
      await api.open('app.rip', SRC);
      const actions = await api.codeAction('app.rip', WHOLE_DOC, [], ['source.organizeImports']);
      expect(actions).toHaveLength(1);
      const applied = applyEdits(SRC, actions[0].edit.changes[api.uriOf('app.rip')]);
      expect(applied).toBe('import { answer, shout } from "./util.rip"\nexport k = shout("x") + answer\n');
      await api.change('app.rip', applied);
      expect(api.diagnostics('app.rip')).toEqual([]);
    });
  }, 30000);

  test('an import line carrying a trailing comment refuses the rewrite: the action drops, never deletes comment bytes', async () => {
    await inWorkspace({ 'util.rip': UTIL, 'zed.rip': 'export zz = 1\n' }, async (api) => {
      // The unused import carries a comment tsgo never saw; deleting
      // the whole source line would take the comment with it — the
      // whole-line-edit shape refuses and the action drops.
      const SRC = 'import { zz } from "./zed.rip" # keep me\nimport { answer } from "./util.rip"\nexport k = answer + 1\n';
      await api.open('app.rip', SRC);
      const actions = await api.codeAction('app.rip', WHOLE_DOC, [], ['source.organizeImports']);
      expect(actions ?? []).toEqual([]);
      expect(api.logs.some((l) => l.includes("'Organize Imports' dropped"))).toBe(true);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('TS directives reach the editor (directive inheritance)', () => {
  test('# @ts-expect-error suppresses the next line; an unused one lands TS2578 on the Rip comment', async () => {
    await inWorkspace({}, async (api) => {
      // The directive places in the face, so the deliberate
      // violation draws NO diagnostic in the editor.
      await api.open('app.rip', 'count: number = 42\n# @ts-expect-error\ncount = "nope"\nconsole.log count\n');
      expect(api.diagnostics('app.rip')).toEqual([]);

      // Remove the violation: the directive is now unused — TS2578
      // arrives, and its range maps onto the Rip COMMENT line (the
      // tsDirective cover row carries the comment's real span).
      await api.change('app.rip', 'count: number = 42\n# @ts-expect-error\ncount = 43\nconsole.log count\n');
      const diags = api.diagnostics('app.rip');
      expect(diags).toHaveLength(1);
      expect(diags[0].code).toBe(2578);
      expect(diags[0].range.start.line).toBe(1);
    });
  }, 30000);

  // tsc's directives govern ERRORS, never the suggestion classes: a
  // suppressed line still dims its unused binding (driven against tsgo on a
  // plain .ts module — the TS2322 goes, the TS6133 stays, for BOTH directive
  // spellings). Rip must not be stronger than the thing it emulates.
  //
  // The two cases below differ in WHERE the error is absorbed, which is the
  // whole reason both exist:
  //
  //   · single-line — the face directive sits directly above the one emitted
  //     statement, so TSGO absorbs the error at the face. applyRipDirectives
  //     never sees it; only the hint reaches the governed-line check.
  //   · multi-line lowering — the face directive governs only its next FACE
  //     line, so an error landing on a LATER line of the same statement's
  //     lowering LEAKS past it and reaches applyRipDirectives over rip
  //     positions, mapped back onto the head line the directive governs.
  //     That is the only path on which the governed-line check absorbs a
  //     real error, marks the directive used, and drops tsgo's now-spurious
  //     TS2578 — so it is the only case that exercises those branches.
  test('a directive absorbs the ERROR, never the unused-local fade (TS6133 survives, tagged)', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', '# @ts-expect-error\nbadCount: number = "oops"\n');
      const diags = api.diagnostics('app.rip');

      // The TS2322 is gone (tsgo absorbed it at the face); the fade is not.
      expect(diags).toHaveLength(1);
      expect(diags[0].code).toBe(6133);
      expect(diags[0].severity).toBe(4);
      expect(diags[0].tags).toEqual([1]);      // Unnecessary — VS Code fades it
      expect(diags[0].range.start.line).toBe(1);

      // Negative control: read the binding and the fade goes. A green run
      // above therefore means the hint SURVIVED the directive, not that
      // TS6133 fires unconditionally.
      await api.change('app.rip', '# @ts-expect-error\nbadCount: number = "oops"\nconsole.log badCount\n');
      expect(api.diagnostics('app.rip')).toEqual([]);

      // `@ts-ignore` takes the SAME range path (ripDirectiveLines matches
      // both spellings), and tsc treats it the same way — so the fade must
      // survive it too. Nothing else pins this.
      await api.change('app.rip', '# @ts-ignore\nbadCount: number = "oops"\n');
      const ignored = api.diagnostics('app.rip');
      expect(ignored).toHaveLength(1);
      expect(ignored[0].code).toBe(6133);
      expect(ignored[0].tags).toEqual([1]);
    });
  }, 30000);

  test('a LEAKED error (multi-line lowering) is absorbed over rip positions and marks the directive used', async () => {
    await inWorkspace({}, async (api) => {
      // A child component's prop errors land on the CTOR face line, but a
      // directive above the ELEMENT emits above the mount scaffold's first
      // line — a face line with no error — so tsgo reports the TS2322 live
      // plus a spurious TS2578. Both map back onto rip positions: the
      // TS2322 onto the `Chip label: 123` head line the directive governs —
      // absorbed, and absorbing it marked the directive USED, so the TS2578
      // drops. A hint alone would NOT have marked it used: that guard is
      // pinned by test/spawn/cli/check.test.js ('an unused @ts-expect-error stays loud').
      const chip = 'export Chip = component\n  @label: string := ""\n\n  render\n    span label\n\n';
      await api.open('app.rip',
        chip + 'export App = component\n  render\n    div\n      # @ts-expect-error — label expects string\n      Chip label: 123\n');
      expect(api.diagnostics('app.rip')).toEqual([]);

      // Control: drop the directive and the leaked error is REAL and loud —
      // so the green assertion above means "absorbed", not "nothing fired".
      await api.change('app.rip',
        chip + 'export App = component\n  render\n    div\n      Chip label: 123\n');
      expect(api.diagnostics('app.rip').map((d) => d.code)).toContain(2322);
    });
  }, 30000);
});

describe.concurrent.skipIf(!tsgoAvailable)('write-site hover enrichment across files', () => {
  test('an EXPORTED unannotated binding hovers its inferred type at the write site (Tier 1 declare-in-place)', async () => {
    // Formerly this pinned a limitation: the hoisted shape left an
    // exported let un-evolved (TypeScript's own rule), so the write
    // site hovered `any` and no enrichment could help. Tier 1 emits
    // `let total = 1 + 2;` — a real initializer — so the exported
    // binding types natively, cross-file readers included. Plain-TS
    // parity, still never invented narrowing.
    await inWorkspace({
      'lib.rip': 'total = 1 + 2\nexport { total }\n',
    }, async (api) => {
      await api.open('app.rip', 'import { total } from "./lib.rip"\nout = total\n');
      await api.open('lib.rip', 'total = 1 + 2\nexport { total }\n');
      const atWrite = await api.hover('lib.rip', 0, 1);
      expect(atWrite.contents.value).toContain('let total: number');

      // The same shape UNEXPORTED evolves: the module-local twin's
      // write site enriches from its same-file read.
      await api.change('lib.rip', 'total = 1 + 2\nout = total.toFixed(2)\nexport { out }\n');
      const local = await api.hover('lib.rip', 0, 1);
      expect(local.contents.value).toContain('let total: number');
    });
  }, 30000);

  // The face imports each runtime, so tsgo hovers an injected name as an
  // alias; the source imported nothing, and the hover says what it is.
  test('an injected runtime name hovers its signature, never an alias', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', "sleep! 10\nabort 'x' unless true\n");
      expect((await api.hover('app.rip', 0, 1)).contents.value).toContain('\nconst sleep: (ms: number) => Promise<void>\n');
      expect((await api.hover('app.rip', 1, 1)).contents.value).toContain('\nconst abort: (msg?: string) => never\n');
    });
  }, 30000);

  test('a bare gate at its declaration hovers the RESOLVED stash type, never the projection formula', async () => {
    // The face carries the projection as an inferred position (the class
    // declare rides `__computed`), so quickinfo prints the resolved type;
    // a written node would echo the `StashData<...>` machinery verbatim.
    await inWorkspace({
      'index.rip': "console.log 'serve'\n",
      'package.json': '{}',
      'app/stash.rip': "export type Todo =\n  id: number\n  label: string\n\ntodos: Todo[] = []\n\nexport stash =\n  todos: todos\n",
    }, async (api) => {
      await api.open('app/routes/page.rip', "export Page = component\n  todos <~ @stash.todos\n  q ~= @router.query.q ?? ''\n  shout ~= q.toUpperCase()\n  n = Number.parseInt('4')\n  render null\n");
      let h;
      for (let i = 0; i < 20; i++) {
        h = await api.hover('app/routes/page.rip', 1, 3);
        if (h?.contents?.value?.includes('Todo[]')) break;
        await api.sleep(200);
      }
      expect(h.contents.value).toContain('Todo[]');
      expect(h.contents.value).not.toContain('StashData');
      // The typed router ambience rides the same discovery: a bare
      // computed over `@router.query` infers string, no annotation.
      const rq = await api.hover('app/routes/page.rip', 2, 2);
      expect(rq.contents.value).toContain('q: string');
      // The class road declares the ambience too, so the `@router`
      // REFERENCE (the `_init` copy, where `this` is the class) hovers
      // the runtime's Router instead of error-`any`.
      const rr = await api.hover('app/routes/page.rip', 2, 10);
      expect(rr.contents.value).toContain('Router');
      expect(rr.contents.value).not.toContain('any');
      // The gate's face twin (the read the author wrote, as a ts-only
      // expression) gives every path segment a typed span — the same
      // answers a computed line serves, v3's construction.
      const gd = await api.hover('app/routes/page.rip', 1, 17);
      expect(gd.contents.value).toContain('StashData');
      const gt = await api.hover('app/routes/page.rip', 1, 22);
      expect(gt.contents.value).toContain('todos: Todo[]');
      // An IN-BODY read answers value-first like the declaration — the
      // author wrote a bare name; the container the lowering wrapped it
      // in is a consumer-position answer (RULINGS.md's member-read row).
      const rd = await api.hover('app/routes/page.rip', 3, 11);
      expect(rd.contents.value).toContain('q: string');
      expect(rd.contents.value).not.toContain('readonly value');
      // A PLAIN member with a call initializer infers through the
      // behavior thunk instead of the form table's `any`.
      const pl = await api.hover('app/routes/page.rip', 4, 2);
      expect(pl.contents.value).toContain('n: number');
    });
  }, 30000);

  test('no hover leaks rip internals anywhere in a stash-anchored component', async () => {
    // The standing property: at EVERY position, a hover either answers
    // in the author's vocabulary (framework type NAMES like StashData or
    // Router included) or declines — never a minted `__` name, an
    // import() splice, or lowering scaffold. Swept position by position
    // over a component exercising every member kind and a full render.
    const ROUTE = [
      "export Page = component",
      "  todos <~ @stash.todos",
      "  pick <~ @stash.pick(params.id)",
      "  q ~= @router.query.q ?? ''",
      "  count := 0",
      "  label?: string := undefined",
      "  @variant: string = 'primary'",
      "  first ~= todos[0]",
      "  mounted: -> @router.onNavigate(-> count = 0)",
      "  onError: (err) -> console.error(err)",
      "  bump: (step: number) -> count = count + step",
      "  render",
      "    h1 \"#{q}\"",
      "    ul",
      "      for t in todos",
      "        li key: t.id, t.label",
      "    button @click: (-> bump(1)), \"#{count} #{first.label} #{pick.label}\"",
      "",
    ].join('\n');
    await inWorkspace({
      'index.rip': "console.log 'serve'\n",
      'package.json': '{}',
      'app/stash.rip': "export type Todo =\n  id: number\n  label: string\n\ntodos: Todo[] = []\n\nexport stash =\n  todos: todos\n  pick: (id: string) -> todos[0]\n",
    }, async (api) => {
      await api.open('app/routes/page.rip', ROUTE);
      // Liveness canary: the sweep is meaningless if every hover
      // declines (a dead program answers nothing and leaks nothing) —
      // one known position must answer with a real type first.
      let canary;
      for (let i = 0; i < 30; i++) {
        canary = await api.hover('app/routes/page.rip', 1, 3);
        if (canary?.contents?.value?.includes('Todo[]')) break;
        await api.sleep(200);
      }
      expect(canary.contents.value).toContain('Todo[]');
      // Minted `__` names, import() splices, the `_`-slot index
      // signature, AND the single-underscore render scaffold families —
      // read from the same SCAFFOLD_FAMILIES list the server's guard
      // consumes, so the gate and the guard cannot drift.
      const LEAK = new RegExp(`__[A-Za-z]|import\\s*\\(|\`_\\$\\{string\\}\`|\\b_(?:${SCAFFOLD_FAMILIES})\\d+\\b`);
      const lines = ROUTE.split('\n');
      const leaks = [];
      for (let ln = 0; ln < lines.length; ln++) {
        for (let ch = 0; ch <= lines[ln].length; ch++) {
          const h = await api.hover('app/routes/page.rip', ln, ch).catch(() => null);
          const v = h?.contents?.value;
          if (typeof v === 'string' && LEAK.test(v)) leaks.push(`${ln + 1}:${ch} → ${v.slice(0, 120)}`);
        }
      }
      expect(leaks).toEqual([]);
    });
  }, 120000);
});

describe.concurrent.skipIf(!tsgoAvailable)('code actions', () => {
  test('the auto-import quickfix maps its edit into the existing Rip import clause', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', 'import { answer } from "./util.rip"\nk = answer\ny = shout\n');
      const missing = api.diagnostics('app.rip').find((d) => d.code === 2304);
      expect(missing).toBeDefined();
      const actions = await api.codeAction('app.rip', missing.range, [missing]);
      const fix = actions.find((a) => /import/i.test(a.title));
      expect(fix).toBeDefined();
      expect(fix.kind).toBe('quickfix');
      expect(fix.title).not.toContain('.rip.ts');
      const edits = fix.edit.changes[api.uriOf('app.rip')];
      expect(edits).toHaveLength(1);
      expect(edits[0].range.start).toEqual({ line: 0, character: 15 }); // inside the clause, after `answer`
      expect(edits[0].newText).toBe(', shout');
    });
  }, 30000);

  // THE SPAN. A quickfix is keyed to its diagnostic's range: tsgo looks for
  // its own diagnostic where it is told to, and answers NOTHING when none
  // sits there. Mapping the request with the lenient source→generated
  // flavor lands on the innermost cover row's start, which turns a
  // four-byte name into the whole statement — so a name inside a call
  // argument list got zero fixes while the identical name alone got one.
  // The exact flavor is the rule translate.js already states for anything
  // that identifies or MUTATES a symbol; a code action mutates.
  test('a name buried in a call argument list still gets its quickfix', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', [
        'import { answer } from "./util.rip"',
        "console.log('n:', answer, Math.max(1, 2), shout, answer + 1)",
        '',
      ].join('\n'));
      const missing = api.diagnostics('app.rip').find((d) => d.code === 2304);
      expect(missing, 'the unresolved name is reported').toBeDefined();
      const actions = await api.codeAction('app.rip', missing.range, [missing]);
      expect(actions.some((a) => /import/i.test(a.title)), 'a fix survives the span mapping').toBe(true);
    });
  }, 30000);

  // EVERY IMPORT SPELLING takes an added name. The face's clause is not
  // always the author's — `import { }` emits as `import {}` (the space is
  // not carried) and a bare `import './x.rip'` grows minted braces nobody
  // wrote — so tsgo rewrites bytes the user has never seen and the verbatim
  // check refuses. Driven before the fix: those two offered ZERO fixes
  // where the other two offered one each.
  //
  // The two that CAN map keep their minimal edit; only the two that cannot
  // widen to a whole-line rewrite. That asymmetry is asserted, because a
  // fix that widened everything would pass this suite while needlessly
  // rewriting lines the user did not ask to have rewritten.
  const SPELLINGS = [
    // A whole-line rewrite replaces the line INCLUDING its newline, so the
    // expected text carries one; a clause-only edit does not.
    ["import { } from './util.rip'", "import { shout } from './util.rip'\n", 'whole line'],
    ["import {} from './util.rip'", '{ shout }', 'clause only'],
    ["import { answer } from './util.rip'", ', shout', 'clause only'],
    // A SIDE-EFFECT import is left ALONE, and the name arrives on a new line —
    // TypeScript's own answer, and the reason the grammar had to distinguish
    // the two forms. While `import './x.rip'` and `import {} from './x.rip'`
    // shared a parse tree, the emitter wrote the empty-clause form for both,
    // tsgo saw a named list waiting to be filled, and the fix rewrote a
    // statement the author never asked to change.
    ["import './util.rip'", "import { shout } from './util.rip'\n", 'new line'],
  ];
  for (const [spelling, expected, shape] of SPELLINGS) {
    test(`\`${spelling}\` takes an added name (${shape})`, async () => {
      await inWorkspace({ 'util.rip': UTIL }, async (api) => {
        await api.open('app.rip', `${spelling}\nk = shout('x')\n`);
        const missing = api.diagnostics('app.rip').find((d) => d.code === 2304);
        expect(missing, 'the unresolved name is reported').toBeDefined();
        const actions = await api.codeAction('app.rip', missing.range, [missing]);
        const fix = actions.find((a) => /^Update import|^Add import/i.test(a.title));
        expect(fix, 'the add-to-existing-import fix is offered').toBeDefined();
        const edits = fix.edit.changes[api.uriOf('app.rip')];
        expect(edits).toHaveLength(1);
        // WHICH LINE the edit touches is the claim. The import under test is
        // line 0; a clause the name can join is edited there, and a
        // side-effect import must not be — its name arrives below it,
        // leaving the statement the author wrote intact. Asserting only the
        // text would pass either way, since both spell the same line.
        if (shape === 'new line') {
          expect(edits[0].range.start.line, 'the side-effect import is untouched').toBeGreaterThan(0);
        } else {
          expect(edits[0].range.start.line, 'the existing clause is edited in place').toBe(0);
        }
        // Rip spelling throughout: the author's single quotes survive, and
        // no semicolon is minted. `.rip.ts` is the mirror's extension and
        // must never reach the buffer.
        expect(edits[0].newText).toBe(expected);
        expect(edits[0].newText).not.toContain('.rip.ts');
        expect(edits[0].newText).not.toContain(';');
        expect(edits[0].newText).not.toContain('"');
      });
    }, 30000);
  }
});
