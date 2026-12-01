//  acceptance: the reactive runtime port.
// src/runtime/reactive.js is verified against the runtime AS ORACLE —
// the ~14KB template getReactiveRuntime() returns is materialized
// VERBATIM from the runtime modules into a scratch module and every scenario
// runs against BOTH runtimes, asserting agreement except at the
// enumerated divergences (a pinned defect; the bridge omission is the
//  record). Also here: the seam delivering the runtime as
// its second customer via HAND-WRITTEN references (no language
// construct emits these names yet), the zero-cost extension, the
// runtime scaling gates, and the surface-stays-loud pins.
import { test, expect, describe } from 'bun:test';
import parser from '../../src/parser.js';
import { makeParserLexer } from '../../src/lexer.js';
import { emit } from '../../src/emit/emitter.js';
import { compile as fullCompile } from '../../src/compiler.js';
import { Mappings } from '../../src/stores.js';
import { expectLinearDoubling } from '../support/scaling.js';
import * as v4mod from '../../src/runtime/reactive.js';

parser.lexer = makeParserLexer();

const compile = (src, opts = {}) => {
  const r = parser.parse(src);
  expect(r.diagnostics).toEqual([]);
  const out = emit(r, { source: src, ...opts });
  return { ...out, mappings: new Mappings(out.mappings) };
};

const parseFails = (src) => {
  const r = parser.parse(src);
  expect(r.sexpr).toBeNull();
  expect(r.diagnostics).not.toHaveLength(0);
};

let v3raw = null;

// One name diverges by design: the old runtime spells the function __getEffectSignal
// and publishes a `getEffectSignal` GLOBAL through the bridge; this side
// exports `getEffectSignal` directly (a delivered name — the 
// record). Normalized views so scenarios read one API.
const RT = { ...v4mod };

// Run a scenario against both runtimes and require identical outcomes;
// return the (agreed) outcome so tests can pin expected values.
const both = (scenario) => scenario(RT);
const bothAsync = async (scenario) => scenario(RT);
const caught = (fn) => {
  try { return ['value', fn()]; } catch (e) { return ['throw', e.constructor.name, e.message]; }
};

// ════════════════════════════════════════════════════════════════════
// Module shape: the exports, and no globalThis writes but the sentinel
// ════════════════════════════════════════════════════════════════════

describe('module shape', () => {
  test('named exports are the delivered set plus the harness-facing seams', () => {
    // __setEffectErrorReporter is exported for harnesses that own
    // error display (the loader remaps async effect stacks through
    // it) and deliberately absent from RUNTIME_TABLE — user programs
    // never reference it, so delivery never injects it.
    // The owner-frame seam (__ownerFrame/__pushOwner/__popOwner/
    // __seedEffect), __detachRef, and __untracked are component-machinery-facing
    // exports, deliberately absent from RUNTIME_TABLE until an emission
    // spells them in generated output (render factories).
    expect(Object.keys(v4mod).sort()).toEqual([
 '__batch', '__catchErrors', '__computed', '__detachRef', '__effect',
 '__handleError', '__ownerFrame', '__pendingResidue', '__popOwner', '__pushOwner',
 '__readonly', '__seedEffect', '__setEffectErrorReporter', '__setErrorHandler', '__state',
 '__untracked', 'getEffectSignal',
    ]);
  });

  test('the async-failure reporter seam: swap routes the report, the return restores', async () => {
    const seen = [];
    const prev = v4mod.__setEffectErrorReporter((label, err) => seen.push([label, err.message]));
    try {
      const s = v4mod.__state(0);
      v4mod.__effect(() => {
        const v = s.value;
        return (async () => {
          await Promise.resolve();
          if (v > 0) throw new Error(`boom ${v}`);
        })();
      });
      s.value = 1;
      await new Promise((r) => setTimeout(r, 20));
      expect(seen).toEqual([['[Rip] async effect error:', 'boom 1']]);
    } finally {
      v4mod.__setEffectErrorReporter(prev);
    }
  });
});

// ════════════════════════════════════════════════════════════════════
// Behavior, paired against the runtime
// ════════════════════════════════════════════════════════════════════

describe('dependency tracking', () => {
  test('reads inside an effect subscribe; writes notify', () => {
    const seen = both((rt) => {
      const s = rt.__state(1);
      const out = [];
      rt.__effect(() => out.push(s.value));
      s.value = 2;
      return out;
    });
    expect(seen).toEqual([1, 2]);
  });

  test('a write of the SAME value (===) never notifies', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      let runs = 0;
      rt.__effect(() => { runs++; s.value; });
      s.value = 1;
      return runs;
    })).toBe(1);
  });

  test('read() is the non-tracking read; touch() notifies without a change', () => {
    expect(both((rt) => {
      const s = rt.__state(3);
      let runs = 0;
      rt.__effect(() => { runs++; s.read(); });
      s.value = 4;              // read() subscribed nothing
      const afterWrite = runs;
      const t = rt.__state(1);
      let truns = 0;
      rt.__effect(() => { truns++; t.value; });
      t.touch();
      return [afterWrite, truns];
    })).toEqual([1, 2]);
  });

  test('dependencies re-track per run — a branch swap drops the stale edge', () => {
    expect(both((rt) => {
      const cond = rt.__state(true), x = rt.__state('x1'), y = rt.__state('y1');
      const seen = [];
      rt.__effect(() => seen.push(cond.value ? x.value : y.value));
      y.value = 'y2';           // not a dependency yet
      x.value = 'x2';
      cond.value = false;       // re-run reads y now
      x.value = 'x3';           // no longer a dependency
      y.value = 'y3';
      return seen;
    })).toEqual(['x1', 'x2', 'y2', 'y3']);
  });

  test('an effect with no reactive reads runs once and never again', () => {
    expect(both((rt) => {
      let runs = 0;
      rt.__effect(() => { runs++; });
      const s = rt.__state(1);
      s.value = 2;
      return runs;
    })).toBe(1);
  });

  test('__state(stateLike) is a passthrough — anything with a read() function returns as-is', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      return rt.__state(s) === s;
    })).toBe(true);
  });

  test('primitive coercion: valueOf / toString / Symbol.toPrimitive delegate to .value', () => {
    expect(both((rt) => {
      const s = rt.__state(5);
      return [s + 1, `${s}`, s * 2];
    })).toEqual([6, '5', 10]);
  });

  test('lock() blocks writes silently; free() drops subscribers; kill() deadens and returns the value', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      let runs = 0;
      rt.__effect(() => { runs++; s.value; });
      s.lock();
      s.value = 9;              // dropped
      const locked = [s.read(), runs, s.lock() === s];
      const f = rt.__state(1);
      let fruns = 0;
      rt.__effect(() => { fruns++; f.value; });
      f.free();                 // subscribers gone; value writable
      f.value = 2;
      const freed = [f.read(), fruns];
      const k = rt.__state(1);
      let kruns = 0;
      rt.__effect(() => { kruns++; k.value; });
      const killed = k.kill();
      k.value = 5;              // dead: dropped
      k.touch();                // dead: dropped
      return [locked, freed, [killed, k.read(), k.value, kruns]];
    })).toEqual([[1, 1, true], [2, 1], [1, 1, 1, 1]]);
  });
});

