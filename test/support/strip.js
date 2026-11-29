// The strip transform: delete the recorded TS-only regions from a
// TS-face emission. Deterministic and mechanical — regions were
// recorded as the face emitted them (never scanned out of generated
// text), ascending and disjoint by construction. The strip gate
// (test/lang/tsface.test.js) holds this equal to the JS-mode emission
// byte-for-byte across the corpus.
export function stripFace(code, tsRegions) {
  let out = '';
  let cursor = 0;
  for (const [start, end] of tsRegions) {
    out += code.slice(cursor, start);
    cursor = end;
  }
  return out + code.slice(cursor);
}
