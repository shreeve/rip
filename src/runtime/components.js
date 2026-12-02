// The component runtime — the class components compile onto,
// the component stack, context, and the render-DSL helpers.
//
//   __Component               - the base class (props/mount/unmount;
//                               an explicit `children:` prop rides the
//                               constructor and a body projection lands
//                               through _setChildren, built under the
//                               instance; `__bind_x__` keys carry
//                               shared containers for declared props,
//                               and `static __extends` opens the rest
//                               seam — undeclared props collect into the
//                               reactive `rest` view and forward onto
//                               the inherited element; `asChild: true`
//                               there makes the projected element the
//                               inherited element)
//   __pushComponent(c)        - make c the current component; returns prev
//   __popComponent(prev)      - restore the previous component
//   setContext(key, value)    - provide a context value on the current
//                               component (init-time only)
//   getContext(Provider, key) - read a context value from the nearest
//                               ancestor instance of Provider; a miss
//                               REJECTS loudly (hasContext is the
//                               optional-use probe)
//   hasContext(Provider, key) - does such an ancestor answer the key?
//   __gateBind(self, index)   - computed last-good app-data binding
//                               (resolves the renderer's captured
//                               source through __gateMetadata)
//   __hmrRegistry             - id → { definition, instances }
//   __hmrRegisterDefinition(c)- record/replace a component definition
//   __hmrClassify(old, next)  - 'patch' | 'migrate' | 'remount'
//   __hmrInitDiff(old, next)  - `:=` slots whose compiled initializer changed
//   __hmrPreserveState(a, b)  - copy intersecting __hmrSig.state .value
//                               (a slot whose initializer changed keeps
//                               the new instance's value)
//   __hmrPatch(inst, NewCtor) - prototype swap + _hmrRerender; changed
//                               initializers re-run on the instance
//   __hmrSnapshotUi()         - focus/selection/scroll snapshot
//   __hmrRestoreUi(snap)      - restore a snapshot
//   __clsx(...args)           - flatten strings/arrays/objects to a
//                               class string
//   __lis(arr)                - longest increasing subsequence indices
//   __reconcile(...)          - keyed-LIS list reconciliation over
//                               block handles
//
// The block-handle contract (what __reconcile drives and the render layer's
// render-factory emission produces):
//   c()                    - create the block's nodes, detached
//   m(parent, anchor)      - mount: insert the nodes before anchor
//   p(ctx, item, i, ...outer) - patch the block for a new item/index
//   d(detaching)           - destroy; remove the nodes from the DOM
//                            when detaching is true (false means an
//                            ancestor is coming down whole)
//   _first                 - the block's FIRST node: the anchor
//                            __reconcile inserts and moves against
//                            (phase 3a's insertion point, phase 4's
//                            LIS move walk); a getter when the first
//                            root is a loop's anchor (its first row)
//   _s                     - the static flag: a block with no
//                            item-dependent parts; __reconcile skips
//                            p() on it entirely
//   __transition(el, name, dir, done) - CSS enter/leave transition with
//                               injected presets
//   __handleComponentError(e, c) - walk the parent chain to the nearest
//                               onError boundary; rethrow past the root
//   __hostOf(inst, event)     - the inherited element a parent's
//                               `@event:` listens on; a component with
//                               no host REJECTS (a callback prop is
//                               the channel)
//   __mountChild(self, name, ...) / __setupChild(inst, node, name, block)
//                             - a render site's child, create and setup
//   __prop(name, fn)          - a reactive child prop's value, inside a
//                               __mountChild construction
//   __reportChildFailure(name, e) - the report for a child the construct
//                               site contained (no boundary took its
//                               error); prints and continues unless a
//                               host swapped the reporter
//
// Host-facing (exported, never delivered — a program does not spell it):
//   __setChildFailureReporter(fn) - swap that reporter; returns the
//                               previous one. A reporter that throws
//                               fails the enclosing mount, which is how
//                               a host that cannot show a hole (a
//                               terminal) makes the failure loud.
//   __detach(node)            - remove a node from the DOM, tolerant of
//                               fragments and detached nodes
//   __heldSlot(children)      - the node a slot under a conditional
//                               projects; a fragment detaches whole
//
// Ownership: every instance holds a NON-NESTED owner frame from the
// reactive runtime's seam; __effect disposers created during _init /
// _create / _setup / hooks land on it, and unmount disposes it.
// Cross-component teardown is the _children unmount cascade, never
// frame nesting (a child component's lifetime is not its construction
// scope's). Render-block factories (render emission) hold NESTED
// frames instead, so block teardown rides the component structurally
// — on EVERY run: an effect restores its creation-time owner around
// each run body, so blocks a reconcile builds during a RE-run land on
// the owning frame with no explicit push at the factory site.
//
// The component stack is module state: exactly one copy exists per
// process per path, so parent chains and context walks span every
// consumer in the process. `document` is referenced only inside
// methods — importing this module DOM-free is legal; mounting without
// a DOM throws JavaScript's own ReferenceError.
//
// Delivery: this file is BOTH the shared module toolchain paths
// import and the body standalone output inlines once (IIFE-wrapped,
// fused into one IIFE with the reactive runtime's body — the import
// line below strips exactly as export lines do). It compiles
// inject-free by construction.
//
// Process-wide sentinel: two standalone copies meeting in one process
// would hold separate component stacks — a child constructed through
// one copy could never see a parent pushed through the other, so
// context and error boundaries would silently break. Loading a second
// copy therefore rejects LOUDLY with instructions.

import { __batch, __state, __computed, __effect, __seedEffect, __ownerFrame, __pushOwner, __popOwner, __detachRef, __untracked } from './reactive.js';

const __RIP_COMPONENTS_SENTINEL = Symbol.for('rip.runtime.components');
if (globalThis[__RIP_COMPONENTS_SENTINEL]) {
  throw new Error(
    'two copies of the Rip component runtime loaded in one process — components from different ' +
    'copies cannot see each other (separate component stacks: context, parent chains, and error ' +
    'boundaries silently break across copies). Run .rip sources through the rip CLI/loader (one ' +
    'shared runtime module per process), or load only one standalone-compiled file per process.',
  );
}
globalThis[__RIP_COMPONENTS_SENTINEL] = true;

let __currentComponent = null;
const __GATE_CONSTRUCTION_BRAND = {};
let __pendingGateConstruction = null;
const __gateMetadata = new WeakMap();
let __gateConstructorClaimed = false;

// Process-wide HMR registry: compiler-emitted __hmrId → living definition
// and instances. Entries exist only when a constructor carries __hmrId.
const __hmrRegistry = new Map();

function __hmrSameNames(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// A definition's compiler-emitted HMR id, or null for a production class.
function __hmrIdOf(ctor) {
  const id = ctor?.__hmrId;
  return typeof id === 'string' && id ? id : null;
}

function __hmrEntries() {
  return [...__hmrRegistry.entries()];
}

function __hmrRegisterDefinition(ctor) {
  const id = __hmrIdOf(ctor);
  if (id === null) return undefined;
  let entry = __hmrRegistry.get(id);
  if (!entry) {
    entry = { definition: ctor, instances: new Set() };
    __hmrRegistry.set(id, entry);
  } else {
    entry.definition = ctor;
  }
  return entry;
}

function __hmrRegisterInstance(instance) {
  __hmrRegisterDefinition(instance?.constructor)?.instances.add(instance);
}

function __hmrUnregisterInstance(instance) {
  __hmrRegistry.get(__hmrIdOf(instance?.constructor))?.instances.delete(instance);
}

// Signature tiers from compiler-emitted __hmrSig arrays (never from
// scanning generated method tables).
function __hmrClassify(oldCtor, newCtor) {
  const a = oldCtor?.__hmrSig;
  const b = newCtor?.__hmrSig;
  if (!a || !b) return 'remount';
  if (!__hmrSameNames(a.props, b.props) || a.gates !== b.gates || a.extends !== b.extends) {
    return 'remount';
  }
  if (!__hmrSameNames(a.state, b.state) || !__hmrSameNames(a.computed, b.computed)) {
    return 'migrate';
  }
  return 'patch';
}

// Named-state migrate diff — kept / added / removed (orphaned) slots.
function __hmrMigrateDiff(oldSig, newSig) {
  const prev = Array.isArray(oldSig?.state) ? oldSig.state : [];
  const next = Array.isArray(newSig?.state) ? newSig.state : [];
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const kept = next.filter(name => prevSet.has(name));
  const added = next.filter(name => !prevSet.has(name));
  const removed = prev.filter(name => !nextSet.has(name));
  return { kept, added, removed };
}

// `:=` slots both signatures declare whose compiled initializer differs,
// in the new signature's declaration order. A slot that gained or lost
// its initializer is not among them: there is no prior text to differ
// from, or nothing left to run.
function __hmrInitDiff(oldSig, newSig) {
  const prev = oldSig?.inits ?? {};
  const next = newSig?.inits ?? {};
  return Object.keys(next).filter((name) => Object.hasOwn(prev, name) && prev[name] !== next[name]);
}

// Thin HMR tooling seam: CustomEvent on window + a ring buffer tests can
// read. Never required for correctness.
const __hmrEventLog = [];
const __HMR_EVENT_CAP = 64;

function __hmrEmit(type, detail = {}) {
  const event = { type, at: Date.now(), ...detail };
  __hmrEventLog.push(event);
  if (__hmrEventLog.length > __HMR_EVENT_CAP) __hmrEventLog.shift();
  // Event log + rip:hmr CustomEvent are the seams. No console traffic —
  // suite runs and headless boots must stay quiet; tooling reads __hmrEvents.
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('rip:hmr', { detail: event }));
    } catch { /* non-DOM hosts */ }
  }
  return event;
}

function __hmrEvents() {
  return __hmrEventLog.slice();
}

