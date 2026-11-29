// Compilation entry — one call from Rip source text to generated JS plus
// its Source Map V3 object. This is a serialization boundary:
// spans stay [start, end) offsets through the whole pipeline, and become
// file:line:col here, via SourceFile lineStarts, only when a diagnostic
// is formatted for a human.
//
// Every failure mode funnels into CompileError:
//   - lexer rejections (thrown with offset spans attached),
//   - parse diagnostics (offset spans in the parser's diagnostics array),
//   - emitter rejections (thrown through src/emit/core.js positionedError
//     with the offending node's span attached; only the two emit() API
//     guards — failed-parse input, unknown runtimeDelivery — are
//     message-only, since no source node exists for either).
// The message carries the full human-readable form (path:line:col, the
// source line, a caret) so any consumer that just prints `err.message`
// shows a precise diagnostic; the structured fields (path, start, end,
// line, col — 1-based) remain available for tooling.

import { IDENT_SOURCE } from './ident.js';
import { SourceFile } from './source.js';
import { makeParserLexer } from './lexer.js';
import { Parser } from './parser.js';
import { emit, faceClass, requireSwitches } from './emit/emitter.js';
import { toSourceMap } from './sourcemap.js';
import { Mappings } from './stores.js';
// Declaration emission is IDE/CLI weight. The getter below stays sync
// (callers read `.declarations` as a string), so this import is static;
// the browser bundle stubs ts/dts.js so the artifact never carries it.
import { emitDeclarations } from './ts/dts.js';
import { foldDerivedSchemas } from './schema.js';

export class CompileError extends Error {
  constructor(message, { path, start = null, end = null, line = null, col = null } = {}) {
    super(message);
    this.name = 'CompileError';
    this.path = path;
    this.start = start;
    this.end = end;
    this.line = line;
    this.col = col;
  }
}

// The source line at `offset` with a caret under the offending column:
//
//   3 | f(a))
//     |     ^
const excerpt = (file, offset) => {
  const { line, col } = file.lineColAt(offset);
  const lineStart = file.lineStarts[line];
  const lineEnd = line + 1 < file.lineStarts.length ? file.lineStarts[line + 1] - 1 : file.text.length;
  const text = file.text.slice(lineStart, lineEnd).replace(/\r$/, '');
  const gutter = String(line + 1);
  // The caret pad mirrors the prefix's DISPLAY cells: tabs stay tabs
  // (the terminal aligns them identically), and an astral glyph — two
  // UTF-16 units, one cell — pads as one space (structured columns
  // stay UTF-16; only the human rendering adjusts).
  const pad = Array.from(text.slice(0, col)).map((ch) => (ch === '\t' ? '\t' : ' ')).join('');
  return `  ${gutter} | ${text}\n  ${' '.repeat(gutter.length)} | ${pad}^`;
};

const positioned = (file, path, reason, start, end) => {
  const { line, col } = file.lineColAt(start);
  const message = `${path}:${line + 1}:${col + 1}: ${reason}\n\n${excerpt(file, start)}`;
  return new CompileError(message, { path, start, end, line: line + 1, col: col + 1 });
};

