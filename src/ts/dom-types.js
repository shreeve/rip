// The intrinsic-element TYPE surfaces — the generated declarations that
// make the render lowering's OWN byte positions typed. The emitter
// casts each element receiver to `__RipEl_<tag>` (TS-only), so the
// existing `setAttribute`/`toggleAttribute`/`removeAttribute`/
// `addEventListener` calls and property assignments check, complete,
// and hover natively at the source-mapped bytes; nothing here changes
// a shipped byte (every region is tsOnly, held by the strip gate).
//
// The vocabulary is src/dom.js's spec-derived tables, read through
// `attributeNamesFor` — the SAME set `knownBareAttribute` accepts, so
// the typed surface and the bare-shorthand validator can never
// disagree (dom-types.test.js pins the lockstep).
//
// Value policy (docs/TYPES.md § Intrinsic element typing):
//   - attribute road (`setAttribute`): the DOM property's type WIDENED
//     by `| string` — attributes are string serializations, so
//     `width: '400'` passes while `alt: 42` still errors; names with
//     no matching property fall back to plain `string`.
//   - property road (`.value =`, `.checked =`, `.innerHTML =`,
//     `className`): the property's own type, strict.
//   - SVG attributes: uniform `string | number` (the DOM-side
//     properties are readonly `SVGAnimated*` objects — their types
//     describe the live object, never the serialization written).
//   - `class`/`className`: `__RipClassValue` — clsx vocabulary MINUS
//     `number` (the runtime's __clsx silently drops numbers, so a
//     number here is a real bug, not a serialization).
//   - `style`: `__RipCSSProperties | string` — the declaration
//     vocabulary (lib.dom's CSSStyleProperties less the live object's
//     own members), camelCased, values raw: the runtime appends no
//     unit, so a number passes only on the unitless properties and as
//     0 anywhere.
//   - `data-*`/`aria-*`: template keys, `string | number | boolean`
//     (serializable primitives; any suffix is legal by design, so a
//     misspelled `aria-labl` passes).
//
// An attribute answers to ONE spelling — its own, as src/dom.js stores
// it: the HTML spec's lowercase form, and SVG's verbatim case. The
// DOM property's camelCase name (the CAMEL table) is how the VALUE
// type is looked up, never a key an author may write: `maxLength:` is
// not an attribute name, and rejects against the setAttribute road's
// name union — TS2345, re-worded at publish to name the spelling that
// works (src/emit/face.js unknownAttrMessage).

import { isIdentifierName } from '../ident.js';
import { attributeNamesFor, GLOBAL_ATTRS, SVG_ATTRS, SVG_TAGS, HTML_TAGS } from '../dom.js';

// Attribute spellings whose DOM property is camelCased — the
// attribute→property bridge the guarded value lookup reads through.
// Keys are attribute names (what an author writes), values are
// property names (where the type comes from); `for` maps to `htmlFor`
// (the one rename rather than a case fold).
export const CAMEL = {
  __proto__: null,
  maxlength: 'maxLength', minlength: 'minLength', readonly: 'readOnly',
  tabindex: 'tabIndex', colspan: 'colSpan', rowspan: 'rowSpan',
  contenteditable: 'contentEditable', formaction: 'formAction',
  formenctype: 'formEnctype', formmethod: 'formMethod',
  formnovalidate: 'formNoValidate', formtarget: 'formTarget',
  novalidate: 'noValidate', crossorigin: 'crossOrigin',
  usemap: 'useMap', srclang: 'srcLang',
  inputmode: 'inputMode', cellpadding: 'cellPadding',
  cellspacing: 'cellSpacing', bgcolor: 'bgColor', valign: 'vAlign',
  nowrap: 'noWrap', for: 'htmlFor', datetime: 'dateTime',
  ismap: 'isMap', nomodule: 'noModule', playsinline: 'playsInline',
  dirname: 'dirName', accesskey: 'accessKey',
  enterkeyhint: 'enterKeyHint', referrerpolicy: 'referrerPolicy',
  fetchpriority: 'fetchPriority', imagesrcset: 'imageSrcset',
  imagesizes: 'imageSizes', popovertargetaction: 'popoverTargetAction',
  allowfullscreen: 'allowFullscreen',
};

// Every generated name is spelled through `h`, the face's helper minting
// (TsFace.helper): the declarations land in the author's module, which
// may bind any of them. A declaration file's copy is canonical.
const canonical = (name) => name;

// The class-value vocabulary: everything the
// runtime's __clsx flattens — strings, nested arrays, truthiness-keyed
// objects — EXCEPT number, which __clsx drops silently.
const classValueDecl = (h) =>
  `type ${h('__RipClassValue')} = string | boolean | null | undefined | Record<string, boolean | null | undefined> | ${h('__RipClassValue')}[];`;