function __hmrPreserveState(oldInstance, newInstance) {
  const oldSig = oldInstance?.constructor?.__hmrSig;
  const newSig = newInstance?.constructor?.__hmrSig;
  const retained = oldSig?.state;
  const nextNames = newSig?.state;
  const diff = __hmrMigrateDiff(oldSig, newSig);
  if (!Array.isArray(retained) || !Array.isArray(nextNames)) {
    __hmrEmit('migrate', { id: newInstance?.constructor?.__hmrId ?? null, ...diff, copied: [], reset: [] });
    return { ...diff, copied: [], reset: [] };
  }
  const keep = new Set(retained);
  // The new instance's `_init` already ran a changed initializer; the
  // old value must not overwrite it.
  const reset = __hmrInitDiff(oldSig, newSig);
  const skip = new Set(reset);
  const copied = [];
  for (const name of nextNames) {
    if (!keep.has(name) || skip.has(name)) continue;
    const prev = oldInstance[name];
    const next = newInstance[name];
    if (
      prev != null && next != null &&
      typeof prev === 'object' && typeof next === 'object' &&
      'value' in prev && 'value' in next
    ) {
      next.value = prev.value;
      copied.push(name);
    }
  }
  const id = newInstance?.constructor?.__hmrId ?? oldInstance?.constructor?.__hmrId ?? null;
  __hmrEmit('migrate', { id, ...diff, copied, reset });
  return { ...diff, copied, reset };
}

// Focus survives a refresh by LOCATOR, never by node identity: the
// refresh replaces the focused element, so the snapshot records how to
// find its successor in the rebuilt tree — the element's id when it has
// one, else its element path down from document.body — together with
// the identity the successor must carry (tag, name, type, placeholder,
// aria-label, and the value the focused element held). Identity is what
// keeps a restore from landing on a different field of the same kind
// when the edit inserted or removed an element ahead of the focused one.
const __HMR_IDENTITY_PROPS = ['name', 'type', 'placeholder'];

function __hmrIdentityOf(el) {
  const prop = (key) => (typeof el[key] === 'string' && el[key] ? el[key] : null);
  const identity = { tag: el.tagName ?? null };
  for (const key of __HMR_IDENTITY_PROPS) identity[key] = prop(key);
  identity.label = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : null;
  identity.value = typeof el.value === 'string' ? el.value : null;
  return identity;
}

function __hmrSameIdentity(el, identity, withValue) {
  if (!el || !identity) return false;
  const candidate = __hmrIdentityOf(el);
  for (const key of ['tag', ...__HMR_IDENTITY_PROPS, 'label']) {
    if (candidate[key] !== identity[key]) return false;
  }
  return !withValue || identity.value == null || candidate.value === identity.value;
}

function __hmrLocateActive(el) {
  const identity = __hmrIdentityOf(el);
  const id = typeof el.id === 'string' && el.id ? el.id : null;
  const path = [];
  let node = el;
  while (node && node !== document.body) {
    const parent = node.parentElement ?? node.parentNode ?? null;
    if (!parent || !parent.children) return { identity, id, path: null };
    path.unshift(Array.prototype.indexOf.call(parent.children, node));
    node = parent;
  }
  return { identity, id, path: node === document.body ? path : null };
}

// The successor: the still-connected element itself; else the element
// with the same id when it carries the same identity; else the element
// at the recorded path when it carries the same identity and value; else
// the one sibling at that level that does — and nothing when that is
// ambiguous, because a wrong field is worse than a lost caret.
function __hmrResolveActive(snap) {
  const el = snap.active;
  if (el && el.isConnected !== false && typeof document.contains === 'function' && document.contains(el)) return el;
  const locator = snap.locator;
  if (!locator) return null;
  if (locator.id && typeof document.getElementById === 'function') {
    const byId = document.getElementById(locator.id);
    if (__hmrSameIdentity(byId, locator.identity, false)) return byId;
  }
  if (!Array.isArray(locator.path) || locator.path.length === 0) return null;
  let parent = document.body;
  for (const index of locator.path.slice(0, -1)) {
    parent = parent?.children?.[index] ?? null;
    if (!parent) return null;
  }
  const siblings = Array.from(parent.children ?? []);
  const atPath = siblings[locator.path[locator.path.length - 1]] ?? null;
  if (__hmrSameIdentity(atPath, locator.identity, true)) return atPath;
  const matching = siblings.filter((node) => __hmrSameIdentity(node, locator.identity, true));
  return matching.length === 1 ? matching[0] : null;
}

function __hmrSnapshotUi() {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  const focused = active && active !== document.body && active !== document.documentElement ? active : null;
  let selection = null;
  if (focused && typeof focused.selectionStart === 'number') {
    selection = { start: focused.selectionStart, end: focused.selectionEnd, direction: focused.selectionDirection };
  }
  return {
    active: focused,
    locator: focused ? __hmrLocateActive(focused) : null,
    selection,
    scrollX: typeof window !== 'undefined' ? window.scrollX : 0,
    scrollY: typeof window !== 'undefined' ? window.scrollY : 0,
  };
}

function __hmrRestoreUi(snap) {
  if (!snap || typeof document === 'undefined') return;
  if (typeof window !== 'undefined') window.scrollTo(snap.scrollX ?? 0, snap.scrollY ?? 0);
  const el = __hmrResolveActive(snap);
  if (!el || typeof el.focus !== 'function') return;
  try {
    // The scroll position was just restored; focusing must not move it.
    el.focus({ preventScroll: true });
    if (snap.selection && typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(snap.selection.start, snap.selection.end, snap.selection.direction ?? 'none');
    }
  } catch { /* focus/selection can reject on non-focusable nodes */ }
}

// Move a living instance onto a replacement definition: prototype,
// constructor, and the registry entry it lives under.
function __hmrSwapDefinition(instance, NewCtor) {
  __hmrUnregisterInstance(instance);
  instance._hmrResetPending = __hmrInitDiff(instance.constructor?.__hmrSig, NewCtor.__hmrSig);
  Object.setPrototypeOf(instance, NewCtor.prototype);
  Object.defineProperty(instance, 'constructor', {
    value: NewCtor, writable: true, configurable: true,
  });
  __hmrRegisterDefinition(NewCtor)?.instances.add(instance);
}

function __hmrPatch(instance, NewCtor) {
  if (!instance || !NewCtor) {
    throw new Error('__hmrPatch requires a living instance and a replacement constructor');
  }
  const oldId = instance.constructor?.__hmrId;
  __hmrSwapDefinition(instance, NewCtor);
  instance._hmrRerender();
  __hmrEmit('patch', { id: NewCtor.__hmrId ?? oldId ?? null, reset: instance._hmrReset ?? [] });
  return instance;
}

// The shape of a child's construction site: the prop keys it passes,
// bind channels included. Two constructions with the same definition
// and the same shape are the same child as far as a rebuilt parent can
// tell without a key.
function __hmrPropKeys(props) {
  return Object.keys(props).sort().join(',');
}

// A rebuilt parent constructs its children again. A construction that
// matches exactly one of the parent's released children — same
// definition, same prop keys, a signature the patch tier accepts —
// answers that living instance, released and wired to the new props,
// so its `:=` state and `_init` members survive the parent's refresh.
// Two released children matching the same construction is ambiguous
// and constructs fresh: a wrong instance is worse than a fresh one.
function __hmrAdopt(ctor, props) {
  // A construction inside a projection is registered by the projection's
  // owner, so the owner's pool is where its released twin waits.
  const host = __currentComponent?._projectionOwner ?? __currentComponent;
  const pool = host?._hmrOrphans;
  if (!pool || pool.length === 0) return null;
  const id = ctor.__hmrId;
  if (typeof id !== 'string') return null;
  const keys = __hmrPropKeys(props);
  let match = null;
  for (const orphan of pool) {
    if (orphan._state !== 'mounted' || orphan.constructor.__hmrId !== id || orphan._hmrPropKeys !== keys) continue;
    if (match) return null;
    match = orphan;
  }
  if (!match || __hmrClassify(match.constructor, ctor) !== 'patch') return null;
  pool.splice(pool.indexOf(match), 1);
  if (match.constructor !== ctor) __hmrSwapDefinition(match, ctor);
  match._hmrRelease();
  try {
    match._hmrApplyProps(props);
  } catch (error) {
    // The construction site reports it, as it would any construction
    // failure; the released instance must not linger half-built.
    match._teardown({ state: 'failed', hooks: false, removeDOM: true });
    throw error;
  }
  // Rebinding waits for _mountCreate: the parent assigns the rebuilt
  // projection between construction and mount, and refreshed computeds
  // must see it.
  match._hmrRebindPending = true;
  return match;
}

// The private app renderer claims the construction capability exactly
// once at module initialization. The compiler never delivers this name,
// and no supported package surface re-exports the returned closure.
function __claimGateConstructor() {
  if (__gateConstructorClaimed) {
    throw new Error('[Rip] the render-gate construction capability is already claimed');
  }
  __gateConstructorClaimed = true;
  return (Component, metadata) => {
    const previous = __pendingGateConstruction;
    __pendingGateConstruction = {
      brand: __GATE_CONSTRUCTION_BRAND,
      component: Component,
      gates: metadata.gates,
      parent: metadata.parent ?? null,
      // Route fields the emitter lowers to `this.stash` / `this.router` /
      // `this.params` / `this.query` — assigned in the constructor
      // before `_init`, so member initializers can read them. This name
      // set is co-owned by AMBIENT_FIELDS in src/ts/components.js: the
      // face declares what is injected here, and a name added on one
      // side alone desyncs the type surface from the runtime.
      stash: metadata.stash ?? null,
      router: metadata.router ?? null,
      used: false,
    };
    try {
      return new Component({});
    } finally {
      __pendingGateConstruction = previous;
    }
  };
}

