// The emitter's entry: emit() — option normalization
// (ambientBindings), the face choice, the result shape ({code, mappings,
// stores, bindings, ...}), delivery decisions and the public re-exports
// (runtime table, face helpers, shape helpers). The per-construct
// lowerings live in the area modules beside this file, the context and
// the statement/expression dispatch in core.js. JsFace (hooks.js) is the
// JS face; TsFace (face.js) extends it into the TS face.
//
// Every character is written THROUGH a MappingBuilder (src/emit/mapping.js)
// so each emitted node and role gains exact MappingStore rows when asked
// for. The emitter never replaces AST arrays: it only reads the tree, so
// every WeakMap nodeId join stays live.
import { Stores } from '../stores.js';
import { MappingBuilder } from './mapping.js';
import { analyze, normalizeAmbient } from './analyze.js';
import { runtimeRequires } from './runtimes.js';
import { Context, collectTsDirectives, program } from './core.js';
import { useAnalysis } from './scope.js';
import { mintName } from './names.js';
import { RUNTIME_TABLE, runtimeText } from './delivery.js';
import { JsFace } from './hooks.js';
import { TsFace } from './face.js';

export { PROTO_GENERIC_PARAMS, moduleSourceText } from './helpers.js';
export { protoMemberTarget, ctorAtFields, isModuleImportNode } from './tree.js';
export { _runtimeTable, _runtimeExports } from './delivery.js';

// The face of each name. A build without the TS face (the browser
// bundle, whose face.js exports a null TsFace) has none for it.
const FACES = { js: JsFace, ts: TsFace };

// The face class of `face`. compile() asks before it parses, so a face
// this build lacks rejects whatever the source.
export function faceClass(face) {
  if (!Object.hasOwn(FACES, face)) {
    throw new Error(`emitter: unknown face '${face}' — expected 'js' (the shipping emission) or 'ts' (the editor face)`);
  }
  if (FACES[face] === null) throw new Error(`emitter: the ${face.toUpperCase()} face is unavailable in this build`);
  return FACES[face];
}

// An on/off switch is exactly true or false: a truthy stand-in would turn
// its mode half on wherever one site tests truthiness and another `true`.
// An absent switch (undefined) takes its default.
export function requireSwitches(owner, switches) {
  for (const [name, value] of Object.entries(switches)) {
    if (value !== undefined && typeof value !== 'boolean') {
      throw new Error(`${owner}: ${name} must be true or false; got ${value === null ? 'null' : typeof value}`);
    }
  }
}

// The emit option set and its defaults, spelled once: emit() normalizes
// through it and emitSource() reads its own defaults from it. An absent or
// undefined option takes the default here.
//   source, mappings   the text the offsets index; false skips MappingStore rows
//                      (the TS face always records them)
//   runtimeDelivery    'none' | 'import' | 'inline' — how the delivered
//                      runtimes reach the output (see runtimes.js)
//   face               'js' (shipping emission) | 'ts' (editor face)
//   repl, hmr, script, browserModule, tolerant, modulePath, dataPayload
//                      the emission modes Context.options documents
//   dataLine           the __DATA__ marker's line, for analysis
//   ambientBindings    prior REPL lines' bindings, seeded below the program
//   pins, strict, appStashSpec, routesUnion, routeParams
//                      TS-face inputs (see TsFace's constructor)
export const EMIT_DEFAULTS = Object.freeze({
  source: '', mappings: true, runtimeDelivery: 'none', face: 'js',
  pins: null, strict: false, script: false, browserModule: false,
  dataPayload: null, dataLine: null, ambientBindings: null,
  repl: false, hmr: false, tolerant: false, modulePath: null,
  appStashSpec: null, routesUnion: null, routeParams: null,
});

const SWITCHES = ['mappings', 'strict', 'script', 'browserModule', 'repl', 'hmr', 'tolerant'];

// `options` over EMIT_DEFAULTS, validated; keys that are not emit options
// (a caller's compile options) drop.
export function normalizeEmitOptions(options = {}) {
  const o = {};
  for (const key of Object.keys(EMIT_DEFAULTS)) o[key] = options[key] === undefined ? EMIT_DEFAULTS[key] : options[key];
  requireSwitches('emitter', Object.fromEntries(SWITCHES.map((name) => [name, o[name]])));
  if (o.runtimeDelivery !== 'none' && o.runtimeDelivery !== 'import' && o.runtimeDelivery !== 'inline') {
    throw new Error(`emitter: unknown runtimeDelivery '${o.runtimeDelivery}' — expected 'none', 'import', or 'inline'`);
  }
  return o;
}