// A parse diagnostic as a CompileError, with a hint where the
// rejection has a spelling the author was clearly reaching for. Each
// hint keys on the SOURCE around the offending token — what was
// written, never an internal token kind — so it names the fix:
//   `a ? b`               the nullish default is `??`
//   `(a...) ->`           the rest parameter's dots lead the name
//   `return v for v in l` a comprehension returns parenthesized
//   `import! 'm'`         the awaited dynamic import takes parens
//   `fn()!`               the await bang goes on the callee
//   `if c` / `then …`     `then` belongs on the `if` line
//   `from "./#{x}"`       a module source has no interpolation
//   `{"s"}` / `{[k]}`     a shorthand pair's key is a name
const SHORTHAND_NONNAME = /[{,]\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\d[\w.]*|:[\w$]+|@?\[[^\]\n]*\])\s*$/;
const parseHint = (file, d) => {
  const src = file.text;
  const before = src.slice(0, d.start);
  const at = src.slice(d.start);
  const line = before.slice(before.lastIndexOf('\n') + 1);
  if (d.expected?.length === 1 && d.expected[0] === ':' && /^[},\n]/.test(at) && SHORTHAND_NONNAME.test(before)) {
    return 'a shorthand pair\'s key is a name (`{a}` is `{a: a}`) — a literal or computed key takes a value: `{"s": v}`';
  }
  if (d.expected?.[0] === ':' || /\?[ \t]*$/.test(before)) {
    return "a two-operand '?' is incomplete — a default for null/undefined is spelled x ?? y";
  }
  if (/^\.\.\.[^\n]*\)\s*[-=]>/.test(at) && new RegExp(String.raw`[(,]\s*${IDENT_SOURCE}\s*$`).test(before)) {
    return 'a rest parameter is spelled `...name` — the dots lead the name';
  }
  if (/^for\b/.test(at) && /^\s*return\b/.test(line)) {
    return '`return` takes one expression — parenthesize the comprehension: `return (v for v in list)`';
  }
  if (/^!/.test(at) && /\bimport\s*$/.test(before)) {
    return "an awaited dynamic import is spelled `import!('mod')` — the call parens are required";
  }
  if (/^!/.test(at) && /\)\s*$/.test(before)) {
    return 'the await bang goes on the callee — `fn!()`, not `fn()!`';
  }
  if (/^if\b[^\n]*\n[ \t]*then\b/.test(at)) {
    return '`then` belongs on the `if` line (`if c then …`) — or indent the body beneath the condition';
  }
  if ((/^"(?:[^"\\\n]|\\.)*#\{/.test(at) || /^"""(?:(?!""")[^\\]|\\[\s\S])*#\{/.test(at)) &&
      /\b(?:from|import)\s*$/.test(before)) {
    return 'a module source is a plain string — an interpolated path has no static value; a computed path loads with `import("…")`';
  }
  return null;
};

const diagnosticError = (file, path, d) => {
  const hint = parseHint(file, d);
  const message = hint !== null ? `${d.message}\n  (${hint})` : d.message;
  return positioned(file, path, message, d.start, d.end);
};

// source text → { code, map, stores, mappings, trivia, declarations }.
// `map` is the Source Map V3 object for `code` (serialize or inline as
// the consumer requires), built on first access and memoized — the
// loader and `rip -c --map` read it; the checker, the editor, the
// browser loader outside debug, Sites bundling and the REPL never do,
// and pay nothing for it. `stores` is the Stores query layer over the
// parse's NodeStore/RoleStore rows and `mappings` the Mappings query
// layer over the emission's MappingStore rows — the bidirectional-mapping surface
// consumed by `rip --explain` and by declaration emission.
// `trivia` is the lexer's span-anchored comment/blank channel (deliberately —
// span-anchored only, no leading/trailing attachment).
// `declarations` is the module's .d.ts text,
// generated from the recorded annotation spans on first access and
// memoized — consumers that never read it (the loader, plain compiles)
// pay nothing, and the compiler never writes declaration files. Throws
// CompileError on any lexer, parser, or emitter rejection; declaration
// emission's own rejections surface as CompileError on access.
// `mappings: false` records no MappingStore row (`mappings` and `map`
// are then empty) for a caller that reads neither; the TS face always
// records.
// `runtimeDelivery` selects how feature runtimes reach the
// output when the program uses one: 'inline' (the default — compiled
// output is assumed carried away, so it is self-contained, the
// runtime inlined once) or 'import' (toolchain paths — the loader —
// where resolution of the shared runtime module is guaranteed).
// Programs using no feature runtime are byte-identical under every
// mode (the zero-cost gate).
// `face` selects the emission surface: 'js' (default — the
// shipping emission, every byte as always) or 'ts' (the editor
// face — the same emission plus TypeScript type syntax, consumed by
// the editor/tooling path only, never a shipping target). A TS-face
// result additionally carries `tsRegions` — the recorded [start, end)
// generated spans of every TS-only byte, whose deletion reproduces
// the JS emission exactly (the byte-equality invariant).
// `foldProjections` statically folds derived-schema algebra
// (`V = User.pick("id")`) into self-contained schema literals — the
// browser-bundle extractor's option; OFF by default so every other
// path keeps the runtime algebra and its `_sourceModel` back-pointer.
// `ambientBindings` seeds the emitter's program scope with bindings
// from OUTSIDE this source (the REPL's prior lines): `[{name, kind}]`
// with kind plain / state / computed / effect / readonly / import /
// class / def. A seeded name emits exactly as if its
// declaration were in-file — reactive reads/writes unwrap `.value`,
// readonly and computed writes reject positioned, the name never
// re-hoists, and minted temporaries dodge it.
// `repl: true` (off by default, zero effect when off) shapes the
// emission for REPL evaluation inside an async function body: the
// final top-level expression statement lands in a MINTED result slot
// (reported as `replResultName`; null when nothing captured), and
// top-level static imports lower to awaited dynamic imports.
// `tolerant: true` (off by default) is the EDITOR's face compile: an
// incomplete buffer — an open bracket at end of input, a trailing
// member dot — still compiles, with zero-width holes at the
// incompleteness, and the rejections that would have thrown are
// returned as `parseDiagnostics` instead. Tolerance is never
// acceptance: a recovered compile always carries at least one
// diagnostic, and errors recovery cannot repair still throw. The
// mechanism lives in the lexer's synthetic closers and the generated
// driver's repair table (solar.rip). The boundary is the TOKEN level:
// recovery synthesizes whole tokens (closers, holes), so end of input
// INSIDE a token — an unterminated string, heredoc, heregex, or an
// open `#{` interpolation — still throws. There is no half-token to
// fabricate, and inventing a closing quote would change what every
// byte after it means; the editor rides out those keystrokes on the
// last good face instead.
export function compile(source, options = {}) {
  // Every switch rejects before the parse, so a bad option never hides
  // behind a syntax error.
  const { path = '<anonymous>', mappings, strict, script, browserModule, repl, hmr } = options;
  try {
    requireSwitches('compile', { mappings, strict, script, browserModule, repl, hmr });
  } catch (err) {
    throw new CompileError(`${path}: ${err.message}`, { path });
  }
  return emitSource(parseSource(source, options), options);
}