// Remove a node from the DOM, tolerant of what it actually is. A
// DocumentFragment is emptied the moment it is inserted: a multi-root
// component's _root owns nothing to remove (its real top-level nodes
// are tracked on the instance as _nodes and removed there), and a held
// slot's fragment takes back its run, its markers and all between them.
// A detached node (parentNode null) is a harmless no-op.
// A removal fires listeners on the node it removes (a focused field's
// focusout), inside whatever effect is detaching it, so they run
// untracked: a read in one subscribes nothing.
function __detach(node) {
  if (!node) return;
  if (node.nodeType === 11) {
    const start = node._slotStart;
    if (!start?.parentNode || start.parentNode === node) return;
    __untracked(() => {
      for (let n = start, next; n; n = next) {
        next = n === node._slotEnd ? null : n.nextSibling;
        node.appendChild(n);
      }
    });
    return;
  }
  __untracked(() => {
    if (typeof node.remove === 'function') node.remove();
    else if (node.parentNode) node.parentNode.removeChild(node);
  });
}

// The node a `slot` under a conditional projects, which comes and goes
// with its branch. Several root children, or a block's anchor, arrive as
// one DocumentFragment, which empties into the DOM when inserted, and a
// block among them places and replaces its content beside its anchor
// after that. So the run gains a marker at each end: __detach moves the
// markers and everything between them back into the fragment, whatever
// the blocks placed meanwhile, and the next insert restores the same
// nodes with their state.
function __heldSlot(children) {
  if (!(children instanceof Node)) return children != null ? document.createTextNode(String(children)) : document.createComment('');
  if (children.nodeType === 11 && !children._slotStart) {
    children._slotStart = children.insertBefore(document.createComment(''), children.childNodes[0] ?? null);
    children._slotEnd = children.appendChild(document.createComment(''));
  }
  return children;
}

function __pushComponent(component) {
  // The component stack tracks the currently-active scope. Parent
  // assignment happens ONCE — on the first push that has a non-self
  // predecessor. Later pushes (mount, hooks, factory re-entry)
  // preserve the existing chain: without the set-once guard, a
  // re-push with no enclosing component would overwrite the
  // construction-time parent and silently break cross-layer context.
  const prev = __currentComponent;
  if (component && component._parent == null && prev && prev !== component) {
    component._parent = prev;
  }
  __currentComponent = component;
  return prev;
}

function __popComponent(prev) {
  __currentComponent = prev;
}

function setContext(key, value) {
  if (!__currentComponent) throw new Error('setContext must be called during component initialization');
  if (!__currentComponent._context) __currentComponent._context = new Map();
  __currentComponent._context.set(key, value);
}

// A context read names its provider: the nearest ancestor that is an
// instance of `provider` answers the key from what it set, and nothing
// else on the walk is consulted, so a nearer component that set the same
// key is passed over. The read is LOUD on a miss, which is detectable
// right here: returning undefined manufactures a distant `.value`
// TypeError (or a silently rendered undefined) at the consumer.
// hasContext is the optional-use probe. The value comes back as it was
// set: for a compiled offer, the state container an accept reads and
// writes.
function __findContext(fn, provider, key) {
  // A read by key alone names no provider, and `instanceof` against a
  // value that is not callable throws a TypeError that names neither the
  // read nor what was passed.
  if (typeof provider !== 'function') {
    throw new Error(key === undefined
      ? `${fn}: a context read names its provider — ${fn}(Provider, ${JSON.stringify(provider)})`
      : `${fn}: the provider named for ${JSON.stringify(key)} is not a component`);
  }
  // A hot swap re-points a living instance at its definition's next
  // class, one instance at a time, so mid-round a part's fresh instance
  // can name the new class while the provider above it still wears the
  // old one. The two share the compiler's `__hmrId`, HMR's own word for
  // the same definition; a production class carries none.
  const hmrId = typeof provider.__hmrId === 'string' ? provider.__hmrId : null;
  let component = __currentComponent;
  // Cycle guard: a corrupted _parent chain must not hang the lookup.
  const visited = new Set();
  while (component && !visited.has(component)) {
    visited.add(component);
    if (component instanceof provider || (hmrId !== null && component.constructor?.__hmrId === hmrId)) {
      return component._context !== undefined && component._context.has(key)
        ? { found: true, value: component._context.get(key) }
        : { found: false, provider: component };
    }
    component = component._parent;
  }
  return { found: false, provider: null };
}

function getContext(provider, key) {
  const hit = __findContext('getContext', provider, key);
  if (hit.found) return hit.value;
  const name = provider.name || 'the provider';
  throw new Error(hit.provider !== null
    ? `getContext: ${name} offers no ${JSON.stringify(key)}`
    : `getContext: no ${name} above this component — render one around it, or probe with hasContext(${name}, ${JSON.stringify(key)}) where absence is legal`);
}

function hasContext(provider, key) {
  return __findContext('hasContext', provider, key).found;
}

function __clsx(...args) {
  let out = '';
  for (const arg of args) {
    if (!arg) continue;
    if (typeof arg === 'string') { out && (out += ' '); out += arg; }
    else if (typeof arg === 'object') {
      if (Array.isArray(arg)) { const v = __clsx(...arg); v && (out && (out += ' '), out += v); }
      else for (const k in arg) if (arg[k]) { out && (out += ' '); out += k; }
    }
  }
  return out;
}

function __lis(arr) {
  const n = arr.length;
  if (n === 0) return [];
  const tails = [], indices = [], prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (arr[i] === -1) continue;
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < arr[i]) lo = mid + 1; else hi = mid;
    }
    tails[lo] = arr[i];
    indices[lo] = i;
    if (lo > 0) prev[i] = indices[lo - 1];
  }
  const result = [];
  let k = indices[tails.length - 1];
  for (let i = tails.length - 1; i >= 0; i--) { result.push(k); k = prev[k]; }
  result.reverse();
  return result;
}

// One reconcile is one batch. Patching a row re-arms its child props, and
// a flush there would run effects still queued for rows not yet patched,
// against their old items (a keyed reorder mounting a branch for a row's
// previous data). So nothing flushes inside it: what a row's child writes
// while the reconcile runs (a prop push, its own `mounted` write) takes
// effect when the reconcile ends, as inside any batch.
function __reconcile(anchor, state, items, ctx, factory, keyFn, ...outer) {
  // The anchor is the comment the list's create phase placed; a list
  // whose create phase never ran has none, and reconciling against
  // nothing is a contract violation, not a list with no parent.
  if (anchor == null) {
    throw new Error('__reconcile: no anchor — the list\'s create phase never placed one');
  }
  const parent = anchor.parentNode;
  if (parent) __batch(() => __reconcileRows(parent, anchor, state, items, ctx, factory, keyFn, outer));
}

function __reconcileRows(parent, anchor, state, items, ctx, factory, keyFn, outer) {
  const oldKeys = state.keys;
  const oldItems = state.items || [];
  const oldBlocks = state.blocks;
  const oldLen = oldKeys.length;
  const newLen = items.length;
  const newBlocks = new Array(newLen);
  const hasKeyFn = keyFn != null;
  const newKeys = hasKeyFn ? items.map((item, i) => keyFn(item, i)) : items;

  // Explicit keys are row identities: two rows sharing one is a
  // contradiction the reconciler cannot honor (which block is whose?)
  // — reject loudly rather than corrupt (the plain key map silently
  // overwrites, stranding the overwritten block in the DOM). Identity keying (keyFn null) is
  // exempt: equal items ARE legal duplicate rows, handled by the
  // phase-4 index queues below.
  if (hasKeyFn) {
    const seen = new Set();
    for (const k of newKeys) {
      if (seen.has(k)) {
        throw new Error(
          `__reconcile: duplicate key ${JSON.stringify(String(k))} — keyed rows need unique keys ` +
          '(the key function must be injective over the items)',
        );
      }
      seen.add(k);
    }
  }

  // Phase 1: prefix scan — skip p() ONLY when key AND item identity
  // match. With a custom keyFn, a stable key can be reused across
  // different item references (the user replaced an item object with
  // a same-id, different-fields one); skipping p() there would leave
  // the block displaying stale data. Reference identity guards this.
  let start = 0;
  const minLen = oldLen < newLen ? oldLen : newLen;
  while (start < minLen && oldKeys[start] === newKeys[start]) {
    if (oldItems[start] !== items[start]) {
      const block = oldBlocks[start];
      if (!block._s) block.p(ctx, items[start], start, ...outer);
    }
    newBlocks[start] = oldBlocks[start];
    start++;
  }

  // Phase 2: suffix scan — call p() (index may differ)
  let oldEnd = oldLen - 1;
  let newEnd = newLen - 1;
  while (oldEnd >= start && newEnd >= start && oldKeys[oldEnd] === newKeys[newEnd]) {
    const block = oldBlocks[oldEnd];
    if (!block._s) block.p(ctx, items[newEnd], newEnd, ...outer);
    newBlocks[newEnd] = block;
    oldEnd--;
    newEnd--;
  }

  // Remove old blocks in the middle that aren't in the new set
  if (start > newEnd) {
    for (let i = start; i <= oldEnd; i++) oldBlocks[i].d(true);
  } else if (start > oldEnd) {
    // Phase 3a: pure insertion — batch via DocumentFragment
    const next = newEnd + 1 < newLen ? newBlocks[newEnd + 1]._first : anchor;
    const frag = document.createDocumentFragment();
    for (let i = start; i <= newEnd; i++) {
      const block = factory(ctx, items[i], i, ...outer);
      block.c();
      block.m(frag, null);
      if (!block._s) block.p(ctx, items[i], i, ...outer);
      newBlocks[i] = block;
    }
    parent.insertBefore(frag, next);
  } else {
    // Phase 4: general case — temp map + LIS. Each key holds its
    // index QUEUE: identity keying admits duplicate keys (equal items
    // are distinct rows), and a plain map would overwrite — the
    // overwritten block neither reused nor destroyed, a stale node
    // stranded in the DOM. Queued, every old block is reused at most
    // once and the leftovers destroy.
    const oldKeyIdx = new Map();
    for (let i = start; i <= oldEnd; i++) {
      const k = oldKeys[i];
      const q = oldKeyIdx.get(k);
      if (q) q.push(i); else oldKeyIdx.set(k, [i]);
    }

    const seq = new Array(newEnd - start + 1);
    for (let i = start; i <= newEnd; i++) {
      const key = newKeys[i];
      const q = oldKeyIdx.get(key);
      if (q && q.length) {
        const oldIdx = q.shift();
        if (q.length === 0) oldKeyIdx.delete(key);
        seq[i - start] = oldIdx - start;
        const block = oldBlocks[oldIdx];
        if (!block._s) block.p(ctx, items[i], i, ...outer);
        newBlocks[i] = block;
      } else {
        seq[i - start] = -1;
        const block = factory(ctx, items[i], i, ...outer);
        block.c();
        if (!block._s) block.p(ctx, items[i], i, ...outer);
        newBlocks[i] = block;
      }
    }

    for (const q of oldKeyIdx.values()) {
      for (const idx of q) oldBlocks[idx].d(true);
    }

    const lis = __lis(seq);
    const lisSet = new Set(lis);
    let next = newEnd + 1 < newLen ? newBlocks[newEnd + 1]._first : anchor;
    for (let i = newEnd; i >= start; i--) {
      const block = newBlocks[i];
      if (!lisSet.has(i - start)) {
        block.m(parent, next);
      }
      next = block._first;
    }
  }

  state.keys = hasKeyFn ? newKeys : items.slice();
  state.items = items.slice();
  state.blocks = newBlocks;
}

