let xs = [1, 2, 3, 4];
let obj = {a: 1, b: 2, c: 3};
const _result = [];
for (let x of xs) {
  if (((x % 2) === 0)) {
    _result.push(x);
  }
}
let evens = _result;
const _result1 = [];
for (let k in obj) {
  if (!Object.hasOwn(obj, k)) continue;
  _result1.push(k);
}
let own1 = _result1;
const _result2 = [];
for (let names in obj) {
  if (!Object.hasOwn(obj, names)) continue;
  if ((names !== "b")) {
    _result2.push(names);
  }
}
let own2 = _result2;
const _result3 = [];
for (let _i = 0; _i < xs.length; _i += 2) {
  let x = xs[_i];
  _result3.push(x);
}
let stepped = _result3;
const _result4 = [];
for (let _i = xs.length - 1; _i >= 0; _i--) {
  let x = xs[_i];
  _result4.push(x);
}
let steppedDown = _result4;
const _result5 = [];
for (let _i = 0; _i < xs.length; _i += 2) {
  let x = xs[_i];
  if ((x > 1)) {
    _result5.push(x);
  }
}
let steppedGuard = _result5;
const _result6 = [];
for (let i = 0; i < xs.length; i++) {
  let x = xs[i];
  _result6.push((x + i));
}
let indexed = _result6;
let tailGuard = function(xs) {
  const _result7 = [];
  for (let x of xs) {
    if ((x > 1)) {
      _result7.push((x * 2));
    }
  }
  return _result7;
};
let tailIndexed = function(xs) {
  const _result7 = [];
  for (let i = 0; i < xs.length; i++) {
    let v = xs[i];
    _result7.push((v + i));
  }
  return _result7;
};
let tailOwn = function(m) {
  const _result7 = [];
  for (let name in m) {
    if (!Object.hasOwn(m, name)) continue;
    let id = m[name];
    if ((id >= 2)) {
      _result7.push((name + id));
    }
  }
  return _result7;
};
let tailStep = function(xs) {
  const _result7 = [];
  for (let _i = 0; _i < xs.length; _i += 2) {
    let v = xs[_i];
    _result7.push((v * 10));
  }
  return _result7;
};
const _result7 = [];
for (let v of xs) {
  if ((v !== 2)) {
    _result7.push((v + 100));
  }
}
let valueGuard = _result7;
const _result8 = [];
for (let k in obj) {
  if (!Object.hasOwn(obj, k)) continue;
  let v = obj[k];
  if ((v > 1)) {
    _result8.push((k + v));
  }
}
let valueOwn = _result8;
let sink = {};
for (let k in obj) {
  if (!Object.hasOwn(obj, k)) continue;
  let v = obj[k];
  sink[k] = v;
};
let sums = [];
for (let [a, b] of [[1, 2], [3, 4]]) {
  if ((a > 0)) {
    sums.push(a + b);
  }
};
let r1 = tailGuard(xs);
let r2 = tailIndexed(xs);
let r3 = tailOwn(obj);
let r4 = tailStep(xs);