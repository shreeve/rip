// Module edges: import and export statements, their specifiers and
// attributes, and the REPL's import lowering.

import { bareSpecifier } from './runtimes.js';
import { isList, isNode, isNone, wordOf } from '../sexpr.js';
import { moduleSourceText } from './helpers.js';
import { emitLeaf, expr, isEffectDecl, isReactiveDecl, isReadonlyDecl, mark, plainObjectValues, positionedError, registerVoidValue, replResolver, roleRow, withExpression } from './core.js';
import { effectStatement, reactiveDecl, readonlyDecl } from './reactive.js';
import { defStatement } from './control.js';
import { emitConstHead, withBindingName } from './assign.js';
import { classStatement } from './classes.js';

// An import's attributes clause (`with { type: 'json' }`), the
// ["with", {}, object] node before the source — or null.
function importAttributes(node) {
  return isNone(node[4]) ? null : node[4];
}

// An import's specifiers: its default or namespace binding, or its
// braced list (empty for `import {} from`), then the extra one after
// a default. A side-effect import has none.
export function importSpecs(node) {
  return [node[2], node[3]].filter((s) => !isNone(s));
}

// The LOCAL name a named specifier binds — what the rest of the file
// would have to reference for the import to be needed at runtime.
export function specifierLocal(s) {
  return isNode(s) && s[0] === 'as' ? wordOf(s[3]) : wordOf(s);
}

// A specifier list's entries: each a name, `default`, or ["as", {},
// name, alias]. A multi-line list RE-FLOWS onto one line, so the
// clause's cover stops being verbatim at the first newline and every
// name past it loses its position: each name is a source read and
// takes its own row, and an alias is a binding site and takes one too.
export function emitSpecifiers(cx, list, specifier = null) {
  // A type-only name stays in the FACE — it is a real type there, and
  // dropping it would strand every annotation that uses it — but never
  // reaches the JS, where importing a name the module does not export
  // is a module that fails to load. The region carries the separator
  // too, or stripping would leave a dangling comma.
  const kept = list.filter((s) => !cx.facts.typeOnlyImports.has(specifierLocal(s)));
  let emitted = 0;
  let erased = 0;
  list.forEach((s) => {
    const gone = cx.facts.typeOnlyImports.has(specifierLocal(s));
    // The declaration joins the imported-reference channel, marked as one:
    // the editor colors an import line uniformly, and a read by kind.
    const note = (start, imported) => cx.face.tsNoteImportDecl(cx, start, imported, specifier);
    // The names are declarations, never reads: an import statement
    // emitted after other statements would otherwise record its local as
    // a reference to itself.
    const one = () => {
      const was = cx.declaringName;
      cx.declaringName = true;
      try {
        if (isNode(s) && s[0] === 'as') {
          emitLeaf(cx, s[2], wordOf(s[2]), s);
          cx.b.emit(' as ');
          const start = cx.b.offset;
          emitLeaf(cx, s[3], wordOf(s[3]), s);
          note(start, wordOf(s[2]));
        } else {
          const start = cx.b.offset;
          emitLeaf(cx, s, wordOf(s), list);
          note(start, wordOf(s));
        }
      } finally { cx.declaringName = was; }
    };
    if (gone) {
      // The separator rides along — lead with it when something
      // survives ahead, otherwise trail it — or a strip would leave a
      // dangling comma. When NOTHING survives, the clause is all
      // regions and no name trails a separator, so every name past
      // the first leads with one instead — else the names fuse.
      cx.face.tsTypeOnlySpecifier(cx, one, emitted > 0 || (kept.length === 0 && erased > 0), emitted === 0 && kept.length > 0);
      erased++;
      return;
    }
    if (emitted > 0) cx.b.emit(', ');
    one();
    emitted++;
  });
}