export const CLASS_VALUE_DECL = classValueDecl(canonical);

// What a component projects through `slot`: the DOM the parent built for
// it — an element, a fragment, a text node — or a value the runtime
// renders as text. The union is the runtime's own admission (renderSlot:
// a Node as-is, any other non-null value through String()); the name is
// what the editor shows, scrubbed to `Children`, and its doc rides the
// alias so a hover on the name explains it. `Node` is spelled through
// globalThis: the alias lives in the author's module, which may declare a
// `Node` of its own.
const childrenDecl = (h) =>
  '/** What a component projects through `slot`: the DOM its parent built for it — an element, a fragment, or a text node — or a value rendered as text. */\n' +
  `type ${h('__RipChildren')} = globalThis.Node | string | number | boolean | null;`;

// The `__clsx` signature for the runtime-destructure types assertion
// (RUNTIME_TABLE `types`) — the one entry that types every merged
// `class:` value in the face.
export const CLSX_TYPE = '(...args: (__RipClassValue | __RipClassValue[])[]) => string';

// The guarded lookups. __RipAV is the ATTRIBUTE road (widened
// `| string`); __RipProp is the PROPERTY road (strict, `any` where the
// tag has no such property — a claim-free fallback, never `never`).
const helperDecls = (h) =>
  `type ${h('__RipAV')}<E, P extends PropertyKey, F = string> = E extends Record<P, infer V> ? V | string : F;\n` +
  `type ${h('__RipProp')}<E, P extends PropertyKey> = E extends Record<P, infer V> ? V : any;`;

// The properties CSS reads as a bare number. Everything else takes a
// unit, and the runtime writes values as given, so on those a number
// other than 0 would be an invalid declaration the browser drops.
export const UNITLESS = [
  'animationIterationCount', 'aspectRatio', 'borderImageOutset', 'borderImageSlice', 'borderImageWidth',
  'columnCount', 'columns', 'flex', 'flexGrow', 'flexShrink', 'fontWeight',
  'gridArea', 'gridColumn', 'gridColumnEnd', 'gridColumnStart', 'gridRow', 'gridRowEnd', 'gridRowStart',
  'lineHeight', 'opacity', 'order', 'orphans', 'scale', 'tabSize', 'widows', 'zIndex', 'zoom',
  'fillOpacity', 'floodOpacity', 'stopOpacity', 'strokeDasharray', 'strokeDashoffset', 'strokeMiterlimit', 'strokeOpacity', 'strokeWidth',
  'webkitLineClamp',
];
const unitlessUnion = UNITLESS.map((name) => `'${name}'`).join(' | ');
// An inline style as an object: lib.dom's declaration vocabulary
// (CSSStyleProperties less CSSStyleDeclarationBase — the live object's
// own members, cssText and its kin), camelCased, plus `--custom` keys.
// The face names the alias (the editor shows it as `CSSProperties`);
// the declaration road spells the same type inline.
const cssPropertiesBody = (unitless) =>
  `{ [K in Exclude<keyof CSSStyleProperties, keyof CSSStyleDeclarationBase>]?: K extends ${unitless} ? string | number : string | 0 } & { [k: \`--\${string}\`]: string | number }`;
const cssPropertiesDecl = (h) =>
  `type ${h('__RipUnitless')} = ${unitlessUnion};\n` +
  '/** An inline style as an object: CSS property names, camelCased, plus `--custom` properties. Values are written as given — no unit is appended — so a number is admitted only where CSS reads one bare: the unitless properties, and 0 anywhere. */\n' +
  `type ${h('__RipCSSProperties')} = ${cssPropertiesBody(h('__RipUnitless'))};`;
export const CSS_PROPERTIES_DECL = cssPropertiesDecl(canonical);
export const CSS_PROPERTIES_TEXT = `(${cssPropertiesBody(unitlessUnion)})`;
export const styleType = (h) => `${h('__RipCSSProperties')} | string`;
// The style road's runtime writer, typed for the runtime-destructure
// assertion: what `style:` admits, plus the absence the road removes on.
export const STYLE_FN_TYPE = '(el: object, value: __RipCSSProperties | string | null | undefined) => void';

export const classType = (h) => `${h('__RipClassValue')} | ${h('__RipClassValue')}[]`;
const TEMPLATE_ROWS =
  '  [k: `data-${string}`]: string | number | boolean;\n' +
  '  [k: `aria-${string}`]: string | number | boolean;';

const keyText = (name) => (isIdentifierName(name) ? name : `'${name}'`);
// One SVG attribute member: uniformly `string | number`, class and style
// excepted (both roads write through the runtime, on either namespace).
const svgMemberRow = (attr, h) => `  ${keyText(attr)}: ${attr === 'class' ? classType(h) : attr === 'style' ? styleType(h) : 'string | number'};`;