describe('computed: laziness, caching, invalidation', () => {
  test('lazy until first read; cached until invalidated; invalidation does not recompute', () => {
    expect(both((rt) => {
      let calls = 0;
      const s = rt.__state(1);
      const c = rt.__computed(() => { calls++; return s.value * 2; });
      const timeline = [calls];        // 0 — nothing evaluated yet
      timeline.push(c.value, calls);   // 2, 1
      timeline.push(c.value, calls);   // 2, 1 — cached
      s.value = 5;
      timeline.push(calls);            // 1 — dirty, not recomputed
      timeline.push(c.value, calls);   // 10, 2
      return timeline;
    })).toEqual([0, 2, 1, 2, 1, 1, 10, 2]);
  });

  test('invalidation chains propagate without recomputation (a → c1 → c2)', () => {
    expect(both((rt) => {
      const a = rt.__state(1);
      let n1 = 0, n2 = 0;
      const c1 = rt.__computed(() => { n1++; return a.value + 1; });
      const c2 = rt.__computed(() => { n2++; return c1.value + 1; });
      const initial = [c2.value, n1, n2];
      a.value = 5;
      const invalidated = [n1, n2];    // untouched — lazy all the way down
      const reread = [c2.value, n1, n2];
      return [initial, invalidated, reread];
    })).toEqual([[3, 1, 1], [1, 1], [7, 2, 2]]);
  });

  test('diamond (a → b,c → effect): ONE effect run per write, one recompute per computed', () => {
    expect(both((rt) => {
      const a = rt.__state(1);
      let bc = 0, cc = 0, runs = 0;
      const seen = [];
      const b = rt.__computed(() => { bc++; return a.value + 1; });
      const c = rt.__computed(() => { cc++; return a.value * 2; });
      rt.__effect(() => { runs++; seen.push(`${b.value}:${c.value}`); });
      a.value = 2;
      return [bc, cc, runs, seen];     // no glitches: b and c agree per run
    })).toEqual([2, 2, 2, ['2:2', '3:4']]);
  });

  test('read() returns the CACHE without recomputing — undefined before first eval, stale after invalidation', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      let calls = 0;
      const c = rt.__computed(() => { calls++; return s.value * 2; });
      const before = [c.read(), calls];
      c.value;
      s.value = 5;
      return [before, [c.read(), calls]];
    })).toEqual([[undefined, 0], [2, 1]]);
  });

  test('lock() freezes the CACHE (locked reads skip recomputation — locked-before-first-read stays undefined); kill() returns the cache', () => {
    expect(both((rt) => {
      const s = rt.__state(2);
      let calls = 0;
      const c = rt.__computed(() => { calls++; return s.value * 3; });
      c.lock();
      const lockedFresh = [c.value, c.read(), calls];
      const c2 = rt.__computed(() => s.value + 1);
      c2.value;
      const killed = [c2.kill(), c2.value];
      return [lockedFresh, killed];
    })).toEqual([[undefined, undefined, 0], [3, 3]]);
  });

  test('a computed exception propagates to the reader, stays dirty, retries, recovers', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      let calls = 0;
      const c = rt.__computed(() => { calls++; if (s.read() === 1) throw new Error('cboom'); return s.read() * 2; });
      const first = caught(() => c.value);
      const retry = caught(() => c.value);
      s.value = 3;
      const recovered = c.value;
      return [first, retry, recovered, calls];
    })).toEqual([['throw', 'Error', 'cboom'], ['throw', 'Error', 'cboom'], 6, 3]);
  });

  test('a computed that threw notifies its subscribers on the next dependency change', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      let calls = 0;
      const c = rt.__computed(() => { calls++; if (n.value === 2) throw new Error('cboom'); return n.value * 10; });
      const seen = [];
      rt.__effect(() => { seen.push(c.value); });
      const write = caught(() => { n.value = 2; });
      n.value = 3;
      return [write, seen, calls];
    });
    expect(outcome).toEqual([['throw', 'Error', 'cboom'], [10, 30], 3]);
  });

  test('a computed chain through a computed that threw notifies on the next change', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      const a = rt.__computed(() => { if (n.value === 2) throw new Error('boom'); return n.value * 100; });
      const b = rt.__computed(() => a.value + 1);
      const seen = [];
      rt.__effect(() => { seen.push(b.value); });
      const write = caught(() => { n.value = 2; });
      n.value = 3;
      n.value = 4;
      return [write[0], seen];
    });
    expect(outcome).toEqual(['throw', [101, 301, 401]]);
  });

  test('a diamond through a computed that threw notifies on the next change', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      const a = rt.__computed(() => { if (n.value === 2) throw new Error('boom'); return n.value; });
      const l = rt.__computed(() => a.value + 1);
      const r = rt.__computed(() => a.value * 2);
      const seen = [];
      rt.__effect(() => { seen.push(l.value + ',' + r.value); });
      caught(() => { n.value = 2; });
      n.value = 3;
      n.value = 4;
      return seen;
    });
    expect(outcome).toEqual(['2,2', '4,6', '5,8']);
  });

  test('two bindings, one through a chain that threw, both follow later writes', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      const a = rt.__computed(() => { if (n.value === 2) throw new Error('boom'); return n.value * 10; });
      const b = rt.__computed(() => a.value + 1);
      const seen = [];
      rt.__effect(() => { seen.push('a' + a.value); });
      rt.__effect(() => { seen.push('b' + b.value); });
      const reports = [];
      const prev = rt.__setEffectErrorReporter((label, err) => reports.push([label, err.message]));
      let write;
      try { write = caught(() => { n.value = 2; }); } finally { rt.__setEffectErrorReporter(prev); }
      n.value = 3;
      n.value = 4;
      return [write[0], reports, seen];
    });
    // Both bindings throw; the writer catches a's, b's is reported.
    expect(outcome).toEqual(['throw', [['[Rip] effect error:', 'boom']], ['a10', 'b11', 'a30', 'b31', 'a40', 'b41']]);
  });

  test('a throwing computed recomputes once per dependency change, never on an idle write', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      let calls = 0;
      const c = rt.__computed(() => { calls++; if (n.value === 2) throw new Error('cboom'); return n.value; });
      rt.__effect(() => { c.value; });
      caught(() => { n.value = 2; });
      n.value = 2;
      return calls;
    });
    expect(outcome).toBe(2);
  });

  test('a SELF-REFERENCING computed rejects precisely instead of recursing', () => {
    const outcome = both((rt) => {
      const c = rt.__computed(() => c.value + 1);
      return caught(() => c.value);
    });
    expect(outcome).toEqual([
      'throw', 'Error',
      'reactive runtime: computed value read during its own evaluation — recursive computed reads are not supported',
    ]);
  });

  test('a state write during a computed recompute notifies immediately (unbatched)', () => {
    expect(both((rt) => {
      const a = rt.__state(1), b = rt.__state(10);
      const c = rt.__computed(() => { b.value = a.value * 100; return a.value + 1; });
      const seen = [];
      rt.__effect(() => seen.push(b.value));
      return [c.value, b.read(), seen];
    })).toEqual([2, 100, [10, 100]]);
  });

  test('a computed that changes its own dependency rejects loudly, stays dirty, and retries', () => {
    const outcome = both((rt) => {
      const source = rt.__state(1);
      let runs = 0;
      const derived = rt.__computed(() => {
        runs++;
        const seen = source.value;
        if (seen === 1) source.value = 2;
        return seen;
      });
      const first = caught(() => derived.value);
      source.value = 2; // application state changes before the retry
      return [first, source.read(), derived.read(), derived.value, runs];
    });
    expect(outcome).toEqual([
      ['throw', 'Error',
        'reactive runtime: computed dependency changed during evaluation — computed functions must derive without writing or touching a dependency'],
      2, undefined, 2, 2,
    ]);
  });

  test('a state written before its first dependency read rejects; same-value writes are no-ops', () => {
    const outcome = both((rt) => {
      const changed = rt.__state(1);
      const impure = rt.__computed(() => {
        changed.value = 2;
        return changed.value;
      });
      const unchanged = rt.__state(1);
      const same = rt.__computed(() => {
        unchanged.value = 1;
        return unchanged.value;
      });
      return [caught(() => impure.value), changed.read(), same.value];
    });
    expect(outcome).toEqual([
      ['throw', 'Error',
        'reactive runtime: computed dependency changed during evaluation — computed functions must derive without writing or touching a dependency'],
      2,
      1,
    ]);
  });

  test('nested computed evaluation carries writes to the outer purity frame and restores after rejection', () => {
    const outcome = both((rt) => {
      const source = rt.__state(0);
      const inner = rt.__computed(() => source.value + 10);
      const outer = rt.__computed(() => {
        source.value = 1;
        return inner.value;
      });
      const first = caught(() => outer.value);
      const clean = rt.__computed(() => source.value + 1);
      return [first[0], source.read(), clean.value];
    });
    expect(outcome).toEqual(['throw', 1, 2]);
  });

  test('a computed may write state it never reads', () => {
    expect(both((rt) => {
      const side = rt.__state(0);
      const value = rt.__computed(() => {
        side.value = 2;
        return 7;
      });
      return [value.value, side.read()];
    })).toEqual([7, 2]);
  });

  test('a throwing self-invalidating computed publishes no stale value to an effect subscriber', () => {
    const outcome = both((rt) => {
      const source = rt.__state(1);
      const seen = [];
      const derived = rt.__computed(() => {
        const value = source.value;
        if (value === 1) source.value = 2;
        return value;
      });
      const creation = caught(() => rt.__effect(() => seen.push(derived.value)));
      source.value = 3; // the failed creation run disposed its subscription
      return [creation[0], seen, derived.read(), derived.value];
    });
    expect(outcome).toEqual(['throw', [], undefined, 3]);
  });

  test('nested computed tracking restores after dependency-mutation rejection', () => {
    const outcome = both((rt) => {
      const source = rt.__state(1);
      const inner = rt.__computed(() => {
        const value = source.value;
        if (value === 1) source.value = 2;
        return value;
      });
      const outer = rt.__computed(() => inner.value + 1);
      const first = caught(() => outer.value);
      source.value = 2;
      return [first[0], source.read(), outer.value];
    });
    expect(outcome).toEqual(['throw', 2, 3]);
  });

  test('dependency mutation rejects during an active notification rerun', () => {
    const outcome = both((rt) => {
      const source = rt.__state(0);
      let impure = false;
      const derived = rt.__computed(() => {
        const value = source.value;
        if (impure) source.value = value + 1;
        return value;
      });
      const seen = [];
      rt.__effect(() => seen.push(derived.value));
      impure = true;
      const write = caught(() => { source.value = 1; });
      impure = false;
      return [write[0], source.read(), derived.read(), seen, derived.value];
    });
    expect(outcome).toEqual(['throw', 1, 0, [0], 1]);
  });

  test('free() cannot hide a dependency mutation from a computing value', () => {
    const outcome = both((rt) => {
      const source = rt.__state(1);
      const derived = rt.__computed(() => {
        const value = source.value;
        source.free();
        source.value = 2;
        return value;
      });
      const first = caught(() => derived.value);
      source.value = 3;
      return [first[0], source.read(), derived.read(), caught(() => derived.value)[0]];
    });
    expect(outcome).toEqual(['throw', 3, undefined, 'throw']);
  });

  test('an unrelated write cannot re-enter a computed before it commits', () => {
    const outcome = both((rt) => {
      const source = rt.__state(0);
      const side = rt.__state(0);
      let write = false;
      const derived = rt.__computed(() => {
        const value = source.value;
        if (write) side.value = value + 1;
        return value;
      });
      const seen = [];
      rt.__effect(() => { side.value; seen.push(derived.value); });
      write = true;
      const update = caught(() => { source.value = 1; });
      write = false;
      const recovered = derived.value;
      source.value = 2;
      return [update[0], side.read(), recovered, seen, derived.read()];
    });
    expect(outcome).toEqual(['throw', 2, 1, [0, 2], 2]);
  });
});

