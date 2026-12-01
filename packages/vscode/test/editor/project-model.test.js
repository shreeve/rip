// The workspace project model driven over real LSP stdio — the
// behaviors the demand-driven mirror tree adds beyond the per-buffer
// slice:
//
//   1. UNOPENED files participate: an importer resolves against a
//      dependency that materialized on demand and was never opened.
//   2. OPEN BUFFERS take precedence over disk state: an unsaved edit to
//      the dependency governs the importer's diagnostics, and a
//      dependency edit re-checks the importer without an importer edit
//      (cross-file freshness).
//   3. WATCHER: a .rip file created mid-session that an importer was
//      waiting on joins the program (TS2307 clears); deleting it brings
//      TS2307 back.
//   4. CROSS-FILE READINESS: hover crosses the file boundary — an imported
//      name reads the dependency's real type, with the range landing on
//      the importer's .rip source (positions translate across files).
//   5. REAL .ts SIBLINGS: a .rip file importing a plain TypeScript file
//      from the workspace resolves (the rootDirs merge).
//   6. USER TSCONFIG mid-session: a lib change in the workspace's
//      tsconfig.json re-governs open buffers without a restart.
//   7. DEMAND-DRIVEN SCALING (the posture pin): only the import
//      closure materializes — a workspace of hundreds of unrelated .rip
//      files contributes NOTHING to startup or the mirror tree.
//   8. PERSISTENT CACHE: a restart revalidates by source hash and
//      recompiles only what changed while the server was down; a
//      build-identity mismatch purges the whole tree. The identity spans
//      the compiler tree AND the server's own, because the manifest
//      records both the faces the compiler built and the closure edge
//      lists the server derived.
//
// Same availability guard as the other live suites: dependencies absent →
// skip; the package's `bun run test` preflight turns a missing tsgo into a
// hard failure first (tsgo-broker.test.js owns the loud skip notice).
// Fixtures and the harness wrapper live in support/project-model.mjs.
//
// Then the DISK-LAYER HYGIENE of the model — mirror-tree ownership,
// collision guards, traversal bounds — and its CLOSURE behaviors: the
// active closure across a preview-tab swap, the module marker end-to-end,
// workspace ambient .d.ts and prototype augmentation, untyped .js imports
// staying quiet.
//
// Every test opens its own server over its own workspace, so the describes
// run CONCURRENT; the harness caps live sessions.
import { test, expect, describe } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The harness wrapper and fixtures.
//
// One live server session over a real workspace directory; `awaitReady`
// holds the session until the cache revalidation log line arrives
// (startup complete), which the persistent cache pins read. `inSession`
// runs over an EXISTING directory — a restart over the same tree — and
// `inWorkspace` lays one out and removes it after.
import { tsgoAvailable, makeWorkspace as makeWs, inSession as inHarnessSession, inWorkspace as inHarnessWorkspace } from './support/harness.mjs';


const SESSION = { capabilities: {}, awaitReady: true };
const makeWorkspace = (files) => makeWs(files, 'rip-pm-');
const inSession = (ws, fn) => inHarnessSession(ws, fn, SESSION);
const inWorkspace = (files, fn) => inHarnessWorkspace(files, fn, { prefix: 'rip-pm-', ...SESSION });

// The .rip mirrors present in a workspace's tree.
const mirrorPaths = (ws) => {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.rip.ts')) out.push(path.join(dir, e.name));
    }
  };
  walk(path.join(ws, '.rip', 'editor'));
  return out;
};
const mirrorCount = (ws) => mirrorPaths(ws).length;

// A mirror is a declaration-only auto-import stub when every line it
// carries is one, and a COMPILED FACE otherwise. The distinction is what
// the scaling and cache-purge pins are actually about: candidacy is
// workspace-wide, compiling is not.
const STUB_LINE = /^(export (declare const [A-Za-z_$][\w$]*: any;|type [A-Za-z_$][\w$]* = any;|default _default;|\{\};)|declare const _default: any;)$/;
const isStub = (text) => text.split('\n').filter(Boolean).every((l) => STUB_LINE.test(l));
const faceCount = (ws) => mirrorPaths(ws).filter((p) => !isStub(fs.readFileSync(p, 'utf8'))).length;

// ANNOTATED: the gate's ACROSS rule is what carries a dependency's type
// into the importer, and it carries annotations, not inference — so the
// misuse observable these tests share requires the export to be typed.
const UTIL = 'export answer: number = 42\n';

// The inferred spelling, for the tests whose observable is hover (hover
// answers whatever the face knows, gate or no gate).
const INFERRED_UTIL = 'export answer = 42\n';

const APP = 'import { answer } from "./util.rip"\nbad = answer.toUpperCase()\n';

