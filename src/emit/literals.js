// Literals: spreads, arrays, objects, ranges, string templates, heregexes,
// tagged templates and map literals.

import { isIdentifierName } from '../ident.js';
import { isNode, isNone, isList, isStruct, wordOf } from '../sexpr.js';
import { containsAwait, containsYield, emitLeaf, emitOperand, escapeTemplate, expr, headGroups, hostGlobal, mark, needsGrouping, operand, positionedError, registerVoidValue, rejectGuardReturn, withExpression } from './core.js';
import { bareRewrite, withThisBoundary } from './reactive.js';
import { collectValue, objectComprehension } from './loops.js';
import { methodBlock } from './classes.js';
import { runtimeName } from './scope.js';
import { emitParams } from './functions.js';

// ["...", {}, value] — an ES spread/rest element (calls, arrays,
// patterns). Valid only where JS accepts it; the surrounding
// construct owns that context. The operand is an operand position
// (`[...(a || b)]` groups); pattern payloads are plain names and
// never group.
export function spread(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit('...');
    if (cx.inPattern) mark(cx, node, 'value', () => expr(cx, node[2]));
    else operand(cx, node, 'value', node[2]);
  });
}

// ["array", {}, ...items] — an elision is an absent item; it emits
// as an empty slot between commas.
export function array(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit('[');
    mark(cx, node, 'items', () => {
      const items = node.slice(2);
      items.forEach((item, i) => {
        if (i > 0) cx.b.emit(', ');
        if (isNone(item)) {
          // A TRAILING elision needs its own comma to survive: JS
          // ignores one trailing comma, so `[1, 2, ]` has no final
          // hole where the source `[1, 2,,]` does. Interior
          // elisions are carried by the separators alone.
          if (i === items.length - 1) cx.b.emit(',');
          return;
        }
        // The `rest x` sugar: in a BINDING pattern a rest-headed
        // element is a rest element and lowers to `...x`
        // (`([rest a]) ->` → `([...a])`). It takes the tail with a
        // plain name ONLY — any other spelling rejects loudly, and a
        // TARGET pattern rejects the shape outright.
        if (isNode(item) && item[0] === 'rest' && cx.inPattern) {
          if (!cx.bindingPattern) {
            throw positionedError(cx, item, "emitter: Cannot use 'rest' expression as a destructuring target (destructuring rest is spelled '...name')", node);
          }
          if (item.length !== 3 || i !== items.length - 1) {
            throw positionedError(cx, item, "emitter: a `rest` element takes the pattern's tail alone", node);
          }
          const name = wordOf(item[2]);
          if (name === undefined) {
            throw positionedError(cx, item, 'emitter: a `rest` element takes a plain name', node);
          }
          cx.b.emit('...');
          cx.b.emit(name);
          return;
        }
        // A middle rest has no JS destructuring form. The one
        // lowering — a statement `[a, ...mid, b] = src` — never emits
        // its pattern, so a pattern reaching here is a parameter, a
        // loop variable, a catch binding, or a nested element.
        if (isNode(item) && item[0] === '...' && cx.inPattern && i !== items.length - 1) {
          throw positionedError(cx, item,
            'emitter: a rest element must end its pattern — JavaScript destructuring has no middle rest, ' +
            'and only a statement `[a, ...mid, b] = src` (plain names, at the top) lowers one', node);
        }
        // Array elements are operand positions: compound items group
        // (spreads never do — `...` binds its operand; pattern
        // elements never do — they are binding positions, and
        // `[(a = 1)]` is invalid destructuring JS).
        const wrap = !cx.inPattern && !(isNode(item) && item[0] === '...') && needsGrouping(item, 'operand');
        if (wrap) cx.b.emit('(');
        expr(cx, item);
        if (wrap) cx.b.emit(')');
      });
    });
    cx.b.emit(']');
  });
}

// A symbol literal as a property key: `[Symbol.for("name")]`.
export function symbolKey(cx, node) {
  cx.b.emit('[');
  expr(cx, node);
  cx.b.emit(']');
}