let __cssInjected = false;
function __transitionCSS() {
  if (__cssInjected) return;
  __cssInjected = true;
  const s = document.createElement('style');
  s.textContent = [
    '.fade-enter-active,.fade-leave-active{transition:opacity .2s ease}',
    '.fade-enter-from,.fade-leave-to{opacity:0}',
    '.slide-enter-active,.slide-leave-active{transition:opacity .2s ease,transform .2s ease}',
    '.slide-enter-from{opacity:0;transform:translateY(-8px)}',
    '.slide-leave-to{opacity:0;transform:translateY(8px)}',
    '.scale-enter-active,.scale-leave-active{transition:opacity .2s ease,transform .2s ease}',
    '.scale-enter-from,.scale-leave-to{opacity:0;transform:scale(.95)}',
    '.blur-enter-active,.blur-leave-active{transition:opacity .2s ease,filter .2s ease}',
    '.blur-enter-from,.blur-leave-to{opacity:0;filter:blur(4px)}',
    '.fly-enter-active,.fly-leave-active{transition:opacity .2s ease,transform .2s ease}',
    '.fly-enter-from{opacity:0;transform:translateY(-20px)}',
    '.fly-leave-to{opacity:0;transform:translateY(20px)}',
  ].join('');
  document.head.appendChild(s);
}

function __transition(el, name, dir, done) {
  __transitionCSS();
  const cl = el.classList;
  const from = name + '-' + dir + '-from';
  const active = name + '-' + dir + '-active';
  const to = name + '-' + dir + '-to';
  let completed = false;
  let timer = null;
  cl.add(from, active);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      cl.remove(from);
      cl.add(to);
      const end = (event) => {
        if (completed || (event && event.target !== el)) return;
        completed = true;
        clearTimeout(timer);
        el.removeEventListener('transitionend', end);
        el.removeEventListener('transitioncancel', end);
        cl.remove(active, to);
        if (done) done();
      };
      el.addEventListener('transitionend', end);
      // An interrupted transition fires transitioncancel, never
      // transitionend — without this, the leaving node strands in the
      // DOM and the listener leaks.
      el.addEventListener('transitioncancel', end);
      // And a name with no matching CSS fires neither: complete on a
      // computed-duration fallback (50ms grace past the longest
      // duration+delay; zero when styles are unreadable or absent).
      let ms = 0;
      try {
        const cs = getComputedStyle(el);
        const longest = (v) => Math.max(0, ...String(v).split(',')
          .map((s) => (parseFloat(s) || 0) * (/ms\s*$/.test(s.trim()) ? 1 : 1000)));
        ms = longest(cs.transitionDuration) + longest(cs.transitionDelay);
      } catch {}
      timer = setTimeout(() => end(), ms + 50);
    });
  });
}

// The failure ENVELOPE a boundary receives: `name`, `message`, and the
// raw thrown value always; `status` when the throw carried one; the
// route fields only when the route layer filled them (a GateFailure
// passes through untouched — it already is the richer envelope).
// Co-owned with COMPONENT_FAILURE_TYPE in src/ts/components.js: the
// face declares exactly what this wrapper delivers.
function __componentFailure(error) {
  const name = error != null && typeof error === 'object' ? error.name : null;
  if (name === 'GateFailure' || name === 'ComponentFailure') return error;
  const failure = new Error(error != null && error.message !== undefined ? error.message : String(error));
  failure.name = 'ComponentFailure';
  const status = error != null ? (error.status ?? error.response?.status) : undefined;
  if (status !== undefined) failure.status = status;
  failure.error = error;
  return failure;
}

// A child whose error reached no `onError` boundary is contained at
// its construct site: the parent keeps its other children and a marker
// comment stands where the child would be. This is the report for it.
let __childFailureReporter = (name, error) => console.error(`[Rip] ${name} construction failed:`, error);

function __setChildFailureReporter(reporter) {
  const prev = __childFailureReporter;
  __childFailureReporter = reporter;
  return prev;
}

function __reportChildFailure(name, error) {
  __childFailureReporter(name, error);
}

// The report for a failure the runtime contains and continues past: a
// teardown step, a hook, an orphan's unmount.
function __report(label, error) {
  console.error(`[Rip] ${label} error:`, error);
}

// Runs fn with `component` current on the component stack and its frame
// current on the owner stack; both pop before a throw leaves.
function __inScope(component, fn) {
  const prevC = __pushComponent(component);
  const prevO = __pushOwner(component._frame);
  try {
    return fn();
  } finally {
    __popOwner(prevO);
    __popComponent(prevC);
  }
}

function __nameOf(ctor) {
  return ctor.name || 'component';
}

function __unknownProp(ctor, what, name) {
  return new Error(`${__nameOf(ctor)}: ${what} '${name}' — declared props are [${(ctor.__props ?? []).join(', ')}]`);
}

// A reactive child prop evaluates once at construction and once per
// change: `__prop` starts the prop's updater effect while `make` builds
// the props, and its first run's value is the constructor's. The effect
// tracks its own reads, never the block effect building the child, and
// stays on the construction-time owner (so a parent that fails before
// the child's setup frees it) until every `__setupChild` call arms it:
// adopted into the owner the setup runs under, it pushes each later
// evaluation through `_updateProp`. A value the effect evaluated again
// before arming is pushed when it arms; the constructed one never is,
// so a child's own write during setup stands.
let __propCells = null;   // the cells the construction in progress started

/**
 * @template T
 * @param {string} name
 * @param {() => T} fn
 * @returns {T}
 */
function __prop(name, fn) {
  const cell = { name, fn, inst: null, value: /** @type {T | undefined} */ (undefined), runs: 0, effect: null, push: null };
  cell.push = () => cell.inst._updateProp(name, cell.value);
  cell.effect = __seedEffect(() => __runProp(cell));
  (__propCells ??= []).push(cell);
  return /** @type {T} */ (cell.value);
}

// The push batches: the child's reactions flush when `_updateProp`
// returns (or when an enclosing batch, such as a reconcile, ends), not
// inside its write, so one write driving many updaters nests one short
// frame chain per updater (the stack holds thousands).
function __runProp(cell) {
  cell.value = cell.fn();
  if (cell.inst === null) cell.runs++;
  else __batch(cell.push);
}

function __freeProps(cells) {
  if (cells) for (const cell of cells) cell.effect.release();
}

// A block re-patching disposed the frame its updaters were adopted
// into, and its loop bindings moved: each cell starts a fresh updater,
// whose first run evaluates and pushes.
function __armProps(inst) {
  const cells = inst._propCells;
  if (inst._state !== 'mounted') return __freeProps(cells);
  try {
    for (const cell of cells) inst._propTarget(cell.name);
  } catch (error) {
    __freeProps(cells);
    throw error;
  }
  for (const cell of cells) {
    if (cell.inst !== null) {
      cell.effect = __seedEffect(() => __runProp(cell));
      continue;
    }
    cell.inst = inst;
    cell.effect.adopt();
    if (cell.runs > 1) __batch(cell.push);
  }
}

// `make` runs while `self` (or, inside a projection, the receiver `host`)
// is current, so prop expressions evaluate once, under the right parent,
// inside the containment. `kids` is a render block's array, else
// `self._children`; `own`, under `extends`, routes rest writes here.
/**
 * @template T
 * @param {() => T} make
 * @param {((receiver: T) => unknown) | null} [project]
 * @returns {[T | null, Node]}
 */