// The clause between `import` and its source — the spec arms every
// import emission shares. A type-only statement's clause prints the
// same bytes through it: its names never enter the elision set, so
// emitSpecifiers takes only its plain path.
// Each specifier emits under its role (`spec`, then `extra`), so a
// bound name owns an exact row of its own even when the statement's
// own row is a cover (an attributes clause re-renders its object).
export function emitImportClause(cx, specs, node = null) {
  const specifier = node === null ? null : bareSpecifier(wordOf(node[5]));
  specs.forEach((spec, i) => {
    if (i > 0) cx.b.emit(', ');
    // The braces of a named list sit outside the mark: the role's
    // span is the names alone, and only then is the row exact.
    const role = node === null ? null : i === 0 ? 'spec' : 'extra';
    const emitSpec = (fn) => (role === null ? fn() : mark(cx, node, role, fn));
    if (isList(spec) && spec.length === 0) cx.b.emit('{}');
    else if (isList(spec)) {
      cx.b.emit('{ ');
      emitSpec(() => emitSpecifiers(cx, spec, specifier));
      cx.b.emit(' }');
    } else if (spec[0] === 'as') {
      emitSpec(() => {
        cx.b.emit('* as ');
        const start = cx.b.offset;
        cx.b.emit(wordOf(spec[3]));
        cx.face.tsNoteImportDecl(cx, start, '*', specifier);
      });
    } else emitSpec(() => cx.b.emit(wordOf(spec)));
  });
  cx.b.emit(' from ');
}

// ["import", {}, spec, extra, attributes, source] — ESM passthrough:
// `import { a, b as c } from 'src';` (spaced braces, single-quoted
// source, a trailing newline that leaves a blank line before the code
// that follows).
export function importStatement(cx, node) {
  if (cx.options.script) {
    throw positionedError(cx, node, 'emitter: module imports are not available in a script tag — script sources share one scope, and modules arrive with the package graph');
  }
  const source = wordOf(node[5]);
  const specs = importSpecs(node);
  const attrs = importAttributes(node);
  // A bare `default` inside braces names no binding — ES has no such
  // specifier. The default binding is the unbraced form, or the
  // aliased one inside braces.
  for (const spec of specs) {
    if (isList(spec) && spec.includes('default')) {
      throw positionedError(cx, node,
        "emitter: `import { default }` binds nothing — spell the default import `import name from '…'`, or alias it: `import { default as name } from '…'`");
    }
  }
  // A TYPE-ONLY import (`import type … from …`, the side-band
  // typeOnly role): the author's declaration that the module carries
  // no side effect they need, so the WHOLE statement erases from the
  // JS — the one erasure a plain import can never earn (see the
  // allErased comment below). The TS face keeps the statement as
  // `import type …`, one region, so stripping it reproduces the JS
  // byte for byte. The repl has no type face, so the statement
  // erases there too — lowering it like a value import would await
  // a module the author said not to run.
  if (roleRow(cx, node, 'typeOnly') !== null) return cx.face.tsTypeOnlyImport(cx, node, specs, source, attrs);
  if (cx.options.repl) return replImportStatement(cx, node);
  mark(cx, node, '$self', () => {
    cx.b.emit('import ');
    // A SIDE-EFFECT import has no clause and gets none: `import {} from
    // …` is equivalent at runtime but states an empty NAMED list, which
    // a reader of the emission — TypeScript included — takes as a clause
    // waiting to be filled.
    // Every binding erased leaves the clause with nothing to say, and
    // the JS becomes a bare `import 'mod'` — which still RUNS the
    // module. Dropping the statement outright would silently discard
    // its side effects, so the clause and its `from` ride the region
    // and the specifier stays.
    const erased = (s) => cx.facts.typeOnlyImports.has(specifierLocal(s));
    const allErased = specs.length > 0 && specs.every((spec) => (isList(spec) ? spec.length > 0 && spec.every(erased) : erased(spec)));
    if (specs.length > 0) {
      if (!allErased) emitImportClause(cx, specs, node);
      else cx.face.tsErasedImportClause(cx, specs, node);
    }
    emitModuleSource(cx, node, source);
    emitImportAttributes(cx, attrs);
  });
  cx.b.emit(';\n');
}

// A module specifier under the statement's `source` role, recorded as
// an import span (returned).
export function emitModuleSource(cx, node, source) {
  const start = cx.b.offset;
  const specifier = moduleSourceText(source);
  mark(cx, node, 'source', () => cx.b.emit(specifier));
  const span = { start, end: cx.b.offset, specifier };
  cx.importSpans.push(span);
  return span;
}

// A type-only statement leaves the JS nothing: its rows record the
// erasure at the current offset.
export function eraseTypeOnly(cx, node) {
  mark(cx, node, '$self', () => {});
  mark(cx, node, 'source', () => {});
}

