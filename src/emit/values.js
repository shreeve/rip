// Value-usage lowerings (context-sensitive codegen).
//
// Statement constructs in expression position
// lower: if → ternary (or an inline-style IIFE when any branch holds
// multiple statements), try/switch → IIFE with returns pushed onto
// each tail, while/loop/for → accumulator IIFE collecting each
// iteration's last value. A statement that returns or writes such a
// construct lays it out in place instead. Generated IIFE scaffolding
// sits OUTSIDE role marks; branch/condition marks stay honest (cover
// rows over lowered forms — mappingKind by construction).
//
// A member carrier: src/emit/emitter.js installs its instance and static
// members onto Emitter, and the class itself is never constructed.

import { isList, isNode, isNone, wordOf } from '../sexpr.js';
import { CTRL_ALL } from './helpers.js';
import { branchStmts, ifIsSimple, isBlock, isComprehensionNode, isFunc, isIf, isLoopNode, statementOnly } from './tree.js';
import { Emitter } from './core.js';

export class ValueMethods {
  // The emission-path twin of branchStmts: the same statements, each erased one
  // recording its zero-width rows at the current output position.
  // `collectDecls` — passed by SLOTLESS lowerings (ternary arms) —
  // queues the branch's type declarations for the enclosing statement
  // list's flush (pendingTypeDecls) so the face never drops them.
  branchLive(b, collectDecls = false) {
    const raw = this.branchRaw(b);
    if (collectDecls) this.tsQueueTypeDecls(raw);
    return this.liveStmts(raw);
  }

  // A branch's statements, erased ones included: a block's, or the one
  // a postfix [statement] list holds.
  branchRaw(b) {
    return this.isBlock(b) ? b.slice(2) : [b[0]];
  }

  valueIf(node) {
    if (!ifIsSimple(node)) {
      // IIFE scaffolding is emitter-added syntax — it sits OUTSIDE the
      // $self mark, so the construct's cover anchor lands on the
      // `if` itself.
      const ind = this.ind;
      this.rejectYieldInIIFE(node);
      const isAsync = this.containsAwait(node);
      this.b.emit(isAsync ? 'await (async () => { ' : '(() => { ');
      this.mark(node, '$self', () => this.returnifyIf(node, ind));
      this.b.emit(' })()');
      return;
    }
    this.mark(node, '$self', () => this.ifTernary(node));
  }

  ifTernary(node) {
    const [, , cond, then, otherwise] = node;
    // Lowered-ternary conditions emit in 'value' context, which
    // self-parenthesizes compounds: `(n > 5) ? … : …`.
    // await conditions group in ternaries (`(await ok()) ? …`);
    // dammit conditions stay bare — the sugar's await surrounds a
    // complete call, which reads unambiguously.
    this.grouped(node, 'condition', cond, Emitter.needsGrouping(cond, 'operand') || (isNode(cond) && (cond[0] === 'await' || cond[0] === 'yield')));
    this.b.emit(' ? ');
    this.ternaryArm(node, 'then', this.branchLive(then, true)[0]);
    this.b.emit(' : ');
    if (isNone(otherwise)) {
      this.b.emit('undefined');
    } else if (isIf(otherwise)) {
      // An else-if chain nests as a parenthesized ternary.
      this.mark(node, 'else', () => {
        this.b.emit('(');
        this.ifTernary(otherwise);
        this.b.emit(')');
      });
    } else {
      this.ternaryArm(node, 'else', this.branchLive(otherwise, true)[0]);
    }
  }

  ternaryArm(node, role, stmt) {
    this.mark(node, role, () => this.emitOperand(stmt));
  }

  // A brace block whose LAST statement returns its value — the body
  // shape shared by every returns-pushed lowering.
  // `into` turns each return into a write of the target an assignment
  // lays out in place (assignInPlace).
  returnBlock(block, ind, effect = false, into = null) {
    const stmts = this.branchLive(block);
    this.b.emit('{\n');
    this.returnLines(block, stmts, ind + 1, effect, into);
    this.b.emit('  '.repeat(ind) + '}');
  }