function __mountChild(self, name, make, kids, host, own, project) {
  // Absent is undefined: a null receiver throws here, outside the
  // containment, rather than mount the part under `self`.
  const prev = host === undefined ? __pushComponent(self) : host._beginProjection(self);
  // This construction's cells collect until `finally` restores the
  // outer list (a nested construction restores ours the same way); a
  // construction that does not stand frees them there.
  const outerCells = __propCells;
  __propCells = null;
  let stands = false;
  try {
    const inst = make();
    if (inst && inst._initFailed) return [null, document.createComment(`rip:child-init-failed: ${name}`)];
    // Unconditional: an instance HMR adopted may hold a previous construction's cells.
    inst._propCells = __propCells;
    if (project) {
      const token = inst._beginProjection(self);
      let children;
      try {
        children = project(inst);
      } finally {
        inst._endProjection(token);
      }
      inst._setChildren(children);
    }
    if (!inst._mountCreate()) return [null, document.createComment(`rip:child-error: ${name}`)];
    if (own) {
      self._inheritedInst = inst;
      self._inheritedOwn = new Set(own);
    }
    (kids ?? (self._children ||= [])).push(inst);
    stands = true;
    return [inst, inst._root];
  } catch (error) {
    __reportChildFailure(name, error);
    return [null, document.createComment(`rip:child-error: ${name}`)];
  } finally {
    if (!stands) __freeProps(__propCells);
    __propCells = outerCells;
    if (host === undefined) __popComponent(prev);
    else host._endProjection(prev);
  }
}

// Setup runs once; its node (the marker, should it fail) stands at the
// site, and a render `block` the child heads moves `_first` with it.
// Every call arms the child's reactive props (a block re-patching
// calls again).
function __setupChild(inst, node, name, block) {
  if (!inst) return node;
  if (inst._state === 'mounting') {
    node = inst._mountSetup(document.createComment(`rip:child-error: ${name}`));
    if (block) block._first = node;
  }
  if (inst._propCells) __armProps(inst);
  return node;
}

function __handleComponentError(error, component) {
  const failure = __componentFailure(error);
  let current = component;
  // Cycle guard: a corrupted _parent chain must not hang the walk.
  const visited = new Set();
  while (current && !visited.has(current)) {
    visited.add(current);
    // The hook is a class method; an instance's own `onError` is a prop
    // of that name (a callback the parent supplied) and is never a
    // boundary.
    const hook = Object.getPrototypeOf(current)?.onError;
    if (typeof hook === 'function') {
      try {
        __inScope(current, () => hook.call(current, failure, component));
        return;
      } catch (_) {
        // A throwing boundary declines this error; continue at its parent
        // with the original failure, both ownership stacks restored.
      }
    }
    current = current._parent;
  }
  throw error;
}

// The declared-props contract: a class states its
// prop names (`static __props`, generated by the component
// declaration's member model); the constructor validates every
// incoming key against that set and rejects unknowns loudly. The
// declared list itself validates ONCE per class: an
// underscore-prefixed name would collide with instance internals
// (_children, _parent, _frame, …) and a name the prototype chain
// already answers (mount, unmount, _init, a user method) would
// shadow machinery — both reject at first construction, naming the
// class and the name.
const __validatedProps = new WeakSet();
function __checkDeclaredProps(ctor, instance) {
  if (__validatedProps.has(ctor)) return;
  const declared = ctor.__props ?? [];
  if (!Array.isArray(declared)) {
    throw new Error(`${__nameOf(ctor)}: static __props must be an array of declared prop names`);
  }
  for (const name of declared) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error(`${__nameOf(ctor)}: static __props entries must be non-empty strings`);
    }
    if (name.startsWith('_')) {
      throw new Error(
        `${__nameOf(ctor)}: declared prop '${name}' collides with component internals — ` +
        'underscore-prefixed names are reserved for the runtime',
      );
    }
    if (name in instance) {
      throw new Error(
        `${__nameOf(ctor)}: declared prop '${name}' collides with a component member ` +
        `(a method or lifecycle slot already answers '${name}')`,
      );
    }
  }
  __validatedProps.add(ctor);
}

// A gate is a computed container over route-prefetched app data. It
// retains the last non-null value for the mounted instance: a source
// reset invalidates ordinary stash readers without tearing loaded data
// out from under an already-constructed route component.
function __gateBind(self, index) {
  const metadata = __gateMetadata.get(self);
  const binding = metadata?.gates?.[index];
  if (!binding?.cell) {
    throw new Error(
      `[Rip] render gate ${index} has no renderer-resolved source binding — ` +
      'gated components may only be constructed by rip/app createRenderer()',
    );
  }
  let last = binding.value;
  let prefetched = true;
  // The renderer moves a living page's query-keyed gate to a new cell by
  // swapping binding.cell once that cell has loaded, then calling this.
  const moved = __state(0);
  binding.retargeted = () => { prefetched = false; moved.value += 1; };
  return __computed(() => {
    moved.value;
    if (prefetched) {
      prefetched = false;
      // Track the source cell without traversing the addressed tail a
      // second time: the renderer already validated/captured that value.
      binding.cell.read();
      return last;
    }
    let value = binding.cell.read();
    for (const segment of binding.tail) {
      if (value == null) break;
      value = value[segment];
    }
    if (value != null) last = value;
    return last;
  });
}

// Last-applied style-object keys per element (the replacement diff).
const __styleKeys = new WeakMap();
// A `--custom` property is not a member of a CSSStyleDeclaration: the
// browser takes it only through setProperty. A host whose style is a
// plain bag (the email DOM) takes every key by assignment.
function __writeStyle(style, key, value) {
  if (key.startsWith('--') && typeof style.setProperty === 'function') {
    if (value == null || value === '') style.removeProperty(key);
    else style.setProperty(key, String(value));
  } else style[key] = value;
}
// The one style writer: a string is the attribute, an object is written
// by key and clears the keys the last object set (an assign alone would
// leave the old declarations active), null removes. A string or null
// write drops the replacement record, so keys set outside an object
// write are never wiped by a later one.
function __style(el, value) {
  const prevKeys = __styleKeys.get(el);
  if (value == null) { el.removeAttribute('style'); __styleKeys.delete(el); return; }
  if (typeof value !== 'object') { el.setAttribute('style', String(value)); __styleKeys.delete(el); return; }
  if (prevKeys) for (const k of prevKeys) { if (!(k in value)) __writeStyle(el.style, k, ''); }
  __styleKeys.set(el, Object.keys(value));
  for (const k of Object.keys(value)) __writeStyle(el.style, k, value[k]);
}

// The attributes whose presence is their value: src/dom.js's
// BOOLEAN_ATTRS, spelled here because an inlined runtime reaches no
// compiler module (test/ui/runtime-components.test.js holds the two in
// lockstep).
const __BOOLEAN_ATTRS = new Set([
  'disabled', 'hidden', 'readonly', 'required', 'checked', 'selected',
  'autofocus', 'autoplay', 'controls', 'loop', 'muted', 'multiple',
  'novalidate', 'open', 'reversed', 'defer', 'async', 'formnovalidate',
  'allowfullscreen', 'inert', 'ismap', 'nomodule', 'playsinline',
  'default', 'itemscope', 'alpha', 'shadowrootdelegatesfocus',
  'shadowrootclonable', 'shadowrootserializable',
]);

// `class` and `className` are one attribute: the rest map holds the
// caller's value under `class` whichever spelling passed it, and the
// view answers both spellings from that one key.
const __restKey = (key) => (key === 'className' ? 'class' : key);

// What `@rest` reads: the rest map with every shared container read
// through, so a read answers the value and tracks the container. The
// map itself keeps the containers — the forwarding roads bind to them.
const __restView = (rest) => new Proxy(rest, {
  get(map, key) {
    const held = map[typeof key === 'string' ? __restKey(key) : key];
    return held != null && typeof held === 'object' && typeof held.read === 'function' ? held.value : held;
  },
});

// The prop keys a construction passes, checked against the definition:
// `children` is the projection channel and always legal; `__bind_x__`
// carries the shared container the `<=>` channel passes for a DECLARED
// prop x (_init reads its props' __bind_x__ first), and an unknown bind name
// is loud even under `extends` — __bind_ keys never ride rest. Under
// `extends <tag>` an undeclared prop is a REST prop forwarded onto the
// inherited element; anywhere else it is an error. Answers the rest
// object, null when nothing rode it.
function __splitProps(ctor, props) {
  const declared = ctor.__props ?? [];
  const extendsTag = ctor.__extends ?? null;
  let rest = null;
  for (const key of Object.keys(props)) {
    if (key === 'children') continue;
    if (key.startsWith('__bind_') && key.endsWith('__')) {
      const bound = key.slice(7, -2);
      if (declared.includes(bound)) continue;
      throw __unknownProp(ctor, 'cannot bind unknown prop', bound);
    }
    if (declared.includes(key)) continue;
    if (extendsTag !== null) {
      (rest ??= {})[__restKey(key)] = props[key];
      continue;
    }
    throw __unknownProp(ctor, 'unknown prop', key);
  }
  return rest;
}

// `asChild` on an extends component: the projected element renders as
// the host. It rides the rest map so a component host forwards it to
// the part it constructs, and the part that binds a tag reads it here.
// The mode is fixed at construction: true or nothing, never a container.
function __asChildOf(ctor, rest) {
  const value = rest?.asChild;
  if (value == null || value === false) return false;
  if (value === true) return true;
  const shape = typeof value === 'object' && typeof value.read === 'function' ? 'a reactive value' : `${typeof value} ${String(value)}`;
  throw new Error(`${__nameOf(ctor)}: asChild takes true or nothing, fixed at construction — got ${shape}`);
}

// What `children` projects: the container's value when a declared
// `@children` holds one, else the node itself.
function __projected(children) {
  return children != null && typeof children === 'object' && typeof children.read === 'function' ? children.value : children;
}

function __describeProjection(node) {
  if (node == null) return 'nothing';
  if (node.nodeType === 3) return 'text';
  if (node.nodeType === 8) return 'a comment';
  if (node.nodeType === 11) return `a fragment of ${node.childNodes.length} nodes`;
  return typeof node === 'object' ? 'an object that is not a node' : `${typeof node} ${String(node)}`;
}

