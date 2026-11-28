let a = 5;
let b = 0;
if (a > 2) b = 1;
let c = 0;
if (!(a > 2)) c = 2;
let early = function() {
  if (a > 4) return "early";
  return "late";
};
let got = early();
let d = __in(a, [1, 5]);
let e = "x" in {x: 1};
let f = 3;
if (d) (f--);