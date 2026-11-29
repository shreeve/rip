// Compiler-only intrinsic operations: the helpers lowerings call. Each
// constructor is reached through a literal so inline delivery cannot
// resolve a source binding named Object, Array or String.
const {
  defineProperty: __definePropertyIntrinsic,
  getOwnPropertyNames: __getOwnPropertyNamesIntrinsic,
  getOwnPropertySymbols: __getOwnPropertySymbolsIntrinsic,
} = ({}).constructor;
const { from: __arrayFromIntrinsic, isArray: __isArrayIntrinsic } = [].constructor;

// String, for a text conversion in a program that binds its own `String`.
const __string = /** @type {StringConstructor} */ (''.constructor);

const __toPropertyKey = (value) => {
  const holder = { [value]: 0 };
  const names = __getOwnPropertyNamesIntrinsic(holder);
  return names.length === 1 ? names[0] : __getOwnPropertySymbolsIntrinsic(holder)[0];
};

const __defineOwnDataProperty = (target, key, value) =>
  __definePropertyIntrinsic(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });

// `key in container`: a list or string contains the key; any other
// container has it as a property.
const __in = (key, container) =>
  __isArrayIntrinsic(container) || typeof container === 'string' ? container.includes(key) : key in container;

// True modulo: the result takes the divisor's sign.
const __mod = (n, d) => {
  n = +n;
  d = +d;
  return (n % d + d) % d;
};

// `[from..to]` (or `[from...to]`, `exclusive`), counting down when `to`
// is below `from`. A range counts in numbers: the unary plus throws a
// TypeError for BigInt bounds rather than build a list of mixed types.
// Each element reads both bounds again, and a bound's valueOf observes
// every read, so the direction is not hoisted out of the element step.
const __range = (from, to, exclusive) => {
  const d = +(to - from);
  const span = d < 0 ? -d : d;
  const length = exclusive ? (span > 0 ? span : 0) : span + 1;
  return __arrayFromIntrinsic({ length }, (_, i) => from + (i * (from <= to ? 1 : -1)));
};

export { __toPropertyKey, __defineOwnDataProperty, __in, __mod, __range, __string };