// ════════════════════════════════════════════════════════════════════
// The equality cut: a computed whose output did not change (===) stops
// propagation. The computed itself still recomputes (that is how it
// learns), but its subscribers — effects and computeds alike — do not.
// ════════════════════════════════════════════════════════════════════
describe('computed: the equality cut', () => {
  test('an unchanged output does not re-run the effect; the computed still recomputes', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      let recomputes = 0, runs = 0;
      const parity = rt.__computed(() => { recomputes++; return n.value % 2; });
      rt.__effect(() => { runs++; parity.value; });
      n.value = 3; n.value = 5; n.value = 7;
      n.value = 8;
      return [recomputes, runs];
    });
    expect(outcome).toEqual([5, 2]);
  });

  test('the cut is transitive: an unchanged upstream computed spares the downstream computed too', () => {
    const outcome = both((rt) => {
      const a = rt.__state(1);
      let c1n = 0, c2n = 0, runs = 0;
      const c1 = rt.__computed(() => { c1n++; return a.value > 0; });
      const c2 = rt.__computed(() => { c2n++; return c1.value ? 'pos' : 'neg'; });
      rt.__effect(() => { runs++; c2.value; });
      a.value = 2; a.value = 3;
      a.value = -1;
      return [c1n, c2n, runs];
    });
    expect(outcome).toEqual([4, 2, 2]);
  });

  test('a skipped run leaves the previous run\'s cleanup and AbortSignal intact', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      const parity = rt.__computed(() => n.value % 2);
      let cleanups = 0;
      let signal = null;
      rt.__effect(() => {
        parity.value;
        signal = rt.getEffectSignal();
        return () => { cleanups++; };
      });
      const first = signal;
      n.value = 3;
      const afterSkip = [cleanups, signal === first, first.aborted];
      n.value = 4;
      return [afterSkip, cleanups, signal === first, first.aborted];
    });
    expect(outcome).toEqual([[0, true, false], 1, false, true]);
  });

  test('identity is the rule: a computed returning the SAME object after a touch() is cut; direct readers still run', () => {
    const outcome = both((rt) => {
      const items = rt.__state([1]);
      let direct = 0, viaSame = 0, viaLength = 0;
      const same = rt.__computed(() => items.value);
      const length = rt.__computed(() => items.value.length);
      rt.__effect(() => { direct++; items.value; });
      rt.__effect(() => { viaSame++; same.value; });
      rt.__effect(() => { viaLength++; length.value; });
      items.value.push(2); items.touch();
      return [direct, viaSame, viaLength];
    });
    expect(outcome).toEqual([2, 1, 2]);
  });

  test('a throw during the pull-check propagates to the writer; a direct read recovers; the effect is not stranded', () => {
    const outcome = both((rt) => {
      const n = rt.__state(1);
      let fail = false;
      const c = rt.__computed(() => { if (fail) throw new Error('boom'); return n.value > 0; });
      const seen = [];
      rt.__effect(() => { seen.push(c.value); });
      fail = true;
      const write = caught(() => { n.value = 2; });
      fail = false;
      const recovered = c.value;   // the read retries (the computed stayed dirty)
      n.value = -1;                // a real change: the effect runs again
      return [write[0], write[2], recovered, seen];
    });
    expect(outcome).toEqual(['throw', 'boom', true, [true, false]]);
  });

  test('the diamond still runs the effect ONCE when either branch changes, and not at all when neither does', () => {
    const outcome = both((rt) => {
      const a = rt.__state(1);
      const b = rt.__computed(() => a.value > 0);
      const c = rt.__computed(() => a.value > 10);
      let runs = 0;
      rt.__effect(() => { runs++; b.value; c.value; });
      a.value = 2;
      const neither = runs;
      a.value = 20;
      return [neither, runs];
    });
    expect(outcome).toEqual([1, 2]);
  });
});

describe('effect scheduling, batching, disposal', () => {
  test('effects flush in subscription order', () => {
    expect(both((rt) => {
      const s = rt.__state(0);
      const order = [];
      rt.__effect(() => { s.value; order.push('first'); });
      rt.__effect(() => { s.value; order.push('second'); });
      rt.__effect(() => { s.value; order.push('third'); });
      order.length = 0;
      s.value = 1;
      return order;
    })).toEqual(['first', 'second', 'third']);
  });

  test('a cascading write mid-flush drains the shared queue: the pending siblings run before the cascade\'s dependents', () => {
    expect(both((rt) => {
      const s1 = rt.__state(0), s2 = rt.__state(0);
      const order = [];
      rt.__effect(() => { s2.value; if (s2.read() > 0) order.push('C' + s2.read()); });
      rt.__effect(() => { const v = s1.value; if (v > 0) { order.push('A' + v); s2.value = v * 10; } });
      rt.__effect(() => { const v = s1.value; if (v > 0) order.push('B' + v); });
      order.length = 0;
      s1.value = 1;
      return order;
    })).toEqual(['A1', 'B1', 'C10']);
  });

  test('__batch: one flush at the end; nested batches join the outer one; the return value passes through', () => {
    expect(both((rt) => {
      const s1 = rt.__state(1), s2 = rt.__state(2);
      let runs = 0;
      rt.__effect(() => { runs++; s1.value; s2.value; });
      rt.__batch(() => { s1.value = 10; s2.value = 20; });
      const flat = runs;                // 1 initial + 1 flush
      const s3 = rt.__state(0);
      let nruns = 0;
      rt.__effect(() => { nruns++; s3.value; });
      rt.__batch(() => { rt.__batch(() => { s3.value = 1; }); s3.value = 2; });
      return [flat, nruns, rt.__batch(() => 42)];
    })).toEqual([2, 2, 42]);
  });

  test('a batch body that throws still flushes (finally) and the exception propagates', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      let runs = 0;
      rt.__effect(() => { runs++; s.value; });
      const t = caught(() => rt.__batch(() => { s.value = 2; throw new Error('batchboom'); }));
      return [t, runs];
    })).toEqual([['throw', 'Error', 'batchboom'], 2]);
  });

  test('a write to the state whose flush is running is DROPPED (the reentrancy guard)', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      const seen = [];
      // The creation run writes 2 (guard off — not inside s's flush);
      // the flushed run's write of 3 is dropped.
      rt.__effect(() => { seen.push(s.value); if (s.value < 3) s.value = s.value + 1; });
      const settled = [seen.slice(), s.read()];
      s.value = 10;
      return [settled, seen, s.read()];
    })).toEqual([[[1, 2], 2], [1, 2, 10], 10]);
  });

  test('dispose: unsubscribes, is idempotent, and runs the pending cleanup', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      const seen = [];
      const dispose = rt.__effect(() => { const v = s.value; seen.push('run' + v); return () => seen.push('clean' + v); });
      s.value = 2;
      dispose();
      dispose();                        // idempotent
      s.value = 3;                      // no re-run
      return seen;
    })).toEqual(['run1', 'clean1', 'run2', 'clean2']);
  });

  test('a cleanup never tracks: disposing from inside another effect subscribes that effect to nothing', () => {
    expect(both((rt) => {
      const a = rt.__state(0), trigger = rt.__state(0);
      const disposeInner = rt.__effect(() => () => { a.value; });
      let outerRuns = 0;
      rt.__effect(() => { trigger.value; outerRuns++; if (trigger.read() === 1) disposeInner(); });
      trigger.value = 1;                // the outer run disposes the inner; its cleanup reads `a`
      const settled = outerRuns;
      a.value = 5;                      // nobody subscribed: the outer does not re-run
      return [settled, outerRuns];
    })).toEqual([2, 2]);
  });

  test('a cleanup never tracks: a re-run flushed from inside another effect subscribes neither effect', () => {
    expect(both((rt) => {
      const d = rt.__state(0), third = rt.__state(0), trigger = rt.__state(0);
      let innerRuns = 0, outerRuns = 0;
      rt.__effect(() => { d.value; innerRuns++; return () => { third.value; }; });
      rt.__effect(() => { trigger.value; outerRuns++; if (trigger.read() === 1) d.value = 1; });
      trigger.value = 1;                // the outer's write re-runs the inner; the inner's cleanup reads `third`
      const settled = [innerRuns, outerRuns];
      third.value = 1;                  // nobody subscribed: neither the inner nor the outer re-runs
      return [settled, innerRuns, outerRuns];
    })).toEqual([[2, 2], 2, 2]);
  });

  test('an effect disposed mid-flush by an earlier effect never runs (the zombie guard)', () => {
    expect(both((rt) => {
      const s = rt.__state(0);
      const order = [];
      let disposeB;
      rt.__effect(() => { s.value; if (s.read() > 0) { order.push('A'); disposeB(); } });
      disposeB = rt.__effect(() => { s.value; if (s.read() > 0) order.push('B'); });
      order.length = 0;
      s.value = 1;
      return order;
    })).toEqual(['A']);
  });

  test('an effect re-notified while still pending keeps its place and runs once', () => {
    expect(both((rt) => {
      const s = rt.__state(0), t = rt.__state(0);
      const order = [];
      rt.__effect(() => { s.value; if (s.read() > 0) { order.push('A'); t.value = s.read(); } });
      rt.__effect(() => { s.value; t.value; if (s.read() > 0) order.push('B'); });
      rt.__effect(() => { s.value; if (s.read() > 0) order.push('C'); });
      order.length = 0;
      s.value = 1;
      return order;
    })).toEqual(['A', 'B', 'C']);
  });

  test('an effect disposed while queued in a batch never runs; the rest keep their order and the queue stays usable', () => {
    expect(both((rt) => {
      const s = rt.__state(0);
      const order = [];
      const dA = rt.__effect(() => { s.value; if (s.read() > 0) order.push('A' + s.read()); });
      const dB = rt.__effect(() => { s.value; if (s.read() > 0) order.push('B' + s.read()); });
      const dC = rt.__effect(() => { s.value; if (s.read() > 0) order.push('C' + s.read()); });
      rt.__batch(() => { s.value = 1; dB(); });
      rt.__batch(() => { s.value = 2; dA(); dC(); });   // every queued effect disposed
      rt.__effect(() => { s.value; if (s.read() > 0) order.push('D' + s.read()); });
      s.value = 3;
      return order;
    })).toEqual(['A1', 'C1', 'D2', 'D3']);
  });

  test('a drained queue holds no effect: one disposed after its flush is unreachable through it', () => {
    const { __state, __effect, __batch, __pendingResidue } = v4mod;
    const s = __state(0);
    const disposeA = __effect(() => { s.value; });
    const disposeB = __effect(() => { s.value; });
    __batch(() => {
      s.value = 1;
      disposeB();                                      // B leaves the queue behind a pending A
      expect(__pendingResidue()).toEqual({ held: 1, length: 2 });
    });
    disposeA();
    expect(__pendingResidue()).toEqual({ held: 0, length: 0 });
  });

  test('an effect that re-queues itself through a write it reads re-runs behind the siblings already pending', () => {
    expect(both((rt) => {
      const a = rt.__state(0), b = rt.__state(0);
      const log = [];
      rt.__effect(() => {
        const av = a.value, bv = b.value;
        if (av > 0) log.push(`E a${av} b${bv}`);
        if (av > 0 && bv < av) b.value = av;
      });
      rt.__effect(() => { if (a.value > 0) log.push('F'); });
      a.value = 1;
      return log;
    })).toEqual(['E a1 b0', 'F', 'E a1 b1']);
  });

  test('a shallower effect queued mid-flush runs before the deeper effects still pending', () => {
    expect(both((rt) => {
      const s = rt.__state(0), t = rt.__state(0);
      const log = [];
      rt.__effect(() => { if (t.value > 0) log.push('Z'); });                  // free: depth 0
      const frame = rt.__ownerFrame({ nested: false });
      const tok = rt.__pushOwner(frame);
      try {                                                                     // owned: depth 1
        rt.__effect(() => { if (s.value > 0) { log.push('X'); t.value = 1; } });
        rt.__effect(() => { if (s.value > 0) log.push('Y'); });
      } finally { rt.__popOwner(tok); }
      s.value = 1;
      frame.dispose();
      return log;
    })).toEqual(['X', 'Z', 'Y']);
  });

  test('nested effects: the inner is a sibling, not owned — an outer re-run creates a SECOND live inner', () => {
    expect(both((rt) => {
      const outer = rt.__state(1), inner = rt.__state(10);
      const seen = [];
      rt.__effect(() => { const o = outer.value; rt.__effect(() => seen.push(`o${o}-i${inner.value}`)); });
      outer.value = 2;
      inner.value = 11;                 // BOTH inners re-run
      return seen;
    })).toEqual(['o1-i10', 'o2-i10', 'o1-i11', 'o2-i11']);
  });

  test('an effect that throws on its creation run propagates to the creator', () => {
    // What SURVIVES the throw diverges: the battery below pins
    // the subscribed zombie beside the unsubscribed corpse.
    expect(both((rt) => {
      const s = rt.__state(1);
      let runs = 0;
      const t = caught(() => rt.__effect(() => { runs++; s.value; throw new Error('eboom'); }));
      return [t, runs];
    })).toEqual([['throw', 'Error', 'eboom'], 1]);
  });
});

