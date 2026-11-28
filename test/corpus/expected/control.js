let arr = [1, 2, 3];
let total = 0;
for (let x of arr) {
  total += x;
}
for (let i = 0; i < arr.length; i++) {
  let x = arr[i];
  total += x * i;
}
let obj = {a: 1, b: 2};
let keys = "";
for (let k in obj) {
if (!Object.hasOwn(obj, k)) continue;
keys += k;
}
for (let k in obj) {
let v = obj[k];
total += v;
}
for (let i = 1; i <= 3; i++) {
  total += i;
}
for (let x of arr) {
  if (x > 1) {
    total += x;
  }
}
const _result = [];
for (let x of arr) {
  _result.push((x * x));
}
let squares = _result;
const _result1 = [];
for (let x of arr) {
  if (((x % 2) === 0)) {
    _result1.push(x);
  }
}
let evens = _result1;
const _result2 = [];
for (let k in obj) {
  _result2.push(k);
}
let names = _result2;