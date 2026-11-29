// The browser bundle's structural gates: the committed artifact stays
// byte-fresh against the pinned toolchain, carries no Node reach, and
// the entry's import graph never touches a server-only module. Graph
// edges come from a real parser (Bun.Transpiler), so every import
// spelling — static, dynamic, re-export — is an edge, never a silent
// miss.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from '../../support/spawn.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { describeExtended } from '../../support/extended.js';
import { compile } from '../../../src/compiler.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const artifactPath = resolve(root, 'dist/@rip/rip.js');
const minPath = resolve(root, 'dist/@rip/rip.min.js');
const brPath = resolve(root, 'dist/@rip/rip.min.js.br');

// Server-only surfaces that must never be reachable from the browser
// entry. config/loader/run own the filesystem and process; orm
// owns persistence; migrate and the CLIs own operations.
const FORBIDDEN = new Set([
  'src/loader.js',
  'src/cli/run.js',
  'src/cli/check.js',
  'src/config.js',
  'src/cli/migrate.js',
  'src/cli/schema.js',
  'src/stackmap.js',
  'src/runtime/orm.js',
]);

// The emitter imports fs for inline runtime delivery; the bundle stubs
// it to a loud throw. Nothing else may import a builtin.
const ALLOWED_BUILTINS = new Set(['fs']);

const transpiler = new Bun.Transpiler({ loader: 'js' });

const walkGraph = () => {
  const seen = new Set();
  const externals = new Set();
  const queue = [resolve(root, 'src/browser.js')];
  while (queue.length) {
    const absolute = queue.pop();
    const file = absolute.slice(root.length + 1);
    if (seen.has(file)) continue;
    seen.add(file);
    let source = readFileSync(absolute, 'utf8');
    if (file.endsWith('.rip')) {
      source = compile(source, { path: absolute, runtimeDelivery: 'import' }).code;
    }
    for (const { path } of transpiler.scanImports(source)) {
      if (path.startsWith('.') || path.startsWith('/')) {
        const target = path.startsWith('/') ? path : resolve(dirname(absolute), path);
        if (target.startsWith(`${root}/`)) queue.push(target);
        else externals.add(path);
      } else {
        externals.add(path.replace(/^node:/, ''));
      }
    }
  }
  return { seen, externals };
};

// A typed program: type and interface declarations, a component's typed
// props and members, annotated parameters and returns, a cast, generic
// defs, an overload, a typed prototype member and a schema method's
// typed parameters. The bundle carries no TS face, but type ERASURE is
// the JS face's own work, so the page compiles it to exactly the bytes
// Bun's compiler does.
const TYPED = [
  'type Size = "sm" | "lg"',
  'interface Item',
  '  id: number',
  '  name: string',
  'Badge = component',
  '  @label: string := "x"',
  '  @size?: Size := "sm"',
  '  count: number := 0',
  '  render',
  '    span "#{@label}"',
  'total = (items: Item[]): number -> items.length',
  'n = (total([]) as number) + 1',
  'def id<T>(x: T): T',
  '  x',
  'def area(r: number): number',
  'def area(r)',
  '  r * r',
  'class Box',
  '  def first<T>(xs: T[]): T',
  '    xs[0]',
  'Array::second: () => number = -> @[1]',
  'P = schema :shape',
  '  name! string',
  '  greet: (x: number, tags: string[]) -> "#{@name}#{x}#{tags}"',
].join('\n');

const smokeCompile = (path) => {
  const typed = compile(TYPED, { runtimeDelivery: 'none' }).code;
  const probe = spawnSync('bun', ['-e', [
    `const mod = await import(${JSON.stringify(path)});`,
    "const out = mod.compileToJS('x = 41\\nx + 1');",
    "if (out.code !== 'let x = 41;\\nx + 1;') throw new Error('unexpected output: ' + out.code);",
    `const typed = mod.compileToJS(${JSON.stringify(TYPED)}).code;`,
    `if (typed !== ${JSON.stringify(typed)}) throw new Error('typed component compiled differently: ' + typed);`,
    "if (typeof mod.runtimes.__state !== 'function') throw new Error('missing runtime');",
    "const files = new Map([['probe.rip', \"import { rash } from 'rip/app/rash'\\nexport value = rash(TextEncoder.new().encode('probe'))\"]]);",
    "const compiled = new Map();",
    "const loader = mod.createModuleLoader({ components: { read: p => files.get(p), exists: p => files.has(p), setCompiled: (p, v) => compiled.set(p, v) } });",
    "const probe = await loader.import('probe.rip');",
    "if (!/^[A-Za-z0-9_]{6}$/.test(probe.value)) throw new Error('embedded App package did not resolve');",
    // The bundle carries no TS face: face 'ts' rejects before the parse,
    // so a source that would not parse reports the face, not the source.
    "for (const src of ['x = 1', 'x = (']) for (const run of [() => mod.compile(src, { face: 'ts' }), () => mod.compileToJS(src, { face: 'ts' }), () => mod.compile(src, { face: 'ts', tolerant: true })]) {",
    "  let message = null;",
    "  try { run(); } catch (e) { message = e.message; }",
    "  if (message !== '<anonymous>: emitter: the TS face is unavailable in this build') throw new Error('face ts did not reject before the parse: ' + message);",
    "}",
    // It parses strictly: the repair module is stubbed, so a tolerant
    // compile rejects before the parse, whatever the source.
    "for (const src of ['x = 1', 'x = (']) {",
    "  let error = null;",
    "  try { mod.compile(src, { tolerant: true }); } catch (e) { error = e; }",
    "  if (error?.name !== 'CompileError' || error.path !== '<anonymous>' || error.message !== '<anonymous>: tolerant parsing is unavailable in this build') throw new Error('tolerant did not reject before the parse: ' + error?.message);",
    "}",
    "console.log('ok');",
  ].join('\n')], { cwd: root, encoding: 'utf8' });
  expect(probe.stderr).toBe('');
  expect(probe.stdout.trim()).toBe('ok');
};