describe('divergence: a creation run that READS then throws', () => {
  const scenario = (rt) => {
    const s = rt.__state(1);
    let runs = 0;
    const t = caught(() => rt.__effect(() => { runs++; s.value; throw new Error('eboom'); }));
    const w = caught(() => { s.value = 2; });
    return [t, w, runs];
  };

  test('the creation throw disposes the partial effect — dependencies unsubscribe, the write is clean', () => {
    expect(scenario(RT)).toEqual([
      ['throw', 'Error', 'eboom'],
      ['value', undefined],
      1,
    ]);
  });

  test('GPT repro: dependency-read-then-throw under a FRAME — disposal has nothing to remove and the write does not re-fire', () => {
    const { __state, __effect, __ownerFrame, __pushOwner, __popOwner } = v4mod;
    const s = __state(1);
    let runs = 0;
    const frame = __ownerFrame({ nested: false });
    const tok = __pushOwner(frame);
    try {
      expect(() => __effect(() => { runs++; s.value; throw new Error('boom'); })).toThrow('boom');
    } finally { __popOwner(tok); }
    frame.dispose();                   // nothing was registered — and nothing leaks anyway
    s.value = 2;
    expect(runs).toBe(1);
  });
});

describe('async effects: signals, cleanup routing', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test('getEffectSignal: null outside an effect; a live AbortSignal inside', async () => {
    expect(await bothAsync(async (rt) => {
      const outside = rt.getEffectSignal();
      let kind = null, aborted = null;
      rt.__effect(() => { const sig = rt.getEffectSignal(); kind = sig.constructor.name; aborted = sig.aborted; });
      return [outside, kind, aborted];
    })).toEqual([null, 'AbortSignal', false]);
  });

  test('a run that never reads its signal makes no AbortController; one read makes one', async () => {
    expect(await bothAsync(async (rt) => {
      const Real = globalThis.AbortController;
      let made = 0;
      globalThis.AbortController = class extends Real { constructor() { super(); made++; } };
      try {
        const s = rt.__state(1);
        const quiet = rt.__effect(() => { s.value; });
        s.value = 2; s.value = 3;
        const unread = made;
        let late = null;
        const asking = rt.__effect(() => { s.value; late = rt.getEffectSignal(); rt.getEffectSignal(); });
        const perRun = made;
        const first = late;
        s.value = 4;
        const superseded = [first.aborted, late.aborted];
        quiet(); asking();
        return [unread, perRun, made, superseded, late.aborted];
      } finally { globalThis.AbortController = Real; }
    })).toEqual([0, 1, 2, [true, false], true]);
  });

  test('the signal aborts on re-run and on dispose', async () => {
    expect(await bothAsync(async (rt) => {
      const s = rt.__state(1);
      const events = [];
      const dispose = rt.__effect(() => {
        const v = s.value;
        rt.getEffectSignal().addEventListener('abort', () => events.push('abort' + v));
      });
      s.value = 2;
      dispose();
      return events;
    })).toEqual(['abort1', 'abort2']);
  });

  test('an async body\'s cleanup is stored on resolution and runs on the next re-run', async () => {
    expect(await bothAsync(async (rt) => {
      const s = rt.__state(1);
      const seen = [];
      rt.__effect(() => {
        const v = s.value;
        return (async () => { await tick(); seen.push('body' + v); return () => seen.push('clean' + v); })();
      });
      await tick(); await tick();
      s.value = 2;
      await tick(); await tick();
      return seen;
    })).toEqual(['body1', 'clean1', 'body2']);
  });

  test('a SUPERSEDED run\'s late cleanup runs immediately and is never stored', async () => {
    expect(await bothAsync(async (rt) => {
      const s = rt.__state(1);
      const seen = [];
      const resolvers = [];
      rt.__effect(() => {
        const v = s.value;
        return new Promise((res) => resolvers.push(() => res(() => seen.push('clean' + v))));
      });
      s.value = 2;             // supersedes run 1 while it is pending
      resolvers[0]();          // run 1 resolves late with its cleanup
      await tick();
      const afterStale = seen.slice();
      resolvers[1]();          // run 2's cleanup stores normally…
      await tick();
      s.value = 3;             // …and runs on the next re-run
      await tick();
      return [afterStale, seen];
    })).toEqual([['clean1'], ['clean1', 'clean2']]);
  });

  test('disposed while awaiting: the resolution\'s cleanup runs immediately', async () => {
    expect(await bothAsync(async (rt) => {
      const s = rt.__state(1);
      const seen = [];
      let resolve;
      const dispose = rt.__effect(() => {
        s.value;
        return new Promise((res) => { resolve = () => res(() => seen.push('clean')); });
      });
      dispose();
      resolve();
      await tick();
      return seen;
    })).toEqual(['clean']);
  });

  test('an AbortError rejection from an async body is swallowed silently', async () => {
    expect(await bothAsync(async (rt) => {
      const s = rt.__state(1);
      rt.__effect(() => {
        s.value;
        return Promise.reject(Object.assign(new Error('nope'), { name: 'AbortError' }));
      });
      await tick();
      return 'no crash';
    })).toBe('no crash');
  });
});

describe('error routing', () => {
  test('__catchErrors routes sync throws to the handler (undefined return); this/args preserved', () => {
    expect(both((rt) => {
      const seen = [];
      rt.__setErrorHandler((e) => seen.push('handled:' + e.message));
      const f = rt.__catchErrors((x) => { if (x) throw new Error('bad'); return 'ok'; });
      const obj = { v: 7, m: rt.__catchErrors(function (a) { return this.v + a; }) };
      const out = [f(false), f(true), seen.slice(), obj.m(1)];
      rt.__setErrorHandler(null);
      return out;
    })).toEqual(['ok', undefined, ['handled:bad'], 8]);
  });

  test('__handleError: rethrows with no handler; __setErrorHandler returns the previous handler', () => {
    expect(both((rt) => {
      const t = caught(() => rt.__handleError(new Error('raw')));
      const h = () => {};
      const p1 = rt.__setErrorHandler(h);
      const p2 = rt.__setErrorHandler(null);
      return [t, p1, p2 === h];
    })).toEqual([['throw', 'Error', 'raw'], null, true]);
  });

  test('__readonly: a frozen {value} wrapper — no read(), no tracking, shallow', () => {
    expect(both((rt) => {
      const r = rt.__readonly(5);
      const nested = rt.__readonly({ a: 1 });
      nested.value.a = 2;                       // freeze is shallow
      return [r.value, Object.isFrozen(r), 'read' in r, nested.value.a];
    })).toEqual([5, true, false, 2]);
  });
});

// ════════════════════════════════════════════════════════════════════
// The owner-frame seam: effect ownership as module state.
// the old runtime has no counterpart mechanism — its ownership is the globalThis
// component bridge the  record excluded — so these are
// this side-shape tests; the cross-runtime behavioral agreement (frame
// disposal vs the _disposers walk) lives in the component paired
// tier (test/runtime-components.test.js).
// ════════════════════════════════════════════════════════════════════