  // A branch's lines at `ind`, the last returning its value. `stmts` is
  // the branch's live statements, which the caller took where the
  // erased ones' rows belong.
  returnLines(block, stmts, ind, effect, into = null) {
    const pad = '  '.repeat(ind);
    this.tsTypeDecls(this.branchRaw(block), pad);
    stmts.forEach((stmt, i) => {
      this.b.emit(pad);
      if (i === stmts.length - 1) this.implicitReturn(stmt, ind, effect, into);
      else this.statement(stmt, ind);
      this.b.emit('\n');
    });
  }

  returnifyIf(node, ind, effect = false, into = null) {
    const [, , cond, then, otherwise] = node;
    // The condition emits in 'value' context —
    // compound conditions arrive double-parenthesized: `if ((v > 0))`.
    this.b.emit('if (');
    this.grouped(node, 'condition', cond, Emitter.needsGrouping(cond, 'operand'));
    this.b.emit(') ');
    this.mark(node, 'then', () => this.returnBlock(then, ind, effect, into));
    if (!isNone(otherwise)) {
      this.b.emit(' else ');
      if (isIf(otherwise)) this.returnifyIf(otherwise, ind, effect, into);
      else this.mark(node, 'else', () => this.returnBlock(otherwise, ind, effect, into));
    }
  }

  // A construct used as a value is an expression: control never leaves
  // it, whether its position lays it out in place or lowers it to a
  // function, so a construct means the same everywhere.
  rejectYieldInIIFE(node) {
    if (this.containsYield(node)) {
      throw this.positionedError(node, 'emitter: yield cannot suspend a construct used as a value — restructure it as statements');
    }
    this.rejectCapturedCtrl(node);
  }

  // Control flow that would cross a value-lowering's IIFE: `return`
  // anywhere (it would return from the generated function, not the
  // enclosing one), and `break`/`continue` not bound by a loop (or,
  // for break, a switch) INSIDE the construct — bare, they emit
  // engine-invalid JavaScript.
  // `want` narrows the search (the match-arm check asks for break
  // alone). A statement `break`/`continue` is a bare word directly in
  // a block, or the one-element node a postfix conditional wraps; the
  // same word anywhere else is a member or key name (`obj.break()`,
  // `{break: 1}`) and never counts.
  static findCapturedCtrl(stmt, want = CTRL_ALL) {
    let found = null;
    const walk = (n, loops, switches) => {
      if (found !== null || !Array.isArray(n) || wordOf(n) !== undefined) return;
      const head = isList(n) ? null : n[0];
      if (isFunc(n) || head === 'def' || head === 'class') return;
      if (head === 'return') { if (want.has('return')) found = { kind: 'return', node: n }; return; }
      const l = isLoopNode(n) || isComprehensionNode(n) ? loops + 1 : loops;
      const s = head === 'switch' ? switches + 1 : switches;
      const inBlock = head === 'block' || head === 'program' || head === 'try';
      const logical = head === '||' || head === '&&' || head === '??';
      // A list (a switch's cases, a postfix body) holds children only;
      // a node's children start after its head and attributes.
      for (let i = head === null ? 0 : 2; i < n.length; i++) {
        const el = n[i];
        const word = wordOf(el);
        const ctrl = word !== undefined ? (inBlock || (logical && i === 3) ? word : null)
          : isList(el) && el.length === 1 ? wordOf(el[0]) : null;
        if (ctrl === 'break' && want.has('break') && l + s === 0) { found = { kind: 'break', node: null }; return; }
        if (ctrl === 'continue' && want.has('continue') && l === 0) { found = { kind: 'continue', node: null }; return; }
        walk(el, l, s);
      }
    };
    walk(stmt, 0, 0);
    return found;
  }

  rejectCapturedCtrl(node) {
    // Consume-once tail exemption: when the construct's value is
    // IMMEDIATELY returned (a function-tail if/try/switch), a source
    // `return` tunnels through the IIFE — the returned value flows to
    // the enclosing return — so it stays legal there. Nested
    // constructs see the flag cleared and reject as usual;
    // break/continue never tunnel.
    const tailOk = this.tailReturnOk;
    this.tailReturnOk = false;
    const hit = this.containsCtrl(node) ? Emitter.findCapturedCtrl(node) : null;
    if (hit !== null && !(tailOk && hit.kind === 'return')) {
      throw this.positionedError(hit.node ?? node,
        `emitter: '${hit.kind}' cannot leave a construct used as a value — restructure it as statements`, node);
    }
  }

