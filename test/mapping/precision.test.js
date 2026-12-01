// Precision regression gate: per corpus file, the
// number of distinct mapped generated positions may only GROW or HOLD as
// coverage widens — never shrink. When a change legitimately adds mapped
// positions, raise the floor to the new verified count in the same
// commit. A drop is a regression, never an expectation to lower.
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import parser from '../../src/parser.js';
import { makeParserLexer } from '../../src/lexer.js';
import { emit } from '../../src/emit/emitter.js';
import { toSourceMap, decodeMappings } from '../../src/sourcemap.js';
import { ripFiles } from '../support/rip-files.js';

parser.lexer = makeParserLexer();

// Committed floors — verified counts at the time each file landed.
//
// Recalibrated for Tier 1 declare-in-place (evolving-let-tiers): the
// emitter now declares straight-line locals at their first assignment
// (`let x = <value>;`) instead of a hoisted `let a, b, x;` line, so the
// hoist line's mapped positions (its cover row and one target position
// per moved name) legitimately DISAPPEAR from the generated output —
// the drops below were spot-verified to match each file's count of
// declare-in-place conversions (plus removed hoist-line cover
// positions). This is a change in the generated code itself, not a
// coverage regression; files whose verified counts sat above their old
// floors were raised at the same time, and the grow-or-hold rule
// resumes from these counts.
//
// The same recalibration covers destructuring patterns: a pattern whose
// names are fresh straight-line locals declares at its own statement
// (`let {a, b} = v;`), so the hoist-line positions its names once held
// disappear the same way — on the two files that carry such patterns,
// and nowhere else.
const FLOORS = {
  'types.rip': 96,
  'typedecls.rip': 18,
  'foras.rip': 84,
  'loops3.rip': 132,
  // `do <expr>` left the language with its fixture lines (`mk = -> 7`,
  // `z = do mk`), which held 6 of the file's 46 positions.
  'doiife.rip': 40,
  'objspread.rip': 197,
  'heredocs2.rip': 15,
  'multiline.rip': 205,
  'optchain.rip': 71,
  'dynkeys.rip': 63,
  'mathops.rip': 56,
  'implicitcalls.rip': 182,
  'implicitobjects.rip': 177,
  'classes.rip': 143,
  'destructuring.rip': 229,
  'lowerings.rip': 177,
  'closeout.rip': 189,
  'async.rip': 119,
  'tabs.rip': 58,
  'singleline.rip': 100,
  'strings2.rip': 31,
  // Their non-ASCII names declare in place on the same Tier 1 rule, the
  // eligibility test reading the identifier vocabulary: regexes
  // drops its whole hoist line (a cover and two names) and its first
  // statement maps where that line stood (32 - 3 + 1); compose5's hoist
  // line keeps `t1` and drops `café` (59 - 1).
  'regexes.rip': 30,
  // A write inside a block whose name no occurrence outside the block
  // reads declares in that block, so its hoist-line position leaves:
  // compose5's `t1` takes its whole line, cover included (58 - 2);
  // compose2's `t`, if's `nested` and reactive's `hit` (with its line's
  // cover) the same way.
  'compose5.rip': 56,
  'loops2.rip': 84,
  // compose4/postfix floors reflect the single-evaluation membership
  // helper: the container and key map ONCE each (the inline dispatch
  // re-emitted them, and every duplicate counted as a mapped position).
  'compose4.rip': 67,
  'control.rip': 68,
  'postfix.rip': 46,
  'switchtry.rip': 63,
  'compose3.rip': 56,
  'functions.rip': 35,
  'thisops.rip': 54,
  'arrays.rip': 39,
  'compose2.rip': 82,
  'objects.rip': 55,
  'ranges.rip': 42,
  'assignment.rip': 21,
  'binary.rip': 60,
  'call.rip': 22,
  'compose.rip': 139,
  'compound.rip': 33,
  'def.rip': 34,
  'if.rip': 33,
  'literals.rip': 17,
  'logical.rip': 32,
  'member.rip': 20,
  'mixed.rip': 31,
  'parens.rip': 38,
  'unicode.rip': 12,
  // A void-marked assignment (`flush! = ->`) declares in place on the
  // same Tier 1 rule as a plain one, so its five straight-line names
  // left the hoist line; `wipe` keeps its hoist (it is written inside a
  // chained assignment, never a statement of its own).
  'voidmarker.rip': 78,
  'while.rip': 31,
  'schema.rip': 31,
  'reactive.rip': 162,
  'effects.rip': 120,
  'readonly.rip': 66,
  'pick.rip': 203,
  'chains.rip': 114,
  'maybe-dammit.rip': 96,
  'whileguard.rip': 96,
  'model.rip': 15,
  // A child site is one mapped line per half; all 251 source positions
  // map, and a reactive prop's expression maps ONCE, inside its cell.
  'components.rip': 347,
  'match.rip': 100,
};

const corpusDir = join(import.meta.dir, '../corpus');
const files = ripFiles(corpusDir);

describe('precision regression gate', () => {
  test('every corpus file has a committed floor', () => {
    expect(files.sort()).toEqual(Object.keys(FLOORS).sort());
  });

  for (const file of files) {
    test(`${file}: mapped positions >= ${FLOORS[file] ?? 0}`, () => {
      const src = readFileSync(join(corpusDir, file), 'utf8');
      const r = parser.parse(src);
      expect(r.diagnostics).toEqual([]);
      const out = emit(r, { source: src });
      const map = toSourceMap(out, { source: src });
      const positions = new Set(
        decodeMappings(map.mappings)
          .filter(s => 'srcLine' in s)
          .map(s => `${s.genLine}:${s.genCol}`),
      );
      expect(positions.size).toBeGreaterThanOrEqual(FLOORS[file] ?? 0);
    });
  }
});