describe.concurrent.skipIf(!tsgoAvailable)('the workspace project model', () => {
  test('an unopened dependency materializes on demand and serves', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      // util.rip is on disk and NEVER opened: the importer's refresh
      // pulls it into the program (the closure), and its type flows.
      await api.open('app.rip', APP);
      await api.change('app.rip', APP + '\n');
      expect(api.codes('app.rip')).not.toContain(2307); // resolves against the materialized face
      expect(api.codes('app.rip')).toContain(2339);     // its type flows
    });
  }, 30000);

  test('an open buffer takes precedence over disk, and a dependency edit re-checks the importer', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      // The OPEN buffer contradicts its disk face: string, not number —
      // so .toUpperCase() is legal and the importer must stay clean.
      await api.open('util.rip', 'export answer: string = "s"\n');
      await api.open('app.rip', APP);
      await api.change('app.rip', APP + '\n');
      expect(api.codes('app.rip')).not.toContain(2307);
      expect(api.codes('app.rip')).not.toContain(2339); // the unsaved edit governs

      // Edit the DEPENDENCY back to a number: the importer's TS2339 must
      // arrive without the importer being touched (cross-file freshness).
      await api.change('util.rip', UTIL);
      await api.until('app.rip', (codes) => codes.includes(2339));
    });
  }, 30000);

  test('watcher: a .rip file created mid-session joins the program; deleting it removes it', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', APP);
      expect(api.codes('app.rip')).toContain(2307); // no dependency anywhere yet

      // The dependency arrives ON DISK (create → watched-files event);
      // the importer's failed resolution marked it pending, so the event
      // pulls it into the program.
      fs.writeFileSync(path.join(api.ws, 'util.rip'), UTIL);
      api.watched([['util.rip', 1]]);
      await api.until('app.rip', (codes) => !codes.includes(2307) && codes.includes(2339));

      // And leaves (delete → watched-files event): TS2307 returns.
      fs.rmSync(path.join(api.ws, 'util.rip'));
      api.watched([['util.rip', 3]]);
      await api.until('app.rip', (codes) => codes.includes(2307));
    });
  }, 30000);

  // A package declaring vocabulary (`globalThis.NAME ??=` at top level)
  // resolves it package-wide in the editor — through the auto boundary
  // and, before anything compiles, through the stub's any-typed twin.
  // The neighbor outside the package keeps its cannot-find: the boundary
  // is the typo protection.
  test('declared globals resolve package-wide in the editor; the neighbor keeps its cannot-find', async () => {
    await inWorkspace({
      'vocab/package.json': JSON.stringify({ name: '@t/vocab' }),
      'vocab/vocab.rip': 'sh = (cmd: string): string -> cmd\nglobalThis.sh ??= sh\nexport ping = 1\n',
      'vocab/handler.rip': 'out = sh("ls")\nbad = shh("ls")\nconsole.log out, bad\n',
    }, async (api) => {
      // Cold open: vocab.rip is UNOPENED — a stub carries the declaration.
      await api.open('vocab/handler.rip', 'out = sh("ls")\nbad = shh("ls")\nconsole.log out, bad\n');
      await api.until('vocab/handler.rip', (codes) => {
        const cannotFinds = codes.filter((c) => [2304, 2552].includes(c));
        return cannotFinds.length === 1;   // exactly the typo — `sh` resolved
      });
      // Outside the package: the vocabulary does not reach.
      await api.open('other.rip', 'oops = sh("ls")\nconsole.log oops\n');
      await api.until('other.rip', (codes) => codes.some((c) => [2304, 2552].includes(c)));
    });
  }, 30000);

  test('cross-file readiness: hover crosses the file boundary onto .rip source', async () => {
    await inWorkspace({ 'util.rip': INFERRED_UTIL }, async (api) => {
      await api.open('app.rip', APP);
      await api.change('app.rip', APP + '\n');
      // Hover `answer` inside the importer's use site (line 1, `bad = answer…`).
      const hover = await api.hover('app.rip', 1, 8);
      expect(hover).not.toBeNull();
      expect(hover.contents.value).toContain('answer');
      expect(hover.contents.value).toContain('42'); // the DEPENDENCY's inferred type, across files
      expect(hover.range.start.line).toBe(1);       // …positioned on the importer's .rip source
    });
  }, 30000);

  test('a real .ts sibling import resolves through the merged roots', async () => {
    await inWorkspace({ 'helper.ts': 'export const helper = (n: number) => n * 2;\n' }, async (api) => {
      const src = 'import { helper } from "./helper.ts"\nbad = helper(1).toUpperCase()\n';
      await api.open('app.rip', src);
      await api.change('app.rip', src + '\n');
      expect(api.codes('app.rip')).not.toContain(2307); // the plain .ts file resolves
      expect(api.codes('app.rip')).toContain(2339);     // and its types flow
    });
  }, 30000);

  test('type-text literals that resemble imports do not enter the closure', async () => {
    const files = {
      'real.rip': 'export interface Thing\n  value: number\n',
      'ghost.rip': 'export ghost = 42\n',
    };
    await inWorkspace(files, async (api) => {
      const source = [
        `actual: import('./real.rip').Thing = { value: 1 }`,
        `label: "import('./ghost.rip')" = "import('./ghost.rip')"`,
        '',
      ].join('\n');
      await api.open('app.rip', source);
      await api.poll(
        () => fs.existsSync(path.join(api.ws, '.rip', 'editor', 'real.rip.ts')),
        'real import type materialized',
      );
      const realMirror = path.join(api.ws, '.rip', 'editor', 'real.rip.ts');
      const ghostMirror = path.join(api.ws, '.rip', 'editor', 'ghost.rip.ts');
      expect(isStub(fs.readFileSync(realMirror, 'utf8'))).toBe(false);
      expect(isStub(fs.readFileSync(ghostMirror, 'utf8'))).toBe(true);
      expect(faceCount(api.ws)).toBe(2); // app + the syntactic import type
    });
  }, 30000);

  test('a workspace tsconfig change mid-session re-governs open buffers', async () => {
    const noDom = JSON.stringify({ compilerOptions: { target: 'es2023', module: 'esnext', lib: ['es2023'] } });
    const withDom = JSON.stringify({ compilerOptions: { target: 'es2023', module: 'esnext', lib: ['es2023', 'dom'] } });
    await inWorkspace({ 'tsconfig.json': noDom }, async (api) => {
      await api.open('env.rip', 'doc = document.title\n');
      expect(api.has('env.rip', /Cannot find name 'document'/)).toBe(true); // your lib omits dom

      fs.writeFileSync(path.join(api.ws, 'tsconfig.json'), withDom);
      api.watched([['tsconfig.json', 2]]);
      await api.until('env.rip', (codes) => codes.length === 0); // dom now in your lib
    });
  }, 30000);

  test('demand-driven: only the import closure COMPILES, however large the workspace', async () => {
    // 200 unrelated .rip files + a 3-file chain: app → a → b. The
    // compiled program is the chain; the 200 are auto-import candidates
    // and cost a source scan and a declaration line each (the scaling
    // posture: startup COMPILE work follows the closure, not the
    // workspace — candidacy is what follows the workspace).
    const files = {
      'chain/a.rip': 'import { b } from "./b.rip"\nexport a: number = b + 1\n',
      'chain/b.rip': 'export b: number = 41\n',
    };
    for (let i = 0; i < 200; i++) files[`bulk/mod${i}.rip`] = `export value${i} = ${i}\n`;
    await inWorkspace(files, async (api) => {
      const src = 'import { a } from "./chain/a.rip"\nbad = a.toUpperCase()\n';
      await api.open('app.rip', src);
      await api.change('app.rip', src + '\n');
      expect(api.codes('app.rip')).not.toContain(2307);
      expect(api.codes('app.rip')).toContain(2339); // each hop's annotation crossed

      // The structural pin: exactly the closure — app + a + b — holds a
      // compiled face. The 200 bystanders are in the tree, and in tsgo's
      // program, as stubs only; nothing compiled them.
      await api.poll(() => mirrorCount(api.ws) === 203, 'every workspace .rip has a mirror');
      expect(faceCount(api.ws)).toBe(3);
      const line = api.logs.find((l) => /closure of app\.rip: 2 compiled/.test(l));
      expect(line).toBeDefined();
    });
  }, 30000);

  test('persistent cache: a restart recompiles only what changed; a build-identity mismatch purges', async () => {
    const ws = makeWorkspace({
      'a.rip': 'import { b } from "./b.rip"\nexport a: number = b + 1\n',
      'b.rip': 'export b: number = 41\n',
    });
    try {
      const APP2 = 'import { a } from "./a.rip"\nbad = a.toUpperCase()\n';
      // Session 1: materialize the closure (a + b compile fresh).
      await inSession(ws, async (api) => {
        await api.open('app.rip', APP2);
        await api.change('app.rip', APP2 + '\n');
        expect(api.codes('app.rip')).toContain(2339);
        expect(api.logs.some((l) => /closure of app\.rip: 2 compiled, 0 cached/.test(l))).toBe(true);
      });

      // b.rip changes while the server is DOWN.
      fs.writeFileSync(path.join(ws, 'b.rip'), 'export b: number = 43\n');

      // Session 2: revalidation recompiles ONLY b (a is fresh by hash;
      // app never existed on disk — buffer-only, so its entry leaves the
      // cache), and the closure serves from cache.
      await inSession(ws, async (api) => {
        const cacheLine = await api.untilLog(/project cache:/);
        expect(/1 face\(s\) fresh, 1 recompiled, 1 removed/.test(cacheLine)).toBe(true);
        await api.open('app.rip', APP2);
        await api.change('app.rip', APP2 + '\n');
        expect(api.codes('app.rip')).toContain(2339);
        // The closure was already materialized by revalidation — the
        // refresh compiles NOTHING beyond the buffer itself.
        expect(api.logs.some((l) => /closure of app\.rip: [1-9]\d* compiled/.test(l))).toBe(false);
      });

      // A DIFFERENT BUILD recorded the cache → the whole tree purges. The
      // key spans the compiler tree AND the server's own: every face was
      // produced by a compiler that no longer exists here, and every
      // recorded import list by a closure walk that may no longer agree
      // about which spellings are edges.
      const manifestPath = path.join(ws, '.rip', 'editor', '.cache.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(manifest.cacheIdentity).toBeTruthy();     // the key is recorded under its own name
      manifest.cacheIdentity = 'stale-build';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      await inSession(ws, async (api) => {
        // Purged at load, before any open. Counted as FACES: stub
        // population refills the tree behind the purge, and a stub carries
        // no face from any build — it is derived from the source it sits
        // beside, every session.
        expect(faceCount(ws)).toBe(0);
        await api.open('app.rip', APP2);
        await api.change('app.rip', APP2 + '\n');
        expect(api.codes('app.rip')).toContain(2339); // and rebuilt on demand
        expect(api.logs.some((l) => /closure of app\.rip: 2 compiled, 0 cached/.test(l))).toBe(true);
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 60000);

  // VS Code percent-encodes what a uri reserves — a space, `[id]`, `@` as
  // %40, which pathToFileURL leaves bare — so an open buffer is found by its
  // PATH: a uri spelled from the path misses it, the importer checks against
  // the dependency's DISK face, and a symbol search never learns the open
  // dependency does not compile.
  test('percent-encoded uris: an open dependency governs its importer and refuses a search while it is broken', async () => {
    const IMPORTER = "import { f } from './b.rip'\nr = f 'str'\nconsole.log r\n";
    await inHarnessWorkspace({ 'b.rip': 'export f = (x) -> x\n', 'a.rip': IMPORTER }, async (api) => {
      expect(api.uriOf('a.rip')).toMatch(/%20.*%5Bid%5D.*%40x/);
      expect(api.uriOf('a.rip')).not.toBe(pathToFileURL(path.join(api.ws, 'a.rip')).href);
      await api.open('b.rip', 'export f = (x: number): number -> x\n'); // unsaved annotation
      await api.open('a.rip', IMPORTER);
      expect(api.codes('a.rip')).toContain(2345);
      const [definition] = await api.definition('a.rip', 1, 4);
      expect(definition.uri).toBe(api.uriOf('b.rip')); // the open buffer, in the client's own spelling
      await api.change('b.rip', 'q = {}.\ncount := 1\nexport f = (x) -> x\n'); // does not compile
      await expect(api.references('a.rip', 1, 4)).rejects.toThrow(/b\.rip does not compile/);
    }, { prefix: 'rip pm [id] @x-', ...SESSION });
  }, 30000);

  // An edit to an OPEN dependency can change which imports carry type
  // information, and so the importer's gate, with the importer untouched.
  test('annotating an open dependency re-gates its importer without an importer edit', async () => {
    const IMPORTER = "import { f } from './b.rip'\nr = f 'str'\nconsole.log r\n";
    await inWorkspace({ 'b.rip': 'export f = (x) -> x\n', 'a.rip': IMPORTER }, async (api) => {
      await api.open('a.rip', IMPORTER);
      await api.open('b.rip', 'export f = (x) -> x\n');
      expect(api.codes('a.rip')).not.toContain(2345); // nothing typed crosses yet
      await api.change('b.rip', 'export f = (x: number): number -> x\n');
      await api.until('a.rip', (codes) => codes.includes(2345));
    });
  }, 30000);

  // One root per session: a second folder outside the first folder's root
  // is not served, and the session says so rather than answering every
  // import there as unresolved. A folder inside the root is served.
  test('a multi-root workspace names the folders it does not serve', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'rip-pm-other-'));
    try {
      await inHarnessWorkspace({ 'a.rip': 'x = 1\n', 'sub/b.rip': 'y = 2\n' }, async (api) => {
        expect(api.messages).toHaveLength(1);
        expect(api.messages[0].type).toBe(2); // Warning
        expect(api.messages[0].message).toContain(other);
        expect(api.messages[0].message).not.toContain(path.join(api.ws, 'sub'));
      }, { prefix: 'rip-pm-', ...SESSION, folders: [other] });
      const ws = makeWorkspace({ 'sub/b.rip': 'y = 2\n' });
      try {
        await inHarnessSession(ws, async (api) => {
          expect(api.messages).toEqual([]);
        }, { ...SESSION, folders: [path.join(ws, 'sub')] });
      } finally { fs.rmSync(ws, { recursive: true, force: true }); }
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  }, 30000);
});

// Disk-layer hygiene: mirror-tree ownership, collision guards, and
// traversal bounds — the mirror is editor scratch and must never
// clobber or escape user territory.
describe.concurrent.skipIf(!tsgoAvailable)('disk-layer hygiene', () => {
  const mirrorFileOf = (ws, rel) => path.join(ws, '.rip', 'editor', rel + '.ts');

  // A deletion skips an open buffer's mirror (the buffer owns it), so the
  // close is where its face leaves: the importer is owed its TS2307, with
  // no edit of its own.
  test('a dependency deleted while open leaves the program when it closes', async () => {
    await inWorkspace({ 'a.rip': APP, 'util.rip': UTIL }, async (api) => {
      await api.open('a.rip', APP);
      await api.open('util.rip', UTIL);
      expect(api.codes('a.rip')).not.toContain(2307);
      fs.rmSync(path.join(api.ws, 'util.rip'));
      api.watched([['util.rip', 3]]);
      api.close('util.rip');
      await api.until('a.rip', (codes) => codes.includes(2307));
      expect(fs.existsSync(mirrorFileOf(api.ws, 'util.rip'))).toBe(false);
    });
  }, 30000);

  // What a PRUNE must remove is the compiled face, not every byte. A
  // workspace `.rip` is stubbed into the program at startup (the gate
  // below), so demanding an empty path after a prune would demand a state
  // stricter than the file's own starting one — the same file, untouched all
  // session, carries a stub. The closure invariant is that no compiled face
  // outlives its last importer.
  const noCompiledFace = (ws, name) => {
    const at = mirrorFileOf(ws, name);
    return !fs.existsSync(at) || isStub(fs.readFileSync(at, 'utf8'));
  };

  // An open buffer's mirror is its own compile (pins here, the project's
  // strict posture), which the closed file's face never reproduces. A
  // close and a restart both put the disk face back before anything asks,
  // so the first cross-file ask into the file answers.
  test('a buffer\'s face gives way to the disk face at close and at restart: the first ask into it answers', async () => {
    const LIB = "items = ['a', 'b', 'c']\n\nexport def filterBy(query: string)\n  items.filter (s) -> s.includes(query)\n\nexport def breakIt()\n  items = ['d']\n";
    const USE = "import { filterBy } from './lib.rip'\nk = filterBy('a')\n";
    const ws = makeWorkspace({ 'lib.rip': LIB, 'package.json': JSON.stringify({ rip: { strict: true } }) });
    const mirror = path.join(ws, '.rip', 'editor', 'lib.rip.ts');
    const lands = (defs) => defs.map((d) => [d.uri.split('/').pop(), d.range.start.line]);
    const pinned = async (plain) => {
      for (let i = 0; i < 100 && fs.readFileSync(mirror, 'utf8') === plain; i++) await new Promise((r) => setTimeout(r, 100));
      expect(fs.readFileSync(mirror, 'utf8')).not.toBe(plain);
    };
    try {
      await inSession(ws, async (api) => {
        await api.open('app.rip', USE);
        const plain = fs.readFileSync(mirror, 'utf8');
        await api.open('lib.rip', LIB);
        await pinned(plain);
        api.close('lib.rip');
        expect(lands(await api.definition('app.rip', 1, 5))).toEqual([['lib.rip', 2]]);
        await api.open('lib.rip', LIB);
        await pinned(plain);
      });
      await inSession(ws, async (api) => {
        await api.open('app.rip', USE);
        expect(lands(await api.definition('app.rip', 1, 5))).toEqual([['lib.rip', 2]]);
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 60000);

  test('user territory: a pre-existing .rip/.gitignore survives byte-identical; ours lives in editor/', async () => {
    const USER_GITIGNORE = '# user-owned rules\neditor/\n!keep-me\n';
    await inWorkspace({ '.rip/.gitignore': USER_GITIGNORE, 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', APP); // materialization creates the tree
      expect(fs.readFileSync(path.join(api.ws, '.rip', '.gitignore'), 'utf8')).toBe(USER_GITIGNORE);
      expect(fs.readFileSync(path.join(api.ws, '.rip', 'editor', '.gitignore'), 'utf8')).toBe('*\n');
    });
  }, 30000);

  // The disk doctrine, RULED not drifted: faces are lazy, candidacy is
  // eager. The expensive thing — compiled faces, tsgo program growth —
  // stays demand-driven through the open-buffer closure. The cheap
  // thing — scan-derived name stubs — is written for the whole
  // workspace at startup, because a candidate written late is no
  // candidate at all (tsgo offers imports only from files it already
  // holds). The gates below enforce the ruling's sharp edges rather
  // than ratifying whatever startup does: writes confined to `.rip/`,
  // stub bytes declaration-only (a scan, never a compile), stubs
  // registered nowhere.
  test('territory: a workspace with no .rip source is never written to', async () => {
    await inWorkspace({ 'notes.md': '# nothing to mirror\n' }, async (api) => {
      // initialize + revalidation ran (the session helper waited for the
      // cache log), and stub population runs right behind it.
      await api.sleep(1500);
      expect(fs.existsSync(path.join(api.ws, '.rip'))).toBe(false);
    });
  }, 30000);

  // Wrappers are per-SESSION memory over per-WORKSPACE disk, and the two
  // must reconverge on a warm start: a nested project whose faces arrive
  // from CACHE never takes the compile road where the wrapper was
  // ensured, so wrapperDirs stayed empty, the root config regenerated
  // without its exclusions (two owners for every nested face), and a
  // mid-session edit to the nested tsconfig matched nothing in the
  // watcher. Disk truth is the assertion: the exclusion and the wrapper
  // must survive the cached road exactly as the compiled road left them.
  test('warm restart: a nested project\'s wrapper and the root exclusion survive a cached closure', async () => {
    const NESTED_APP = 'import { answer } from "./pkg/util.rip"\nk = answer\nconsole.log k\n';
    const ws = makeWorkspace({
      'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2) + '\n',
      'pkg/util.rip': UTIL,
    });
    const wrapperAt = path.join(ws, '.rip', 'editor', 'pkg', 'tsconfig.json');
    const rootExclude = () => JSON.parse(fs.readFileSync(path.join(ws, '.rip', 'editor', 'tsconfig.json'), 'utf8')).exclude ?? [];
    try {
      await inSession(ws, async (api) => {
        await api.open('app.rip', NESTED_APP);
        await api.poll(() => fs.existsSync(wrapperAt), 'wrapper written on the compile road');
        expect(rootExclude()).toContain('pkg/**');
      });
      // The cache is warm now. The second session reaches every nested
      // face by cache-hit — and must land on the same disk truth.
      await inSession(ws, async (api) => {
        await api.open('app.rip', NESTED_APP);
        await api.sleep(600); // let the cached closure settle
        expect(fs.existsSync(wrapperAt), 'wrapper survives the cached road').toBe(true);
        expect(rootExclude()).toContain('pkg/**');
      });
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  }, 60000);

  test('warm restart: a wrapper whose project lost its tsconfig while the server was down is swept', async () => {
    const NESTED_APP = 'import { answer } from "./pkg/util.rip"\nk = answer\nconsole.log k\n';
    const ws = makeWorkspace({
      'pkg/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }, null, 2) + '\n',
      'pkg/util.rip': UTIL,
    });
    const wrapperAt = path.join(ws, '.rip', 'editor', 'pkg', 'tsconfig.json');
    try {
      await inSession(ws, async (api) => {
        await api.open('app.rip', NESTED_APP);
        await api.poll(() => fs.existsSync(wrapperAt), 'wrapper written');
      });
      // The project dissolves while the server is down: its tsconfig
      // goes, the source stays. A stale wrapper left behind would keep
      // claiming the subtree's faces with a config extending nothing.
      fs.rmSync(path.join(ws, 'pkg', 'tsconfig.json'));
      await inSession(ws, async (api) => {
        await api.open('app.rip', NESTED_APP);
        await api.poll(() => !fs.existsSync(wrapperAt), 'stale wrapper swept');
      });
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  }, 60000);

  // The wrapper road is under the same territory doctrine as the stub
  // walk: writes stay inside `.rip/`. An out-of-workspace document is the
  // shape that once escaped it — nearestTsconfig only stopped at the
  // anchor when the walk PASSED THROUGH it, so a dir outside the
  // workspace climbed to the filesystem root, found whatever
  // tsconfig.json it met, and the '..'-prefixed rel walked the wrapper
  // write out of the mirror — able to create or overwrite tsconfig.json
  // and the host floor in directories the extension does not own.
  test('territory: opening a .rip OUTSIDE the workspace writes nothing anywhere — and still serves', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rip-outside-'));
    const USER_TSCONFIG = '{\n  "compilerOptions": { "strict": true }\n}\n';
    try {
      // A user project ABOVE the workspace: its own tsconfig, its own file.
      fs.writeFileSync(path.join(outside, 'tsconfig.json'), USER_TSCONFIG);
      fs.writeFileSync(path.join(outside, 'lonely.rip'), 'x = 1\nconsole.log x\n');
      fs.mkdirSync(path.join(outside, 'ws'));
      await inSession(path.join(outside, 'ws'), async (api) => {
        await api.openUri(pathToFileURL(path.join(outside, 'lonely.rip')).href, 'x = 1\nconsole.log x\n');
        await api.sleep(800); // give a wrong wrapper write time to land
        // The user's tsconfig survives byte-identical, their dir gains
        // nothing, and the workspace's .rip/ holds only the mirror root.
        expect(fs.readFileSync(path.join(outside, 'tsconfig.json'), 'utf8')).toBe(USER_TSCONFIG);
        expect(fs.readdirSync(outside).sort()).toEqual(['lonely.rip', 'tsconfig.json', 'ws']);
        const dotRip = path.join(outside, 'ws', '.rip');
        if (fs.existsSync(dotRip)) expect(fs.readdirSync(dotRip)).toEqual(['editor']);
        expect(fs.existsSync(path.join(outside, 'ws', 'tsconfig.json'))).toBe(false);
      });
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  }, 30000);

  test('candidacy is eager, confined, and declaration-only: startup stubs the workspace inside .rip/ and registers nothing', async () => {
    await inWorkspace({ 'util.rip': UTIL, 'docs/readme.md': '# hands off\n' }, async (api) => {
      await api.untilLog(/auto-import stubs:/);
      // Territory: startup wrote inside `.rip/` and NOWHERE else — the
      // user's tree holds exactly the fixture afterward.
      const outside = [];
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (e.name === '.rip') continue;
          if (e.isDirectory()) walk(path.join(dir, e.name));
          else outside.push(path.relative(api.ws, path.join(dir, e.name)));
        }
      };
      walk(api.ws);
      expect(outside.sort()).toEqual(['docs/readme.md', 'util.rip']);
      // Scan, never a compile: every line of the stub is a declaration —
      // one compiled statement in these bytes and startup cost what the
      // demand-driven closure exists to refuse.
      const stub = fs.readFileSync(mirrorFileOf(api.ws, 'util.rip'), 'utf8');
      expect(stub).toContain('export declare const answer: any;');
      expect(isStub(stub)).toBe(true);
      // Registered nowhere: the manifest that `pruneClosure` and
      // `materializeClosure` both read has never heard of it, which is
      // what lets the real face land over it later.
      expect(fs.existsSync(path.join(api.ws, '.rip', 'editor', '.cache.json'))).toBe(false);
    });
  }, 30000);

  // A stub's positions name no face: an answer landing in one maps to
  // nothing, and the stub stays a stub. Mapped through the source's face
  // its coordinates name unrelated bytes, and a face written over it
  // would pull the file into the program behind the closure's back.
  test('a workspace symbol landing in an unopened file\'s stub maps nothing and leaves the stub', async () => {
    const util = '# a header comment\n\nexport other = 1\nexport answer = 42\n';
    await inWorkspace({ 'util.rip': util }, async (api) => {
      await api.untilLog(/auto-import stubs:/);
      await api.open('app.rip', 'x = 1\n');
      const symbols = await api.workspaceSymbol('answer');
      expect(symbols.filter((s) => s.location.uri === api.uriOf('util.rip'))).toEqual([]);
      expect(isStub(fs.readFileSync(mirrorFileOf(api.ws, 'util.rip'), 'utf8'))).toBe(true);
    });
  }, 30000);

  // A stub is told apart by the bookkeeping, not by today's scan: a source
  // changed before its watch event still has the OLD source's stub.
  test('a stub whose source changed before its event maps nothing, refuses nothing, and stays a stub', async () => {
    const util = '# a header comment\n\nexport other = 1\nexport answer = 42\n';
    await inWorkspace({ 'util.rip': util }, async (api) => {
      await api.untilLog(/auto-import stubs:/);
      await api.open('app.rip', 'x = 1\n');
      fs.writeFileSync(path.join(api.ws, 'util.rip'), 'export zed = 0\n' + util);
      const symbols = await api.workspaceSymbol('answer');
      expect(symbols.filter((s) => s.location.uri === api.uriOf('util.rip'))).toEqual([]);
      expect(isStub(fs.readFileSync(mirrorFileOf(api.ws, 'util.rip'), 'utf8'))).toBe(true);
    });
  }, 30000);

  test('pruning: closing a buffer removes its mirror and its exclusive imports from the program', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', APP);
      await api.change('app.rip', APP + '\n');
      expect(fs.existsSync(mirrorFileOf(api.ws, 'util.rip'))).toBe(true);
      expect(fs.existsSync(mirrorFileOf(api.ws, 'app.rip'))).toBe(true);

      api.close('app.rip');
      await api.poll(() => !fs.existsSync(mirrorFileOf(api.ws, 'app.rip')), 'closed buffer mirror pruned');
      await api.poll(() => noCompiledFace(api.ws, 'util.rip'), 'exclusive import pruned');
    });
  }, 30000);

  test('pruning: removing an import line prunes what only it kept in', async () => {
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('app.rip', APP);
      await api.change('app.rip', APP + '\n');
      expect(fs.existsSync(mirrorFileOf(api.ws, 'util.rip'))).toBe(true);

      await api.change('app.rip', 'k = 1\n'); // the import line is gone
      await api.poll(() => noCompiledFace(api.ws, 'util.rip'), 'orphaned import pruned');
      expect(fs.existsSync(mirrorFileOf(api.ws, 'app.rip'))).toBe(true); // the open buffer stays
    });
  }, 30000);

  test('pruning: a shared dependency survives while any importer remains open', async () => {
    const IMPORTER = 'import { answer } from "./util.rip"\nk = answer * 2\n';
    await inWorkspace({ 'util.rip': UTIL }, async (api) => {
      await api.open('one.rip', IMPORTER);
      await api.open('two.rip', IMPORTER);
      await api.change('two.rip', IMPORTER + '\n');
      expect(fs.existsSync(mirrorFileOf(api.ws, 'util.rip'))).toBe(true);

      api.close('one.rip');
      await api.poll(() => !fs.existsSync(mirrorFileOf(api.ws, 'one.rip')), 'closed importer mirror pruned');
      await api.sleep(500); // give a wrong prune time to happen
      expect(noCompiledFace(api.ws, 'util.rip')).toBe(false); // two.rip still imports it: the real face, not a stub

      api.close('two.rip');
      await api.poll(() => noCompiledFace(api.ws, 'util.rip'), 'last importer gone → pruned');
    });
  }, 30000);

  test('crash-partial mirrors: corrupted bytes behind the cache are detected and recompiled', async () => {
    const ws = makeWorkspace({
      'a.rip': 'import { b } from "./b.rip"\nexport a: number = b + 1\n',
      'b.rip': 'export b: number = 41\n',
    });
    try {
      const APP2 = 'import { a } from "./a.rip"\nbad = a.toUpperCase()\n';
      await inSession(ws, async (api) => {
        await api.open('app.rip', APP2);
        await api.change('app.rip', APP2 + '\n');
        expect(api.codes('app.rip')).toContain(2339);
      });

      // A crash mid-write leaves partial bytes; the source is unchanged,
      // so a hash-of-source check alone would trust the mirror.
      fs.writeFileSync(path.join(ws, '.rip', 'editor', 'b.rip.ts'), 'export let b =');

      await inSession(ws, async (api) => {
        const line = await api.untilLog(/project cache:/);
        expect(/1 face\(s\) fresh, 1 recompiled, 1 removed/.test(line)).toBe(true); // b recompiled (bytes), a fresh, app buffer-only
        await api.open('app.rip', APP2);
        await api.change('app.rip', APP2 + '\n');
        expect(api.codes('app.rip')).toContain(2339); // the chain serves again
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 60000);

  test('types:["*"] is NOT injected when the extends chain narrows types', async () => {
    await inWorkspace({
      'base.json': JSON.stringify({ compilerOptions: { types: [] } }),
      'tsconfig.json': JSON.stringify({ extends: './base.json', compilerOptions: { target: 'es2023', module: 'esnext', lib: ['es2023'] } }),
      'node_modules/@types/probe/package.json': JSON.stringify({ name: '@types/probe', version: '1.0.0', types: 'index.d.ts' }),
      'node_modules/@types/probe/index.d.ts': 'declare const RIP_PROBE_GLOBAL: number;\n',
    }, async (api) => {
      await api.open('env.rip', 'x = RIP_PROBE_GLOBAL + 1\n');
      // The BASE config narrowed types to none; injecting ["*"] would
      // clobber that, so the global must stay unknown.
      expect(api.has('env.rip', /Cannot find name 'RIP_PROBE_GLOBAL'/)).toBe(true);
      const generated = fs.readFileSync(path.join(api.ws, '.rip', 'editor', 'tsconfig.json'), 'utf8');
      expect(generated.includes('"types"')).toBe(false);
    });
  }, 30000);

  test('mirror collisions are detected and warned loudly (the __external__ sanitization case)', async () => {
    await inWorkspace({}, async (api) => {
      // Two distinct non-file URIs whose sanitization coincides.
      await api.openUri('untitled:x y.rip', 'a = 1\n');
      await api.openUri('untitled:x_y.rip', 'b = 2\n');
      await api.poll(() => api.logs.some((l) => l.includes('mirror collision')), 'collision warning logged');
    });
  }, 30000);

  test('closure traversal outside the workspace truncates loudly', async () => {
    await inWorkspace({}, async (api) => {
      const src = 'import { x } from "../../../../outside-the-workspace.rip"\nk = x\n';
      await api.open('app.rip', src);
      await api.change('app.rip', src + '\n');
      await api.poll(() => api.logs.some((l) => l.includes('closure truncated')), 'truncation logged');
      expect(api.codes('app.rip')).toContain(2307); // honestly unresolved
    });
  }, 30000);

  test('stdlib imports materialize through the fence — rip/<pkg> is mapped, so it must resolve', async () => {
    await inWorkspace({}, async (api) => {
      const src = 'import { check } from "rip/validate"\nk = check("1", "int")\n';
      await api.open('app.rip', src);
      await api.change('app.rip', src + '\n');
      // The generated tsconfig maps rip/validate to an __external__ face;
      // the closure walk must actually write that face (the workspace
      // fence exempts the stdlib) or the import squiggles TS2307 forever.
      await api.poll(() => !api.codes('app.rip').includes(2307), 'rip/validate resolves');
    });
  }, 30000);

  test('a source the closure compiled from disk and then opened in the editor has one owner — no collision', async () => {
    // The closure compile names a.rip by filesystem path, didOpen by
    // URI. One file, two spellings; the collision guard exists for two
    // DIFFERENT sources landing on one mirror.
    await inWorkspace({ 'a.rip': 'export a: number = 41\n' }, async (api) => {
      const APP = 'import { a } from "./a.rip"\nbad = a.toUpperCase()\n';
      await api.open('app.rip', APP);
      await api.until('app.rip', (codes) => codes.includes(2339)); // a.rip's face is on disk
      await api.open('a.rip', 'export a: number = 41\n');
      await api.change('a.rip', 'export a: number = 42\n');
      expect(api.logs.filter((l) => /mirror collision/.test(l))).toEqual([]);
    });
  }, 30000);

  test('a restart keeps the stubs it wrote: nothing swept, nothing rewritten; a stale stub is re-derived, a sourceless one swept', async () => {
    const ws = makeWorkspace({ 'util.rip': UTIL, 'b.rip': 'export b: number = 1\n', 'c.rip': 'export c: number = 2\n' });
    try {
      // Session 1: util's face through the closure; b and c as stubs.
      await inSession(ws, async (api) => {
        await api.open('app.rip', APP);
        await api.untilLog(/auto-import stubs:/);
        await api.until('app.rip', (codes) => codes.includes(2339));
      });
      const stubB = path.join(ws, '.rip', 'editor', 'b.rip.ts');
      const stubC = path.join(ws, '.rip', 'editor', 'c.rip.ts');
      const inoB = fs.statSync(stubB).ino;

      // Session 2: a stub is manifest-less by design, not an orphan.
      await inSession(ws, async (api) => {
        await api.sleep(1000); // past the (backgrounded) population pass
        expect(api.logs.filter((l) => /orphan mirror sweep|auto-import stubs:/.test(l))).toEqual([]);
        expect(fs.statSync(stubB).ino).toBe(inoB);
      });

      // While the server is down: b's exports change, c is deleted.
      fs.writeFileSync(path.join(ws, 'b.rip'), 'export b2: number = 1\n');
      fs.rmSync(path.join(ws, 'c.rip'));

      // Session 3: both stale stubs are swept; b's is re-derived, c's is gone.
      await inSession(ws, async (api) => {
        expect(api.logs.some((l) => /orphan mirror sweep: 2 /.test(l))).toBe(true);
        await api.untilLog(/auto-import stubs: 1 /);
        await api.poll(() => fs.readFileSync(stubB, 'utf8').includes('export declare const b2: any;'), 'b re-stubbed');
        expect(fs.existsSync(stubC)).toBe(false);
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 30000);
});

// The active closure is the open buffers' RECORDED imports, and a
// buffer opened inside the last debounce window has recorded none yet.
// A preview tab closes the previous file in the same instant it opens
// the next — the shape a single click in the Explorer sends.
describe.concurrent.skipIf(!tsgoAvailable)('the closure across a preview-tab swap', () => {
  const USES_APP = (name) => `import { source } from 'rip/app'\n\nexport ${name} =\n  user: source fetch: -> Promise.resolve { name: 'Ada' }\n  count: 0\n`;

  // The app runtime's faces, by inode: a delete-and-rewrite changes them.
  const inodesOf = (ws) => {
    const out = new Map();
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.set(p, fs.statSync(p).ino); } };
    walk(path.join(ws, '.rip', 'editor', '__external__'));
    return out;
  };

  // a.rip is open and clean; `swap` sends the close of a.rip and the open
  // of b.rip in the order under test, with no wait between them.
  const swapKeepsTheFaces = (swap) => inWorkspace({}, async (api) => {
    await api.open('a.rip', USES_APP('a'));
    await api.until('a.rip', (codes) => !codes.includes(2307));
    const before = inodesOf(api.ws);
    expect(before.size).toBeGreaterThan(0);
    const mark = api.publishedCount;
    swap(api);
    await api.poll(() => api.publishesSince('b.rip', mark).length > 0, 'b.rip published');
    // The FIRST answer is the one the user sees flash.
    const first = api.publishesSince('b.rip', mark)[0].diagnostics.map((d) => d.code);
    expect(first).not.toContain(2307);
    // Structural: the faces never left the program. a.rip did — it is
    // the one thing the prune has to reconcile, and it re-stubs in place.
    await api.poll(() => api.logs.some((l) => /closure pruned: 1 mirror/.test(l)), 'a.rip left the program');
    expect(inodesOf(api.ws)).toEqual(before);
  });

  test('the next buffer opens as the previous one closes: nothing the next one imports is dropped', async () => {
    await swapKeepsTheFaces((api) => { api.openNoWait('b.rip', USES_APP('b')); api.close('a.rip'); });
  }, 30000);

  // The order VS Code sends: the replaced editor is disposed inside the
  // open call, and the next document's model waits on a file read.
  test('the previous buffer closes before the next one opens: nothing the next one imports is dropped', async () => {
    await swapKeepsTheFaces((api) => { api.close('a.rip'); api.openNoWait('b.rip', USES_APP('b')); });
  }, 30000);

  // The property the swap rests on: a stdlib face outlives its last
  // importer. Only the importer leaves the program.
  test('closing the last importer of rip/app prunes the importer alone; the stdlib faces stay', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('a.rip', USES_APP('a'));
      await api.until('a.rip', (codes) => !codes.includes(2307));
      const before = inodesOf(api.ws);
      expect(before.size).toBeGreaterThan(0);
      api.close('a.rip');
      await api.poll(() => api.logs.some((l) => /closure pruned: 1 mirror/.test(l)), 'a.rip left the program');
      expect(inodesOf(api.ws)).toEqual(before);
    });
  }, 30000);
});

// The module marker driven end-to-end: two PLAIN buffers (no
// imports/exports) share one tsgo program — without the
// marker both faces are global scripts and every shared top-level
// name draws a false TS2451 in both files, which also starves the
// write-site hover enrichment (references answer [] under the
// collision and the memo stores the null). Plus the restart shape
// (the persisted closure re-materializes without collisions) and the
// orphan-mirror startup sweep.
describe.concurrent.skipIf(!tsgoAvailable)('the module marker over LSP', () => {
  // Shared top-level names across both files; `total` is unannotated
  // (evolving-let) with a read, so the write-site hover exercises the
  // enrichment path.
  const PLAIN = 'count: number = 0\nratio: number = 3.14\ntotal = count + ratio\ntotal.toFixed(2)\n';

  test('two plain buffers: zero TS2451 on both; write-site hover answers the evolved type memo-cold', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('one.rip', PLAIN);
      await api.open('two.rip', PLAIN);
      expect(api.codes('one.rip')).toEqual([]);
      expect(api.codes('two.rip')).toEqual([]);

      // The FIRST hover ask with both buffers open — the memo-cold
      // condition under which the collision used to store null and
      // present `let total: any` forever.
      const hover = await api.hover('one.rip', 2, 2);
      expect(hover).not.toBeNull();
      expect(hover.contents.value).toContain('let total: number');
      expect(hover.contents.value).not.toContain('any');
      const twin = await api.hover('two.rip', 2, 2);
      expect(twin.contents.value).toContain('let total: number');
    });
  }, 30000);

  test('restart: the persisted closure re-materializes clean — reopen ONE file, no TS2451, hover intact', async () => {
    const ws = makeWorkspace({ 'one.rip': PLAIN, 'two.rip': PLAIN });
    try {
      // Session 1: both open; the server dies WITHOUT didClose (the
      // persisted closure survives restarts by design).
      await inSession(ws, async (api) => {
        await api.open('one.rip', PLAIN);
        await api.open('two.rip', PLAIN);
        expect(api.codes('one.rip')).toEqual([]);
        expect(api.codes('two.rip')).toEqual([]);
      });

      // Session 2: revalidation re-materializes BOTH mirrors; only
      // one buffer reopens — the other rides as an unopened closure
      // member. One buffer open is all the collision ever needed.
      await inSession(ws, async (api) => {
        await api.open('one.rip', PLAIN);
        expect(api.codes('one.rip')).toEqual([]);
        const hover = await api.hover('one.rip', 2, 2);
        expect(hover.contents.value).toContain('let total: number');
        expect(hover.contents.value).not.toContain('any');
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 60000);

  test('orphan mirrors: a planted manifest-less mirror is swept at startup and never rejoins the program', async () => {
    const ws = makeWorkspace({ 'app.rip': PLAIN });
    try {
      // Session 1 materializes app.rip's mirror and records its
      // manifest entry.
      await inSession(ws, async (api) => {
        await api.open('app.rip', PLAIN);
        expect(api.codes('app.rip')).toEqual([]);
      });

      // The orphan: a mirror file with NO manifest entry (the crash-
      // before-the-debounced-manifest-save shape). Its bogus global-
      // script bytes would join the program through the include glob.
      const ghost = path.join(ws, '.rip', 'editor', 'ghost.rip.ts');
      fs.writeFileSync(ghost, 'let count: string = 42;\n');
      // The __external__ subtree is exempt: non-file URIs mirror
      // there with no manifest entry BY DESIGN — manifest-lessness
      // is their normal state, not orphanhood.
      const external = path.join(ws, '.rip', 'editor', '__external__', 'untitled_x.rip.ts');
      fs.mkdirSync(path.dirname(external), { recursive: true });
      fs.writeFileSync(external, 'let scratch;\nscratch = 1;\nconsole.log(scratch);\nexport {};\n');

      // Session 2: the sweep removes the orphan before the program
      // serves; the legitimate mirror and the __external__ mirror
      // stay; the reopened buffer is clean.
      await inSession(ws, async (api) => {
        expect(fs.existsSync(ghost)).toBe(false);
        expect(fs.existsSync(external)).toBe(true);
        expect(api.logs.some((l) => /orphan mirror sweep: 1 /.test(l))).toBe(true);
        expect(fs.existsSync(path.join(ws, '.rip', 'editor', 'app.rip.ts'))).toBe(true);
        await api.open('app.rip', PLAIN);
        expect(api.codes('app.rip')).toEqual([]);
      });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }, 60000);
});

// Workspace ambient declarations join the program: an augmentation the
// project declares (a prototype extension's interface, a window field)
// governs in the editor exactly as it does under a workspace-root tsc
// run — and the compiler's own augmentation line makes an ANNOTATED
// prototype member self-sufficient, no ambient file needed.
describe.concurrent.skipIf(!tsgoAvailable)('workspace ambient .d.ts and prototype augmentation', () => {
  test('a workspace .d.ts augmentation governs: the patched method is a known member', async () => {
    await inWorkspace({ 'rip-env.d.ts': 'interface String { shout(): string }\n' }, async (api) => {
      await api.open('app.rip', 'String.prototype.shout = -> @toUpperCase() + "!"\nout = "hi".shout()\n');
      await api.until('app.rip', (codes) => !codes.includes(2339));
      // The d.ts widened one interface, not the checking: on a checked
      // line (the annotation gates it on), a real typo still reports.
      await api.change('app.rip', 'bad: string = "hi".missing()\n');
      await api.until('app.rip', (codes) => codes.includes(2339));
    });
  }, 30000);

  test('an annotated prototype member is self-sufficient: the face augments, the editor resolves', async () => {
    await inWorkspace({}, async (api) => {
      await api.open('app.rip', 'String::cap: () => string = -> @charAt(0).toUpperCase()\nout = "hi".cap()\n');
      await api.until('app.rip', (codes) => !codes.includes(2339) && !codes.includes(2304));
    });
  }, 30000);
});

// Importing a plain .js module is legal, idiomatic Rip — the
// no-declaration-file complaint (TS7016) is implicit-any-family noise
// on exactly that pattern and never publishes.
describe.concurrent.skipIf(!tsgoAvailable)('untyped .js imports stay quiet', () => {
  test('a .rip importing a sibling .js draws no 7016; real errors still report', async () => {
    await inWorkspace({ 'util.js': 'export const shout = (s) => s.toUpperCase();\n' }, async (api) => {
      await api.open('app.rip', 'import { shout } from "./util.js"\nout = shout("hi")\n');
      await api.until('app.rip', (codes) => !codes.includes(7016) && !codes.includes(2307));
      // The import types as `any` under the gradual posture — a WRONG
      // use elsewhere still reports through the real error classes.
      await api.change('app.rip', 'import { shout } from "./util.js"\nn: number = "not a number"\n');
      await api.until('app.rip', (codes) => codes.includes(2322));
    });
  }, 30000);
});