// The generated names, one scheme both halves use. Dual-namespace tags
// (a, script, style, title) carry distinct surfaces per namespace.
export const attrValsName = (tag, svg) => `__RipAttrVals_${svg ? 'svg_' : ''}${tag}`;
export const elSurfaceName = (tag, svg) => `__RipEl_${svg ? 'svg_' : ''}${tag}`;
export const hostText = (tag, svg) =>
  `${svg ? 'SVGElementTagNameMap' : 'HTMLElementTagNameMap'}['${tag}']`;

// A tag is emittable when the cast text would be legal TS and the tag
// map can answer for it — the tag-name shape the render walk records.
export const surfaceableTag = (tag, svg) =>
  typeof tag === 'string' && (svg ? SVG_TAGS.has(tag) : HTML_TAGS.has(tag));

// One HTML attribute member: the attribute's own spelling, valued
// through its DOM property (the CAMEL bridge — lib.dom carries no
// `readonly`, only `readOnly`). The bridge names the TYPE and never a
// key, so the surface answers to exactly the names the tables hold and
// cannot drift from the bare validator — the lockstep test reads the
// two back against each other.
function htmlMemberRow(attr, host, h) {
  const prop = CAMEL[attr] ?? attr;
  const value = attr === 'class' ? classType(h) : attr === 'style' ? styleType(h) : `${h('__RipAV')}<${host}, '${prop}'>`;
  return `  ${keyText(attr)}: ${value};`;
}

// The HTML GLOBAL base — shared by every HTML surface; per-tag
// interfaces extend it with the tag's own content attributes. The
// value lookups guard against HTMLElement (what globals live on).
function globalAttrValsDecl(h) {
  const rows = [...GLOBAL_ATTRS].map((attr) => htmlMemberRow(attr, 'HTMLElement', h));
  return `interface ${h('__RipGlobalAttrVals')} {\n${rows.join('\n')}\n${TEMPLATE_ROWS}\n}`;
}

// The SVG shared base — the global + SVG attribute set every SVG tag
// takes (svgMemberRow).
function svgAttrValsDecl(h) {
  const rows = [...new Set([...GLOBAL_ATTRS, ...SVG_ATTRS])].map((attr) => svgMemberRow(attr, h));
  return `interface ${h('__RipSvgAttrVals')} {\n${rows.join('\n')}\n${TEMPLATE_ROWS}\n}`;
}

// One tag's attribute-values interface: the members `attributeNamesFor`
// adds BEYOND the shared base (the per-tag content attributes; for a
// dual-namespace SVG tag, its HTML-side extras valued as SVG).
function attrValsDecl(tag, svg, h) {
  const base = h(svg ? '__RipSvgAttrVals' : '__RipGlobalAttrVals');
  const baseNames = svg ? new Set([...GLOBAL_ATTRS, ...SVG_ATTRS]) : GLOBAL_ATTRS;
  const rows = [];
  for (const attr of attributeNamesFor(tag)) {
    if (!baseNames.has(attr)) rows.push(svg ? svgMemberRow(attr, h) : htmlMemberRow(attr, hostText(tag, svg), h));
  }
  const body = rows.length ? `\n${rows.join('\n')}\n` : '';
  return `interface ${h(attrValsName(tag, svg))} extends ${base} {${body}}`;
}

// One tag's receiver surface — the members the lowering actually
// touches through the cast, and nothing more (an emitter regression
// that reaches any other member draws TS2339 instead of passing
// silently through a broad interface):
//   - the attribute roads, name-constrained to the tag's vocabulary;
//   - addEventListener: the typed event-map overload (handler event
//     intersected with the HOST element as target/currentTarget) plus
//     the string overload that admits custom events (src/dom.js — an
//     explicit `@name:` binding is never gated on the vocabulary);
//   - the strict writable property surface (className on HTML — the
//     class-value contract; value/checked/innerHTML family guarded).
function elSurfaceDecl(tag, svg, h) {
  const vals = h(attrValsName(tag, svg));
  const host = hostText(tag, svg);
  const keys = `keyof ${vals} & string`;
  const rows = [
    `  setAttribute<A extends ${keys}>(name: A, value: ${vals}[A]): void;`,
    `  toggleAttribute(name: ${keys}, force?: boolean): boolean;`,
    `  removeAttribute(name: ${keys}): void;`,
    `  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (e: HTMLElementEventMap[K] & { target: ${host}; currentTarget: ${host} }) => unknown, options?: boolean | AddEventListenerOptions): void;`,
    '  addEventListener(type: string, listener: (e: any) => unknown, options?: boolean | AddEventListenerOptions): void;',
  ];
  if (!svg) rows.push(`  className: ${classType(h)};`);
  for (const prop of ['value', 'checked', 'innerHTML', 'textContent', 'innerText']) {
    rows.push(`  ${prop}: ${h('__RipProp')}<${host}, '${prop}'>;`);
  }
  return `interface ${h(elSurfaceName(tag, svg))} {\n${rows.join('\n')}\n}`;
}