// parseResult: the generated parser's {sexpr, stores, diagnostics}.
// Returns {code, mappings, stores, …} — mappings are plain MappingStore
// rows (src/stores.js Mappings is the query layer); the result's groups
// are laid out at emitResult. Options: EMIT_DEFAULTS.
// Throws on a failed parse, a non-boolean switch, or an unknown
// runtimeDelivery or face.
export function emit(parseResult, options) {
  if (!parseResult.sexpr) {
    throw new Error('emitter: cannot emit a failed parse');
  }
  const { source, mappings, runtimeDelivery, face, pins, strict, script, browserModule, dataPayload, dataLine, repl, hmr, tolerant, modulePath, appStashSpec, routesUnion, routeParams, ambientBindings } = normalizeEmitOptions(options);
  const Face = faceClass(face);
  const ambient = normalizeAmbient(ambientBindings);
  const tree = parseResult.sexpr;
  const stores = new Stores(parseResult.stores);
  const programId = stores.idOf(tree);
  // The editor face always maps: its consumers read the rows.
  const builder = new MappingBuilder(stores, source, { record: mappings || face === 'ts' });
  const cx = new Context(stores, builder, new Face({ pins, strict, appStashSpec, routesUnion, routeParams }), { script, browserModule, repl, hmr, tolerant, modulePath, dataPayload });
  // The program's binding facts, its delivery decision and its scope
  // rejections, from one walk of the parser's tree. An hmr build exports
  // the component table under the renderer's contract: no module-scope
  // declaring form or write may claim it.
  const reserved = hmr && modulePath ? [{ name: '__hmrComponents', kind: 'the HMR component table' }] : [];
  const facts = analyze(parseResult, { source, face, ambientBindings: ambient, repl, stores, dataLine, reserved });
  useAnalysis(cx, facts);

  cx.face.tsCollectSourceChannels(cx, parseResult.tokens ?? [], parseResult.trivia ?? []);
  // TS directive comments: pair each whole-line `# @ts-…` comment from
  // the trivia channel with the statement it governs.
  collectTsDirectives(cx, tree, parseResult.trivia ?? [], source);
  cx.face.tsCollectValidatorRegistrations(cx, tree);
  cx.face.tsHead(cx, programId);

  // Minted temps and runtime aliases dodge every identifier the
  // module's trees spell and every ambient name, which the environment
  // binds. Runtime names spelled only by generated output get one
  // module-level alias minted against every source binding: the public
  // runtime name by default, preserving bytes and source-spelled
  // references, and a suffixed name on a binding collision, which
  // delivery imports or destructures into. Only a delivered runtime's
  // names register, so a lowering whose runtime analysis did not
  // trigger fails at its spelling (runtimeName).
  cx.temps.used = facts.atoms;
  const { bindings, bindingNames, runtimes } = facts;
  const aliasUsed = new Set(bindingNames);
  for (const rt of RUNTIME_TABLE) {
    if (!runtimes.has(rt.key)) continue;
    for (const name of rt.generatedNames ?? []) {
      cx.runtimeAliases.set(name, mintName(name, aliasUsed));
    }
  }
  if (runtimeDelivery !== 'none') {
    // A seeded name counts as bound: a free reference to a runtime name a
    // prior line bound neither triggers an injection nor is shadowed by one.
    const bound = new Set(facts.bound);
    for (const { name } of ambient) bound.add(name);
    const active = RUNTIME_TABLE.filter((rt) => runtimes.has(rt.key));
    const units = runtimeDelivery === 'import' ? importUnits(active) : inlineUnits(active);
    for (const unit of units) emitRuntimeUnit(cx, programId, unit, bound);
  }
  cx.face.tsSchemaStory(cx, tree, programId);

  // Ambient bindings frame the program from BELOW its own scope: the
  // program's declarations shadow a seed (redeclaration wins), and
  // anything the program does not itself bind resolves to the seed —
  // reactive kinds unwrap, everything else reads plain. The scope
  // entry makes seeded names visible to hoist filtering (the program
  // and every nested function skip re-declaring them).
  if (ambient.length > 0) {
    const reactive = new Set();
    const computed = new Set();
    const readonly = new Set();
    const bound = new Set();
    for (const { name, kind } of ambient) {
      if (kind === 'state' || kind === 'computed') reactive.add(name);
      else bound.add(name);
      if (kind === 'computed') computed.add(name);
      if (kind === 'readonly') readonly.add(name);
    }
    cx.rframes.push({ reactive, computed, bound, ambientReadonly: readonly });
    cx.scopes.push(new Set(ambient.map(({ name }) => name)));
  }
  program(cx, tree);
  if (ambient.length > 0) {
    cx.rframes.pop();
    cx.scopes.pop();
  }
  const globalDecls = cx.face.tsTail(cx, tree);
  // The exported objects whose every value is one of this module's own
  // components — the qualifiers an importer's tag constructs through.
  const partNames = cx.exportedObjects
    .filter(([, values]) => values.every((value) => cx.componentNames.includes(value)))
    .map(([name]) => name);
  const pinnables = pinnableRecords(cx);
  return emitResult({ cx, builder, stores, runtimes, bindings, bindingNames, globalDecls, pinnables, partNames });
}