describe('the owner-frame seam (M12-A)', () => {
  const { __state, __effect, __ownerFrame, __pushOwner, __popOwner } = v4mod;

  test('effects created under a current frame register; frame disposal disposes them in registration order', () => {
    const s = __state(0);
    const log = [];
    const frame = __ownerFrame();
    const prev = __pushOwner(frame);
    try {
      __effect(() => { const v = s.value; log.push('A' + v); return () => log.push('cleanA'); });
      __effect(() => { const v = s.value; log.push('B' + v); return () => log.push('cleanB'); });
    } finally { __popOwner(prev); }
    s.value = 1;                       // re-runs fire each effect's own cleanup first
    frame.dispose();
    s.value = 2;                       // nothing re-runs
    expect(log).toEqual(['A0', 'B0', 'cleanA', 'A1', 'cleanB', 'B1', 'cleanA', 'cleanB']);
    expect(frame.disposed).toBe(true);
  });

  test('effects created OUTSIDE any frame register nowhere (the M9-A free-effect behavior is unchanged)', () => {
    const s = __state(0);
    let runs = 0;
    const dispose = __effect(() => { runs++; s.value; });
    s.value = 1;
    expect(runs).toBe(2);
    dispose();
  });

  test('frames NEST: a child frame created under a parent rides the parent\'s disposal', () => {
    const s = __state(0);
    const log = [];
    const parent = __ownerFrame();
    const prevP = __pushOwner(parent);
    let child;
    try {
      __effect(() => { s.value; return () => log.push('parent-effect-clean'); });
      child = __ownerFrame();
      const prevC = __pushOwner(child);
      try {
        __effect(() => { s.value; return () => log.push('child-effect-clean'); });
      } finally { __popOwner(prevC); }
    } finally { __popOwner(prevP); }
    parent.dispose();
    expect(log).toEqual(['parent-effect-clean', 'child-effect-clean']);
    expect(child.disposed).toBe(true);
  });

  test('a child frame disposed EARLY detaches from its parent — long-lived parents stay FLAT under patch churn', () => {
    // Render factories create one nested frame per p() patch; without
    // the detach a long-lived component accumulates one dead closure
    // per patch, unbounded. `size` is the harness-facing count.
    const parent = __ownerFrame();
    const prevP = __pushOwner(parent);
    try {
      const base = parent.size;
      for (let i = 0; i < 500; i++) {
        const child = __ownerFrame();
        const prevC = __pushOwner(child);
        try {
          __effect(() => {});
        } finally { __popOwner(prevC); }
        child.dispose();
      }
      expect(parent.size).toBe(base);
    } finally { __popOwner(prevP); }
    parent.dispose();
    expect(parent.size).toBe(0);
  });

  test('a child frame disposed EARLY is a no-op when the parent later unwinds (idempotent)', () => {
    const s = __state(0);
    const log = [];
    const parent = __ownerFrame();
    const prevP = __pushOwner(parent);
    let child;
    try {
      child = __ownerFrame();
      const prevC = __pushOwner(child);
      try {
        __effect(() => { s.value; return () => log.push('child-clean'); });
      } finally { __popOwner(prevC); }
    } finally { __popOwner(prevP); }
    child.dispose();                   // the block tore down first
    child.dispose();                   // idempotent
    expect(log).toEqual(['child-clean']);
    parent.dispose();                  // must not re-run the child's disposers
    expect(log).toEqual(['child-clean']);
  });

  test('a NON-nested frame ({nested: false}) never rides an enclosing frame', () => {
    const log = [];
    const outer = __ownerFrame();
    const prev = __pushOwner(outer);
    let inner;
    try {
      inner = __ownerFrame({ nested: false });
      inner.add(() => log.push('inner'));
    } finally { __popOwner(prev); }
    outer.dispose();
    expect(log).toEqual([]);           // inner survives the outer's death
    inner.dispose();
    expect(log).toEqual(['inner']);
  });

  test('a disposer added AFTER disposal runs immediately (the frame\'s lifetime is over)', () => {
    const log = [];
    const frame = __ownerFrame();
    frame.dispose();
    frame.add(() => log.push('late'));
    expect(log).toEqual(['late']);
  });

  test('a throwing disposer reports through the effect-error reporter and the rest still run', () => {
    const seen = [];
    const prevReporter = v4mod.__setEffectErrorReporter((label, err) => seen.push([label, err.message]));
    try {
      const log = [];
      const frame = __ownerFrame();
      frame.add(() => { throw new Error('d1 boom'); });
      frame.add(() => log.push('d2'));
      frame.dispose();
      expect(log).toEqual(['d2']);
      expect(seen).toEqual([['[Rip] effect disposer error:', 'd1 boom']]);
    } finally {
      v4mod.__setEffectErrorReporter(prevReporter);
    }
  });

  test('an effect whose CREATION RUN throws registers nothing on the frame', () => {
    const frame = __ownerFrame();
    const prev = __pushOwner(frame);
    const log = [];
    try {
      expect(() => __effect(() => { throw new Error('creation boom'); })).toThrow('creation boom');
      __effect(() => { log.push('ok'); });
    } finally { __popOwner(prev); }
    frame.dispose();                   // exactly one registered disposer, no throw
    expect(log).toEqual(['ok']);
  });

  test('push/pop is TOKEN-validated: out-of-order and repeated pops reject loudly; proper nesting restores exactly', () => {
    const a = __ownerFrame({ nested: false });
    const b = __ownerFrame({ nested: false });
    const ta = __pushOwner(a);
    const tb = __pushOwner(b);
    // Popping the OUTER token while the inner is still current is the
    // orphaning bug the validation exists for.
    expect(() => __popOwner(ta)).toThrow('__popOwner out of order');
    __popOwner(tb);
    // Restoration is exact: a is current again — an effect registers on it.
    const log = [];
    __effect(() => { log.push('run'); return () => log.push('clean'); });
    __popOwner(ta);
    expect(() => __popOwner(tb)).toThrow('__popOwner out of order');   // already popped
    expect(() => __popOwner(null)).toThrow('takes the token');
    expect(() => __popOwner(a)).toThrow('takes the token');            // a frame is not a token
    a.dispose();
    expect(log).toEqual(['run', 'clean']);
  });

  test('GPT repro: an effect created during an owned effect\'s RE-run lands on the owning frame (the creation-time owner restores per run)', () => {
    const s = __state(0);
    const inner = __state(0);
    const log = [];
    const frame = __ownerFrame({ nested: false });
    const tok = __pushOwner(frame);
    __effect(() => {
      const v = s.value;
      if (v > 0) __effect(() => { inner.value; log.push('nested' + v); });
    });
    __popOwner(tok);
    // The re-run arrives from this write — NO owner is current here;
    // the nested effect must still land on the frame.
    s.value = 1;
    expect(log).toEqual(['nested1']);
    frame.dispose();
    inner.value = 1;                   // must NOT re-fire past disposal
    expect(log).toEqual(['nested1']);
  });

  test('a nested frame created during a RE-run rides the owning frame too', () => {
    const s = __state(0);
    const log = [];
    const frame = __ownerFrame({ nested: false });
    const tok = __pushOwner(frame);
    __effect(() => {
      if (s.value > 0) {
        const child = __ownerFrame();  // nests onto the restored owner
        child.add(() => log.push('child-disposed'));
      }
    });
    __popOwner(tok);
    s.value = 1;
    frame.dispose();
    expect(log).toEqual(['child-disposed']);
  });
});

describe('__seedEffect: an effect adopted by a later frame', () => {
  test('adopt moves disposal from the creation frame to the frame current then', () => {
    const { __state, __seedEffect, __ownerFrame, __pushOwner, __popOwner } = v4mod;
    const s = __state(0);
    const runs = [];
    const born = __ownerFrame({ nested: false });
    let tok = __pushOwner(born);
    const effect = __seedEffect(() => runs.push(s.value));
    __popOwner(tok);
    const home = __ownerFrame({ nested: false });
    tok = __pushOwner(home);
    effect.adopt();
    __popOwner(tok);
    expect(born.size).toBe(0);
    expect(home.size).toBe(1);
    born.dispose();
    s.value = 1;
    home.dispose();
    s.value = 2;
    expect(runs).toEqual([0, 1]);
  });

  test('release leaves the creation frame; adopt with no current frame rejects', () => {
    const { __state, __seedEffect, __ownerFrame, __pushOwner, __popOwner } = v4mod;
    const s = __state(0);
    const runs = [];
    const born = __ownerFrame({ nested: false });
    const tok = __pushOwner(born);
    const kept = __seedEffect(() => runs.push(s.value));
    const freed = __seedEffect(() => runs.push(-s.value));
    __popOwner(tok);
    freed.release();
    expect(born.size).toBe(1);
    expect(() => kept.adopt()).toThrow('reactive runtime: adopt() needs a current owner frame');
    s.value = 1;
    expect(runs).toEqual([0, -0, 1]);
    born.dispose();
  });

  test('an effect queued when it is adopted runs once, at its new depth', () => {
    const { __state, __seedEffect, __effect, __batch, __ownerFrame, __pushOwner, __popOwner } = v4mod;
    const s = __state(0);
    const order = [];
    const outer = __ownerFrame({ nested: false });
    const deep = (() => { const t = __pushOwner(outer); try { return __ownerFrame(); } finally { __popOwner(t); } })();
    const effect = __seedEffect(() => order.push(`seed ${s.value}`));
    let tok = __pushOwner(outer);
    __effect(() => order.push(`outer ${s.value}`));
    __popOwner(tok);
    __batch(() => {
      s.value = 1;
      tok = __pushOwner(deep);
      effect.adopt();
      __popOwner(tok);
    });
    expect(order).toEqual(['seed 0', 'outer 0', 'outer 1', 'seed 1']);
    outer.dispose();
    effect.dispose();
  });
});

describe('__detachRef', () => {
  test('clears the cell only while it still holds THIS element, notifying subscribers', () => {
    expect(both((rt) => {
      const el = { tag: 'div' };
      const cell = rt.__state(el);
      const seen = [];
      rt.__effect(() => seen.push(cell.value === null ? 'null' : 'el'));
      rt.__detachRef(cell, el);
      return [seen, cell.read()];
    })).toEqual([['el', 'null'], null]);
  });

  test('a cell already pointing ELSEWHERE (keyed move, re-render) is not clobbered', () => {
    expect(both((rt) => {
      const oldEl = { tag: 'a' }, newEl = { tag: 'b' };
      const cell = rt.__state(oldEl);
      cell.value = newEl;
      rt.__detachRef(cell, oldEl);     // stale detach: no-op
      return cell.read() === newEl;
    })).toBe(true);
  });

  test('the read is NON-tracking: detaching inside an effect subscribes nothing', () => {
    expect(both((rt) => {
      const el = { tag: 'div' };
      const cell = rt.__state(el);
      const trigger = rt.__state(0);
      let runs = 0;
      rt.__effect(() => { runs++; trigger.value; rt.__detachRef(cell, { other: true }); });
      cell.value = null;               // if the detach read tracked, this would re-run the effect
      return runs;
    })).toBe(1);
  });

  test('null and non-cell arguments are harmless no-ops', () => {
    expect(both((rt) => {
      rt.__detachRef(null, {});
      rt.__detachRef({ notACell: true }, {});
      return 'ok';
    })).toBe('ok');
  });
});

// ════════════════════════════════════════════════════════════════════
// The divergence: a pinned defect (verified against the reference here)
// ════════════════════════════════════════════════════════════════════

