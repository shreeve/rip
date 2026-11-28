// The intrinsic-element TYPE surfaces: the emitter casts each element
// receiver to `__RipEl_<tag>` (TS-only), so the render lowering's existing
// `setAttribute`/`addEventListener` calls and property assignments type-check
// natively at their source-mapped bytes. Every region is tsOnly (held by the
// strip gate), so no shipped byte changes.
//
// The vocabulary is src/dom.js's `attributeNamesFor`, the same set
// `knownBareAttribute` accepts, so the typed surface and the bare-shorthand
// validator cannot disagree (dom-types.test.js pins the lockstep).
//
// Value policy (docs/TYPES.md § Intrinsic element typing):
//   - attribute road (`setAttribute`): the DOM property's type WIDENED by
//     `| string`, since attributes are serializations (`width: '400'`
//     passes, `alt: 42` errors); no matching property falls back to `string`.
//   - property road (`.value =`, `className`): the property's own type, strict.
//   - SVG attributes: uniform `string | number` (the DOM properties are
//     readonly `SVGAnimated*` objects describing the live value).
//   - `class`/`className`: clsx vocabulary MINUS `number`, which __clsx
//     silently drops.
//   - `style`: lib.dom's CSSStyleProperties less the live object's members,
//     values raw: the runtime appends no unit, so a number passes only on
//     unitless properties and as 0.
//   - `data-*`/`aria-*`: template keys, `string | number | boolean`; any
//     suffix is legal by design, so a misspelled `aria-labl` passes.
//
// An attribute has ONE spelling, as src/dom.js stores it (HTML lowercase,
// SVG verbatim). The camelCase DOM property (CAMEL) only locates the VALUE
// type: `maxLength:` is no attribute name and rejects with TS2345,
// re-worded at publish (src/emit/face.js unknownAttrMessage).

import { isIdentifierName } from '../ident.js';
import { attributeNamesFor, GLOBAL_ATTRS, SVG_ATTRS, SVG_TAGS, HTML_TAGS } from '../dom.js';

// The attribute→property bridge for the guarded value lookup: keys are what
// an author writes, values are where the type comes from. `for` → `htmlFor`
// is the one rename rather than a case fold.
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

// What __clsx flattens, EXCEPT number, which it drops silently.
export const CLASS_VALUE_DECL =
  'type __RipClassValue = string | boolean | null | undefined | Record<string, boolean | null | undefined> | __RipClassValue[];';

// The runtime's own admission for `slot` (renderSlot: a Node as-is, any other
// non-null value through String()). The editor scrubs the name to `Children`
// and the doc rides the alias for the hover. `Node` goes through globalThis
// because the alias lives in the author's module, which may declare its own.
export const CHILDREN_DECL =
  '/** What a component projects through `slot`: the DOM its parent built for it — an element, a fragment, or a text node — or a value rendered as text. */\n' +
  'type __RipChildren = globalThis.Node | string | number | boolean | null;';

// The `__clsx` signature for the runtime-destructure types assertion
// (RUNTIME_TABLE `types`); it types every merged `class:` value in the face.
export const CLSX_TYPE = '(...args: (__RipClassValue | __RipClassValue[])[]) => string';

// __RipAV is the ATTRIBUTE road; __RipProp the PROPERTY road, whose `any`
// fallback for a missing property makes no claim, unlike `never`.
const HELPER_DECLS =
  "type __RipAV<E, P extends PropertyKey, F = string> = E extends Record<P, infer V> ? V | string : F;\n" +
  'type __RipProp<E, P extends PropertyKey> = E extends Record<P, infer V> ? V : any;';

// The properties CSS reads as a bare number. The runtime writes values as
// given, so on any other a non-zero number is a declaration the browser drops.
export const UNITLESS = [
  'animationIterationCount', 'aspectRatio', 'borderImageOutset', 'borderImageSlice', 'borderImageWidth',
  'columnCount', 'columns', 'flex', 'flexGrow', 'flexShrink', 'fontWeight',
  'gridArea', 'gridColumn', 'gridColumnEnd', 'gridColumnStart', 'gridRow', 'gridRowEnd', 'gridRowStart',
  'lineHeight', 'opacity', 'order', 'orphans', 'scale', 'tabSize', 'widows', 'zIndex', 'zoom',
  'fillOpacity', 'floodOpacity', 'stopOpacity', 'strokeDasharray', 'strokeDashoffset', 'strokeMiterlimit', 'strokeOpacity', 'strokeWidth',
  'webkitLineClamp',
];
const unitlessUnion = UNITLESS.map((name) => `'${name}'`).join(' | ');
// An inline style as an object: lib.dom's CSSStyleProperties less
// CSSStyleDeclarationBase (the live object's own members, cssText and kin),
// camelCased, plus `--custom` keys. The face names the alias (shown as `CSSProperties`); the declaration
// road spells the same type inline.
const cssPropertiesBody = (unitless) =>
  `{ [K in Exclude<keyof CSSStyleProperties, keyof CSSStyleDeclarationBase>]?: K extends ${unitless} ? string | number : string | 0 } & { [k: \`--\${string}\`]: string | number }`;