// The attributes clause after the source: `with { type: "json" }`.
export function emitImportAttributes(cx, attrs) {
  if (attrs === null) return;
  // The loader reads the attributes before any code runs: each is a
  // string-literal pair, or the import fails to parse.
  for (const pair of attrs[2].slice(2)) {
    const value = isNode(pair) && pair[0] === ':' && pair[1].void !== true ? wordOf(pair[3]) : undefined;
    const literal = value !== undefined && (value[0] === '"' || value[0] === "'");
    if (!literal) throw positionedError(cx, pair, 'emitter: an import attribute is a string-literal pair (`with { type: "json" }`) — the module loader reads it before any code runs');
  }
  cx.b.emit(' ');
  mark(cx, attrs, '$self', () => {
    mark(cx, attrs, 'keyword', () => cx.b.emit('with'));
    cx.b.emit(' ');
    mark(cx, attrs, 'value', () => expr(cx, attrs[2]));
  });
}

// repl mode's import lowering: a static import cannot live in a
// function body (the REPL evaluates each line inside an async
// function), so the statement emits as its awaited dynamic
// equivalent, bindings preserved — named/default specifiers
// destructure the namespace (`const { default: d, a, b: c } =
// await import('m')`), `* as ns` binds the module object whole
// (a mixed form destructures FROM the bound namespace, one await),
// and a side-effect import awaits bare. The specifier routes
// through the minted import resolver like every repl-mode dynamic
// import, and its span still records exactly like the static
// form's. No generated function scope is introduced; `await` sits
// in the program's own context.
function replImportStatement(cx, node) {
  const source = wordOf(node[5]);
  const specs = importSpecs(node);
  const attrs = importAttributes(node);
  const parts = [];
  let nsName = null;
  for (const spec of specs) {
    if (isList(spec)) for (const s of spec) parts.push(isNode(s) && s[0] === 'as' ? `${wordOf(s[2])}: ${wordOf(s[3])}` : wordOf(s));
    else if (spec[0] === 'as') nsName = wordOf(spec[3]);
    else parts.push(`default: ${wordOf(spec)}`);
  }
  mark(cx, node, '$self', () => {
    if (nsName !== null) cx.b.emit(`const ${nsName} = `);
    else if (parts.length > 0) cx.b.emit(`const { ${parts.join(', ')} } = `);
    cx.b.emit(`await import(${replResolver(cx)}(`);
    emitModuleSource(cx, node, source);
    cx.b.emit(')');
    // Attributes ride the dynamic form's options argument.
    if (attrs !== null) {
      cx.b.emit(', { with: ');
      mark(cx, attrs, 'value', () => expr(cx, attrs[2]));
      cx.b.emit(' }');
    }
    cx.b.emit(')');
    if (nsName !== null && parts.length > 0) {
      cx.b.emit(`, { ${parts.join(', ')} } = ${nsName}`);
    }
  });
  cx.b.emit(';\n');
}

// The export heads, by node[0]:
//   export-all     `export * [as ns] from 'm';`   (alias recorded in cx.namespaceExports)
//   export-from    `export { … } from 'm';`       (or erased when type-only)
//   export-default `export default <spec>;`
//   export         a specifier list or a declaration (exportDeclaration)
// Rejects positioned in script and REPL modes, and anywhere but the top
// level (`ind` > 0 or under a postfix guard).
export function exportStatement(cx, node, ind) {
  if (cx.options.script) {
    throw positionedError(cx, node, 'emitter: exports are not available in a script tag — drop the export keyword; script sources share one scope');
  }
  // A REPL entry evaluates inside an async function body, where
  // `export` is a load-time SyntaxError with no position — reject
  // HERE, positioned (the script-mode precedent).
  if (cx.options.repl) {
    throw positionedError(cx, node, "emitter: 'export' has no meaning in a REPL entry — every top-level binding already persists to later lines; drop the export keyword");
  }
  // A module's exports are static: an export inside a block or under
  // a postfix guard has no JS form (`if (c) export …` is a syntax
  // error). The guard belongs on the VALUE — `export x = v if c` —
  // which the grammar already reads that way.
  if (ind > 0 || cx.postfixGuardDepth > 0) {
    throw positionedError(cx, node,
      "emitter: 'export' must be a top-level statement — a module's exports are static, so a guarded or block-nested export has no form; " +
      'move it to the top level, or guard the exported value instead (`export x = v if c`)');
  }
  const head = node[0];
  // A TYPE-ONLY re-export (`export type { … } from …`, the side-band
  // typeOnly role) is `import type`'s mirror: the whole statement
  // erases from the JS, so the module is never loaded for it, and the
  // TS face keeps it as one region whose stripping reproduces the JS
  // byte for byte.
  if (head === 'export-from' && roleRow(cx, node, 'typeOnly') !== null) return cx.face.tsTypeOnlyExport(cx, node);
  mark(cx, node, '$self', () => {
    if (head === 'export-all') {
      const alias = wordOf(node[3]);
      if (alias !== undefined) {
        cx.b.emit('export * as ');
        mark(cx, node, 'alias', () => cx.b.emit(alias));
        cx.namespaceExports.push(alias);
        cx.b.emit(' from ');
      } else {
        cx.b.emit('export * from ');
      }
      const span = emitModuleSource(cx, node, wordOf(node[2]));
      span.namespace = alias;
      cx.b.emit(';');
    } else if (head === 'export-from') {
      const source = wordOf(node[3]);
      cx.b.emit('export ');
      if (node[2].length === 0) cx.b.emit('{}');
      else {
        cx.b.emit('{ ');
        emitSpecifiers(cx, node[2], bareSpecifier(source));
        cx.b.emit(' }');
      }
      cx.b.emit(' from ');
      emitModuleSource(cx, node, source);
      cx.b.emit(';');
    } else if (head === 'export-default') {
      cx.b.emit('export default ');
      // `export default def name(…)` exports the function ITSELF —
      // a named function expression (the def statement's body
      // machinery, minus the declaration).
      const spec = node[2];
      if (isNode(spec) && spec[0] === 'def' && spec.length === 5) {
        mark(cx, node, 'spec', () => defStatement(cx, spec, ind));
      } else {
        mark(cx, node, 'spec', () => expr(cx, spec));
      }
      cx.b.emit(';');
    } else {
      exportDeclaration(cx, node, ind);
    }
  });
}