describe('browser entry graph', () => {
  test('reaches no server-only module', () => {
    const { seen } = walkGraph();
    for (const file of FORBIDDEN) {
      expect(seen.has(file)).toBeFalse();
    }
    expect(seen.has('src/compiler.js')).toBeTrue();
    expect(seen.has('packages/app/index.rip')).toBeTrue();
    expect(seen.has('src/runtime/reactive.js')).toBeTrue();
    expect(seen.has('src/runtime/components.js')).toBeTrue();
  });

  test('imports no external beyond the stubbed fs', () => {
    const { externals } = walkGraph();
    for (const name of externals) {
      expect(ALLOWED_BUILTINS.has(name)).toBeTrue();
    }
  });
});

describe('browser entry surface', () => {
  test('every browser-delivered runtime name is in the runtimes scope', async () => {
    const [entry, emitter] = await Promise.all([
      import(resolve(root, 'src/browser.js')),
      import(resolve(root, 'src/emit/emitter.js')),
    ]);
    for (const rt of emitter._runtimeTable()) {
      if (rt.key === 'orm') continue;
      for (const name of rt.names) {
        expect(name in entry.runtimes).toBeTrue();
      }
    }
  });

  test('runtime namespace overlaps are the same bindings', async () => {
    const modules = await Promise.all([
      import(resolve(root, 'src/runtime/intrinsics.js')),
      import(resolve(root, 'src/runtime/globals.js')),
      import(resolve(root, 'src/runtime/stdlib.js')),
      import(resolve(root, 'src/runtime/schema.js')),
      import(resolve(root, 'src/runtime/reactive.js')),
      import(resolve(root, 'src/runtime/components.js')),
    ]);
    const owners = new Map();
    for (const mod of modules) {
      for (const [name, value] of Object.entries(mod)) {
        if (owners.has(name)) {
          expect(Object.is(owners.get(name), value)).toBeTrue();
        }
        owners.set(name, value);
      }
    }
  });

  test('compileToJS rejects other delivery modes and keeps positions', async () => {
    const entry = await import(resolve(root, 'src/browser.js'));
    expect(() => entry.compileToJS('x = 1', { runtimeDelivery: 'inline' })).toThrow(/by scope/);
    let caught = null;
    try {
      entry.compileToJS('x = ((', { path: 'probe.rip' });
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeNull();
    expect(caught.message).toContain('probe.rip');
    expect(typeof caught.line).toBe('number');
    expect(typeof caught.col).toBe('number');
  });

});

// Strings that exist only inside the TS face (src/emit/face.js and the
// src/ts/ modules it imports) and declaration emission — never as names
// the JS face references. Their absence proves the browser artifact
// received the bundle stubs, not the real modules, and that the shared
// lowerings reach the face through hooks rather than carrying its code.
const IDE_ONLY_MARKERS = [
  'readonly ripSymbol?',
  '__ripRefCellSvg',
  'is not a known attribute of',
  '__${name}__behavior',
  '__RipCSSProperties',
  'satisfies boolean | undefined',
  'Record<string, string>',
  'emitSchemaAliasBlock',
  'emitAnnotationWords',
  'declare function __ripNarrow',
  'declare static mount: never',
  'export type __RipStash',
  '__RipSchemaIssue',
  '__RipOwnerFrame',
  'schemaIntrinsicLines',
  'collectSchemaDecls',
  'unsupported object-pattern member',
  "the '...' expansion parameter has no declaration form",
  'isBehaviorProjected',
  'DtsError',
  'declaration emission: class',
];

describe('browser bundle artifact', () => {
  test('exists and carries no Node reach', () => {
    expect(existsSync(artifactPath)).toBeTrue();
    const code = readFileSync(artifactPath, 'utf8');
    expect(code).not.toMatch(/from\s*['"]node:/);
    expect(code).not.toMatch(/require\(\s*['"]node:/);
    expect(code).not.toMatch(/import\(\s*['"]node:/);
    let at = code.indexOf('process.exit');
    while (at >= 0) {
      expect(code.slice(Math.max(0, at - 200), at)).toContain('typeof process');
      at = code.indexOf('process.exit', at + 1);
    }
    expect(code).toContain('rip: filesystem access is unavailable in the browser');
    expect(code).toContain('rip.runtime.reactive');
    expect(code).toContain('rip.runtime.components');
    expect(code).toContain('rip.runtime.schema');
    expect(code).toContain('launch requires an options object');
  });

  test('excludes IDE type-face module bodies', () => {
    expect(existsSync(artifactPath)).toBeTrue();
    expect(existsSync(minPath)).toBeTrue();
    const code = readFileSync(artifactPath, 'utf8');
    const min = readFileSync(minPath, 'utf8');
    for (const marker of IDE_ONLY_MARKERS) {
      expect(code.includes(marker)).toBeFalse();
      expect(min.includes(marker)).toBeFalse();
    }
    // Unminified artifact keeps the stub throw messages verbatim.
    expect(code).toContain('rip: declaration emission is unavailable in the browser');
    expect(code).toContain('the ${face.toUpperCase()} face is unavailable in this build');
    expect(code).not.toContain('class TsFace');
    // The tolerant parser's repair module is stubbed out too.
    expect(code.includes('repairTable')).toBeFalse();
    expect(min.includes('repairTable')).toBeFalse();
    expect(code).toContain('tolerant parsing is unavailable in this build');
    // JS-face helpers that remain after the IDE split.
    expect(code).toContain('beforeMount');
    expect(min).toContain('beforeMount');
  });

  test('loads standalone and compiles', () => {
    smokeCompile(artifactPath);
  });

  test('min and brotli artifacts exist', () => {
    expect(existsSync(minPath)).toBeTrue();
    expect(existsSync(brPath)).toBeTrue();
  });

  test('brotli decompresses to exact min bytes', () => {
    const minBytes = readFileSync(minPath);
    const brBytes = readFileSync(brPath);
    expect(brotliDecompressSync(brBytes).equals(minBytes)).toBeTrue();
  });

  test('min loads standalone and compiles', () => {
    smokeCompile(minPath);
  });

  test('both artifacts carry one stamped compiler build', () => {
    const code = readFileSync(artifactPath, 'utf8');
    const min = readFileSync(minPath, 'utf8');
    for (const text of [code, min]) {
      expect(text).not.toContain('RIP_COMPILER_BUILD');
      expect(text).not.toContain('"unstamped"');
    }
    // The minifier renames the binding; the stamped literal survives.
    const build = code.match(/compilerBuild = \(\) => "([0-9a-f]{16})"/)?.[1];
    expect(build).toMatch(/^[0-9a-f]{16}$/);
    expect(min).toContain(`"${build}"`);
  });
});

describeExtended('browser bundle freshness', () => {
  test('regeneration is byte-identical across rip.js / rip.min.js / rip.min.js.br', () => {
    const beforeJs = readFileSync(artifactPath);
    const beforeMin = readFileSync(minPath);
    const beforeBr = readFileSync(brPath);
    const run = spawnSync('bun', ['scripts/browser-bundle.mjs'], { cwd: root, encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const afterJs = readFileSync(artifactPath);
    const afterMin = readFileSync(minPath);
    const afterBr = readFileSync(brPath);
    // A mismatch means a src/ change shipped without a bundle regen.
    // The spawn above has ALREADY refreshed dist/@rip — so the remedy
    // is to review and commit those files, and the message says so.
    const fresh = (name, before, after) => {
      if (!after.equals(before)) {
        throw new Error(
          `${name} was stale (a src/ change without a bundle regen) — ` +
          'this test has already refreshed dist/@rip; review and commit those files');
      }
    };
    fresh('rip.js', beforeJs, afterJs);
    fresh('rip.min.js', beforeMin, afterMin);
    fresh('rip.min.js.br', beforeBr, afterBr);
    expect(brotliDecompressSync(afterBr).equals(afterMin)).toBeTrue();
  });
});

// A bundled module's import.meta.url is the bundle's, so the runtime
// specifiers the built bundle emits must name the runtime/ directory beside
// it, where its loader's RUNTIME_PATHS recognizes them.
describe('browser bundle runtime specifiers', () => {
  test('import delivery names runtime/ beside the bundle', () => {
    const run = spawnSync('bun', ['-e', [
      `const m = await import(${JSON.stringify(artifactPath)});`,
      `console.log(m.compile('x = ~> 1', { runtimeDelivery: 'import' }).code);`,
    ].join('')], { cwd: root, encoding: 'utf8' });
    expect(run.status).toBe(0);
    const specs = [...run.stdout.matchAll(/from "([^"]*runtime\/[^"]+)"/g)].map(m => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) expect(spec).toBe(resolve(dirname(artifactPath), 'runtime', spec.split('/').pop()));
  });
});