  // Emit fn with the tail-return exemption armed, clearing it even on
  // paths that never consult it (the simple-ternary tail).
  withTailReturn(fn) {
    this.tailReturnOk = true;
    try { fn(); } finally { this.tailReturnOk = false; }
  }

  valueTry(node) {
    const ind = this.ind;
    this.rejectYieldInIIFE(node);
    this.b.emit(this.containsAwait(node) ? 'await (async () => { ' : '(() => { ');
    this.tryBranches(node, ind);
    this.b.emit(' })()');
  }

  // The try with every branch returning its value: the body of the
  // value form's IIFE, and the whole of a tail-position try, which
  // returns from the enclosing function in place. A handler-less try
  // gains `catch {}`, so the value is the body's result or undefined on
  // throw.
  tryBranches(node, ind, effect = false, into = null) {
    this.tryForm(node, ind, (body) => this.returnBlock(body, ind, effect, into), () => this.b.emit(' catch {}'),
      (body) => this.returnLines(body, this.branchLive(body), ind + 1, effect, into));
  }

  valueSwitch(node, effect = false) {
    this.rejectYieldInIIFE(node);
    this.b.emit(this.containsAwait(node) ? 'await (async () => { ' : '(() => { ');
    this.mark(node, '$self', () => this.switchArms(node, this.ind, effect));
    this.b.emit(' })()');
  }

  // A switch whose every arm returns its value: the body of a value
  // switch's IIFE, or a function's tail statement.
  switchArms(node, ind, effect, into = null) {
    const [, , subject, cases, dflt] = node;
    const pad = '  '.repeat(ind);
    const arm = (body) => this.returnBlock(body, ind, effect, into);
    if (Emitter.hasMatchArms(cases)) {
      this.checkMatchSwitch(node);
      this.matchChain(node, ind, arm);
    } else if (!isNone(subject)) {
      this.liveScope(() => {
        this.b.emit('switch (');
        this.mark(node, 'subject', () => this.expr(subject));
        this.b.emit(') {\n');
        for (const when of cases) {
          const [, , conditions, body] = when;
          const braced = this.clauseDeclares(body);
          conditions.forEach((c, i) => {
            this.b.emit(`${pad}  case `);
            this.expr(c);
            this.b.emit(braced && i === conditions.length - 1 ? ': {\n' : ':\n');
          });
          this.returnCaseBody(body, ind, effect, braced, into);
        }
        if (!isNone(dflt)) {
          const braced = this.clauseDeclares(dflt);
          this.b.emit(`${pad}  default:${braced ? ' {' : ''}\n`);
          this.returnCaseBody(dflt, ind, effect, braced, into);
        }
        this.b.emit(`${pad}}`);
      }, 'switch');
    } else {
      this.whenChain(cases, dflt, arm);
    }
  }

  // A case clause whose tail returns its value; a tail that can finish
  // breaks the clause itself.
  returnCaseBody(body, ind, effect, braced = false, into = null) {
    this.inCtrl(() => {
      const stmts = this.branchLive(body);
      this.returnLines(body, stmts, ind + 2, effect, into);
      if (!this.tailLeaves(stmts.at(-1), effect, into)) this.b.emit('  '.repeat(ind + 2) + 'break;\n');
      if (braced) this.b.emit('  '.repeat(ind + 1) + '}\n');
    }, false);
  }