// The emit result, grouped by who reads it. compile() spreads it into
// its result unchanged: a field keeps its name from here to the caller.
function emitResult({ cx, builder, stores, runtimes, bindings, bindingNames, globalDecls, pinnables, partNames }) {
  return {
    // Output: the JS text and its parse stores. Read by every consumer.
    code: builder.code,
    stores,

    // Mapping rows and generated-span records (source maps, the editor's
    // position joins). tsRegions and echoSpans are the TS face's.
    mappings: builder.rows,
    tsRegions: builder.tsRegions,
    // echoSpans: generated spans of TS-only re-carries of bodies the real
    // lowering already emitted; the diagnostic mapper drops a diagnostic
    // born there, since the real copy publishes the same claim.
    echoSpans: builder.echoSpans,
    // Emitted module-specifier spans: the browser loader splices resolved
    // specifiers by offset.
    imports: cx.importSpans,
    // The runtime import statements' spans: a diagnostic there reports at
    // the file head.
    runtimeImports: cx.runtimeImports,

    // Runtime delivery and the program's bindings: the loader, the REPL
    // (`.vars`, the next line's ambient seed) and audit populations.
    runtimes,
    // runtimeAliases: names generated code spells under a minted alias
    // because a source binding claims the public name. Delivery binds them;
    // a caller supplying runtimes (delivery 'none') binds each `local` to
    // the runtime's `name`.
    runtimeAliases: [...cx.runtimeAliases].filter(([name, local]) => name !== local).map(([name, local]) => ({ name, local })),
    // bindings: top-level [{name, kind}], unconditional on every compile.
    // bindingNames: every name in every emitted scope (parameters and
    // destructuring included), for spelling-based audit exclusions.
    bindings,
    bindingNames,
    // repl mode's minted result slot and dynamic-import resolver; null when
    // nothing captured or imported, or repl is off.
    replResultName: cx.replResultName,
    replImportResolver: cx.replImportResolver,

    // Module shape: what an importer's tags and the editor resolve through.
    namespaceExports: cx.namespaceExports,
    componentNames: cx.componentNames,
    // partNames: exported object literals whose every value is a component
    // of this module (`export Controls = { Panel, Row }`).
    partNames,
    componentUses: cx.face.componentUses,
    componentProps: cx.face.componentProps,
    importedRefs: cx.face.importedRefs,
    runtimeRefs: cx.face.runtimeRefs,

    // The editor's source-span records: the words the compiler consumed,
    // the member and render records, and the diagnostics road's anchors.
    // The face fills them; the JS face leaves them empty.
    // vocabulary: spans the compiler consumed as its own syntax, each
    // tagged with why. silences: real reads the editor stays quiet about
    // because they are a channel's target (a ref cell's name, a bind's
    // right-hand name) the lowering writes through.
    vocabulary: cx.vocabulary,
    silences: cx.silences,
    memberDecls: cx.face.memberDecls,
    narrowedDecls: cx.face.narrowedDecls,
    memberInits: cx.face.memberInits,
    attrNames: cx.face.attrNames,
    intrinsics: cx.face.intrinsics,
    kinds: cx.face.kinds,
    renderPairs: cx.face.renderPairs,
    indexedLoops: cx.face.indexedLoops,
    // loopVars: a render loop's item/index binding names, repainted as the
    // construct the author wrote. readLoopVarDecls: every copy of a read
    // loop variable's declaring parameters, where no unused hint belongs.
    loopVars: cx.loopVars,
    readLoopVarDecls: cx.loopVarDecls.filter((d) => d.owner.readVars.has(d.which)).map((d) => d.span),
    routeWraps: cx.face.routeWraps,
    sourceKeys: cx.face.sourceKeys,
    stashMembers: cx.face.stashMembers,
    stashKeys: cx.face.stashKeys,

    // Editor classification corrections and type pins.
    // globalDecls: declarations the face adds after the program. pinnables: the bindings a pin may type.
    globalDecls,
    pinnables,
    pinSpans: cx.face.pinSpans,
    mutables: cx.face.mutables,
    classDecls: cx.face.classDecls,
  };
}