// A `':'` pair with a simple identifier key and a thin-arrow value
// emits as ES6 method shorthand (`->` has dynamic `this`, matching
// method semantics; `=>` values stay arrows). String keys never
// shorthand.
function isMethodPair(pair) {
  if (!isNode(pair) || pair[0] !== ':' || pair[1].shorthand === true) return false;
  const key = wordOf(pair[2]);
  return key !== undefined && isIdentifierName(key) && isNode(pair[3]) && pair[3][0] === '->';
}

// ["object", {}, ...pairs]; pair = [":", {}, key, value], or the
// shorthand [":", {shorthand}, key, key] (key and value are the same
// text, so both role marks nest around the one emission).
export function object(cx, node) {
  // A regex KEY exists for Map literals only — a plain object would
  // stringify it into a property name nobody can spell back.
  for (let i = 2; i < node.length; i++) {
    const pair = node[i];
    if (isNode(pair) && pair[0] === ':' && wordOf(pair[2])?.[0] === '/') {
      throw positionedError(cx, pair, 'emitter: a regex key needs a MAP literal (`*{ /re/: v }`) — object property names are strings');
    }
    // `a = 1` is a destructuring DEFAULT: legal in a pattern, and
    // in a literal it emits `({a = 1})`, which no engine parses.
    if (!cx.inPattern && !cx.options.tolerant && isNode(pair) && pair[0] === '=' && pair.length === 4) {
      throw positionedError(cx, pair, 'emitter: `a = 1` inside an object literal is a destructuring default, which only a pattern can carry — spell the pair `a: 1`', node);
    }
  }
  const comp = cx.inPattern ? null : objectComprehension(node);
  // A dynamicKey comprehension key accumulates through its inner
  // expression (`result[k] = v`).
  if (comp) {
    const keyNode = isStruct(comp[2]) ? comp[2] : null;
    const keySpec = { expr: keyNode !== null ? keyNode[2] : comp[2], pair: comp, keyNode };
    return mark(cx, node, '$self', () => mark(cx, node, 'pairs', () =>
      mark(cx, comp, '$self', () => mark(cx, comp, 'value', () =>
        collectValue(cx, comp[3], cx.ind, keySpec)))));
  }
  const pairs = node.slice(2);
  if (cx.inPattern) {
    const restAt = pairs.findIndex((pair) => isNode(pair) && pair[0] === '...');
    if (restAt !== -1 && restAt < pairs.length - 1) {
      throw positionedError(cx, pairs[restAt],
        'emitter: a rest element must end its pattern — JavaScript destructuring takes `...rest` last', node);
    }
  }
  // Capture the statement indent ONCE: emitting an earlier pair's
  // method body mutates cx.ind.
  const objInd = cx.ind;
  // The pair join: `, ` until the first method; the method and every
  // pair after it start their own line (`,\n`, no indent).
  const firstMethod = cx.inPattern ? -1 : pairs.findIndex(isMethodPair);
  mark(cx, node, '$self', () => {
    cx.b.emit('{');
    mark(cx, node, 'pairs', () => {
      pairs.forEach((pair, i) => {
        if (i > 0) cx.b.emit(firstMethod !== -1 && i >= firstMethod ? ',\n' : ', ');
        if (!cx.inPattern && isMethodPair(pair)) objectMethod(cx, pair, objInd);
        else objectPair(cx, node, pair);
      });
    });
    cx.b.emit('}');
  });
}