  // Whether an arm's tail, as implicitReturn lowers it, always leaves the
  // arm: returns, throws, or jumps. A tail it lowers to a statement — a
  // loop, a guard, a declaration, a write with no value form, an effect
  // write — can finish, and its arm then breaks itself rather than fall
  // into the next case. Unsure answers false: a `break` after a return is
  // unreachable, a missing one runs the next arm. Under `into` a value
  // tail is a write, which finishes.
  tailLeaves(stmt, effect, into = null) {
    if (stmt === undefined) return false;
    const word = wordOf(stmt);
    if (into !== null) return word !== undefined ? word === 'break' || word === 'continue' : stmt[0] === 'return' || stmt[0] === 'throw';
    if (word !== undefined) return word !== 'debugger';
    const h = stmt[0];
    if (h === 'return' || h === 'throw') return true;
    if (effect && (this.effectTailWrites(stmt) || this.effectBranchWrites(stmt))) return false;
    if (isIf(stmt)) {
      if (ifIsSimple(stmt)) return true;
      if (isNone(stmt[4])) return false;
      const last = (b) => branchStmts(b).at(-1);
      const rest = isIf(stmt[4]) ? stmt[4] : last(stmt[4]);
      return this.tailLeaves(last(stmt[3]), effect) && this.tailLeaves(rest, effect);
    }
    if (h === 'try' || h === 'switch') return false;
    if (h === 'while' || (h === 'loop' && stmt[1].over === 'forever')) return false;
    if (Emitter.returnGuard(stmt) || Emitter.stmtGuard(stmt)) return false;
    if (h === '=' && stmt[1].void !== true && (Emitter.returnGuard(stmt[3]) || Emitter.stmtGuard(stmt[3]) ||
        Emitter.sliceTarget(stmt[2]) !== null)) return false;
    if (this.isReactiveDecl(stmt) || this.isReadonlyDecl(stmt)) return false;
    if (this.isEffectDecl(stmt) && !isNone(stmt[2])) return false;
    return true;
  }

  // The loop header for a value/tail-position accumulator: emits the
  // header (no brace) and returns the body plus the guard (absent or
  // not) and body-top setup emitters the caller lays out.
  loopHeader(node) {
    if (node[0] === 'while') {
      this.b.emit('while (');
      this.mark(node, 'condition', () => this.expr(node[2]));
      this.b.emit(')');
      return { body: node[4], guard: node[3], setups: [] };
    }
    const { over } = node[1];
    if (over === 'forever') {
      this.b.emit('while (true)');
      return { body: node[6], guard: node[5], setups: [] };
    }
    if (over === 'times') {
      // `loop n` — n iterations, `it` bound as the counter. The count
      // evaluates ONCE: a pure count reads inline in the header test;
      // an impure one binds beside the counter.
      const count = node[3];
      const pure = this.repeatSafeValue(count);
      const ref = pure ? null : this.liveTemp('_n');
      this.b.emit('for (let it = 0');
      if (ref !== null) {
        this.b.emit(`, ${ref} = `);
        this.mark(node, 'count', () => this.expr(count));
      }
      this.b.emit('; it < ');
      if (ref !== null) this.b.emit(ref);
      else this.mark(node, 'count', () => this.expr(count));
      this.b.emit('; it++)');
      return { body: node[6], guard: node[5], setups: [] };
    }
    const setups = this.clauseHeader(node, node);
    return { body: node[6], guard: node[5], setups };
  }

  // Loops as values collect each iteration's last body value in an
  // accumulator IIFE.
  accumulatorIIFE(node) {
    this.inLoop(node, () => this.accumulatorBody(node, this.ind));
  }

  accumulatorBody(node, ind) {
    const p1 = '  '.repeat(ind + 1);
    this.rejectYieldInIIFE(node);
    this.b.emit(this.containsAwait(node) ? 'await (async () => {\n' : '(() => {\n');
    const acc = this.liveTemp('result');
    this.b.emit(`${p1}const ${acc} = [];\n${p1}`);
    this.collectLoop(node, ind + 1, acc);
    this.b.emit(`\n${p1}return ${acc};\n${'  '.repeat(ind)}})()`);
  }

  accumulateBody(body, ind, into) {
    const stmts = this.branchLive(body);
    const pad = '  '.repeat(ind + 1);
    this.tsTypeDecls(this.branchRaw(body), pad);
    stmts.forEach((stmt, i) => {
      this.b.emit(pad);
      if (i < stmts.length - 1 || !this.accumulateTail(stmt, ind + 1, into)) {
        this.statement(stmt, ind + 1);
        if (isLoopNode(stmt)) this.b.emit(';');
      }
      this.b.emit('\n');
    });
  }