// Import delivery: one unit per runtime. The specifier is the module's
// file path (decoded: a URL pathname escapes spaces and non-ASCII).
// Under the face it resolves to the declaration beside each runtime,
// generated from the same face types (`bun run decls`).
const importUnits = (active) =>
  active.map((rt) => ({ runtimes: [rt], names: rt.names, imp: decodeURIComponent(rt.url.pathname) }));

// Inline delivery fuses a dependent runtime's body INTO its dependency's
// IIFE — the bodies share one scope (the fragment model), and the fused
// unit binds the union of names (on the TS face it states the union of
// their face types: tsRuntimeUnitTypes).
function inlineUnits(active) {
  const units = [];
  const fused = new Set(active.flatMap((rt) => runtimeRequires(rt)));
  for (const rt of active) {
    if (fused.has(rt.key)) continue;
    // Dependency-first, deduped: a body may only reference names its
    // dependencies already bound, so order is load-bearing.
    const chain = [];
    const visit = (r) => {
      if (chain.includes(r)) return;
      for (const key of runtimeRequires(r)) {
        const dep = RUNTIME_TABLE.find((d) => d.key === key);
        if (dep) visit(dep);
      }
      chain.push(r);
    };
    visit(rt);
    if (chain.length === 1) {
      units.push({ runtimes: [rt], names: rt.names, body: runtimeText(rt) });
      continue;
    }
    units.push({
      runtimes: chain,
      names: chain.flatMap((r) => r.names),
      body: chain.map((r) => runtimeText(r)).join('\n'),
    });
  }
  return units;
}

// One delivery unit's injection: the names it binds that the program
// does not (a generated name always binds, under its minted alias).
function emitRuntimeUnit(cx, programId, unit, bound) {
  const builder = cx.b;
  const generated = new Set(unit.runtimes.flatMap((rt) => rt.generatedNames ?? []));
  const slots = unit.names
    .filter((name) => generated.has(name) || !bound.has(name))
    .map((name) => ({ name, local: generated.has(name) ? cx.runtimeAliases.get(name) : name }));
  if (slots.length === 0) return;
  for (const { name } of slots) {
    cx.injected.set(name, unit.runtimes.find((r) => r.names.includes(name)).key);
  }
  const start = builder.offset;
  if (unit.imp) {
    builder.emit(`import { ${slots.map(({ name, local }) => name === local ? name : `${name} as ${local}`).join(', ')} } from `);
    const specStart = builder.offset;
    builder.emit(JSON.stringify(unit.imp));
    cx.importSpans.push({ start: specStart, end: builder.offset, specifier: JSON.stringify(unit.imp) });
    builder.emit(';\n');
    cx.runtimeImports.push([start, builder.offset]);
  } else {
    const types = cx.face.tsRuntimeUnitTypes(cx, unit, slots);
    builder.emit(`const { ${slots.map(({ name, local }) => name === local ? name : `${name}: ${local}`).join(', ')} }`);
    builder.emit(' = ');
    cx.face.tsCast(cx, () => builder.emit(`(() => {\n${unit.body}\nreturn { ${unit.names.join(', ')} };\n})()`), types);
    builder.emit(';\n');
  }
  builder.syntheticRow(programId, 'runtime', start);
}

// Pin candidates for the editor's probe pass: still-hoisted names whose
// nested references break TS's evolving inference (TS7034). Each carries
// its cache key (`${name}@${valueHash}` — stable across offset shifts),
// plus the GENERATED spans the probe builder splices with: the
// first-write statement's extent and its value expression.
function pinnableRecords(cx) {
  const { b: builder, stores } = cx;
  const pinnables = [];
  for (const { name, node, path, key } of cx.pinnables) {
    if (key === null) continue;
    const id = stores.idOf(node);
    if (id === null) continue;
    const stmtRow = builder.rows.find((r) => r.nodeId === id && r.role === '$self');
    const valueRow = builder.rows.find((r) => r.nodeId === id && r.role === 'value');
    if (!stmtRow || !valueRow) continue;
    pinnables.push({
      name,
      key,
      path: path ?? '',
      stmtGen: [stmtRow.generatedStart, stmtRow.generatedEnd],
      valueGen: [valueRow.generatedStart, valueRow.generatedEnd],
    });
  }
  return pinnables;
}