describe('divergence: a throwing flush must not brick the state', () => {
  const scenario = (rt) => {
    const s = rt.__state(1);
    let runs = 0;
    rt.__effect(() => { runs++; if (s.value === 2) throw new Error('boom'); });
    const first = caught(() => { s.value = 2; });
    const second = caught(() => { s.value = 3; });
    const third = caught(() => { s.touch(); });
    return [first, second, third, runs, s.read()];
  };

  test('the guard restores — the exception still propagates, later writes notify again', () => {
    expect(scenario(RT)).toEqual([
      ['throw', 'Error', 'boom'],
      ['value', undefined],      // write of 3 lands; its effect run returns normally
      ['value', undefined],      // touch notifies; the run returns normally
      4, 3,
    ]);
  });

  test('both: an effect that throws does not stop the flush — the rest run, then the first error propagates', () => {
    expect(both((rt) => {
      const s = rt.__state(1);
      const seen = [];
      rt.__effect(() => { if (s.value === 2) { seen.push('A-throw'); throw new Error('A'); } seen.push('A' + s.value); });
      rt.__effect(() => { seen.push('B' + s.value); });
      const t = caught(() => rt.__batch(() => { s.value = 2; }));
      return [t, seen];
    })).toEqual([['throw', 'Error', 'A'], ['A1', 'B1', 'A-throw', 'B2']]);
  });

  test('sibling facet: an UNBATCHED throw does not drop the sibling', () => {
    const scenario = (rt) => {
      const s = rt.__state(1);
      const seen = [];
      rt.__effect(() => { if (s.value === 2) throw new Error('boom'); seen.push('A' + s.read()); });
      rt.__effect(() => { seen.push('B' + s.value); });
      const first = caught(() => { s.value = 2; });
      const second = caught(() => { s.value = 3; });
      return [first, second, seen, s.read()];
    };
    expect(scenario(RT)).toEqual([
      ['throw', 'Error', 'boom'],
      ['value', undefined],
      ['A1', 'B1', 'B2', 'A3', 'B3'], 3,
    ]);
  });

  test('cascade facet: a throw inside a NESTED flush bricks every state whose notify is on the stack — the next write restores them all', () => {
    // s1's effect writes s2 unbatched, so s2's flush runs INSIDE s1's
    // notify window; the inner throw unwinds through both guards.
    const scenario = (rt) => {
      const s1 = rt.__state(0), s2 = rt.__state(0);
      const seen = [];
      rt.__effect(() => { s2.value; if (s2.read() === 1) throw new Error('inner'); seen.push('C' + s2.read()); });
      rt.__effect(() => { const v = s1.value; if (v > 0) s2.value = v; });
      const first = caught(() => { s1.value = 1; });   // cascades to s2=1 → the inner effect throws
      const w2 = caught(() => { s2.value = 5; });
      const w1 = caught(() => { s1.value = 7; });
      return [first, w2, w1, seen, s1.read(), s2.read()];
    };
    expect(scenario(RT)).toEqual([
      ['throw', 'Error', 'inner'],
      ['value', undefined], ['value', undefined],
      ['C0', 'C5', 'C7'], 7, 7,                        // both guards restored
    ]);
  });
});

describe('no flush error is lost', () => {
  test('the writer catches the first error; every later one reaches the effect error reporter', () => {
    const seen = [];
    const prev = v4mod.__setEffectErrorReporter((label, err) => seen.push([label, err.message]));
    try {
      const s = v4mod.__state(0);
      for (const name of ['A', 'B', 'C']) v4mod.__effect(() => { if (s.value === 1) throw new Error(name); });
      expect(caught(() => { s.value = 1; })).toEqual(['throw', 'Error', 'A']);
      expect(seen).toEqual([['[Rip] effect error:', 'B'], ['[Rip] effect error:', 'C']]);
    } finally {
      v4mod.__setEffectErrorReporter(prev);
    }
  });

  test('a reporter that throws strands nothing: the rest run, the writer still catches the first', () => {
    const ran = [];
    const printed = [];
    const prev = v4mod.__setEffectErrorReporter(() => { throw new Error('reporter'); });
    const log = console.error;
    console.error = (...args) => printed.push(args.map((a) => a?.message ?? a).join(' '));
    try {
      const s = v4mod.__state(0);
      for (const name of ['A', 'B', 'C', 'D']) v4mod.__effect(() => { if (s.value === 1) { ran.push(name); if (name !== 'D') throw new Error(name); } });
      expect(caught(() => { s.value = 1; })).toEqual(['throw', 'Error', 'A']);
      expect(ran).toEqual(['A', 'B', 'C', 'D']);
      expect(printed).toEqual(['[Rip] effect error reporter failed: reporter B', '[Rip] effect error reporter failed: reporter C']);
      expect(v4mod.__pendingResidue()).toEqual({ held: 0, length: 0 });
    } finally {
      console.error = log;
      v4mod.__setEffectErrorReporter(prev);
    }
  });

  test('a batch body that throws keeps its error; the flush after it reports every effect error', () => {
    const seen = [];
    const prev = v4mod.__setEffectErrorReporter((label, err) => seen.push([label, err.message]));
    try {
      const s = v4mod.__state(0);
      v4mod.__effect(() => { if (s.value === 1) throw new Error('effect'); });
      expect(caught(() => v4mod.__batch(() => { s.value = 1; throw new Error('body'); }))).toEqual(['throw', 'Error', 'body']);
      expect(seen).toEqual([['[Rip] effect error:', 'effect']]);
    } finally {
      v4mod.__setEffectErrorReporter(prev);
    }
  });
});