  // A collecting body's tail at `ind`, pushing its value into `into`;
  // false when the tail stays a plain statement.
  accumulateTail(stmt, ind, into) {
    // A tail LOOP accumulates like any tail expression — the nested
    // loop's own value (its accumulator array) pushes, so block-form
    // nesting agrees with the parenthesized comprehension — UNLESS a
    // `return` sits inside (it must cross to the enclosing function,
    // which a push's IIFE would capture). The loop's own
    // break/continue bind inside it and never cross the push.
    if (isLoopNode(stmt)) {
      if (this.containsReturn(stmt)) return false;
      this.b.emit(`${into}.push(`);
      this.expr(stmt);
      this.b.emit(');');
      return true;
    }
    // A tail statement carrying control flow stays a statement: its
    // break/continue/return cannot cross a push.
    if (!statementOnly(stmt) && !this.containsCtrl(stmt)) {
      this.b.emit(`${into}.push(`);
      this.emitOperand(stmt);
      this.b.emit(');');
    } else if (isIf(stmt)) {
      // A tail `if` whose arms jump (`if a is 1 then continue else
      // a * 10`): each arm accumulates its own tail, and a jumping arm
      // stays the jump.
      this.mark(stmt, '$self', () => this.accumulateIf(stmt, ind, into));
    } else if (isNode(stmt) && stmt[0] === 'switch' && stmt.length === 5) {
      this.switchStatement(stmt, ind, into);
    } else if (isNode(stmt) && stmt[0] === 'try') {
      if (isNone(stmt[4])) {
        this.tryStatement(stmt, ind, into);
        return true;
      }
      // A finally runs after a branch's push and may throw or jump past
      // it: the branches collect into a temp the loop takes only once
      // the whole try completes.
      const pad = '  '.repeat(ind);
      const tmp = this.loopTempName('_try');
      this.temps.used.add(tmp);
      this.b.emit(`const ${tmp} = [];\n${pad}`);
      this.tryStatement(stmt, ind, tmp);
      this.b.emit(`\n${pad}${into}.push(...${tmp});`);
    } else {
      return false;
    }
    return true;
  }

  // A tail `if` of an accumulating loop body, every arm accumulating.
  accumulateIf(node, ind, into) {
    const [, , cond, then, otherwise] = node;
    this.b.emit('if (');
    this.grouped(node, 'condition', cond, Emitter.needsGrouping(cond, 'operand'));
    this.b.emit(') ');
    this.mark(node, 'then', () => this.accumulateBlock(then, ind, into));
    if (!isNone(otherwise)) {
      this.b.emit(' else ');
      if (isIf(otherwise)) this.accumulateIf(otherwise, ind, into);
      else this.mark(node, 'else', () => this.accumulateBlock(otherwise, ind, into));
    } else {
      this.accumulateMissingArm(ind, into);
    }
  }

  // A collecting branch with no else arm collects `undefined`, as the
  // same branch in value position yields.
  accumulateMissingArm(ind, into) {
    this.b.emit(' else {\n' + '  '.repeat(ind + 1) + `${into}.push(undefined);\n` + '  '.repeat(ind) + '}');
  }

  accumulateBlock(block, ind, into) {
    this.b.emit('{\n');
    this.accumulateBody(block, ind, into);
    this.b.emit('  '.repeat(ind) + '}');
  }

  // A statement-position comprehension whose value is unused: a plain
  // loop, guard as a wrapping if. The statement semicolon belongs to
  // the caller — a function body's direct statements carry none.
  plainLoopComprehension(node, ind) {
    const [, , expr, clause] = node;
    const guard = clause[5];
    const pad = '  '.repeat(ind);
    this.inLoop(node, () => this.mark(node, '$self', () => {
      const setups = this.clauseHeader(node, clause, pad);
      this.b.emit(' {\n');
      let inner = `${pad}  `;
      this.emitSetups(setups, inner);
      if (!isNone(guard)) {
        this.b.emit(inner);
        this.guardOpen(guard);
        inner += '  ';
      }
      this.b.emit(inner);
      this.statement(expr, ind + (isNone(guard) ? 1 : 2));
      this.b.emit('\n');
      if (!isNone(guard)) this.b.emit(`${pad}  }\n`);
      this.b.emit(`${pad}}`);
    }));
  }