// `export` over a specifier list or a declaration: by spec head, a
// class, def, `:=`, `=!`, `~>` or a plain/void `=` (exportAssign).
function exportDeclaration(cx, node, ind) {
  const spec = node[2];
  if (isList(spec) && spec.length === 0) {
    cx.b.emit('export {};');
  } else if (isList(spec)) {
    cx.b.emit('export { ');
    emitSpecifiers(cx, spec);
    cx.b.emit(' };');
  } else if (spec[0] === 'class') {
    // Exported declarations carry a trailing semicolon.
    cx.b.emit('export ');
    classStatement(cx, spec, ind);
    cx.b.emit(';');
  } else if (spec[0] === 'def') {
    cx.face.tsOverloadSigs(cx, spec, ind, true);
    cx.b.emit('export ');
    defStatement(cx, spec, ind);
    cx.b.emit(';');
  } else if (isReactiveDecl(cx, spec)) {
    // `export count := 0` → `export const count = __state(0);`. The
    // declaration's own emission carries the roles and the trailing
    // semicolon.
    cx.b.emit('export ');
    reactiveDecl(cx, spec, ind);
  } else if (isReadonlyDecl(cx, spec)) {
    // `export x =! 5` → `export const x = 5;`.
    cx.b.emit('export ');
    readonlyDecl(cx, spec, ind);
  } else if (isEffectDecl(cx, spec)) {
    // Only the BOUND form exports (`export const h = __effect(…)`); a
    // bare effect binds nothing to export.
    if (isNone(spec[2])) {
      throw positionedError(cx, node, "emitter: a bare effect ('export ~> …') binds nothing to export — bind a dispose handle (`export h ~> …`) or drop the export (`export __effect(…)` would be invalid JS)");
    }
    cx.b.emit('export ');
    effectStatement(cx, spec, ind);
  } else {
    exportAssign(cx, spec);
  }
}

// ExportAssign: `=`, plain or void. Exported bindings are const
// declarations, never hoisted. The assign node is real (ExportAssign
// rows), so its roles mark: a typed export's annotation role covers the
// whole emitted declaration; a void export's voidMarker role covers it
// the same way.
function exportAssign(cx, spec) {
  const name = wordOf(spec[2]);
  const value = spec[3];
  if (spec[1].void === true) registerVoidValue(cx, value, spec);
  else {
    const values = plainObjectValues(value);
    if (values !== null) cx.exportedObjects.push([name, values]);
  }
  cx.b.emit('export ');
  mark(cx, spec, 'voidMarker', () => mark(cx, spec, 'annotation', () => mark(cx, spec, '$self', () => {
    emitConstHead(cx, spec, name);
    withBindingName(cx, spec, name, value, () => mark(cx, spec, 'value', () => withExpression(cx, () => expr(cx, value))));
  })));
  cx.b.emit(';');
  cx.face.tsExportTail(cx, value, name, spec);
}