// A method-shorthand pair. A void pair is a VOID method (`fn!: ->`):
// implicit return suppressed; its voidMarker role covers the whole
// emitted method.
function objectMethod(cx, pair, objInd) {
  const [, { void: isVoid }, key, value] = pair;
  mark(cx, pair, 'voidMarker', () => mark(cx, pair, '$self', () => withThisBoundary(cx, () => {
    const [, , params, block] = value;
    const name = wordOf(key);
    if (containsAwait(cx, block)) cx.b.emit('async ');
    if (containsYield(cx, block)) cx.b.emit('*');
    mark(cx, pair, 'key', () => cx.b.emit(name));
    // A method of a contextually-typed literal takes its param
    // types from the annotation the literal sits under; JS arity
    // must not widen them (same rule as the arrow path).
    const inArgs = cx.face.tsContextuallyTyped(cx, value);
    cx.b.emit('(');
    mark(cx, value, 'params', () => emitParams(cx, params, null, !inArgs));
    cx.b.emit(')');
    rejectGuardReturn(cx, value, containsAwait(cx, block), containsYield(cx, block));
    cx.face.tsReturnAnnotation(cx, value, containsAwait(cx, block), isVoid === true, containsYield(cx, block), pair);
    cx.b.emit(' ');
    mark(cx, pair, 'value', () => {
      methodBlock(cx, value, block, objInd, { isConstructor: false, binds: [], methodName: name, voidBody: isVoid === true });
    });
  })));
}

// Every pair but a method: keyed, computed, string- or symbol-keyed,
// shorthand, a pattern default, or a rest/spread.
function objectPair(cx, node, pair) {
  const [head, { void: isVoid, shorthand }, key, value] = pair;
  const dynamicKey = isNode(key) && key[0] === 'dynamicKey';
  // An INTERPOLATED string key is a computed key: the template IS the
  // key expression (`{"#{k}": v}` → `[\`${k}\`]: v`). A symbol key
  // (`{ :sym: v }`) is a computed key too.
  const strKey = isNode(key) && key[0] === 'str';
  const symKey = isNode(key) && key[0] === 'symbol';
  // `@`-keys are class-body syntax (static members) — no valid JS
  // emission exists in a plain object literal; the key parses
  // (SimpleObjAssignable) so class bodies can use it, and rejects
  // loudly here. The this-index key form (`{@[k]: v}`) has no valid
  // JS emission anywhere and rejects with it. Rest elements
  // (`{...rest}`) pass — their payload is a name.
  if (head !== '...' && isStruct(key) && !dynamicKey && !strKey && !symKey) {
    throw positionedError(cx, pair, 'emitter: @-keys are only supported in class bodies', node);
  }
  if (symKey) {
    mark(cx, pair, '$self', () => {
      mark(cx, pair, 'key', () => symbolKey(cx, key));
      cx.b.emit(': ');
      mark(cx, pair, 'value', () => expr(cx, value));
    });
    return;
  }
  if (strKey) {
    mark(cx, pair, '$self', () => {
      cx.b.emit('[');
      mark(cx, pair, 'key', () => strTemplate(cx, key));
      cx.b.emit(']: ');
      mark(cx, pair, 'value', () => expr(cx, value));
    });
    return;
  }
  mark(cx, pair, '$self', () => {
    if (head === ':' && dynamicKey) {
      // `[key]:` — the key expression is an operand position.
      mark(cx, pair, 'key', () => {
        mark(cx, key, '$self', () => {
          cx.b.emit('[');
          withExpression(cx, () => operand(cx, key, 'key', key[2]));
          cx.b.emit(']');
        });
      });
      cx.b.emit(': ');
      if (cx.inPattern || (isNode(value) && value[0] === '=>')) mark(cx, pair, 'value', () => expr(cx, value));
      else operand(cx, pair, 'value', value);
    } else if (head === ':' && shorthand !== true) {
      // A non-method void pair is a void definition whose value must
      // still be a function (a '=>' here — the '->' form took the
      // method-shorthand path); in a destructuring pattern the marker
      // has no meaning and rejects.
      if (isVoid === true) {
        if (cx.inPattern) {
          throw positionedError(cx, pair, "emitter: the void marker has no meaning in a destructuring pattern — a pattern key takes no trailing '!'", node);
        }
        registerVoidValue(cx, value, pair);
      }
      mark(cx, pair, 'voidMarker', () => {
        mark(cx, pair, 'key', () => cx.b.emit(wordOf(key)));
        cx.b.emit(': ');
        // Object pair values are operand positions: compound values
        // group — EXCEPT inside a pattern, where the value is a binding
        // position (a rename target, a nested pattern, or a default
        // like `{a: x = 2}`) and grouping is invalid destructuring JS.
        // Fat-arrow values emit BARE (`n: () => this.a` — an arrow
        // needs no grouping in value position).
        if (cx.inPattern || (isNode(value) && value[0] === '=>')) mark(cx, pair, 'value', () => expr(cx, value));
        else operand(cx, pair, 'value', value);
      });
    } else if (head === '=') {
      // Pattern default: {a = 1}. The default VALUE is an expression
      // position again.
      mark(cx, pair, 'key', () => cx.b.emit(wordOf(key)));
      cx.b.emit(' = ');
      withExpression(cx, () => operand(cx, pair, 'value', value));
    } else if (head === '...') {
      // Rest element: {...rest} — the dots are the pair's syntax; the
      // value mark stays exact on the name. An ObjSpreadExpr payload
      // (member chains, calls, indexing, parentheticals, this) is an
      // object-LITERAL spread only: in a destructuring pattern the
      // rest target must be a plain name — `this` is a word but no
      // rest target either.
      if (cx.inPattern && (isStruct(key) || wordOf(key) === 'this')) {
        throw positionedError(cx, pair, 'emitter: object rest in a destructuring pattern takes a plain name — chained-accessor rest targets are not supported', node);
      }
      cx.b.emit('...');
      // The payload is an operand position (`{...(a || b)}` groups);
      // pattern payloads are plain names.
      if (cx.inPattern) mark(cx, pair, 'value', () => expr(cx, key));
      else operand(cx, pair, 'value', key);
    } else if (bareRewrite(cx, wordOf(key)) !== null) {
      // Reactive/member shorthand expands — the KEY stays the bare
      // name, the VALUE is the rewritten read (`{count}` → `{count:
      // count.value}`; a component member → `{count:
      // this.count.value}`). In a BINDING pattern the shorthand is a
      // new name and bareRewrite already declines.
      mark(cx, pair, 'key', () => cx.b.emit(wordOf(key)));
      cx.b.emit(': ');
      mark(cx, pair, 'value', () => expr(cx, key));
    } else {
      mark(cx, pair, 'value', () => mark(cx, pair, 'key', () => cx.b.emit(wordOf(key))));
    }
  });
}