  // Tail-position for-loops accumulate INLINE with `_result`
  // (no IIFE inside a function body).
  // The accumulator's `const` lands in the block that holds the loop,
  // and the loop's `return` ends that block — except in a case clause,
  // whose block is the whole switch: there the name stays reserved
  // until the switch closes, so a later clause's tail loop mints its own.
  returnifyLoop(node, ind, into = null) {
    const shared = this.liveKinds.at(-1) === 'switch' ? this.liveTemp('_result') : null;
    this.inLoop(node, () => this.returnifyLoopBody(node, ind, shared ?? this.liveTemp('_result'), into));
  }

  returnifyLoopBody(node, ind, acc, into) {
    const pad = '  '.repeat(ind);
    this.b.emit(`const ${acc} = [];\n`);
    this.b.emit(pad);
    this.collectLoop(node, ind, acc);
    this.b.emit('\n');
    this.b.emit(pad);
    if (into === null) this.b.emit(`return ${acc};`);
    else this.intoWrite(into, `${acc};`);
  }

  // A loop collects each iteration's tail.
  collectLoop(node, ind, acc) {
    if (isComprehensionNode(node)) {
      this.mark(node, '$self', () => this.comprehensionLoop(node, ind, null, acc));
      return;
    }
    const pad = '  '.repeat(ind);
    this.mark(node, '$self', () => {
      const { body, guard, setups } = this.loopHeader(node);
      this.b.emit(' {\n');
      const p1 = '  '.repeat(ind + 1);
      this.emitSetups(setups, p1);
      if (!isNone(guard)) {
        this.b.emit(p1);
        this.guardOpen(guard);
        this.accumulateBody(body, ind + 1, acc);
        this.b.emit(`${p1}}\n`);
      } else {
        this.accumulateBody(body, ind, acc);
      }
      this.b.emit(`${pad}}`);
    });
  }

  // ---- Value constructs laid out in place ---------------------------
  //
  // A construct whose value one statement returns or writes lays out as
  // statements, sparing the value IIFE an operand needs.

  // The constructs an operand lowers to a value IIFE: 'collect' for a
  // loop or an array comprehension, 'arms' for a multi-line if, a try or
  // a switch; null otherwise.
  static inPlaceValue(x) {
    if (isLoopNode(x) || isComprehensionNode(x)) return 'collect';
    return isIf(x) ? (ifIsSimple(x) ? null : 'arms') : isNode(x) && (x[0] === 'try' || (x[0] === 'switch' && x.length === 5)) ? 'arms' : null;
  }

  inPlaceReturn(node) {
    return Emitter.inPlaceValue(node[2]) !== null && !this.directedStmts.has(node);
  }

  // The value form's rejections stand, so a construct means the same in
  // every position.
  rejectInPlace(value) {
    if (isComprehensionNode(value)) this.checkChainedClauses(value);
    this.rejectYieldInIIFE(value);
  }

  returnInPlace(node, ind) {
    const value = node[2];
    this.rejectInPlace(value);
    if (Emitter.inPlaceValue(value) === 'collect') this.collectInPlace(node, ind, (acc) => this.b.emit(`return ${acc};`));
    else this.mark(node, '$self', () => this.implicitReturnCore(value, ind, false, null));
  }