// compile() in its two halves, for a caller that emits one parse more
// than once — `rip check` re-emits a file with pins after probing it,
// and only the emission depends on pins. The parse is everything up to
// the tree, including what rewrites the tree (projection folding), so
// an emission never mutates what a later emission reads. Options that
// shape the parse — the face, whether it is tolerant, folding — are
// fixed by parseSource; emitSource rejects a different face or
// tolerance rather than emit from a parse that does not carry what that
// face reads.
export function parseSource(source, { path = '<anonymous>', face = 'js', tolerant = false, foldProjections = false } = {}) {
  // One stable identifying error for a non-string source — without
  // it, malformed input fails in whichever subsystem dereferences it
  // first, with an incidental TypeError.
  if (typeof source !== 'string') {
    const kind = source === null ? 'null' : Array.isArray(source) ? 'an array' : `a ${typeof source}`;
    throw new CompileError(`compile: source must be a string; got ${kind}`, { path });
  }
  // A non-boolean switch, or a face this build lacks (the browser bundle
  // has no TS face), rejects before the parse, whatever the source.
  try {
    requireSwitches('compile', { tolerant, foldProjections });
    faceClass(face);
  } catch (err) {
    throw new CompileError(`${path}: ${err.message}`, { path });
  }
  const file = new SourceFile(source, path);

  const parser = Parser();
  // So does tolerant parsing in a build without the parser's repair module
  // (the browser bundle stubs it out).
  if (tolerant && parser.repair == null) {
    throw new CompileError(`${path}: tolerant parsing is unavailable in this build`, { path });
  }
  parser.lexer = makeParserLexer(path, { tolerant });

  let result;
  try {
    result = parser.parse(source, { tolerant });
  } catch (err) {
    // Lexer rejections carry offset spans; anything else is a bug, not
    // a diagnostic — let it propagate.
    if (typeof err.start !== 'number') throw err;
    throw positioned(file, path, err.reason ?? err.message, err.start, err.end);
  }

  if (result.diagnostics.length > 0 && !(tolerant && result.sexpr != null)) {
    throw diagnosticError(file, path, result.diagnostics[0]);
  }

  if (foldProjections) foldDerivedSchemas(result.sexpr);
  // The scanner ends the program at a `__DATA__` line; the section's
  // text and the marker's 1-based line (where DATA is declared) ride to
  // the emitter. Offsets before the marker are the file's own, so every
  // diagnostic and mapping span stays exact.
  const data = parser.lexer.dataSection();
  const dataPayload = data?.text ?? null;
  const dataLine = data === null ? null : file.lineColAt(data.start).line + 1;
  return { source, path, file, face, tolerant, dataPayload, dataLine, result };
}

