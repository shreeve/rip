// The generated-scope inventory: every emitter site that puts a
// FUNCTION SCOPE into generated output (an arrow, an IIFE) is listed
// here with its control-capability policy. A generated scope is a
// control-flow boundary — an unguarded one can capture a source
// `yield`/`await` and emit invalid JavaScript (the silent-miscompile
// class), so a new site must (a) preserve the source control context
// without a function boundary, (b) explicitly support async/generator
// behavior, or (c) reject positioned before emitting — and then add
// its row here. A count drift in an existing row means a site was
// added, removed, or reshaped: re-audit its policy before updating.
//
// This test scans COMPILER SOURCE (never generated output — the
// mapping doctrine's no-scanning rule applies to emitted code and its
// mapping facts, not to auditing the emitter itself).
import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// The emitter's sources: every module under src/emit/, so a site
// registers here in the PR that adds it.
const srcDir = join(import.meta.dir, '../../src');
const src = readdirSync(join(srcDir, 'emit')).filter((f) => f.endsWith('.js')).sort().map((f) => `emit/${f}`)
  .map((f) => readFileSync(join(srcDir, f), 'utf8'))
  .join('\n');

// sig: a byte-exact slice of the emission statement. count: how many
// times it appears. policy: how source control flow is kept legal.
const INVENTORY = [
  { sig: "? 'await (async () => {\\n' : '(() => {\\n'", count: 2,
    site: 'loop accumulator and array/object comprehension in an expression position (the statement `x = <loop>` and `return <loop>` collect in place: assignInPlace, returnInPlace)',
    policy: 'await rides the async form; yield/return/bare break/continue reject via rejectYieldInIIFE' },
  { sig: "? 'await (async () => { ' : '(() => { '", count: 3,
    site: 'multi-statement if, try and switch in an expression position (the statement `x = <construct>` and `return <construct>` lay out in place: assignInPlace, returnInPlace)',
    policy: 'await rides the async form; yield/return/bare break/continue reject via rejectYieldInIIFE' },
  { sig: "? 'await (async () => { throw ' : '(() => { throw '", count: 1,
    site: 'value-position throw',
    policy: 'await rides the async form; yield/return/bare break/continue reject via rejectYieldInIIFE' },
  { sig: "this.b.emit('(() => ');", count: 1,
    site: "computed ('~=') lowering",
    policy: 'the computed body rejects both yield and await with its own positioned errors (computeds evaluate synchronously)' },
  { sig: "this.b.emit('(() => { ');", count: 1,
    site: 'class field per-evaluation reference captures',
    policy: 'classFieldValue rejects await/yield before the lexical arrow; each field evaluation owns a fresh activation' },
  { sig: "isAsync ? '(async () => ' : '(() => '", count: 2,
    site: 'effectValue (the statement/expression/tail effect funnel); component-body effects',
    policy: 'await rides the async form; yield rejects — in effectValue for every effect position, and again at component collection (the one path that bypasses the funnel)' },
  { sig: "this.b.emit(`${pad}  ${m.name}() { `);", count: 1,
    site: 'hmr `__hmrInit` thunks — one method per `:=` slot, called with the instance as `this`',
    policy: 'a state initializer rejects await and yield at component collection; the thunk re-states the compiled `_init` expression so a patch re-runs a changed initializer without re-running _init' },
  { sig: "this.runtimeName('__computed')}(() => ", count: 2,
    site: 'component computed member (_init and hmr `_hmrRefreshComputeds`)',
    policy: 'computedBody applies the same yield/await rejections as the top-level computed lowering; the hmr twin refreshes bodies on patch without re-running _init' },
  { sig: "key: (params", count: 1,
    site: 'render-gate static descriptor key functions (head; params/query take TS-only face `any` — minted scaffold, the tsScaffoldAny doctrine)',
    policy: 'pure gate analysis admits only literals or params/query member paths; the renderer evaluates each key exactly once' },
  { sig: "this.runtimeName('__effect')}(() => { ", count: 1,
    site: 'render updater effect',
    policy: 'render-wide: renderSyncGuard rejects await/yield where it emits in a render scope (scope depth equals the depth the render opened at); function values push their own scope and pass through' },
  { sig: "this.runtimeName('__effect')}(() => {\\n", count: 2,
    site: 'render if-block and for-block reconciler effects',
    policy: 'emitter-owned statements; embedded user expressions are covered by renderSyncGuard' },
  { sig: "this.runtimeName('__batch')}(() => {\\n", count: 2,
    site: 'render reconciler batch windows (if-block; detach path)',
    policy: 'emitter-owned statements; embedded user expressions are covered by renderSyncGuard' },
  { sig: "if (hasRef) this.b.emit(`${this.runtimeName('__batch')}(() => `);", count: 1,
    site: 'render for-block batch window',
    policy: 'emitter-owned statements; embedded user expressions are covered by renderSyncGuard' },
  { sig: "this.runtimeName('__ownerFrame')}().add(() =>", count: 2,
    site: 'render if/for cleanup registrations',
    policy: 'emitter-owned statements only — no user expression embeds' },
  { sig: '() => ${leaving}.d(true)', count: 1,
    site: 'render transition completion callback',
    policy: 'emitter-owned statement only — no user expression embeds' },
  { sig: "() => ${this.runtimeName('__detachRef')}", count: 1,
    site: 'render ref cleanup registration',
    policy: 'emitter-owned statement only — no user expression embeds' },
  { sig: "if (${instVar}) ${target}.addEventListener('${event}', (${ev}", count: 1,
    site: 'child-component event prop listener (head; the wrapper param takes a TS-only `: any` before the arrow tail)',
    policy: 'handler expressions are covered by renderSyncGuard; function handlers pass through with their own context' },
  { sig: ") => ${this.runtimeName('__batch')}(() => (`);", count: 1,
    site: 'child-component event prop listener (arrow tail)',
    policy: 'handler expressions are covered by renderSyncGuard; function handlers pass through with their own context' },
  { sig: "] = ${this.runtimeName('__mountChild')}(${self()}, '${name}', () => `);", count: 1,
    site: 'child-component construction thunk (the runtime calls it once, under the parent and inside the containment)',
    policy: 'prop expressions are covered by renderSyncGuard (await/yield reject); return/break/continue cannot stand in a prop value (value-position lowerings reject them); `this` and `arguments` stay lexical' },
  { sig: "this.b.emit(`, (${paramName}) => {`);", count: 1,
    site: 'child-component body projection (the runtime calls it once, under the new instance, which it passes as the minted parameter)',
    policy: 'the body is render DSL: its embedded expressions are covered by renderSyncGuard, and render statements carry no control transfer' },
  { sig: "${el}.addEventListener('${eventName}', (${ev}", count: 1,
    site: 'element event listener (head; the wrapper param takes a TS-only `: any` before the arrow tail)',
    policy: 'handler expressions are covered by renderSyncGuard; function handlers pass through with their own context' },
  { sig: ") => ${this.runtimeName('__batch')}(() => `);", count: 1,
    site: 'element event listener (arrow tail)',
    policy: 'handler expressions are covered by renderSyncGuard; function handlers pass through with their own context' },
  { sig: "${el}.addEventListener('${event}', (${ev}", count: 1,
    site: 'two-way binding write-back listener (head; the param takes a TS-only `: any` before the arrow tail)',
    policy: 'binding targets are covered by renderSyncGuard' },
  { sig: "this.b.emit(') => { ');", count: 1,
    site: 'two-way binding write-back listener (arrow tail)',
    policy: 'binding targets are covered by renderSyncGuard' },
  { sig: '() => this.b.emit(itemVar));', count: 1,
    site: 'keyed render reconciliation callback (head; item/index params take TS-only face types; the item parameter marks the loop head\'s declaration)',
    policy: 'the key expression is covered by render-wide renderSyncGuard as the synchronous callback emits' },
  { sig: "this.b.emit(') => ');", count: 2,
    site: 'keyed render reconciliation callback (arrow tail); render-gate key-fn arrow tail',
    policy: 'the key expression is covered by render-wide renderSyncGuard (reconciliation) / pure gate analysis (gate key) as the synchronous callback emits' },
  { sig: '((${p}) =>', count: 2,
    site: 'pick with a single-evaluation source (plain and optional forms, one ternary)',
    policy: 'pick defaults reject both yield and await positioned when the source needs the arrow' },
  { sig: '((s, e) => Array.from({length:', count: 2,
    site: 'range value helpers (inclusive and exclusive)',
    policy: 'emitter-owned callbacks receive already-evaluated source operands; no source body or control transfer is embedded' },
  { sig: "static MODULO = '((n, d) =>", count: 1,
    site: 'true-modulo helper',
    policy: 'emitter-owned helper receives source operands as evaluated call arguments; no source body or control transfer is embedded' },
  { sig: 'static MEMBER_IN = "((k, c) =>', count: 1,
    site: 'single-read membership helper',
    policy: 'emitter-owned helper receives source operands as evaluated call arguments; no source body or control transfer is embedded' },
  { sig: "`${i > 0 ? ',' : ''} ${n}: function (this: `", count: 1,
    site: 'schema/component behavior object member (face only)',
    policy: 'TS-only: re-states a body already emitted through computedBody, whose await/yield rejections govern both, and the region strips out of generated JavaScript' },
  { sig: 'builder.emit(`(() => {\\n${unit.body}', count: 1,
    site: 'inline runtime unit wrapper',
    policy: 'wraps repository runtime text, not a source expression; the runtime unit has its own authored function contexts' },
];