  // Whether the statement `x = <construct>` lays out in place: x is a
  // plain local binding; a pin probe needs the write's value as one
  // expression, and a directive governs the head line, where the value
  // form reports the write's error. Arms write x itself, so they need
  // the write that declares x, which analysis lets declare bare
  // (splitDeclares): a reassignment's arms would change x before a
  // finally or a switch break the value form runs first.
  inPlaceAssign(node) {
    const [, attrs, target, value] = node;
    const kind = Emitter.inPlaceValue(value);
    if (kind === null || attrs.void === true || !isNode(target) || target[0] !== 'name') return false;
    const name = target[2];
    if (this.directedStmts.has(node) || this.pinWrites.has(node) || this.annotationText(node) !== null ||
        this.bareRewrite(name) !== null || this.isSeededName(name) || !this.lexicallyBound(name)) return false;
    return kind === 'collect' || (this.splitDeclares.has(node) && this.branchAssignable(value));
  }

  // False leaves the statement to the value form.
  assignInPlace(node, ind) {
    if (!this.inPlaceAssign(node)) return false;
    const [, , target, value] = node;
    const declares = this.declaresInPlace.has(node);
    this.checkWrite(node, target);
    this.rejectInPlace(value);
    const pad = '  '.repeat(ind);
    const into = { node };
    if (Emitter.inPlaceValue(value) === 'collect') {
      // x takes the finished collection: a partial one is never visible
      // after a throw or across an await, and the checker types x from
      // the collection's evolved type (an empty array declaration types
      // `any[]` at that declaration).
      this.collectInPlace(node, ind, (acc) => this.intoWrite(into, `${acc};`, declares));
    } else {
      this.b.emit('let ');
      this.intoTarget(into);
      this.b.emit(`;\n${pad}`);
      this.mark(node, '$self', () => this.mark(node, 'value', () => this.implicitReturnCore(value, ind, false, into)));
    }
    if (this.repl && node === this.lastProgramStmt) this.b.emit(`\n${pad}const ${this.replSlot()} = ${target[2]};`);
    return true;
  }

  // A statement's loop collecting into a fresh temp, which `finish`
  // returns or writes. The temp's declaration belongs to the statement,
  // the loop to its value.
  collectInPlace(node, ind, finish) {
    const value = node[node.length - 1];
    const acc = this.liveTemp('_result');
    const pad = '  '.repeat(ind);
    this.mark(node, '$self', () => {
      this.b.emit(`const ${acc} = [];\n${pad}`);
      this.mark(node, 'value', () => this.inLoop(value, () => this.collectLoop(value, ind, acc)));
      this.b.emit(`\n${pad}`);
      finish(acc);
    });
  }

  intoTarget(into) {
    this.mark(into.node, 'target', () => this.withTarget(() => this.expr(into.node[2])));
  }

  intoWrite(into, value = '', declares = false) {
    if (declares) this.b.emit('let ');
    this.intoTarget(into);
    this.b.emit(` = ${value}`);
  }

  // An anonymous function or class written straight to a name takes
  // that name, so a construct with one as a tail keeps the value form.
  branchAssignable(x) {
    const tail = (b) => {
      const s = isNode(b) && !isBlock(b) ? b : branchStmts(b).at(-1);
      return s === undefined || construct(s);
    };
    const construct = (s) => {
      if (isIf(s)) return ifIsSimple(s) || (tail(s[3]) && (isNone(s[4]) || (isIf(s[4]) ? construct(s[4]) : tail(s[4]))));
      if (!isNode(s)) return true;
      if (s[0] === 'try') return tail(s[2]) && (isNone(s[3]) || tail(s[3][3]));
      if (s[0] === 'switch' && s.length === 5) return s[3].every((when) => tail(when[3])) && (isNone(s[4]) || tail(s[4]));
      return !(isFunc(s) || (s[0] === 'class' && isNone(s[2])) || this.isComponentDecl(s));
    };
    return construct(x);
  }

  ifChain(node, ind) {
    const [, , cond, then, tail] = node;
    this.b.emit('if (');
    this.mark(node, 'condition', () => this.expr(cond));
    this.b.emit(') ');
    this.mark(node, 'then', () => this.braceBlock(then, ind));
    if (!isNone(tail)) {
      this.b.emit(' ');
      this.mark(node, 'else', () => {
        this.b.emit('else ');
        if (isIf(tail)) this.mark(tail, '$self', () => this.ifChain(tail, ind));
        else this.braceBlock(tail, ind);
      });
    }
  }
}