// Emits a parse. `face`, `tolerant` and `path` must equal the parse's own, else
// CompileError. Emitter rejections surface as positioned CompileErrors;
// `map` is built lazily on first read.
export function emitSource(parsed, { path = '<anonymous>', mappings = true, runtimeDelivery = 'inline', face = 'js', pins = null, strict = false, script = false, browserModule = false, ambientBindings = null, repl = false, tolerant = false, hmr = false, appStashSpec = null, routesUnion = null, routeParams = null } = {}) {
  if (face !== parsed.face || tolerant !== parsed.tolerant || path !== parsed.path) {
    throw new CompileError(`emitSource: emits the parse it was given — face ${JSON.stringify(face)}, tolerant ${tolerant}, path ${JSON.stringify(path)} must match the parse (face ${JSON.stringify(parsed.face)}, tolerant ${parsed.tolerant}, path ${JSON.stringify(parsed.path)})`, { path });
  }
  const { source, file, dataPayload, dataLine, result } = parsed;

  let emitted;
  try {
    emitted = emit(result, { source, mappings, runtimeDelivery, face, pins, strict, script, browserModule, dataPayload, dataLine, ambientBindings, repl, hmr, tolerant, modulePath: path, appStashSpec, routesUnion, routeParams });
  } catch (err) {
    // Emitter rejections carry the offending node's offset span
    // (positionedError) and format like every other
    // diagnostic — path:line:col, source line, caret. The path-
    // prefixed message-only form remains for errors with no source
    // position (the emit() API guards) and for spans the stores
    // cannot resolve.
    if (typeof err.start === 'number') {
      throw positioned(file, path, err.message, err.start, err.end);
    }
    // The nesting-bound backstop: any recursive descent that
    // exhausts the engine stack before reaching the emitter's own
    // depth counter still rejects as a named diagnostic, never a
    // bare RangeError.
    if (err instanceof RangeError) {
      throw new CompileError(
        `${path}: emitter: the program nests too deeply to emit (the engine stack was exhausted) — restructure the deepest expression or block`,
        { path },
      );
    }
    throw new CompileError(`${path}: ${err.message}`, { path });
  }

  let map = null;
  let declarations = null;
  return {
    // The parse/lex rejections a tolerant compile carried through
    // instead of throwing — empty on a clean parse, and always empty
    // when `tolerant` is off (a strict compile throws on the first).
    parseDiagnostics: result.diagnostics,
    code: emitted.code,
    get map() {
      return map ??= toSourceMap(emitted, { source, sourcePath: path, file: `${path}.js` });
    },
    stores: emitted.stores,
    // The lexer's token tape, as the parse consumed it (beside `trivia`, the
    // lexer's other channel): the checker's gate and advisories read these
    // tokens rather than lexing the source again.
    tokens: result.tokens ?? null,
    mappings: new Mappings(emitted.mappings),
    // Source spans the compiler consumed as its OWN vocabulary — words that are
    // syntax in their position and reach no face entity, each tagged with the
    // kind that says why. TS face only; empty otherwise.
    vocabulary: emitted.vocabulary ?? [],
    // Source spans the EDITOR stays silent about. Distinct from
    // `vocabulary` on purpose: these are real reads that DO reach a face
    // entity and stay in the mapping population — a ref cell's name, a
    // bind's right-hand name — silent only because at that position they
    // are a channel's target, which the container the lowering wrote
    // through does not honestly describe. TS face only; empty otherwise.
    silences: emitted.silences ?? [],
    // Component member DECLARATION name spans, each flagged `projected`
    // where the face types the member through the lowering's behavior
    // object. A declaration is the author's own vocabulary; a consumer
    // holding an instance reads the container the face declares, and both
    // resolve to the same face symbol — so the editor cannot tell them
    // apart without this. TS face only; empty otherwise.
    memberDecls: emitted.memberDecls ?? [],
    // Source spans of a bare member read or passed under the branch that
    // tested it (the editor drops the nullish arms there). TS face only.
    narrowedDecls: emitted.narrowedDecls ?? [],
    runtimes: emitted.runtimes,
    // The runtime names generated code spells under a minted alias,
    // [{name, local}], because a source binding claims the public name.
    // Delivery binds them itself; a caller that supplies runtimes
    // (runtimeDelivery 'none') binds each `local` to the runtime's
    // `name`, or the program reads an unbound alias.
    runtimeAliases: emitted.runtimeAliases,
    // The program's top-level binding inventory: [{name, kind}] with
    // kind plain / state / computed / effect / readonly / import /
    // class / def — the REPL's `.vars` data and the ambient
    // seed for its next line. Unconditional on every compile.
    bindings: emitted.bindings,
    // Every binding in every emitted scope, including parameters and
    // destructuring names. Audit populations use this inventory to make
    // spelling-based exclusions stand down without re-parsing bindings.
    bindingNames: emitted.bindingNames,
    // repl mode's minted result slot — the name the final expression,
    // assignment, or declaration echo landed in; null when nothing
    // captured (or when repl mode is off).
    replResultName: emitted.replResultName,
    // repl mode's minted import-resolver name — every dynamic-import
    // specifier routes through `<name>(spec)`, and the evaluation
    // environment binds it to a cwd-anchored resolver; null when the
    // program has no import (or repl mode is off).
    replImportResolver: emitted.replImportResolver,
    tsRegions: emitted.tsRegions,
    // Generated spans of face-ECHO text: TS-only re-carries of bodies
    // the real lowering already emitted (the behavior objects). The
    // diagnostic mapper drops a non-exact-mapped diagnostic born here —
    // the real copy publishes the same claim at its own position.
    echoSpans: emitted.echoSpans ?? [],
    globalDecls: emitted.globalDecls ?? [],
    pinnables: emitted.pinnables,
    // Generated spans of a PIN's type text. A pin is the type the compiler
    // inferred for a still-hoisted binding and wrote into the face itself,
    // so nothing at those offsets is the author's claim — which is the one
    // thing a reader asking whether a position is ANNOTATED has to know.
    // TS face only; empty otherwise.
    pinSpans: emitted.pinSpans ?? [],
    // Generated spans of `:=` state names — writable in rip, `const` in the
    // face. The editor clears TypeScript's `readonly` token modifier on these.
    mutables: emitted.mutables,
    // Generated spans of a HOISTED class-expression binding's declaration
    // name. TypeScript classifies a binding from its declaration's
    // initializer, and a forward reference splits the two — the editor
    // repaints the construct the author declared. TS face only.
    classDecls: emitted.classDecls,
    // Generated spans of a RENDER loop's item/index binding names. The
    // render lowering makes the binding a block-function parameter in the
    // face, so tsgo classifies it `parameter`; the editor repaints the
    // construct the author declared. TS face only.
    loopVars: emitted.loopVars,
    // Generated spans of a render loop variable's declaring parameters,
    // every copy, for a variable some read in the program resolves to. The
    // editor drops the unused hint there: a copy the lowering only threads
    // through is no evidence the author's variable is unused. TS face only.
    readLoopVarDecls: emitted.readLoopVarDecls,
    // Generated spans of RENDER ATTRIBUTE names — a component call's prop
    // keys. The editor suppresses semantic tokens on exactly these, so a
    // plain prop and a two-way-bound prop read alike (the TextMate
    // attribute scope). TS face only.
    attrNames: emitted.attrNames,
    // Generated key/value spans of the route-checked surfaces — the
    // diagnostics road re-anchors a whole-value mismatch on an
    // ATTRIBUTE wrap's key, the anchor every other attribute reports
    // on; a ROUTER argument records with a null key and keeps tsgo's
    // anchor, the literal. TS face only; empty otherwise.
    routeWraps: emitted.routeWraps,
    // Per member initializer, the name's source span and the lowered
    // write's left-hand side — a complaint standing on exactly that
    // side lands on the name. TS face only; empty otherwise.
    memberInits: emitted.memberInits,
    // Generated spans of the `__ripSourceKey`-wrapped literals and of
    // the ambient `@stash.<name>` member names — the diagnostics road
    // words a miss covering one from the record, never from the
    // checker's sentence. TS face only; empty otherwise.
    sourceKeys: emitted.sourceKeys,
    stashMembers: emitted.stashMembers,
    // Per `__ripIndexed(…)` wrap of an indexed loop's iterable — the
    // diagnostics road reports a refused iterable once, on the loop's
    // head, from the record. TS face only; empty otherwise.
    indexedLoops: emitted.indexedLoops,
    // The runtime import statements' generated spans: a diagnostic there
    // reports at the file head (the runtime did not resolve).
    runtimeImports: emitted.runtimeImports,
    // A STASH MODULE's own top-level keys (`{ keys, complete }`), read
    // off its binding's object literal; null for every other module.
    // The diagnostics road of a DEPENDENT names these in a miss.
    stashKeys: emitted.stashKeys,
    renderPairs: emitted.renderPairs,
    kinds: emitted.kinds,
    // SOURCE spans of intrinsic-element positions the editor answers
    // from the compiler's own record (RULINGS.md, the render rows): the
    // element TAG word (its face position is a string literal — no
    // symbol) and the `ref` channel word, each carrying the tag, its
    // namespace, and for `ref` the cell's name. TS face only.
    intrinsics: emitted.intrinsics ?? [],
    // SOURCE span and spelling of every component tag's constructor reference.
    componentUses: emitted.componentUses ?? [],
    componentProps: emitted.componentProps ?? {},
    // The names this module publishes as namespaces (`export * as X`).
    namespaceExports: emitted.namespaceExports ?? [],
    // The module-scope component bindings.
    componentNames: emitted.componentNames ?? [],
    // The exported object literals whose every value is one of those
    // components (`export Controls = { Panel, Row }`) — a tag qualifies
    // through such an object as it does through a module namespace.
    partNames: emitted.partNames ?? [],
    // Generated spans of every reference to an IMPORTED binding, each with
    // its original exported name and module. One file's compile cannot
    // know an imported name's kind — the editor resolves the specifier and
    // asks the declaring module. TS face only; empty otherwise.
    importedRefs: emitted.importedRefs,
    // Generated spans of each free reference to a name runtime delivery
    // injected, with the runtime's key and whether the face types it:
    // `[start, end, name, runtime, typed]`. TS face only.
    runtimeRefs: emitted.runtimeRefs,
    // Emitted module-specifier spans, recorded at emission — the
    // browser module loader splices resolved specifiers by offset.
    imports: emitted.imports,
    // The lexer's span-anchored trivia channel : comments and
    // blank-line runs as {kind, start, end, text}, source order —
    // never fed to the parser, relayed for rewrite/LSP consumers
    // (span-based edits keep comment bytes untouched by construction).
    trivia: result.trivia ?? [],
    get declarations() {
      if (declarations === null) {
        try {
          declarations = emitDeclarations({ sexpr: result.sexpr, stores: emitted.stores, source });
        } catch (err) {
          throw new CompileError(`${path}: ${err.message}`, { path });
        }
      }
      return declarations;
    },
  };
}