// Why an instance past 'new' cannot mount, by its state.
const __MOUNT_REFUSALS = {
  mounting: 'an instance whose mount is already in progress',
  mounted: 'an already-mounted instance — construct a new instance for another target',
  failed: 'a failed instance — its mount rolled back; construct a new instance',
  unmounted: 'an unmounted instance — its effects were disposed on unmount; construct a new instance',
};

class __Component {
  // A method read as a value (`names.map(format)`, `onPress: save`) is
  // this instance's function: one per name, calling through the instance
  // so it reaches the method the prototype holds at call time (an HMR
  // patch swaps the prototype), and the same function every read.
  _bound(name) {
    const cache = this._boundCache ??= Object.create(null);
    return cache[name] ??= (...args) => this[name](...args);
  }

  constructor(props = {}) {
    // A living child released by its parent's HMR refresh answers the
    // parent's construction in its place (a constructor returning an
    // object makes `new` yield that object).
    const adopted = __hmrAdopt(this.constructor, props);
    if (adopted) return adopted;
    this._state = 'new';
    // The component whose render block built this construction: it
    // registers the instance, its release pools it, and its rebuild
    // adopts it. Inside a projection that is the projection's owner,
    // not the receiver the parent chain runs through.
    this._owner = __currentComponent?._projectionOwner ?? __currentComponent ?? null;
    // Validate BEFORE any injection: the ambient assignments below put
    // `app`/`router`/`params`/`query` on the instance, and a declared
    // prop of the same name is supported shadowing (the emitter and
    // the type face both spell it) — checked after injection, the
    // verdict depended on whether the first-constructed instance
    // happened to carry the ambients.
    __checkDeclaredProps(this.constructor, this);
    const gates = this.constructor.__gates;
    const mount = __pendingGateConstruction;
    const rendererAuthorized =
      mount?.brand === __GATE_CONSTRUCTION_BRAND &&
      mount.component === this.constructor &&
      mount.used !== true;
    if (rendererAuthorized) mount.used = true;
    if (gates?.length && !rendererAuthorized) {
      throw new Error(
        '[Rip] component declares render gates (<~) and cannot be constructed directly or as an ' +
        'embedded child; render gates are honored only by rip/app createRenderer()',
      );
    }
    if (rendererAuthorized) {
      __gateMetadata.set(this, mount);
      if (mount.parent) this._parent = mount.parent;
      // Inject before `_init`: gated/route members read `@stash`,
      // `@router`, `@params`, and `@query` during construction.
      if (mount.stash != null) this.stash = mount.stash;
      if (mount.router != null) {
        this.router = mount.router;
        Object.defineProperty(this, 'params', {
          get: () => mount.router.params,
          configurable: true,
        });
        Object.defineProperty(this, 'query', {
          get: () => mount.router.query,
          configurable: true,
        });
      }
    }
    // Ambience: `@stash` and `@router` are how everything works, so every
    // component reaches them by default. Route-chain components got the
    // renderer's injection above; everything else falls back to the
    // live launch globals. `@params`/`@query` stay route-only — they
    // are navigation state, not app state.
    if (this.stash == null && globalThis.__ripStash != null) this.stash = globalThis.__ripStash;
    if (this.router == null && globalThis.__ripRouter != null) this.router = globalThis.__ripRouter;
    const rest = __splitProps(this.constructor, props);
    if ('children' in props) this.children = props.children;
    if (this.constructor.__hmrId) this._hmrPropKeys = __hmrPropKeys(props);
    if (this.constructor.__extends != null) {
      // The reactive rest view: reads (`@rest.disabled`) track through
      // `this.rest.value`; `_setRestProp` mutates and touches. Set
      // BEFORE _init so member initializers and effects can read it.
      this._rest = rest ?? {};
      this.rest = __state(__restView(this._rest));
      this._asChild = __asChildOf(this.constructor, this._rest);
    }
    // The instance's owner frame: NON-nested (cross-component
    // teardown is the _children cascade, never frame nesting), alive
    // from _init through unmount. Every __effect created inside
    // _init / _create / _setup / hooks registers its disposer here.
    this._frame = __ownerFrame({ nested: false });
    const prevC = __pushComponent(this);
    const prevO = __pushOwner(this._frame);
    try {
      this._init(props);
    } catch (e) {
      __popOwner(prevO);
      __popComponent(prevC);
      this._teardown({ state: 'failed', hooks: false, removeDOM: true });
      this._initFailed = true;
      __handleComponentError(e, this);
      return;
    }
    __popOwner(prevO);
    __popComponent(prevC);
    if (this.constructor.__hmrId) __hmrRegisterInstance(this);
  }
  // The base no-op takes the props the constructor passes (the
  // subclass override's signature — the face annotates it, and an
  // argument-less base would make every override an invalid
  // override, TS2416).
  _init(props) {}
  // Parts constructed inside the projection get this instance as their
  // parent and `owner` as their owner. Each part's own construction opens
  // the projection again, so the end restores what it found.
  _beginProjection(owner) {
    const token = { prev: __pushComponent(this), owner: this._projectionOwner ?? null };
    this._projectionOwner = owner;
    return token;
  }
  _endProjection(token) {
    this._projectionOwner = token.owner;
    __popComponent(token.prev);
  }
  // A declared reactive `children` prop already holds a container;
  // the projection goes into it, never over it.
  _setChildren(value) {
    // A bare comment is a block's anchor, or a component rooted at one,
    // which mounts its content beside itself and so needs a parent before
    // a slot places it: a fragment holds the two together until then.
    if (value?.nodeType === 8 && value.parentNode == null) {
      const home = document.createDocumentFragment();
      home.appendChild(value);
      value = home;
    }
    const current = this.children;
    if (current != null && typeof current === 'object' && typeof current.read === 'function' && 'value' in current) {
      current.value = value;
    } else {
      this.children = value;
    }
    if (this._asChild && this._state === 'mounted') this._rehost();
  }
  // Under `asChild` the host line reads the projected element in place
  // of a fresh tag, so every line after it writes there. Exactly one
  // element qualifies; a component child qualifies through its root.
  _adoptChild() {
    const child = __projected(this.children);
    if (child != null && child.nodeType === 1) return child;
    throw new Error(
      `${__nameOf(this.constructor)}: asChild renders the projected element as the host, so the body must ` +
      `be exactly one element — got ${__describeProjection(child)}`,
    );
  }
  // The view moves onto a new host: released as a patch releases it,
  // the DOM kept since the host's place is the child's, and rebuilt by
  // the ordinary create/setup path, which adopts the new element. A
  // part above that adopted this one's root rebinds in turn.
  _rehost() {
    const prev = this._inheritedEl;
    this._hmrRelease(false);
    if (!this._hmrRebind()) return;
    if (!this._mountCreate()) return;
    this._mountSetup();
    this._rehostAbove(prev);
  }
  _rehostAbove(prev) {
    const above = this._parent;
    if (prev == null || this._root === prev || !above?._asChild || above._state !== 'mounted' || above._inheritedEl !== prev) return;
    above._setChildren(this._root);
  }
  // The first-class prop updater: the child
  // emission's prop updaters call this instead of guessing at
  // member shapes. Rest routing under `extends` extends this seam.
  _updateProp(name, value) {
    if (this._state === 'failed' || this._state === 'unmounted') return;
    const member = this._propTarget(name);
    if (member === null) this._setRestProp(name, value);
    else member.value = value;
  }
  // What a parent's update of `name` writes: a signal-shaped member, or
  // null for an undeclared prop under `extends`, whose updates forward
  // onto the inherited element. A non-reactive member (or `asChild`) is
  // a declaration-level fact the update can never reach — loud, naming
  // the fix, and checked when the updater arms, before any change.
  _propTarget(name) {
    const declared = this.constructor.__props ?? [];
    if (!declared.includes(name)) {
      if (!this.constructor.__extends) throw __unknownProp(this.constructor, 'cannot update unknown prop', name);
      if (name === 'asChild') throw new Error(`${__nameOf(this.constructor)}: asChild is fixed at construction and takes no update`);
      return null;
    }
    const member = this[name];
    if (member && typeof member === 'object' && 'value' in member) return member;
    throw new Error(
      `${__nameOf(this.constructor)}: prop '${name}' is non-reactive — parent updates ` +
      `cannot reach it (declare it with ':=' to receive updates)`,
    );
  }
  // The `extends <tag>` rest machinery (generated output spells these
  // into every extends class; here they are the runtime's — the
  // emitted class carries only `static __extends` and the
  // `_inheritedEl` binding lines in _create). Bodies keep the fixed
  // application forks; the container cell is fixed at this root
  _setRestProp(key, value) {
    if (key.startsWith('__bind_')) return;
    if (this._state === 'failed' || this._state === 'unmounted') return;
    key = __restKey(key);
    this._rest || (this._rest = {});
    if (value == null) delete this._rest[key];
    else this._rest[key] = value;
    this.rest.touch();
    // The application runs under THIS instance's frame regardless of
    // the call path: an UPDATE-path call arrives from the parent's
    // updater effect with the PARENT's frame current, and a container
    // writer registered there would outlive the child and accumulate
    // one disposer per update on a long-lived parent. The push makes writer ownership a fact of the
    // instance, not of the caller.
    const tok = __pushOwner(this._frame);
    try {
      this._applyInheritedProp(this._inheritedInst ?? this._inheritedEl, key, value);
    } finally { __popOwner(tok); }
  }
  _applyRestToInheritedEl() {
    if (this._state === 'failed' || this._state === 'unmounted') return;
    if (!this._inheritedEl || !this._rest) return;
    for (const key in this._rest) this._applyInheritedProp(this._inheritedEl, key, this._rest[key]);
  }
  // The host line's style merged with the caller's, by key: the caller's
  // keys the line does not set ride alongside the line's, and a key both
  // set throws naming the part and the key, never resolved by
  // precedence. A string on either side, when both are set, has no keys
  // to merge by and is refused the same way. Runs inside the line's
  // style effect, so the read of the view re-runs it on every rest
  // write.
  _mergeRestStyle(own) {
    const rest = this.rest.value.style;
    if (rest == null) return own;
    if (own == null) return rest;
    const name = __nameOf(this.constructor);
    if (typeof own !== 'object' || typeof rest !== 'object') {
      throw new Error(`${name}: style merges by key, and a string style has none — the host line's style and the caller's must both be objects`);
    }
    for (const key of Object.keys(rest)) {
      if (Object.hasOwn(own, key)) {
        throw new Error(`${name}: style key '${key}' is set by the host line and by the caller — a shared key is refused, never resolved by precedence`);
      }
    }
    return { ...own, ...rest };
  }
  // The host is the inherited element, or under `extends <Component>`
  // the host instance the render constructed with rest spread into its
  // props. A key the host's own render line sets is the line's, on
  // either host: rest never writes it, at mount or on an update.
  _applyInheritedProp(host, key, value) {
    if (this._state === 'failed' || this._state === 'unmounted') return;
    if (!host || key === 'key' || key === 'ref' || key === 'children' || key === 'asChild' || key.startsWith('__bind_')) return;
    if (this._inheritedOwn?.has(key)) return;
    // Each key holds at most ONE live writer: overwriting or deleting
    // a rest key disposes the previous container writer FIRST — and
    // removes its dead disposer from the instance frame's list, so a
    // hot prop stays FLAT instead of growing one entry per update —
    // so a replaced or removed key's old container can never re-apply
    // (without the disposal, `_updateProp('disabled', null)` deletes
    // the rest key and a later write to the old container resurrects
    // the attribute).
    const prevWriter = this._restWriters?.[key];
    if (prevWriter) {
      prevWriter();
      if (this._frame) this._frame.remove(prevWriter);
      delete this._restWriters[key];
    }
    // A shared CONTAINER in rest (a bare reactive member at the call
    // site, the #135 sharing rule over an undeclared prop): apply its
    // LIVE value through an effect owned by THIS instance's frame on
    // every path — _create runs under the child protocol's push,
    // _setRestProp pushes it around this call — so the writer dies on
    // the CHILD's unmount, never the caller's; its disposer joins the
    // per-key writer map above. Assigning the raw signal object to
    // the DOM property would drop every later update — a reactive
    // value forwards through an effect, never by reference.
    if (value != null && typeof value === 'object' && typeof value.read === 'function') {
      (this._restWriters ??= {})[key] = __effect(() => { this._applyPlainInheritedProp(host, key, value.value); });
      return;
    }
    this._applyPlainInheritedProp(host, key, value);
  }
  _applyPlainInheritedProp(host, key, value) {
    if (typeof host._updateProp === 'function') {
      if (host._state === 'failed' || host._state === 'unmounted') return;
      host._updateProp(key, value);
      return;
    }
    const el = host;
    if (key[0] === '@') {
      const event = key.slice(1).split('.')[0];
      this._restHandlers || (this._restHandlers = {});
      const prev = this._restHandlers[key];
      if (prev) el.removeEventListener(event, prev);
      if (typeof value === 'function') {
        const next = (e) => __batch(() => value(e));
        this._restHandlers[key] = next;
        el.addEventListener(event, next);
      } else {
        delete this._restHandlers[key];
      }
      return;
    }
    if (key === 'class' || key === 'className') {
      if (el instanceof SVGElement) el.setAttribute('class', __clsx(value));
      else el.className = __clsx(value);
      return;
    }
    if (key === 'style') { __style(el, value); return; }
    // A forwarded value may change, so from here the writer takes the
    // road the render line takes for a REACTIVE value of the same key:
    // `value`, `checked`, and the text family are properties; a boolean
    // attribute is presence; every other key is an attribute whose
    // nullish value is its absence and whose `false` is the word, as
    // `aria-pressed` and `data-*` need it to be. (A line's FIXED `value`
    // or `checked` is the attribute, the form's reset default; a
    // forwarded one sets no default.)
    if (key === 'innerHTML' || key === 'textContent' || key === 'innerText' || key === 'value') {
      el[key] = value ?? '';
      return;
    }
    if (key === 'checked') { el.checked = !!value; return; }
    if (__BOOLEAN_ATTRS.has(key)) { el.toggleAttribute(key, !!value); return; }
    if (value == null) el.removeAttribute(key);
    else el.setAttribute(key, value);
  }
  _beginMount() {
    if (this._state === 'new') {
      this._state = 'mounting';
      return;
    }
    throw new Error(`${__nameOf(this.constructor)}: cannot mount ${__MOUNT_REFUSALS[this._state] ?? __MOUNT_REFUSALS.unmounted}`);
  }
  _mountCreate() {
    this._beginMount();
    if (this._hmrRebindPending) {
      this._hmrRebindPending = false;
      if (!this._hmrRebind()) return false;
    }
    const prevC = __pushComponent(this);
    const prevO = __pushOwner(this._frame);
    try {
      this._root = this._create();
    } catch (error) {
      __popOwner(prevO);
      __popComponent(prevC);
      this._failMount(error);
      return false;
    }
    __popOwner(prevO);
    __popComponent(prevC);
    return true;
  }
  _mountSetup(failurePlaceholder = null) {
    if (this._state !== 'mounting') return this._nodes?.[0] ?? this._root;
    const prevC = __pushComponent(this);
    const prevO = __pushOwner(this._frame);
    try {
      if (failurePlaceholder) {
        const first = this._nodes?.[0] ?? this._root;
        if (first?.parentNode) first.parentNode.insertBefore(failurePlaceholder, first);
      }
      if (this.beforeMount) this.beforeMount();
      if (this._setup) this._setup();
      if (this.mounted) this.mounted();
      this._state = 'mounted';
      __detach(failurePlaceholder);
      // Block children constructed by `_setup` adopt from the pool;
      // anything the rebuilt view did not claim goes now.
      this._hmrDrainOrphans();
    } catch (error) {
      __popOwner(prevO);
      __popComponent(prevC);
      this._failMount(error);
      return failurePlaceholder;
    }
    __popOwner(prevO);
    __popComponent(prevC);
    return this._nodes?.[0] ?? this._root;
  }
  _failMount(error) {
    this._teardown({ state: 'failed', hooks: false, removeDOM: true });
    __handleComponentError(error, this);
  }
  // The shared release body — owned children, the owner frame, rest
  // writers/handlers, ref cleanups — used by full teardown and the
  // HMR rebuild alike, so a cleanup step added here reaches both.
  // The differences (state, hooks, HMR unregistration, _target) stay
  // at the call sites; the DOM half is _detachDOM's, because
  // _teardown runs the unmounted hook between the two.
  _dispose(unmountChild) {
    if (this._children) {
      for (const child of this._children) {
        try { unmountChild(child); } catch (e) { __report('child teardown', e); }
      }
      this._children = null;
    }
    try { this._frame?.dispose(); } catch (e) { __report('owner disposal', e); }
    if (this._restWriters) {
      for (const writer of Object.values(this._restWriters)) {
        try { writer(); } catch (e) { __report('rest writer cleanup', e); }
      }
    }
    if (this._restHandlers && this._inheritedEl) {
      for (const [key, handler] of Object.entries(this._restHandlers)) {
        try { this._inheritedEl.removeEventListener(key.slice(1).split('.')[0], handler); }
        catch (e) { __report('rest handler cleanup', e); }
      }
    }
    if (this._refCleanups) {
      const cleanups = this._refCleanups;
      this._refCleanups = null;
      try {
        __batch(() => {
          for (const c of cleanups) {
            try { c(); } catch (e) { __report('ref cleanup', e); }
          }
        });
      } catch (e) { __report('ref cleanup batch flush', e); }
    }
    // Unconditional: a slot the branches above never entered (e.g. a
    // component that minted no cleanups) still reads null afterwards.
    this._children = null;
    this._refCleanups = null;
    this._restWriters = null;
    this._restHandlers = null;
  }
  _detachDOM(removeDOM) {
    if (removeDOM) {
      if (this._nodes) {
        for (const n of this._nodes) {
          try { __detach(n); } catch (e) { __report('DOM detach', e); }
        }
      } else {
        try { __detach(this._root); } catch (e) { __report('DOM detach', e); }
      }
    }
    this._root = null;
    this._nodes = null;
    this._inheritedEl = null;
    this._inheritedInst = null;
    this._inheritedOwn = null;
  }
  // Untracked throughout: the hooks and the DOM events a detach fires
  // run while the effect that swapped this view away is still current.
  _teardown({ state, hooks, removeDOM }) {
    if (this._state === 'failed' || this._state === 'unmounted') return;
    __untracked(() => this._teardownUntracked({ state, hooks, removeDOM }));
  }
  _teardownUntracked({ state, hooks, removeDOM }) {
    if (this.constructor.__hmrId) __hmrUnregisterInstance(this);
    this._state = state;
    this._hmrDrainOrphans();
    if (hooks) {
      try {
        if (this.beforeUnmount) this.beforeUnmount();
      } catch (e) { __report('beforeUnmount', e); }
    }
    this._dispose((child) => {
      if (hooks) child.unmount({ removeDOM });
      else child._teardown({
        state: child._state === 'mounted' ? 'unmounted' : 'failed',
        hooks: false,
        removeDOM: true,
      });
    });
    if (hooks) {
      try {
        if (this.unmounted) this.unmounted();
      } catch (e) { __report('unmounted', e); }
    }
    this._detachDOM(removeDOM);
    this._target = null;
  }
  // The release half of an HMR refresh: the view goes, the instance
  // and its `_init` state stay, and the instance is back at 'new' with
  // a fresh owner frame, ready for `_mountCreate`. The children the
  // view owned are not torn down: their unmount calls — from the
  // _children cascade, or from a block's destroy inside the frame
  // disposal — divert into the orphan pool while the release runs, so
  // the rebuilt view can adopt them (`__hmrAdopt`); whatever it does
  // not adopt drains once the rebuild settles.
  _hmrRelease(removeDOM = true) {
    __untracked(() => this._hmrReleaseUntracked(removeDOM));
  }
  _hmrReleaseUntracked(removeDOM) {
    try {
      if (this.beforeUnmount) this.beforeUnmount();
    } catch (e) { __report('beforeUnmount', e); }
    this._hmrOrphans = [];
    this._hmrReleasing = true;
    try {
      this._dispose((child) => child.unmount({ removeDOM: true }));
    } finally {
      this._hmrReleasing = false;
    }
    this._detachDOM(removeDOM);
    this._frame = __ownerFrame({ nested: false });
    this._state = 'new';
  }
  // Mirror constructor `_init` ownership: refresh computeds and rebind
  // body effects under the new owner before `_create`. Emitter-minted
  // `_hmrRefreshComputeds` / `_hmrBindEffects` (hmr builds only)
  // refresh derived closures and recreate body effects on the new
  // owner frame — the silent-wrong-math / dead-effect defect class.
  // False when the rebind failed and the instance was torn down.
  _hmrRebind() {
    this._hmrReset = [];
    try {
      __inScope(this, () => {
        if (typeof this._hmrRefreshComputeds === 'function') this._hmrRefreshComputeds();
        this._hmrApplyResets();
        if (typeof this._hmrBindEffects === 'function') this._hmrBindEffects();
      });
    } catch (e) {
      __report('hmr rebind', e);
      this._failMount(e);
      return false;
    }
    return true;
  }
  // A `:=` slot whose compiled initializer changed re-runs it on the
  // living instance, in declaration order: after the computeds refresh,
  // so a slot that reads a computed above it reads the new body, and
  // before the effects bind, so each new effect observes the value
  // once. Every other slot, and every `_init` member, keeps its value.
  // A public slot the construction site supplies keeps the parent's
  // value; the default is dead in that instance. An initializer that
  // yields a container cannot replace the slot in place, so it fails
  // the rebind.
  _hmrApplyResets() {
    const names = this._hmrResetPending ?? [];
    this._hmrResetPending = null;
    if (names.length === 0) return;
    const thunks = this.constructor.__hmrInit ?? {};
    const given = new Set(typeof this._hmrPropKeys === 'string' ? this._hmrPropKeys.split(',') : []);
    const props = new Set(this.constructor.__props ?? []);
    __batch(() => {
      for (const name of names) {
        if (props.has(name) && (given.has(name) || given.has(`__bind_${name}__`))) continue;
        const thunk = thunks[name];
        const slot = this[name];
        if (typeof thunk !== 'function' || slot == null || typeof slot !== 'object' || !('value' in slot)) continue;
        const value = thunk.call(this);
        if (value != null && typeof value === 'object' && typeof value.read === 'function') {
          throw new Error(`${__nameOf(this.constructor)}: the initializer of '${name}' yields a reactive container, which cannot replace the living slot`);
        }
        slot.value = value;
        this._hmrReset.push(name);
      }
    });
  }
  // An adopted child takes the rebuilt parent's props the way `_init`
  // read them: a container (a bind channel, or a bare reactive member
  // passed as a prop) is shared, a plain value writes the member's
  // container, `children` is the parent's freshly built projection,
  // and under `extends` the undeclared props become the rest view.
  _hmrApplyProps(props) {
    const rest = __splitProps(this.constructor, props);
    if ('children' in props) this.children = props.children;
    for (const name of this.constructor.__props ?? []) {
      const bindKey = `__bind_${name}__`;
      if (bindKey in props) {
        this[name] = props[bindKey];
        continue;
      }
      if (!(name in props)) continue;
      const value = props[name];
      if (value != null && typeof value === 'object' && typeof value.read === 'function') this[name] = value;
      else this._updateProp(name, value);
    }
    if (this.constructor.__extends != null) {
      this._rest = rest ?? {};
      this.rest.value = __restView(this._rest);
      this._asChild = __asChildOf(this.constructor, this._rest);
    }
  }
  _hmrDrainOrphans() {
    const orphans = this._hmrOrphans;
    if (!orphans) return;
    this._hmrOrphans = null;
    for (const orphan of orphans) {
      try { orphan.unmount({ removeDOM: true }); } catch (e) { __report('orphan teardown', e); }
    }
  }
  // Patch refresh: release the view, keep instance identity and
  // `_init` state, then rebuild DOM via `_create`/`_setup` without
  // re-running `_init`.
  _hmrRerender() {
    if (this._state !== 'mounted') {
      throw new Error(`${__nameOf(this.constructor)}: _hmrRerender requires a mounted instance`);
    }
    const target = this._target;
    const nodes = this._nodes;
    const first = nodes?.[0] ?? this._root;
    const insertParent = first?.parentNode ?? null;
    const insertBefore = nodes?.length
      ? nodes[nodes.length - 1].nextSibling
      : (this._root ? this._root.nextSibling : null);
    // An adopting part's root is the child's element: it stays where
    // the child put it, and the rebuild adopts it again in place.
    const keepsHost = this._asChild === true;

    this._hmrRelease(!keepsHost);
    if (!this._hmrRebind()) return this;

    if (typeof this._create !== 'function') {
      this._state = 'mounted';
      this._hmrDrainOrphans();
      return this;
    }
    if (!this._mountCreate()) return this;

    if (!keepsHost) try {
      // Resolve a CONNECTED parent. `mount()` often records a staging
      // DocumentFragment as `_target`; after the renderer commits that
      // fragment into #content, the fragment is empty and must not be
      // reused — patching into it leaves the UI invisible and the old
      // page slot looking like a remounted empty state.
      let parent = insertParent && insertParent.nodeType !== 11 ? insertParent : null;
      if (parent && parent.isConnected === false) parent = null;
      if (!parent && typeof target === 'string' && typeof document !== 'undefined') {
        parent = document.querySelector(target);
      } else if (!parent && target && target.nodeType !== 11 && target.isConnected !== false) {
        parent = target;
      } else if (!parent && typeof document !== 'undefined') {
        parent = document.querySelector('#content') || document.querySelector('#app');
      }
      if (parent) {
        const before = insertBefore &&
          (typeof parent.contains !== 'function' || parent.contains(insertBefore))
          ? insertBefore
          : null;
        if (this._nodes) {
          for (const n of this._nodes) parent.insertBefore(n, before);
        } else if (this._root) {
          parent.insertBefore(this._root, before);
        }
        this._target = parent.nodeType === 11 ? null : parent;
      }
    } catch (error) {
      this._failMount(error);
      return this;
    }

    this._mountSetup();
    this._rehostAbove(first);
    return this;
  }
  mount(target) {
    if (!this._mountCreate()) return this;
    try {
      if (typeof target === 'string') target = document.querySelector(target);
      this._target = target;
      if (this._root) target.appendChild(this._root);
    } catch (error) {
      this._failMount(error);
      return this;
    }
    this._mountSetup();
    return this;
  }
  unmount({ removeDOM = true } = {}) {
    if (this._state === 'failed' || this._state === 'unmounted') return;
    if (this._state === 'mounted' && this._owner?._hmrReleasing) {
      this._owner._hmrOrphans.push(this);
      return;
    }
    if (this._state === 'mounting') {
      throw new Error(`${__nameOf(this.constructor)}: cannot unmount while mounting`);
    }
    this._teardown({ state: 'unmounted', hooks: this._state === 'mounted', removeDOM });
  }
  static mount(target = 'body') {
    return new this().mount(target);
  }
}