export const CSS_PROPERTIES_DECL =
  `type __RipUnitless = ${unitlessUnion};\n` +
  '/** An inline style as an object: CSS property names, camelCased, plus `--custom` properties. Values are written as given — no unit is appended — so a number is admitted only where CSS reads one bare: the unitless properties, and 0 anywhere. */\n' +
  `type __RipCSSProperties = ${cssPropertiesBody('__RipUnitless')};`;
export const CSS_PROPERTIES_TEXT = `(${cssPropertiesBody(unitlessUnion)})`;
export const STYLE_TYPE = '__RipCSSProperties | string';
// Includes the null/undefined absence the style road removes on.
export const STYLE_FN_TYPE = '(el: object, value: __RipCSSProperties | string | null | undefined) => void';

export const CLASS_TYPE = '__RipClassValue | __RipClassValue[]';
const TEMPLATE_ROWS =
  '  [k: `data-${string}`]: string | number | boolean;\n' +
  '  [k: `aria-${string}`]: string | number | boolean;';

const keyText = (name) => (isIdentifierName(name) ? name : `'${name}'`);

// Dual-namespace tags (a, script, style, title) carry distinct surfaces per namespace.
export const attrValsName = (tag, svg) => `__RipAttrVals_${svg ? 'svg_' : ''}${tag}`;
export const elSurfaceName = (tag, svg) => `__RipEl_${svg ? 'svg_' : ''}${tag}`;
export const hostText = (tag, svg) =>
  `${svg ? 'SVGElementTagNameMap' : 'HTMLElementTagNameMap'}['${tag}']`;

// A tag is surfaceable only when it is a string in the namespace's tag set.
export const surfaceableTag = (tag, svg) =>
  typeof tag === 'string' && (svg ? SVG_TAGS.has(tag) : HTML_TAGS.has(tag));

// One HTML attribute member: the attribute's own spelling, valued through
// its DOM property (lib.dom carries no `readonly`, only `readOnly`). The
// bridge names the TYPE and never a key, so the surface cannot drift from
// the bare validator.
function htmlMemberRows(attr, host) {
  const prop = CAMEL[attr] ?? attr;
  const value = attr === 'class' ? CLASS_TYPE : attr === 'style' ? STYLE_TYPE : `__RipAV<${host}, '${prop}'>`;
  return [`  ${keyText(attr)}: ${value};`];
}

// The HTML GLOBAL base; value lookups guard against HTMLElement, where
// globals live.
function globalAttrValsDecl() {
  const rows = [];
  for (const attr of GLOBAL_ATTRS) rows.push(...htmlMemberRows(attr, 'HTMLElement'));
  return `interface __RipGlobalAttrVals {\n${rows.join('\n')}\n${TEMPLATE_ROWS}\n}`;
}

// class and style are excepted from the uniform `string | number`: both roads
// write through the runtime, on either namespace.
function svgAttrValsDecl() {
  const rows = [];
  for (const attr of new Set([...GLOBAL_ATTRS, ...SVG_ATTRS])) {
    rows.push(`  ${keyText(attr)}: ${attr === 'class' ? CLASS_TYPE : attr === 'style' ? STYLE_TYPE : 'string | number'};`);
  }
  return `interface __RipSvgAttrVals {\n${rows.join('\n')}\n${TEMPLATE_ROWS}\n}`;
}

// The members `attributeNamesFor` adds BEYOND the shared base; a
// dual-namespace SVG tag's HTML-side extras are valued as SVG.
function attrValsDecl(tag, svg) {
  const base = svg ? '__RipSvgAttrVals' : '__RipGlobalAttrVals';
  const baseNames = svg ? new Set([...GLOBAL_ATTRS, ...SVG_ATTRS]) : GLOBAL_ATTRS;
  const rows = [];
  for (const attr of attributeNamesFor(tag)) {
    if (baseNames.has(attr)) continue;
    if (svg) rows.push(`  ${keyText(attr)}: ${attr === 'class' ? CLASS_TYPE : attr === 'style' ? STYLE_TYPE : 'string | number'};`);
    else rows.push(...htmlMemberRows(attr, hostText(tag, svg)));
  }
  const body = rows.length ? `\n${rows.join('\n')}\n` : '';
  return `interface ${attrValsName(tag, svg)} extends ${base} {${body}}`;
}