// Is `source` a complete program, a legal prefix of one, or broken?
// The REPL's continue/report decision, owned by the lexer+parser —
// never a bracket-counting heuristic over text. Returns
//   { status: 'complete' }
//   { status: 'incomplete' }
//   { status: 'error', error: CompileError }  — positioned, exactly
//     what compile() would throw for the same source.
//
// The classification facts, in order:
//   1. A lexer rejection whose delimiter was still OPEN at end of
//      input (err.openAtEnd — unclosed bracket, unterminated
//      string/heredoc, open heregex) is incomplete; any other lexer
//      rejection is a hard error (a newline-broken single-line
//      string can never be closed by more input).
//   2. A parse diagnostic got 'end of input' is incomplete.
//   3. Any other diagnostic classifies by the classifier's single
//      owned probe: reparse with one INDENTED continuation line
//      appended (one level deeper than the last line). A bodiless
//      block header (`if x` retags to POST_IF without mentioning end
//      of input) parses clean under the probe — by definition a
//      legal prefix; a genuine mid-input error stays broken.
// A prefix-complete program (`class Foo`) parses clean and reports
// complete — deciding to WAIT on it is the caller's policy, not a
// language fact.
export function classifyCompleteness(source) {
  if (typeof source !== 'string') {
    const kind = source === null ? 'null' : Array.isArray(source) ? 'an array' : `a ${typeof source}`;
    throw new CompileError(`classifyCompleteness: source must be a string; got ${kind}`);
  }
  const path = '<repl>';
  const file = new SourceFile(source, path);
  const parse = (text) => {
    const parser = Parser();
    parser.lexer = makeParserLexer(path);
    return parser.parse(text);
  };
  let result;
  try {
    result = parse(source);
  } catch (err) {
    if (typeof err.start !== 'number') throw err; // a bug, not a diagnostic
    if (err.openAtEnd === true) return { status: 'incomplete' };
    return { status: 'error', error: positioned(file, path, err.reason ?? err.message, err.start, err.end) };
  }
  if (result.diagnostics.length === 0) return { status: 'complete' };
  const d = result.diagnostics[0];
  if (d.got === 'end of input') return { status: 'incomplete' };
  const lastLine = source.slice(source.lastIndexOf('\n') + 1);
  const probe = `${source}\n${/^[ \t]*/.exec(lastLine)[0]}  0`;
  try {
    if (parse(probe).diagnostics.length === 0) return { status: 'incomplete' };
  } catch {
    // The probe line broke tokenization — the original diagnostic stands.
  }
  return { status: 'error', error: diagnosticError(file, path, d) };
}