// A unary-minus key with a plain digit operand: `a[-1]` reads lower
// to `.at(-n)` (last-element semantics).
export function negativeLiteralKey(key) {
  return isNode(key) && key[0] === '-' && key.length === 3 && /^\d+$/.test(wordOf(key[2]) ?? '');
}

// A range value: the intrinsic `__range`, `exclusive` for `...`.
export function range(cx, node) {
  const [dots, , from, to] = node;
  mark(cx, node, '$self', () => {
    cx.b.emit(`${runtimeName(cx, '__range')}(`);
    mark(cx, node, 'from', () => expr(cx, from));
    cx.b.emit(', ');
    mark(cx, node, 'to', () => expr(cx, to));
    cx.b.emit(dots === '..' ? ')' : ', true)');
  });
}

// ["str", {}, ...chunks] — template literal.
export function strTemplate(cx, node) {
  mark(cx, node, '$self', () => {
    cx.b.emit('`');
    templateChunks(cx, node.slice(2));
    cx.b.emit('`');
  });
}

// The chunk sequence of a template-lowered literal (interpolated
// strings and heregexes): string chunks are quoted values (empty ones
// drop); interpolation chunks are Body lists whose single expression
// emits inside ${…} (compounds group) — the Body list's own $self
// mark makes each interpolated expression bidirectionally mapped
// with real source spans. An empty interpolation (#{}) is absent.
function templateChunks(cx, chunks) {
  for (const chunk of chunks) {
    if (isNone(chunk)) continue;
    if (isList(chunk)) {
      if (chunk.length !== 1) {
        throw positionedError(cx, chunk, 'emitter: multi-statement interpolations are not supported yet');
      }
      cx.b.emit('${');
      mark(cx, chunk, '$self', () => emitOperand(cx, chunk[0]));
      cx.b.emit('}');
    } else {
      const content = wordOf(chunk).slice(1, -1);
      if (content !== '') cx.b.emit(escapeTemplate(content));
    }
  }
}