// Collect JavaScript string/template literals without depending on line
// numbers or a JavaScript parser package. Template expressions are scanned
// recursively, while their dynamic text normalizes to `${…}` in the owning
// template's signature. Comments and regular-expression bodies are skipped.
// The result is a source-level structural gate: every literal that spells a
// function scope is classified below, including diagnostics and source-function
// emission sites that are deliberately outside the generated-scope inventory.
function scopeLiterals(source, { outputOnly = true } = {}) {
  const found = [];
  let i = 0;

  const quoted = (quote) => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === '\\') { i += 2; continue; }
      if (source[i++] === quote) break;
    }
    found.push({ literal: source.slice(start, i), start });
  };

  // A slash starts a regex where an operand is expected: at the start, after
  // an operator or opening punctuation, after an arrow, or after a keyword
  // that takes an operand (but not a `.return` property).
  const regexMayStart = (before) => before === '' || /[({\[=,:;!?&|]$/.test(before) || before.endsWith('=>') ||
    /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|case|void|delete|throw|new|yield|await|else|do)$/.test(before);

  const regex = () => {
    i++;
    let inClass = false;
    while (i < source.length) {
      const ch = source[i++];
      if (ch === '\\') { i++; continue; }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) break;
    }
    while (/[A-Za-z]/.test(source[i] ?? '')) i++;
  };

  const code = (stopAtBrace = false) => {
    let braces = stopAtBrace ? 1 : 0;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "'" || ch === '"') { quoted(ch); continue; }
      if (ch === '`') { template(); continue; }
      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (ch === '/' && regexMayStart(source.slice(0, i).trimEnd())) { regex(); continue; }
      if (stopAtBrace && ch === '{') braces++;
      if (stopAtBrace && ch === '}' && --braces === 0) { i++; return; }
      i++;
    }
  };

  const template = () => {
    const start = i;
    const parts = ['`'];
    i++;
    while (i < source.length) {
      const ch = source[i];
      if (ch === '\\') {
        parts.push(source.slice(i, i + 2));
        i += 2;
      } else if (ch === '`') {
        parts.push('`');
        i++;
        found.push({ literal: parts.join(''), start });
        return;
      } else if (ch === '$' && source[i + 1] === '{') {
        parts.push('${…}');
        i += 2;
        code(true);
      } else {
        parts.push(ch);
        i++;
      }
    }
    found.push({ literal: parts.join(''), start });
  };

  code();
  // Include partial arrow/function tokens as well as complete spellings.
  // A scope assembled across several emit() calls must still expose either
  // its `=>` fragment or its `function` keyword to this classification.
  const scopeSpelling = /=>|\bfunction\*?\b/;
  const outputLiteral = ({ start }) => {
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const lineEnd = source.indexOf('\n', start);
    const line = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
    return /\.emit\s*\(/.test(line) ||
      /\bstatic\s+(?:MODULO|MEMBER_IN)\s*=/.test(line) ||
      /[?:]\s*['"]\(\(s,\s*e\)\s*=>/.test(line);
  };
  const scoped = found
    .filter(({ literal }) => scopeSpelling.test(literal.slice(1, -1)))
    .map((item) => ({ ...item, output: outputLiteral(item) }));
  return scoped
    .filter((item) => !outputOnly || item.output)
    .reduce((counts, { literal }) => counts.set(literal, (counts.get(literal) ?? 0) + 1), new Map());
}

const generated = (literal, count, policy) => ({ literal, count, kind: 'generated', policy });
const excluded = (literal, count, reason) => ({ literal, count, kind: 'excluded', reason });

const LITERAL_CLASSIFICATION = [
  generated("'(() => '", 3, "effect bodies reject yield and carry await on the async spelling; the computed ('~=') lowering rejects both"),
  generated("'(() => { '", 4, 'value lowerings reject captured control; class fields reject await and yield'),
  generated("'(() => { throw '", 1, 'value throw rejects captured control'),
  generated("'(() => {\\n'", 2, 'comprehensions reject captured control'),
  generated("'((n, d) => { n = +n; d = +d; return (n % d + d) % d; })'", 1, 'helper receives evaluated operands as parameters'),
  generated("'((s, e) => Array.from({length: Math.abs(e - s) + 1}, (_, i) => s + (i * (s <= e ? 1 : -1))))'", 1, 'range helper receives evaluated endpoints as parameters'),
  generated("'((s, e) => Array.from({length: Math.max(0, Math.abs(e - s))}, (_, i) => s + (i * (s <= e ? 1 : -1))))'", 1, 'range helper receives evaluated endpoints as parameters'),
  generated("'(async () => '", 2, 'effect bodies carry source await on the async spelling'),
  generated("'await (async () => { '", 3, 'value lowerings carry source await and reject captured control'),
  generated("'await (async () => { throw '", 1, 'value throw carries source await and rejects captured control'),
  generated("'await (async () => {\\n'", 2, 'comprehensions carry source await and reject captured control'),
  excluded("'function '", 2, 'source def emission, including the TS signature face'),
  excluded("'function'", 2, 'source thin-function emission'),
  excluded("'function* '", 1, 'source generator-def emission'),
  excluded("'function*'", 1, 'source generator-function emission'),
  excluded("'=>'", 1, 'source fat-arrow emission'),
  generated(`"((k, c) => Array.isArray(c) || typeof c === 'string' ? c.includes(k) : k in c)"`, 1, 'helper receives evaluated operands as parameters'),
  generated(`"((k, c) => Array.isArray(c) || typeof c === 'string' ? c.includes(k) : "`, 1, 'the membership helper\'s face spelling, its key wrapped TypeScript-only; receives evaluated operands as parameters'),
  generated("`(() => {\\n${…}\\nreturn { ${…} };\\n})()`", 1, 'repository runtime text is wrapped, not a source expression'),
  generated("` = ${…}(() => `", 2, 'component computed body (_init + hmr refresh) rejects await and yield'),
  generated("`((${…}) => ({`", 1, 'pick defaults reject await and yield before capture'),
  generated("`((${…}) => ${…} == null ? undefined : ({`", 1, 'optional pick defaults reject await and yield before capture'),
  generated("') => '", 2, 'keyed reconciliation callback and render-gate key-fn arrow tails; each key expression is validated before emission'),
  generated("`, (${…}) => {`", 1, 'child-component body projection; its render DSL expressions are covered by renderSyncGuard, and its parameter is minted against the construct'),
  generated("`[${…}, ${…}] = ${…}(${…}, '${…}', () => `", 1, 'child-component construction thunk; prop expressions are covered by renderSyncGuard and value-position control rejections'),
  generated("') => { '", 1, 'binding write-back listener arrow tail; targets are covered by renderSyncGuard'),
  generated("`) => ${…}(() => (`", 1, 'child-component listener arrow tail; handler control is validated before emission'),
  generated("`) => ${…}(() => `", 1, 'element listener arrow tail; handler control is validated before emission'),
  generated("`(this._refCleanups ??= []).push(() => ${…}(this.`", 1, 'emitter-owned ref cleanup; the ref NAME emits after it, through the primitive channel that gives the read its own source span'),
  excluded("`) as (e: ${…}) => unknown`", 1, 'TypeScript function type (the typed event-handler cast), erased from generated JavaScript'),
  excluded("') => unknown'", 1, 'TypeScript function type (the typed event-handler cast whose type a site emits piecewise, mapping each copy of a user name), erased from generated JavaScript'),
  excluded("` as (e: ${…}) => unknown)`", 1, 'TypeScript function type (the typed bare-member handler cast), erased from generated JavaScript'),
  excluded("`${…} ${…}: function (this: `", 1, 'the face behavior object re-states a computed body already emitted through computedBody, whose await/yield rejections govern both; a TypeScript-only region, erased from generated JavaScript'),
  excluded("' = __computed(() => this.'", 1, 'the render-gate face twin restates the read pure gate analysis already admitted (a literal @stash path and a literal or params/query key — no control flow can appear); a TypeScript-only region, erased from generated JavaScript'),
  excluded("'\\ndeclare function __ripAmbientStash<T>(v: T): T;\\n'", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("'\\ndeclare function __ripIndexed<T>(xs: T & __RipIndexed<T>): [T] extends [never] ? T : [__RipIndexed<T>] extends [never] ? ArrayLike<any> : T;\\ntype __RipIndexed<T> = [T] extends [never] ? T : unknown extends T ? T : T extends null | undefined ? T : T extends Iterable<unknown> ? T : T extends { readonly length: number } ? (string extends keyof T ? never : T) : never;\\n'", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("'\\ndeclare function __ripMemberKey<C>(): <K>(k: [C] extends [readonly unknown[] | string] ? K : K & PropertyKey) => PropertyKey;\\n'", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("'\\ndeclare function __ripNarrow(c: unknown): asserts c;\\n'", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("'\\ndeclare function __ripNarrowed<T extends { value: unknown }>(c: T): { readonly value: NonNullable<T[\\'value\\']>; read(): NonNullable<T[\\'value\\']> };\\n'", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("`\\ndeclare function __ripRoute<const T extends string>(s: ${…}): T;\\n`", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("`\\ndeclare function __ripSourceKey<const T extends ((${…}) | \\`\\${${…}}.\\${string}\\`)>(s: T): T;\\n`", 1, 'an ambient declaration carries no body — no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  excluded("`${…}declare static mount: (target?: globalThis.Node | string) => InstanceType<typeof this>;\\n`", 1, 'the static mount mirror the runtime base supplies untyped — a declared member carries no body, so no source control flow can inhabit it; a TypeScript-only region, erased from generated JavaScript'),
  generated("`function ${…}() {\\n  return ${…};\\n}`", 1, 'the __DATA__ section: an emitter-owned declaration returning the section text as a string literal; no source expression or control transfer is embedded'),
  generated("`${…}  if (${…}._t) { ${…}.f(); ${…}(${…}._first, ${…}._t, 'leave', () => ${…}.d(true)); }\\n`", 1, 'emitter-owned transition callback'),
  generated("`${…}(() => { `", 1, 'render control is rejected before updater emission'),
  generated("`${…}(() => `", 1, 'emitter-owned render batch window'),
  generated("`${…}${…}(() => {\\n`", 3, 'render control and batch windows are validated before reconciler emission'),
  generated("`${…}${…}().add(() => { for (const ${…} of ${…}.blocks) { try { ${…}.d(true); } catch {} } ${…}.blocks = []; ${…}.keys = []; ${…}.items = []; });\\n`", 1, 'emitter-owned loop cleanup'),
  generated("`${…}${…}().add(() => { if (${…}) { ${…}.d(true); ${…} = null; } });\\n`", 1, 'emitter-owned conditional cleanup'),
  generated("`${…}if (detaching) ${…}(() => {\\n`", 1, 'emitter-owned detach batch window'),
].sort((a, b) => a.literal.localeCompare(b.literal));

describe('generated-scope inventory', () => {
  for (const row of INVENTORY) {
    test(`${row.site} — ${row.sig.slice(0, 40)}`, () => {
      expect(src.split(row.sig).length - 1).toBe(row.count);
    });
  }

  test('every scope-like emitter literal has an auditable classification', () => {
    const discovered = [...scopeLiterals(src)]
      .map(([literal, count]) => ({ literal, count }))
      .sort((a, b) => a.literal.localeCompare(b.literal));
    expect(discovered).toEqual(LITERAL_CLASSIFICATION.map(({ literal, count }) => ({ literal, count })));
    for (const row of LITERAL_CLASSIFICATION) {
      if (row.kind === 'generated') expect(row.policy.length).toBeGreaterThan(0);
      else expect(row.reason).toMatch(/source|TypeScript/);
    }
  });

  test('the literal scanner reads a slash after a keyword or an arrow as a regex', () => {
    for (const lead of ['return', 'typeof', '(w) =>']) {
      const probe = `const f = (w) => { ${lead} /^["']/.test(w); };\nconst g = '=>';\n`;
      expect([...scopeLiterals(probe, { outputOnly: false })]).toEqual([["'=>'", 1]]);
    }
    expect([...scopeLiterals("const r = x.return / 2; const s = '=>';\n", { outputOnly: false })]).toEqual([["'=>'", 1]]);
  });

  test('indirect scope-like literals cannot bypass the output-site collector', () => {
    const all = scopeLiterals(src, { outputOnly: false });
    const output = scopeLiterals(src);
    const nonOutput = [...all].flatMap(([literal, count]) => {
      const left = count - (output.get(literal) ?? 0);
      return left > 0 ? [{ literal, count: left }] : [];
    });
    const categories = { diagnostic: 0, semantic: 0, type: 0 };
    const unknown = [];
    for (const row of nonOutput) {
      const text = row.literal.slice(1, -1);
      if (row.literal === "'function'" || row.literal === "'=>'" ||
          row.literal === "'(function() {})'" || row.literal === "'(function('" ||
          /^\`\(\$\{…\}function\$\{…\}\(\`$/.test(row.literal)) {
        categories.semantic += row.count;
      }
      else if (/emitter:|requires a function|function target|make the handler|into a member/.test(text)) {
        categories.diagnostic += row.count;
      } else if (/factory function/.test(text)) {
        categories.diagnostic += row.count;
      } else if (/=>/.test(text) &&
          /(?:^<[A-Z][\w$]* extends |\bany\b|:\s*(?:readonly )?(?:number|string|never|void|unknown|T\b)|=>\s*(?:void|never|unknown)|<T>|Promise<|AbortSignal|readonly value|\b__Component\b)/.test(text)) {
        categories.type += row.count;
      } else {
        unknown.push(row);
      }
    }
    expect(unknown).toEqual([]);
    // semantic 20: ctorAtFields' arrow-boundary propagation compares a
    // node head against '=>' — whose `this` an assignment describes,
    // not an emission of one; classMethodForm spells '->' as the kind
    // of the method pair a class-body `def` reads as; analyze.js's
    // FUNC_HEADS names the two function heads its walk tests for; the
    // function predicate and exprCore's dispatch name the function heads,
    // and the predicate walks stop at a function's head, as rejectUnboundIt's walk does.
    // diagnostic 44 counts analyze.js's three block-nesting rejections,
    // the emitter's render-child rejection, and the bare-`it` message
    // names.js keeps for the emitter and analysis.
    // type 0: the runtime names' face signatures live in
    // src/ts/runtime-types.js, outside the emitter's sources.
    expect(categories).toEqual({ diagnostic: 44, semantic: 20, type: 0 });
  });
});