// A parent's `@event:` on a child component is a DOM listener on the
// element the child inherits through `extends`: its own inherited
// element, or, for a child that extends a component, the element at
// the end of the chain of inherited instances. A child with no host has
// no element that means the event, so the binding rejects at the site
// naming the channel that does: a callback prop.
function __hostOf(inst, event) {
  if (inst.constructor.__extends != null) {
    let cur = inst;
    while (cur._inheritedInst) cur = cur._inheritedInst;
    if (cur._inheritedEl) return cur._inheritedEl;
  }
  const name = __nameOf(inst.constructor);
  const cap = event.charAt(0).toUpperCase() + event.slice(1);
  throw new Error(
    `${name}: @${event}: has no element to listen on — ${name} extends no tag. ` +
    `A child notifies its parent through a callback prop: declare \`@on${cap}?: () => void\` and call \`on${cap}?()\``,
  );
}

// The owner-seam names re-export here (beside their reactive home):
// the render layer's factory emission spells them in generated component output,
// so they ride the COMPONENTS delivered-name table — the reactive
// table (and every reactive-only program's injected bytes) stays
// untouched.
// Host globals: Array CustomEvent Date Error JSON Map Math Node Object Proxy SVGElement Set String Symbol WeakMap WeakSet clearTimeout console document getComputedStyle parseFloat requestAnimationFrame setTimeout window
export {
  __Component, __pushComponent, __popComponent, setContext, getContext, hasContext,
  __clsx, __style, __lis, __reconcile, __transition, __handleComponentError, __gateBind, __detach, __heldSlot,
  __mountChild, __setupChild, __prop, __reportChildFailure, __setChildFailureReporter, __hostOf,
  __ownerFrame, __pushOwner, __popOwner, __detachRef, __claimGateConstructor,
  __hmrRegistry, __hmrEntries, __hmrRegisterDefinition, __hmrClassify, __hmrMigrateDiff, __hmrInitDiff,
  __hmrPreserveState, __hmrEmit, __hmrEvents, __hmrPatch, __hmrSnapshotUi, __hmrRestoreUi,
};