// One tag's receiver surface: only the members the lowering touches through
// the cast, so an emitter regression reaching any other draws TS2339 instead
// of passing through a broad interface. addEventListener has the typed
// event-map overload (event intersected with the HOST as target/
// currentTarget) plus a string overload for custom events, since an explicit
// `@name:` binding is never gated on the vocabulary (src/dom.js).
function elSurfaceDecl(tag, svg) {
  const vals = attrValsName(tag, svg);
  const host = hostText(tag, svg);
  const keys = `keyof ${vals} & string`;
  const rows = [
    `  setAttribute<A extends ${keys}>(name: A, value: ${vals}[A]): void;`,
    `  toggleAttribute(name: ${keys}, force?: boolean): boolean;`,
    `  removeAttribute(name: ${keys}): void;`,
    `  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (e: HTMLElementEventMap[K] & { target: ${host}; currentTarget: ${host} }) => unknown, options?: boolean | AddEventListenerOptions): void;`,
    '  addEventListener(type: string, listener: (e: any) => unknown, options?: boolean | AddEventListenerOptions): void;',
  ];
  if (!svg) rows.push(`  className: ${CLASS_TYPE};`);
  for (const prop of ['value', 'checked', 'innerHTML', 'textContent', 'innerText']) {
    rows.push(`  ${prop}: __RipProp<${host}, '${prop}'>;`);
  }
  return `interface ${elSurfaceName(tag, svg)} {\n${rows.join('\n')}\n}`;
}

// The generated block for one module's used surfaces; `used` is an
// iterable of `{ tag, svg }`, deduplicated here. `needsClassValue` forces
// the __RipClassValue alias even with no surfaces, since the __clsx types
// assertion references it wherever the components runtime delivers inline.
export function domSurfaceDecls(used, { needsClassValue = false, needsCssProperties = false, needsRefCell = false, needsChildren = false, extra = [] } = {}) {
  const surfaces = new Map();
  for (const { tag, svg } of used) {
    if (surfaceableTag(tag, svg)) surfaces.set(`${svg ? 'svg:' : ''}${tag}`, { tag, svg: Boolean(svg) });
  }
  const parts = [];
  if (surfaces.size > 0 || needsClassValue) parts.push(CLASS_VALUE_DECL);
  if (needsChildren) parts.push(CHILDREN_DECL);
  // Every HTML surface and every rest alias carries a `style` member.
  if (needsCssProperties || [...surfaces.values()].some((s) => !s.svg) || extra.length > 0) parts.push(CSS_PROPERTIES_DECL);
  for (const line of extra) parts.push(line);
  if (surfaces.size > 0) {
    parts.push(HELPER_DECLS);
    const anyHtml = [...surfaces.values()].some((s) => !s.svg);
    const anySvg = [...surfaces.values()].some((s) => s.svg);
    if (anyHtml) parts.push(globalAttrValsDecl());
    if (anySvg) parts.push(svgAttrValsDecl());
    for (const { tag, svg } of surfaces.values()) {
      parts.push(attrValsDecl(tag, svg), elSurfaceDecl(tag, svg));
    }
  }
  if (needsRefCell) parts.push(REF_CELL_DECLS);
  return parts.length ? `\n${parts.join('\n')}\n` : '';
}

// The ref-cell admission, a nominal element-type test. A cell passes when:
//   1. it is `any` (unannotated) or exactly `null` (the `el := null` idiom);
//   2. the tag's EXACT element type is one of V's constituents (a rich
//      sibling extracts to never); or
//   3. NonNullable<V> IS a recognized base element type (the exact
//      `__RipEqEl` test; a plain extends would readmit every sibling) AND
//      the tag's element derives from it. Member-less interfaces
//      (HTMLSpanElement) are type-identical to their base and admit AS it
//      (dom-typing-pins.test.js pins the boundary).
// A rejected cell draws TS2345 on the user's own binding name. Teardown
// writes null, so a NON-nullable cell is never admitted (`null extends V`).
const REF_CELL_DECLS = [
  'type __RipEqEl<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;',
  'type __RipBaseEl<T> = __RipEqEl<T, EventTarget> extends true ? true : __RipEqEl<T, Node> extends true ? true : __RipEqEl<T, Element> extends true ? true : __RipEqEl<T, HTMLElement> extends true ? true : __RipEqEl<T, SVGElement> extends true ? true : __RipEqEl<T, HTMLMediaElement> extends true ? true : __RipEqEl<T, SVGGraphicsElement> extends true ? true : false;',
  'type __RipRefOk<V, E> = 0 extends (1 & V) ? unknown : [V] extends [null] ? unknown : null extends V ? ([E] extends [Extract<NonNullable<V>, E>] ? unknown : __RipBaseEl<NonNullable<V>> extends true ? ([E] extends [NonNullable<V>] ? unknown : never) : never) : never;',
  "declare function __ripRefCell<K extends keyof HTMLElementTagNameMap, V>(tag: K, cell: { value: V } & __RipRefOk<V, HTMLElementTagNameMap[K]>): { value: HTMLElementTagNameMap[K] | null };",
  "declare function __ripRefCellSvg<K extends keyof SVGElementTagNameMap, V>(tag: K, cell: { value: V } & __RipRefOk<V, SVGElementTagNameMap[K]>): { value: SVGElementTagNameMap[K] | null };",
].join('\n');
