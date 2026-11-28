let p1, p2, p3;

let flag = true;
let n = 7;
let t1 = flag ? 1 : 2;
let t2 = flag ? 1 : undefined;
let t3 = !flag ? 1 : 2;
let t4 = (n > 5) ? "big" : ((n > 2) ? "mid" : "small");
let t5 = (flag ? 1 : 2) + 3;
let t6 = [(flag ? 10 : 20), 30];
let seen = "";
let m1;
if (flag) {
  seen += "a";
  m1 = n + 1;
} else {
  m1 = 0;
}
p1 = (flag ? 5 : 6);
p2 = (n > 100 ? (n + 1) : (n - 1));
let double = function(x) {
  return (x * 2);
};
p3 = (flag ? double(n) : 0);
let risky = function() {
  throw "bad";
};
let tv;
try {
  tv = risky();
} catch (e) {
  tv = "caught";
}
let sw;
switch (n) {
  case 7:
    sw = "seven";
    break;
  default:
    sw = "other";
    break;
}
let i = 0;
const _result = [];
while (i < 3) {
  i += 1;
  _result.push((i * 10));
}
let acc = _result;
const _result1 = [];
for (let v of [1, 2, 3, 4]) {
  _result1.push((v * 2));
}
let evens = _result1;
const _result2 = [];
while (true) {
  break;
}
let lp = _result2;
let sum = 0;
let tally = function(v) {
  return (sum += v);
};
for (let v of [1, 2, 3]) {
  tally(v);
};
let tailIf = function(v) {
  return ((v > 0) ? "pos" : "neg");
};
let tailMulti = function(v) {
  let w;
  if ((v > 0)) {
    w = v * 2;
    return (w + 1);
  } else {
    return 0;
  }
};
let tailTry = function() {
  try {
    return risky();
  } catch (e) {
    return 42;
  }
};
let tailSwitch = function(v) {
  switch (v) {
    case 7:
      return "lucky";
    default:
      return "plain";
  }
};
let tailFor = function(xs) {
  const _result3 = [];
  for (let x of xs) {
    _result3.push((x + 100));
  }
  return _result3;
};
let results = [t1, t2, t3, t4, t5, m1, p1, p2, p3, tv, sw, acc, evens, sum, tailIf(n), tailMulti(2), tailTry(), tailSwitch(7), tailFor([1])];