// ["here-regex", {}, flags, ...chunks] — an interpolated heregex lowers to a
// RegExp call over a template literal (chunks already stripped by the
// lexer), with the flags as a second argument when present.
export function heregex(cx, node) {
  const [, , flags, ...chunks] = node;
  mark(cx, node, '$self', () => {
    cx.b.emit(`${hostGlobal(cx, 'RegExp')}(\``);
    templateChunks(cx, chunks);
    cx.b.emit('`');
    if (flags !== '') cx.b.emit(`, '${flags}'`);
    cx.b.emit(')');
  });
}

// ["tagged-template", {}, tag, str] — the tag calls the template:
// `tag"x"` / `sh $"cmd #{c}"` → tag`x` / sh`cmd ${c}`. The tag is a
// head position (a non-primary tag would rebind the template onto
// its last sub-expression); the template re-emits the string in
// backtick form — a plain value's quotes swap (its escapes carry),
// a single-quote heredoc is already backtick-delimited, and an
// interpolated string's own emission is the template.
export function taggedTemplate(cx, node) {
  mark(cx, node, '$self', () => {
    const tag = node[2];
    mark(cx, node, 'tag', () => {
      if (headGroups(cx, tag)) {
        cx.b.emit('(');
        expr(cx, tag);
        cx.b.emit(')');
      } else expr(cx, tag);
    });
    const s = node[3];
    const text = wordOf(s);
    mark(cx, node, 'str', () => {
      if (text !== undefined) {
        if (text[0] === '`') cx.b.emit(text);
        else cx.b.emit('`' + escapeTemplate(text.slice(1, -1).replace(/\\"/g, '"')) + '`');
      } else {
        expr(cx, s);
      }
    });
  });
}

// ["map", {}, ...pairs] — `*{ k: v, … }` builds a Map: identifier keys
// read as strings (the object-key convention); literal keys of any
// other kind — strings, numbers, booleans, null, undefined,
// regexes — pass through as themselves; a computed key ([k]: v)
// passes its expression. Values are plain expressions.
export function mapLiteral(cx, node) {
  mark(cx, node, '$self', () => {
    const pairs = node.slice(2);
    const map = `new ${hostGlobal(cx, 'Map')}(`;
    if (pairs.length === 0) {
      cx.b.emit(`${map})`);
      return;
    }
    cx.b.emit(`${map}[`);
    pairs.forEach((pair, i) => {
      if (i > 0) cx.b.emit(', ');
      if (isNode(pair) && pair[0] === '...' && pair.length === 3) {
        // A spread contributes its ENTRIES: `*{ a: 1, ...other }`
        // spreads an iterable of [key, value] pairs (another Map).
        mark(cx, pair, '$self', () => {
          cx.b.emit('...');
          expr(cx, pair[2]);
        });
        return;
      }
      if (!isNode(pair) || pair[0] !== ':' || pair.length !== 4 || pair[1].shorthand === true || pair[1].void === true) {
        throw positionedError(cx, isNode(pair) ? pair : node, 'emitter: a map literal takes explicit `key: value` pairs — shorthand has no Map reading');
      }
      mark(cx, pair, '$self', () => {
        cx.b.emit('[');
        const key = pair[2];
        const word = wordOf(key);
        mark(cx, pair, 'key', () => {
          if (word !== undefined && isIdentifierName(word) &&
              word !== 'true' && word !== 'false' && word !== 'null' && word !== 'undefined') {
            // Re-rendered quoted, so the pair's cover breaks at the quote —
            // the name itself is still verbatim inside it.
            cx.b.emit('"');
            emitLeaf(cx, key, word);
            cx.b.emit('"');
          } else if (isNode(key) && key[0] === 'dynamicKey') {
            expr(cx, key[2]);
          } else {
            expr(cx, key);
          }
        });
        cx.b.emit(', ');
        mark(cx, pair, 'value', () => expr(cx, pair[3]));
        cx.b.emit(']');
      });
    });
    cx.b.emit('])');
  });
}