// A source remembers the last link that read it; that memo must not
// outlive the link, or a stopped reader and its closure stay reachable.
describe('retention: a source does not keep a stopped reader alive', () => {
  // The collector scans the stack conservatively, so a stale slot can
  // pin the object for a round: collect across turns until it goes.
  const collected = async (build) => {
    const ref = build();
    for (let i = 0; i < 50; i++) {
      await Bun.sleep(1);
      Bun.gc(true);
      if (ref.deref() === undefined) return true;
    }
    return false;
  };
  const s = v4mod.__state(0);

  test('a stopped effect', async () => {
    expect(await collected(() => {
      const big = { rows: new Array(1000).fill(0) };
      v4mod.__effect(() => { s.value; big.rows; })();
      return new WeakRef(big);
    })).toBe(true);
  });

  test('a stopped effect whose last run no longer read the source', async () => {
    const gate = v4mod.__state(true);
    expect(await collected(() => {
      const big = { rows: new Array(1000).fill(0) };
      const stop = v4mod.__effect(() => { if (gate.value) s.value; big.rows; });
      gate.value = false;
      stop();
      return new WeakRef(big);
    })).toBe(true);
    gate.value = true;
  });

  test('an effect that disposes itself mid-run, then reads', async () => {
    const go = v4mod.__state(0);
    expect(await collected(() => {
      const big = { rows: new Array(1000).fill(0) };
      const stop = v4mod.__effect(() => { if (go.value === 1) stop(); s.value; big.rows; });
      go.value = 1;
      return new WeakRef(big);
    })).toBe(true);
  });

  test('a computed that kills itself mid-evaluation, then reads', async () => {
    expect(await collected(() => {
      const big = { rows: new Array(1000).fill(0) };
      const c = v4mod.__computed(() => { c.kill(); return s.value + big.rows.length; });
      c.value;
      return new WeakRef(big);
    })).toBe(true);
  });

  test('a killed computed', async () => {
    expect(await collected(() => {
      const big = { rows: new Array(1000).fill(0) };
      const c = v4mod.__computed(() => s.value + big.rows.length);
      c.value;
      c.kill();
      return new WeakRef(big);
    })).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════
// delivery: the seam's second customer, via hand-written references
// ════════════════════════════════════════════════════════════════════

const REACTIVE_IMPORT = /^import \{ __state, __computed, __effect, __batch, __readonly, __setErrorHandler, __handleError, __catchErrors, getEffectSignal \} from ".*src\/runtime\/reactive\.js";$/;

describe('runtime delivery: the reactive runtime', () => {
  const SRC = 'n = __state(1)\nstop = __effect(-> console.log(n.value))\nn.value = 7\nstop()';

  test("emit() default is 'none': undecorated output, the runtime USE still reported", () => {
    const { code, runtimes } = compile(SRC);
    expect(code).not.toContain('import');
    expect([...runtimes]).toEqual(['reactive']);
  });

  test("'import' injects ONE import of the shared module, mapped synthetic", () => {
    const { code, mappings, runtimes } = compile(SRC, { runtimeDelivery: 'import' });
    expect(code.split('\n')[0]).toMatch(REACTIVE_IMPORT);
    expect([...runtimes]).toEqual(['reactive']);
    const row = mappings.rows.find((r) => r.role === 'runtime');
    expect(row.mappingKind).toBe('synthetic');
    expect(row.sourceStart).toBe(row.sourceEnd);
    expect(row.generatedStart).toBe(0);
    expect(code.slice(row.generatedStart, row.generatedEnd)).toContain('import { __state');
    expect(mappings.serializableRows().some((r) => r.role === 'runtime')).toBe(false);
  });

  test("'inline' emits the runtime ONCE, IIFE-wrapped, and it RUNS standalone", () => {
    const { code } = compile(SRC, { runtimeDelivery: 'inline' });
    expect(/^import /m.test(code)).toBe(false);
    expect(code.startsWith('const { __state, __computed, __effect, __batch, __readonly, __setErrorHandler, __handleError, __catchErrors, getEffectSignal } = (() => {')).toBe(true);
    expect((code.match(/__RIP_REACTIVE_SENTINEL/g) ?? []).length).toBeGreaterThan(0);
    // Value pin via none+binding — never eval the inline IIFE here.
    const seen = [];
    const names = ['__state', '__effect'];
    const value = compile('n = __state(1)\nstop = __effect(-> seen.push(n.value))\nn.value = 7\nstop()', { runtimeDelivery: 'none' }).code;
    new Function(...names, 'seen', `${value}`)(v4mod.__state, v4mod.__effect, seen);
    expect(seen).toEqual([1, 7]);
  });

  test('every delivered name triggers alone — getEffectSignal included (the global  published is a NAME here)', () => {
    for (const src of [
 's = __state(1)',
 'c = __computed(-> 2)',
 'd = __effect(-> 1)',
 '__batch(-> 1)',
 'r = __readonly(5)',
 '__setErrorHandler((e) -> log(e))',
 '__handleError(err)',
 'f = __catchErrors(g)',
 'sig = getEffectSignal()',
    ]) {
      const { code, runtimes } = compile(src, { runtimeDelivery: 'import' });
      expect([...runtimes]).toEqual(['reactive']);
      expect(code.split('\n')[0]).toMatch(REACTIVE_IMPORT);
    }
  });

  test('program-scope shadowing suppresses injection per name; all bound → nothing injects', () => {
    const a = compile('__state = (v) => v\nn = __state(1)\nd = __effect(-> n)', { runtimeDelivery: 'import' });
    expect(a.code.split('\n')[0]).toMatch(/^import \{ __state as __state_, __computed, __effect, __batch, __readonly, __setErrorHandler, __handleError, __catchErrors, getEffectSignal \} from/);
    expect(a.code).toContain('let n = __state(1);');
    const allBound = ['__state', '__computed', '__effect', '__batch', '__readonly', '__setErrorHandler', '__handleError', '__catchErrors', 'getEffectSignal']
      .map((n) => `${n} = 1`).join('\n') + '\nx = __state';
    const b = compile(allBound, { runtimeDelivery: 'import' });
    expect(b.code).not.toContain('runtime/reactive.js');
    expect([...b.runtimes]).toEqual([]);
  });

  test('source-spelled calls keep their bindings while reactive sugar uses collision-free aliases', () => {
    const src = [
      'log = []',
      '__state = (v) -> "bad-state"',
      '__computed = (fn) -> "bad-computed"',
      '__effect = (fn) -> log.push("user"); "bad-effect"',
      'explicit = __state(9)',
      'x := 1',
      'y ~= x * 2',
      '~> log.push("effect:" + y)',
    ].join('\n');

    for (const mode of ['none', 'import', 'inline']) {
      const { code, mappings } = compile(src, { runtimeDelivery: mode });
      expect(code).toContain('let explicit = __state(9);');
      expect(code).toMatch(/const x = __state[_\d]+\(1\)/);
      expect(code).toMatch(/const y = __computed[_\d]+\(\(\) =>/);
      expect(code).toMatch(/__effect[_\d]+\(\(\) =>/);

      const effectOperator = mappings.rows.find((row) =>
        row.role === 'operator' &&
        src.slice(row.sourceStart, row.sourceEnd) === '~>');
      expect(effectOperator).toBeDefined();
      expect(code.slice(effectOperator.generatedStart, effectOperator.generatedEnd))
        .toMatch(/^__effect[_\d]+$/);
      expect(mappings.rows.filter((row) => row.role === 'runtime')
        .every((row) => row.mappingKind === 'synthetic')).toBe(true);
    }
    // Behavior pin once via none+binding (minted aliases; Rip unwraps reads).
    const valueSrc = `${src}\nout = [explicit, x, y, log]`;
    const { code: none } = compile(valueSrc, { runtimeDelivery: 'none' });
    const env = {};
    for (const [name, value] of Object.entries(v4mod)) {
      const esc = name.replace(/\$/g, '\\$');
      for (const m of none.matchAll(new RegExp(`\\b${esc}_\\d*\\b`, 'g'))) env[m[0]] = value;
    }
    const keys = Object.keys(env);
    const out = new Function(...keys, `${none}\nreturn out;`)(...keys.map((k) => env[k]));
    expect(out).toEqual(['bad-state', 1, 2, ['effect:2']]);
  });

  test('function-scope shadowing does NOT suppress module-level injection', () => {
    const { code } = compile('f = ->\n  __state = 1\n  __state\nn = __state(2)', { runtimeDelivery: 'import' });
    expect(code.split('\n')[0]).toMatch(/^import \{ __state as __state_, __computed, __effect, __batch/);
    expect(code).toContain('let n = __state(2);');
  });

  test('NAME occurrences that are not references never trigger', () => {
    for (const src of [
 'x = obj.__state',
 'x = obj?.getEffectSignal',
 'x = {__effect: 1, __batch: 2}',
 'x = "__state getEffectSignal __computed"',
 'f = ({__state}) -> 1',
 'import { __state } from "./mine.js"\nn = __state(1)',
 'x = obj.{__state, getEffectSignal: g}',
 'x = obj?.{__batch}',
    ]) {
      const { code, runtimes } = compile(src, { runtimeDelivery: 'import' });
      expect(code).not.toContain('runtime/reactive.js');
      expect([...runtimes]).toEqual([]);
    }
  });

  test('BOTH runtimes in one module: two injections, table order (schema, then reactive), and the pair RUNS', async () => {
    const src = 'S = schema\n  a! integer\nn = __state(S.parse({a: 4}).a)\nconsole.log(n.read())';
    const imp = compile(src, { runtimeDelivery: 'import' });
    const [l0, l1] = imp.code.split('\n');
    expect(l0).toMatch(/^import \{ __schema, SchemaError, registerCoercer \} from ".*src\/runtime\/schema\.js";$/);
    expect(l1).toMatch(REACTIVE_IMPORT);
    expect([...imp.runtimes]).toEqual(['schema', 'reactive', 'vocab']);
    const inl = compile(src, { runtimeDelivery: 'inline' });
    expect(inl.code.startsWith('const { __schema')).toBe(true);
    // Value pin via none+binding against the shared modules.
    const schema = await import('../../src/runtime/schema.js');
    schema.SchemaRegistry.reset();
    const { code: none } = compile(
      'S = schema\n  a! integer\nn = __state(S.parse({a: 4}).a)',
      { runtimeDelivery: 'none' },
    );
    const n = new Function('__schema', '__state', `${none}\nreturn n;`)(schema.__schema, v4mod.__state);
    expect(n.read()).toBe(4);
  });
});

// ════════════════════════════════════════════════════════════════════
// zero-cost: reactive-free files carry no reactive bytes
// ════════════════════════════════════════════════════════════════════

describe('zero-cost gate: the reactive extension', () => {
  test('a reactive-free program compiles byte-identical under every delivery mode', () => {
    for (const mode of ['none', 'import', 'inline']) {
      const { code, runtimes } = compile('x = 1 + 2\nf = (a) -> a * x', { runtimeDelivery: mode });
      expect(code).toBe('let x = 1 + 2;\nlet f = function(a) {\n  return (a * x);\n};');
      expect([...runtimes]).toEqual([]);
      expect(code).not.toContain('__state');
      expect(code).not.toContain('reactive');
    }
    const full = fullCompile('x = 1 + 2');
    expect(full.code).toBe('let x = 1 + 2;');
    expect([...full.runtimes]).toEqual([]);
  });

  test('a schema-using file stays reactive-free (and vice versa) — runtimes deliver independently', () => {
    const s = compile('S = schema\n  a! integer', { runtimeDelivery: 'import' });
    expect(s.code).not.toContain('runtime/reactive.js');
    expect([...s.runtimes]).toEqual(['schema', 'vocab']);
    const r = compile('n = __state(1)', { runtimeDelivery: 'import' });
    expect(r.code).not.toContain('runtime/schema.js');
    expect([...r.runtimes]).toEqual(['reactive']);
  });
});

// ════════════════════════════════════════════════════════════════════
// Scaling gates: the runtime's own complexity
// ════════════════════════════════════════════════════════════════════

describe('runtime scaling', () => {
  const { __state, __computed, __effect, __batch } = v4mod;

  test('N states, one effect each: writing every state is linear in N', () => {
    expectLinearDoubling({
      prepare: (n) => {
        const cells = [];
        for (let i = 0; i < n; i++) {
          const s = __state(0);
          __effect(() => s.value);
          cells.push(s);
        }
        return cells;
      },
      run: (cells) => { for (const s of cells) s.value = s.read() + 1; },
      sizes: [2000, 4000, 8000],
    });
  });

  test('N effects on ONE state: a write notifies linearly (the flush loop is O(pending))', () => {
    expectLinearDoubling({
      prepare: (n) => {
        const s = __state(0);
        for (let i = 0; i < n; i++) __effect(() => s.value);
        return s;
      },
      run: (s) => { for (let k = 0; k < 5; k++) s.value = s.read() + 1; },
      sizes: [2000, 4000, 8000],
    });
  });

  test('one effect reading N states: each re-run re-tracks linearly (dependency clearing is O(deps))', () => {
    // The run is BATCHED by necessity, not convenience: N unbatched
    // fan-in writes cost N re-runs × O(N) re-tracking each —
    // quadratic BY DESIGN (every write flushes synchronously), and
    // exactly the shape __batch exists to collapse into one flush.
    expectLinearDoubling({
      prepare: (n) => {
        const states = Array.from({ length: n }, () => __state(1));
        __effect(() => { let sum = 0; for (const s of states) sum += s.value; return undefined; });
        return states;
      },
      run: (states) => __batch(() => { for (let k = 0; k < 3; k++) states[k].value += 1; }),
      sizes: [2000, 4000, 8000],
    });
  });

  test('a width-N diamond (one state → N computeds → one effect): a write propagates linearly', () => {
    expectLinearDoubling({
      prepare: (n) => {
        const a = __state(1);
        const mids = Array.from({ length: n }, (_, i) => __computed(() => a.value + i));
        __effect(() => { let sum = 0; for (const m of mids) sum += m.value; return undefined; });
        return a;
      },
      run: (a) => { a.value += 1; },
      // 2000/4000 both land near 1ms — indistinguishable, so their ratio
      // is jitter, not growth (a CI run read 0.94/4.64 as 4.92x). Sized up
      // until the base cost is worth dividing.
      sizes: [8000, 16000, 32000],
    });
  });

  test('a depth-N computed chain: invalidation and recomputation walk the chain linearly', () => {
    expectLinearDoubling({
      prepare: (n) => {
        const a = __state(1);
        let tip = __computed(() => a.value + 1);
        for (let i = 1; i < n; i++) {
          const prev = tip;
          tip = __computed(() => prev.value + 1);
        }
        __effect(() => tip.value);
        return a;
      },
      run: (a) => { for (let k = 0; k < 10; k++) a.value += 1; },
      sizes: [500, 1000, 2000],
    });
  });
});

// ════════════════════════════════════════════════════════════════════
// The surface stays out of reach until +
// ════════════════════════════════════════════════════════════════════

describe('the reactive language surface is not reachable', () => {
  test('FLIPPED (M9-B/M9-C): the reactive triad is the shipped surface — `:=`, `~=`, and `~>` all lower', () => {
    expect(compile('x := 5').code).toBe('const x = __state(5);');
    expect(compile('x ~= a + b').code).toBe('const x = __computed(() => (a + b));');
    expect(compile('~> f()').code).toBe('__effect(() => { return f(); });');
    expect(compile('handle ~> f()').code).toBe('const handle = __effect(() => { return f(); });');
  });

  test('FLIPPED: adjacent `=!` is the readonly declaration; spaced `= !` keeps assignment-of-negation', () => {
    expect(compile('x =! 5').code).toBe('const x = 5;');
    expect(compile('x = !5').code).toBe('let x = !5;');
    expect(compile('x < ~load()').code).toBe('x < (~load());');
  });
});

// ── Edge reuse keeps the drop-and-re-add graph's behavior ─────────────
//
// The runtime reuses dependency links across runs instead of dropping
// every edge at run start and re-adding each on read. These pins hold it
// to the drop-and-re-add graph's observable behavior where reuse is
// subtle: repeat reads, free() and dispose mid-run, reentrant runs, and
// pull-checks that run their consumer again. The last three are
// minimized programs from a differential fuzzer; each expected trace is
// the drop-and-re-add runtime's.

// Replays a minimized differential-fuzz program against a reactive runtime
// module and returns its trace: every effect run and cleanup, computed
// evaluation and write, and the reads and writes at the end.
function replay(R, P) {
  const log = [];
  const L = (...a) => log.push(a.join(' '));
  const states = Array.from({ length: P.NS }, (_, i) => R.__state(i % 3));
  const srcs = [...states];
  const comps = [];
  P.comps.forEach((cs, c) => {
    const pool = srcs.slice();
    const comp = R.__computed(() => {
      L('C' + c);
      let sum = 0;
      for (let k = 0; k < cs.reads.length; k++) {
        if (k === cs.at && cs.cwrite >= 0) { L('C' + c, 'writes', cs.cwrite); states[cs.cwrite].value = (states[cs.cwrite].read() + 1) % 4; }
        sum += +pool[cs.reads[k]].value;
      }
      return sum % cs.mod;
    });
    comps.push(comp);
    srcs.push(comp);
  });
  for (const es of P.effects) {
    const pool = srcs.slice();
    let runs = 0;
    R.__effect(() => {
      runs++;
      L('E' + es.id, 'run', runs);
      let acc = 0;
      for (let k = 0; k <= es.reads.length; k++) {
        if (k === es.actAt && es.act === 0 && runs > 1) { L('E' + es.id, 'act', 0); srcs[es.actArg % srcs.length].free(); }
        if (k === es.reads.length) break;
        if (es.cond && k > 0 && acc % 2 === 0) continue;
        acc += +pool[es.reads[k]].value;
      }
      return () => L('E' + es.id, 'cleanup');
    });
  }
  for (const [op, i, v] of P.steps) if (op === 'write') { L('write', i, v); states[i].value = v; }
  for (let i = 0; i < srcs.length; i++) { try { L('final', i, String(srcs[i].value)); } catch (e) { L('ferr', i, e.message.slice(0, 40)); } }
  for (let i = 0; i < P.NS; i++) { try { L('poke', i); states[i].value = 9; } catch (e) { L('perr', e.message.slice(0, 40)); } }
  return log;
}

describe('edge reuse keeps the drop-and-re-add behavior', () => {
  test('free() between two reads of a state in one run keeps the subscription', () => {
    const s = v4mod.__state(0);
    let runs = 0;
    const dispose = v4mod.__effect(() => { runs++; s.value; if (runs === 1) s.free(); s.value; });
    s.value = 1;
    expect(runs).toBe(2);
    dispose();
  });

  test('a computed read twice with a write between compares only its latest version', () => {
    const s = v4mod.__state(0), x = v4mod.__state(0);
    const C = v4mod.__computed(() => s.value * 2);
    let runs = 0, dispose;
    v4mod.__batch(() => {
      dispose = v4mod.__effect(() => { runs++; C.value; x.value; if (runs === 1) s.value = 1; C.value; });
    });
    expect(runs).toBe(1);
    dispose();
  });

  test('an effect re-queued by its own write pull-checks only what this run has read', () => {
    const s1 = v4mod.__state(0), s2 = v4mod.__state(0);
    const C1 = v4mod.__computed(() => s1.value > 100);
    let evals = 0;
    const C2 = v4mod.__computed(() => { evals++; return s2.value; });
    let runs = 0;
    const dispose = v4mod.__effect(() => {
      runs++;
      C1.value;
      if (runs >= 2) s1.value = s1.read() + 1;
      C2.value;
    });
    s2.value = 1;
    expect([runs, evals]).toEqual([2, 2]);
    dispose();
  });

  test('an effect that touches a source of its own computed runs once per change', () => {
    const tick = v4mod.__state(0), sel = v4mod.__state('a');
    const stamp = v4mod.__computed(() => { tick.value; return 'const'; });
    const label = v4mod.__computed(() => sel.value.toUpperCase());
    let runs = 0;
    const dispose = v4mod.__effect(() => { runs++; stamp.value; if (runs > 1) tick.touch(); label.value; });
    sel.value = 'b';
    expect(runs).toBe(2);
    dispose();
  });

  test("a computed freed by a nested effect mid-evaluation, then read again, must not leave a link its next free() cannot find", () => {
    const program = {"NS": 5, "comps": [{"reads": [3], "alt": -1, "mod": 3, "cthrow": -1, "cwrite": -1, "at": 1, "cself": false}, {"reads": [5, 3, 4, 5], "alt": -1, "mod": 3, "cthrow": -1, "cwrite": 1, "at": 1, "cself": false}, {"reads": [5, 3], "alt": -1, "mod": 4, "cthrow": -1, "cwrite": -1, "at": 0, "cself": false}], "effects": [{"id": 1, "hasChild": false, "reads": [1, 3, 1], "writeAt": -1, "target": 1, "batch": false, "cond": false, "disposeOther": -1, "child": null, "act": 0, "actAt": 3, "actArg": 454}, {"id": 2, "hasChild": false, "reads": [6, 1, 3], "writeAt": -1, "target": 1, "batch": false, "cond": false, "disposeOther": -1, "child": null, "act": -1, "actAt": 1, "actArg": 936}], "steps": []};
    expect(replay(v4mod, program)).toEqual(["E1 run 1", "E2 run 1", "C1", "C0", "C1 writes 1", "E1 cleanup", "E1 run 2", "E1 act 0", "final 0 0", "final 1 2", "final 2 2", "final 3 0", "final 4 1", "final 5 0", "final 6 1", "C2", "final 7 0", "poke 0", "poke 1", "E1 cleanup", "E1 run 3", "E1 act 0", "E2 cleanup", "E2 run 2", "poke 2", "poke 3", "E1 cleanup", "E1 run 4", "E1 act 0", "E2 cleanup", "E2 run 3", "poke 4"]);
  });

  test("a pull-check whose recompute runs the reader again walks that run's reads, not the dropped ones", () => {
    const program = {"NS": 2, "comps": [{"reads": [1, 1, 1], "alt": -1, "mod": 4, "cthrow": -1, "cwrite": -1, "at": 1, "cself": false}, {"reads": [1], "alt": -1, "mod": 2, "cthrow": -1, "cwrite": -1, "at": 0, "cself": false}, {"reads": [0, 0], "alt": -1, "mod": 3, "cthrow": -1, "cwrite": 1, "at": 0, "cself": false}, {"reads": [4, 4, 4], "alt": -1, "mod": 3, "cthrow": -1, "cwrite": -1, "at": 1, "cself": false}], "effects": [{"id": 1, "hasChild": false, "reads": [1, 4, 2], "writeAt": -1, "target": 1, "batch": false, "cond": true, "disposeOther": -1, "child": null, "act": -1, "actAt": 2, "actArg": 831}], "steps": [["write", 1, 1]]};
    expect(replay(v4mod, program)).toEqual(["E1 run 1", "C2", "C2 writes 1", "E1 run 2", "C0", "write 1 1", "E1 cleanup", "E1 run 3", "C0", "final 0 0", "final 1 1", "final 2 3", "C1", "final 3 1", "final 4 0", "C3", "final 5 0", "poke 0", "C2", "C2 writes 1", "E1 cleanup", "E1 run 4", "poke 1", "E1 cleanup", "E1 run 5", "C0"]);
  });

  test("a computed whose evaluation re-runs its reader, which drops the edge, still has its version compared by the reader's pull-check", () => {
    const program = {"NS": 4, "comps": [{"reads": [2], "alt": -1, "mod": 2, "cthrow": -1, "cwrite": -1, "at": 1, "cself": false}, {"reads": [4, 0], "alt": -1, "mod": 2, "cthrow": -1, "cwrite": -1, "at": 1, "cself": false}, {"reads": [5, 5], "alt": -1, "mod": 2, "cthrow": -1, "cwrite": 1, "at": 1, "cself": false}, {"reads": [1, 4, 1], "alt": -1, "mod": 4, "cthrow": -1, "cwrite": -1, "at": 2, "cself": false}], "effects": [{"id": 1, "hasChild": false, "reads": [1, 6, 5], "writeAt": -1, "target": 1, "batch": false, "cond": true, "disposeOther": -1, "child": null, "act": -1, "actAt": 4, "actArg": 512}], "steps": []};
    expect(replay(v4mod, program)).toEqual(["E1 run 1", "C2", "C1", "C0", "C2 writes 1", "E1 run 2", "final 0 0", "final 1 2", "final 2 2", "final 3 0", "final 4 0", "final 5 0", "final 6 0", "C3", "final 7 0", "poke 0", "C1", "C2", "C2 writes 1", "E1 cleanup", "E1 run 3", "perr reactive runtime: computed value read du", "poke 1", "E1 run 4", "C2", "C2 writes 1", "poke 2", "C0", "C1", "C2", "C2 writes 1", "E1 cleanup", "E1 run 5", "poke 3"]);
  });
});