// The whole generated block for one module's used surfaces.
// `used` is an iterable of `{ tag, svg }`, deduplicated here; helpers
// and shared bases emit once, only when something needs them.
// `needsClassValue` forces the __RipClassValue alias even with no
// surfaces (the __clsx types assertion references it wherever the
// components runtime delivers inline).
export function domSurfaceDecls(used, { needsClassValue = false, needsCssProperties = false, needsRefCell = false, needsChildren = false, extra = [], helper: h = canonical } = {}) {
  const surfaces = new Map();
  for (const { tag, svg } of used) {
    if (surfaceableTag(tag, svg)) surfaces.set(`${svg ? 'svg:' : ''}${tag}`, { tag, svg: Boolean(svg) });
  }
  const parts = [];
  if (surfaces.size > 0 || needsClassValue) parts.push(classValueDecl(h));
  if (needsChildren) parts.push(childrenDecl(h));
  // Every HTML surface carries the global `style` row, and every rest
  // alias a `style` member, so the alias declares where either reads it.
  if (needsCssProperties || [...surfaces.values()].some((s) => !s.svg) || extra.length > 0) parts.push(cssPropertiesDecl(h));
  for (const line of extra) parts.push(line);
  if (surfaces.size > 0) {
    parts.push(helperDecls(h));
    const anyHtml = [...surfaces.values()].some((s) => !s.svg);
    const anySvg = [...surfaces.values()].some((s) => s.svg);
    if (anyHtml) parts.push(globalAttrValsDecl(h));
    if (anySvg) parts.push(svgAttrValsDecl(h));
    for (const { tag, svg } of surfaces.values()) {
      parts.push(attrValsDecl(tag, svg, h), elSurfaceDecl(tag, svg, h));
    }
  }
  if (needsRefCell) parts.push(refCellDecls(h));
  return parts.length ? `\n${parts.join('\n')}\n` : '';
}

// The ref-cell admission — a nominal element-type test, plus two
// blessed arms: `V = any` (an unannotated cell) and
// `V = null` (the documented `el := null` idiom). A cell passes when:
//   1. it is `any` or exactly `null`-typed (the blessed arms);
//   2. the tag's EXACT element type is one of V's constituents — a
//      union containing it admits, a rich sibling extracts to never;
//   3. NonNullable<V> IS a recognized base element type (the exact
//      `__RipEqEl` test — a plain extends would readmit every sibling)
//      AND the tag's element really derives from it. Featureless
//      interfaces the lib leaves member-less (HTMLSpanElement) are
//      type-identical to their base and admit AS the base — the same
//      admission the checker makes (dom-typing-pins.test.js pins the
//      boundary).
// A rejected cell draws TS2345 anchored on the cell argument — the
// user's own binding name. The return type is what the lowering's real
// write checks against; teardown writes null, so a NON-nullable cell
// is rejected by arm 2/3 (never admitted, `null extends V` gates).
const refCellDecls = (h) => {
  const [eq, base, ok] = [h('__RipEqEl'), h('__RipBaseEl'), h('__RipRefOk')];
  const bases = ['EventTarget', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'HTMLMediaElement', 'SVGGraphicsElement'];
  return [
    `type ${eq}<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;`,
    `type ${base}<T> = ${bases.map((b) => `${eq}<T, ${b}> extends true ? true : `).join('')}false;`,
    `type ${ok}<V, E> = 0 extends (1 & V) ? unknown : [V] extends [null] ? unknown : null extends V ? ([E] extends [Extract<NonNullable<V>, E>] ? unknown : ${base}<NonNullable<V>> extends true ? ([E] extends [NonNullable<V>] ? unknown : never) : never) : never;`,
    `declare function ${h('__ripRefCell')}<K extends keyof HTMLElementTagNameMap, V>(tag: K, cell: { value: V } & ${ok}<V, HTMLElementTagNameMap[K]>): { value: HTMLElementTagNameMap[K] | null };`,
    `declare function ${h('__ripRefCellSvg')}<K extends keyof SVGElementTagNameMap, V>(tag: K, cell: { value: V } & ${ok}<V, SVGElementTagNameMap[K]>): { value: SVGElementTagNameMap[K] | null };`,
  ].join('\n');
};
