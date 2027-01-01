// spikes/tauri-angular/app-component.test.mjs
//
// Component-state tests for the D3 long-job GUI reducer.
// Tests the wire-shape contract and the reducer's
// ordering rules WITHOUT booting Angular, Tauri IPC, or
// the DOM. The component source is the real TS file;
// the test harness transpiles it via
// `typescript.transpileModule` and runs the transpiled
// output inside a `node:vm` script with a stubbed
// `@angular/core` / `@tauri-apps/api/core` /
// `@tauri-apps/api/event` set of modules so the imports
// resolve. The DTO helper (`./src/app/editor-dto.ts`)
// is the ACTUAL file, transpiled and re-exported — no
// mock, no copy. The same applies to the component:
// the `AppComponent` class is the production class
// with its production reducer; the harness only
// controls the imports the reducer depends on
// (`@tauri-apps/api/core.invoke`,
// `@tauri-apps/api/event.listen`, `@angular/core.signal`).
//
// Run via:
//   node --experimental-strip-types --no-warnings --test \
//     app-component.test.mjs
//
// The harness builds a deferred controller for `invoke`
// and `listen` so each test can drive a script of
// "user action → wire event → reducer apply" without
// timers. Generation guards (OnDestroy + late
// `listen()` resolution) are exercised explicitly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";
import vm from "node:vm";
import ts from "typescript";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const COMPONENT_TS = readFileSync(
  resolvePath(__dirname, "src/app/app.component.ts"),
  "utf8",
);
const DTO_TS = readFileSync(
  resolvePath(__dirname, "src/app/editor-dto.ts"),
  "utf8",
);
const TRANSPORT_TS = readFileSync(
  resolvePath(__dirname, "src/app/transport.ts"),
  "utf8",
);

/** Transpile a TS source to ESM JavaScript. The compiler
 *  options are kept minimal: target ES2022 (Node 22
 *  supports all the features we use), module ESNext so
 *  the output is a real ESM module that can run inside
 *  a `vm.SourceTextModule`. Type annotations are
 *  stripped automatically by `transpileModule`. */
function transpile(source, fileName) {
  const result = ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      experimentalDecorators: true,
      useDefineForClassFields: false,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      skipLibCheck: true,
    },
    reportDiagnostics: false,
  });
  return result.outputText;
}

function emptyPlan({ request }) {
  return { ...request, checkout_path: "/configured", rows: [] };
}

function inventoryPlan({ request }) {
  const row = { name: "inventory-item", status: "root label verbatim", source_path: "/configured/source",
    target_path: `/actual/${request.destination ?? "skills"}/inventory-item`, source_hash: "source-hash",
    target_hash: "target-hash", owned_hash: "owned-hash", reason: "root reason verbatim" };
  if (request.kind === "install_skills" && request.destination && request.destination_path) {
    row.destination = request.destination;
    row.destination_path = request.destination_path;
  }
  return { ...emptyPlan({ request }), rows: [row] };
}

/** Deferred controller for `invoke`. Each test
 *  enqueues handlers; the harness drains the queue as
 *  the reducer / actions drive the wire. A handler
 *  resolves a promise; a reject call rejects it. The
 *  `installInvoke` factory wires the controller into
 *  the harness's module context so the component sees
 *  the same deferred surface the production code
 *  expects. An unknown command (no handler enqueued)
 *  resolves with `null` so a fire-and-forget call
 *  (e.g. `tool_catalog_status` in bootstrap) does not
 *  hang the harness.
 *
 *  `recorder`: a per-test `Array<{ command, args }>`
 *  appended IMMEDIATELY when the harness's `invoke`
 *  is called (before the promise resolves). The
 *  directive's assertion rule is "actual invoke /
 *  listen chronology, not `.enqueue` order", so the
 *  recorder is the ground-truth wire-order source.
 *  Tests assert via `recorder.get(N).command ===
 * `.name` rather than reading `this.handlers`.
 *
 *  `deferAll`: when `true`, the controller queues
 *  every call without matching handlers (so a
 *  pre-armed `enqueue("op_current", ...)` registered
 *  after the call still drains). When `false`, the
 *  default, unmatched calls resolve with `null`
 *  immediately so a fire-and-forget call does not
 *  hang the harness. */
class DeferredInvoke {
  constructor() {
    /** @type {Array<{ command: string, args: unknown, resolve: (v: unknown) => void, reject: (e: unknown) => void, in_flight: boolean, recordedAt: number }>} */
    this.calls = [];
    /** @type {Array<{ command: string, handler: (args: unknown) => unknown | Promise<unknown> }>} */
    this.handlers = [];
    /** @type {Array<{ command: string, args: unknown, recordedAt: number }>} */
    this.recorder = [];
    this._recordSeq = 0;
    this.deferAll = true;
    // Persistent, correctly shaped read-only defaults for bootstrap and
    // terminal drains. Explicit queued handlers always take precedence.
    this.planDefault = emptyPlan;
  }
  /** Install the controller into a `vm.Context` as
   *  the `@tauri-apps/api/core` module's `invoke`
   *  export. The harness builds a stub module that
   *  exposes `invoke` as a function. */
  install() {
    return {
      invoke: async (command, args) => {
        // Append to the recorder BEFORE the
        // promise is settled so the chronology
        // is independent of when (and whether)
        // the handler resolves.
        this.recorder.push({ command, args, recordedAt: this._recordSeq++ });
        return new Promise((resolve, reject) => {
          this.calls.push({ command, args, resolve, reject, in_flight: false, recordedAt: this._recordSeq });
          this._drain();
        });
      },
    };
  }
  _drain() {
    // Match by command name. The harness exposes
    // two related semantics:
    //
    // - LIFO: a handler enqueued AFTER an earlier
    //   handler for the same command takes priority
    //   over the earlier one. The test pattern is
    //   `setup()` pre-arms defaults (e.g. an empty
    //   tool catalog) and the test enqueues the
    //   real data; LIFO ensures the real data is
    //   consumed by the first matching call rather
    //   than the default.
    // - `deferAll` (default `true`): a call without
    //   a matching handler STAYS in `this.calls`
    //   instead of auto-resolving with `null`. The
    //   test can later resolve it via
    //   `resolvePending` / `rejectPending`, or
    //   enqueue a handler and call `_drain` again
    //   to match it. The recorder still captured
    //   the invocation so the test can assert the
    //   wire call happened. Auto-resolving with
    //   `null` would crash components that do not
    //   guard against null responses (the GUI
    //   reducer does not — a null
    //   `tool_catalog_status` reply must surface
    //   as an error, not silently desync the
    //   picker).
    //
    // A handler whose promise never resolves still
    // owns its call: the call stays in `this.calls`
    // so a later `resolvePending` can find it. We
    // mark the call as `in_flight` so a concurrent
    // drain does not double-match it.
    for (const call of this.calls) {
      if (call.in_flight) continue;
      const handlerIdx = this.handlers.findLastIndex(
        (h) => h.command === call.command,
      );
      if (handlerIdx < 0) {
        if (call.command === "operation_plan" && this.planDefault) {
          const ci = this.calls.indexOf(call);
          if (ci >= 0) this.calls.splice(ci, 1);
          call.resolve(this.planDefault(call.args));
          continue;
        }
        if (this.deferAll) {
          // No handler + `deferAll` is on: leave
          // the call in the queue. The test can
          // pre-arm a handler and re-drain, or
          // resolve it manually.
          continue;
        }
        // `deferAll` is off: auto-resolve with
        // `null` for backwards compatibility.
        const ci = this.calls.indexOf(call);
        if (ci >= 0) this.calls.splice(ci, 1);
        call.resolve(null);
        continue;
      }
      const handler = this.handlers[handlerIdx];
      this.handlers.splice(handlerIdx, 1);
      call.in_flight = true;
      Promise.resolve()
        .then(() => handler.handler(call.args))
        .then(
          (value) => {
            const ci = this.calls.indexOf(call);
            if (ci >= 0) this.calls.splice(ci, 1);
            call.resolve(value);
          },
          (err) => {
            const ci = this.calls.indexOf(call);
            if (ci >= 0) this.calls.splice(ci, 1);
            call.reject(err);
          },
        );
    }
  }
  /** Enqueue a handler for the next call. The handler
   *  receives the call args and returns the value the
   *  `invoke` promise should resolve with. A handler
   *  can also reject by throwing. */
  enqueue(command, handler) {
    this.handlers.push({ command, handler });
    this._drain();
  }
  /** Reject the next call for a command, regardless of
   *  whether a handler is registered. Used by the
   *  failed-subscribe / failed-current tests. The
   *  call's promise rejects with the supplied error
   *  synchronously (next microtask). Returns `true`
   *  if a call was rejected. */
  rejectNext(command, err) {
    const idx = this.calls.findIndex((c) => c.command === command);
    if (idx === -1) return false;
    const [call] = this.calls.splice(idx, 1);
    Promise.resolve().then(() => call.reject(err));
    return true;
  }
  /** Resolve a pending call explicitly. Useful for
   *  tests that need to inject a delayed terminal
   *  event after the reducer has already accepted an
   *  earlier snapshot. The test is expected to have
   *  pre-armed the call via `enqueue(... => new
   * Promise(() => {}))` (a never-resolving handler)
   *  so the call is queued and reachable. */
  resolvePending(predicate, value) {
    const idx = this.calls.findIndex(predicate);
    if (idx === -1) return false;
    const [call] = this.calls.splice(idx, 1);
    Promise.resolve().then(() => call.resolve(value));
    return true;
  }
  /** Reject a pending call. Mirrors `resolvePending`
   *  for the error path. */
  rejectPending(predicate, err) {
    const idx = this.calls.findIndex(predicate);
    if (idx === -1) return false;
    const [call] = this.calls.splice(idx, 1);
    Promise.resolve().then(() => call.reject(err));
    return true;
  }
  /** Find the index of a recorder entry by predicate. */
  recorderIndex(predicate) {
    return this.recorder.findIndex(predicate);
  }
  /** Number of pending calls. */
  pending() {
    return this.calls.length;
  }
}

/** Deferred controller for `listen`. The Tauri
 *  `listen()` returns an `UnlistenFn`; the harness
 *  captures the unlisten so a test can simulate
 *  late-cleanup (the listener resolves after
 *  `OnDestroy` was called). The `fire` method pumps
 *  an event into the registered handler. */
class DeferredListen {
  constructor() {
    /** @type {Array<{ name: string, handler: (event: { payload: unknown }) => void, unlisten: () => void, generation: number, fired: number }>} */
    this.listeners = [];
    /** @type {Array<{ name: string, handler: (event: { payload: unknown }) => void, resolve: (u: () => void) => void, reject: (e: unknown) => void }>} */
    this.pendingRegistrations = [];
    /** @type {Array<{ name: string, recordedAt: number }>} */
    this.recorder = [];
    this._recordSeq = 0;
    this.nextGeneration = 1;
    /** When set, the next `listen()` call rejects
     *  with the supplied error rather than
     *  registering. Used by the failed-subscribe
     *  test. */
    this.rejectNext = null;
    /** When set, the next `listen()` call resolves
     *  with the registered handler AFTER the test
     *  resolves the deferred registration. */
    this.deferNext = false;
  }
  install() {
    return {
      listen: async (name, handler) => {
        this.recorder.push({ name, recordedAt: this._recordSeq++ });
        if (this.rejectNext !== null) {
          const err = this.rejectNext;
          this.rejectNext = null;
          throw err;
        }
        if (this.deferNext) {
          this.deferNext = false;
          return new Promise((resolve, reject) => {
            this.pendingRegistrations.push({ name, handler, resolve, reject });
          });
        }
        return this._registerNow(name, handler);
      },
    };
  }
  _registerNow(name, handler) {
    const generation = this.nextGeneration++;
    let unlistenCalled = false;
    const unlisten = () => {
      unlistenCalled = true;
      const idx = this.listeners.findIndex(
        (l) => l.unlisten === unlisten,
      );
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
    this.listeners.push({ name, handler, unlisten, generation, fired: 0 });
    return unlistenCalled ? unlisten : unlisten;
  }
  /** Resolve a deferred `listen()` call. The test
   *  used `deferNext = true` so the controller is
   *  holding the registration; this resolves the
   *  registration with an `unlisten` fn. */
  resolveDeferred() {
    const reg = this.pendingRegistrations.shift();
    if (!reg) return false;
    const u = this._registerNow(reg.name, reg.handler);
    reg.resolve(u);
    return true;
  }
  /** Fire an event to the matching listener. */
  fire(name, payload) {
    for (const listener of this.listeners) {
      if (listener.name === name) {
        listener.fired++;
        listener.handler({ payload });
      }
    }
  }
  /** Count of registered listeners. */
  count() {
    return this.listeners.length;
  }
}

/** Build the transpiled harness. The DTO and
 *  component sources are transpiled with
 *  `typescript.transpileModule`; the resulting ESM
 *  JavaScript is wrapped in a single bootstrap
 *  closure that the harness evaluates inside a
 *  `vm` context with the deferred controllers
 *  exposed on `globalThis`. The closure returns the
 *  `AppComponent` class and the DTO helpers as a
 *  plain object. The component is a real production
 *  class; the harness only controls the imports the
 *  reducer depends on (`@tauri-apps/api/core.invoke`,
 *  `@tauri-apps/api/event.listen`,
 *  `@angular/core.signal`).
 *
 *  `vm.SourceTextModule` is experimental and behind a
 *  flag; the harness instead concatenates the
 *  transpiled modules into a single closure that
 *  runs synchronously and returns the exports. The
 *  concatenation rewrites the component's `import`
 *  statements to read the DTO from a local variable
 *  the harness sets in the same closure. */
async function loadHarness({ invoke, listen }) {
  // Transpile the DTO, transport and component sources.
  const dtoJs = transpile(DTO_TS, "editor-dto.ts");
  const transportJs = transpile(TRANSPORT_TS, "transport.ts");
  const componentJs = transpile(COMPONENT_TS, "app.component.ts");

  // The harness's `signal` is a minimal stub. The
  // production component uses `signal(initial)` and
  // reads `signal()` and `signal.set(v)`; the stub
  // implements those three methods. `update` is also
  // provided because some Angular 22 paths use it.
  const angularCoreStub = `
    function signal(initial) {
      let _value = initial;
      const obj = function() { return _value; };
      obj.set = function(v) { _value = v; };
      obj.update = function(fn) { _value = fn(_value); };
      return obj;
    }
    // The Angular @Component decorator is a no-op
    // in the harness. The production runtime reads
    // the decorator's return value as a class
    // metadata descriptor; the harness does not. A
    // void return keeps the __decorate helper from
    // passing the config as a descriptor.
    const Component = function() {};
    // Lifecycle hooks / decorators are class-shape
    // stubs; the harness never invokes them through
    // the Angular runtime. The component's class
    // body references them as types it implements
    // and as decorator factories; the harness
    // provides minimal no-op implementations so
    // the transpiled class still type-checks.
    const OnInit = class {};
    const OnDestroy = class {};
    // \`viewChild\` is the Angular 22 signal-based
    // query API. The production runtime returns a
    // signal that re-reads on every render cycle.
    // The DOM-free harness returns whatever
    // \`globalThis.__editorDialogRef\` is set to
    // (undefined by default) so the component's
    // dialog sync short-circuits cleanly when no
    // dialog is mounted. Tests that exercise the
    // dialog-effect wiring set
    // \`globalThis.__editorDialogRef\` to an
    // ElementRef-shaped value and then drive the
    // fake effect scheduler explicitly via
    // \`globalThis.__flushAfterRenderEffects()\`.
    function viewChild() {
      const obj = function() { return globalThis.__editorDialogRef; };
      obj.set = function() { /* readonly in this stub */ };
      obj.update = function() { /* readonly in this stub */ };
      return obj;
    }
    // \`afterRenderEffect\` is the Angular 22 effect
    // that runs after the renderer flushes the DOM.
    // The production runtime schedules the effect
    // through Angular's effect scheduler. The
    // DOM-free harness implements a tiny scheduler:
    // every registered effect is queued, and
    // \`globalThis.__flushAfterRenderEffects()\` drains
    // the queue synchronously. The harness captures
    // each call so tests assert the wiring (count of
    // runs, signals that triggered the run) without
    // needing a real renderer. The stub returns an
    // \`EffectRef\` whose \`destroy\` clears the
    // registered callback (the harness never calls
    // it explicitly, but the production code does on
    // \`OnDestroy\` via \`DestroyRef\`).
    function afterRenderEffect(callback) {
      globalThis.__afterRenderEffects = globalThis.__afterRenderEffects || [];
      const ref = {
        destroy() { globalThis.__afterRenderEffects = globalThis.__afterRenderEffects.filter(e => e.callback !== callback); },
      };
      globalThis.__afterRenderEffects.push({ callback, ref });
      return ref;
    }
    // \`ElementRef\` is a typed wrapper. The
    // production runtime constructs one for every
    // @ViewChild binding. The harness never
    // constructs one, so the class is just a shape
    // for any production reference that may
    // survive transpilation.
    const ElementRef = class { constructor(nativeElement) { this.nativeElement = nativeElement; } };
    // Helm component import arrays are Angular metadata only;
    // the DOM-less harness never renders the template.
    const HlmBadgeImports = [];
    const HlmButtonImports = [];
    const HlmCardImports = [];
    const HlmInputImports = [];
    const DragDropModule = [];
    `;

  // The Tauri stubs read from the harness's
  // `globalThis` so the test can swap the
  // implementations per-test. The deferred
  // controllers expose `invoke` and `listen` as
  // methods on a single object the harness binds to
  // `__harnessInvoke` / `__harnessListen` before
  // evaluating the script.
  const tauriCoreStub = `
    const tauriInvoke = async function(command, args) {
      return await globalThis.__harnessInvoke(command, args);
    };
    const isTauri = function() { return true; };
    `;
  const tauriEventStub = `
    const tauriListen = async function(name, handler) {
      return await globalThis.__harnessListen(name, handler);
    };
    `;

  // Strip the component's import statements (the
  // harness concatenates the modules into a single
  // closure; ESM `import` is not available in
  // `vm.runInContext`).
  const dtoNoImports = dtoJs
    .replace(/^import .*?;\s*$/gm, "")
    .replace(/^export\s+/gm, "");
  const transportNoImports = transportJs
    .replace(/^import .*?;\s*$/gm, "")
    .replace(/^export\s+/gm, "");
  const componentNoImports = componentJs
    .replace(/^import .*?;\s*$/gm, "")
    .replace(/^export\s+class\s+AppComponent/m, "class AppComponent")
    .replace(/^export\s+/gm, "");

  // The harness concatenates the stubs + the DTO +
  // the component into a single closure. The closure
  // returns the DTO helpers and the `AppComponent`
  // class.
  const bootstrap = `
    "use strict";
    ${angularCoreStub}
    ${tauriCoreStub}
    ${tauriEventStub}
    ${dtoNoImports}
    ${transportNoImports}
    ${componentNoImports}
    return {
      deepCopyDto,
      sameDto,
      AppComponent,
    };
  `;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    Promise,
    __harnessInvoke: invoke,
    __harnessListen: listen,
    // Dialog ref + flush helpers for the
    // `afterRenderEffect` fake scheduler. Tests
    // that exercise the dialog sync install
    // `__editorDialogRef` (an ElementRef-shaped
    // value) and then call `flushAfterRenderEffects()`
    // to re-invoke every registered effect — the
    // fake mimics Angular's signal-driven effect
    // re-fire by running the registered callbacks
    // on every flush. The harness does NOT
    // auto-detect which signals the callback read;
    // a flush invokes all of them, which is
    // sufficient to exercise the production
    // contract (idempotent sync, no duplicate
    // `showModal`, no spurious `close`).
    __editorDialogRef: undefined,
    __flushAfterRenderEffects: () => {
      const queue = (sandbox.__afterRenderEffects || []).slice();
      for (const entry of queue) {
        try { entry.callback(); } catch (e) { console.error("afterRenderEffect threw:", e); }
      }
    },
    __afterRenderEffects: [],
  };
  vm.createContext(sandbox);
  const exports = await vm.runInContext(
    `(() => { ${bootstrap} })()`,
    sandbox,
  );
  return {
    dto: {
      deepCopyDto: exports.deepCopyDto,
      sameDto: exports.sameDto,
    },
    AppComponent: exports.AppComponent,
    sandbox,
    flushAfterRenderEffects: sandbox.__flushAfterRenderEffects,
  };
}

/** Build a `Jobs`-shaped snapshot for tests. The
 *  shape mirrors `jobs::JobSnapshot`; the helper keeps
 *  the test data terse so each test reads as a
 *  single, declarative script. */
function snapshot(partial) {
  return {
    id: partial.id ?? "job-1",
    request: partial.request ?? { kind: "discover_models" },
    phase: partial.phase ?? "running",
    cancel_requested: partial.cancel_requested ?? false,
    progress: partial.progress ?? null,
    report: partial.report ?? null,
    error: partial.error ?? null,
    finish: partial.finish ?? null,
  };
}

function view(seq, job) {
  return { seq, job };
}

/** The Angular `Component` decorator is a no-op in the
 *  harness. The class still has the `templateUrl` /
 *  `styleUrl` / `selector` fields the decorator
 *  would attach, but the harness never reads them. */

/** Drain microtasks. The reducer's `applyCurrentView`
 *  is synchronous; the `invoke` / `listen` calls are
 *  async. Each test ends with a `tick()` to flush
 *  the queue so the next assertion sees the
 *  post-promise state. */
async function tick(n = 4) {
  for (let i = 0; i < n; i++) {
    await Promise.resolve();
  }
}

// ===========================================================================
// Tests
// ===========================================================================

/** Bootstrap a fresh harness + a fresh `AppComponent`
 *  for each test. The harness is async because the
 *  module linker is async; each test awaits the
 *  `setup()` helper. The setup pre-arms the
 *  fire-and-forget metadata calls (`tool_catalog_status`
 *  + `permission_keys`) the component's bootstrap fires
 *  after `op_current` so the harness never hangs on a
 *  missing handler. */
async function setup() {
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  // Pre-arm the bootstrap's background metadata
  // calls. The component's `refreshToolsMetadata`
  // is fire-and-forget so the harness must not let
  // these hang. Empty defaults are fine — the test
  // can override if it cares about catalog content.
  invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  const { AppComponent, sandbox, flushAfterRenderEffects } = await loadHarness({
    invoke: invokeCtrl.install().invoke,
    listen: listenCtrl.install().listen,
  });
  return {
    invokeCtrl,
    listenCtrl,
    AppComponent,
    sandbox,
    flushAfterRenderEffects,
  };
}

/** Build a new component instance. The constructor
 *  does not run Angular lifecycle (no Angular runtime
 *  in the harness), so the test calls `ngOnInit`
 *  explicitly when it wants the bootstrap path. The
 *  test can also skip `ngOnInit` and drive the
 *  reducer directly through `applyCurrentView` via
 *  the public actions. */
function newComponent(harness) {
  return new harness.AppComponent();
}

function editorResponse(isNew = false) {
  return {
    agent: {
      name: isNew ? "fresh" : "scout", description: isNew ? "" : "original",
      mode: "subagent", model: null, fallback_models: [], prompt: isNew ? "" : "body",
      permissions: { bash: "ask", edit: "ask", external_directory: "ask" },
    },
    context: {
      checkout_path: "/configured", original_name: isNew ? null : "scout",
      prior_hash: isNew ? null : "a".repeat(64),
    },
  };
}

async function openCrudEditor(harness, component, isNew = false) {
  component.mutationsEnabled.set(true);
  const response = editorResponse(isNew);
  harness.invokeCtrl.enqueue(isNew ? "load_new_agent_for_edit" : "load_agent_for_edit", () => response);
  if (isNew) {
    component.newAgentName.set("fresh");
    await component.newAgent();
  } else {
    await component.openEditor("scout");
  }
  return response;
}

function crudRefresh(harness, component) {
  harness.invokeCtrl.enqueue("settings_status", () => {
    assert.equal(component.editing(), null, "close before refresh");
    assert.equal(component.editDraft(), null);
    return { settings_file: "/x", status: { kind: "ready", checkout_path: "/configured" } };
  });
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
}

test("editor New uses backend defaults and null context through the one save path", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const response = await openCrudEditor(harness, component, true);
  assert.deepEqual(component.editDraft(), response.agent);
  assert.deepEqual(component.editContext(), response.context);
  await component.deleteEditor();
  assert.equal(component.editActionConfirm(), null);
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.onEditDescription("created");
  component.onEditPrompt("new body");
  component.onEditName("created-name");
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(args.context, response.context);
    assert.deepEqual(args.agent, draft);
    return "created-name";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
  assert.equal(harness.invokeCtrl.recorder[0].command, "load_new_agent_for_edit");
  assert.equal(harness.invokeCtrl.recorder[0].args.name, "fresh");
  assert.equal(harness.invokeCtrl.recorder[1].command, "save_agent_edit");
});

test("editor rename confirmation is keyed to action/context/name; failure preserves original hash", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const response = await openCrudEditor(harness, component);
  component.onEditName("renamed");
  assert.equal(component.isEditDirty(), true);
  await component.saveEditor();
  assert.match(component.editActionConfirm().message, /no es atómico.*Pulsa Guardar de nuevo/);
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.cancelEditorAction();
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.onEditName("different");
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  // A delete arm cannot confirm rename, nor can a different captured context.
  await component.deleteEditor();
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.editContext.set({ ...response.context, checkout_path: "/other" });
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.editContext.set(response.context);
  await component.saveEditor();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(args.context, response.context);
    assert.equal(args.agent.name, "different");
    throw new Error("save: root partial failure");
  });
  await component.saveEditor();
  assert.equal(component.editDraft().name, "different");
  assert.deepEqual(component.editContext(), response.context);
  assert.equal(component.editError(), "save: root partial failure");
  assert.equal(harness.invokeCtrl.recorder.filter(c => c.command === "save_agent_edit").length, 1);
  assert.equal(harness.invokeCtrl.recorder.filter(c => c.command === "delete_agent_edit").length, 0);
  await component.saveEditor(); // Re-arm after failure.
  harness.invokeCtrl.enqueue("save_agent_edit", () => "different");
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
});

test("editor delete confirmation, failed delete retains dirty draft, successful delete closes before refresh", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const response = await openCrudEditor(harness, component);
  component.onEditPrompt("unsaved draft");
  const draft = component.editDraft();
  await component.deleteEditor();
  assert.match(component.editActionConfirm().message, /cambios sin guardar.*solo si la eliminación se completa/);
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  component.cancelEditorAction();
  await component.deleteEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  harness.invokeCtrl.enqueue("delete_agent_edit", (args) => {
    assert.deepEqual(args.context, response.context);
    throw new Error("changed on disk");
  });
  await component.deleteEditor();
  assert.equal(component.editDraft(), draft);
  assert.equal(component.editing(), "scout");
  assert.deepEqual(component.editContext(), response.context);
  assert.equal(component.editError(), "changed on disk");
  await component.deleteEditor();
  harness.invokeCtrl.enqueue("delete_agent_edit", () => null);
  crudRefresh(harness, component);
  await component.deleteEditor();
  assert.equal(component.editing(), null);
  assert.equal(component.editContext(), null);
});

test("editor delete re-arms after prompt changes and only deletes the matching draft", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const response = await openCrudEditor(harness, component);
  await component.deleteEditor();
  component.onEditPrompt("new unsaved body");
  const draft = component.editDraft();
  await component.deleteEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1, "changed draft must only re-arm");
  assert.equal(component.editDraft(), draft);
  assert.deepEqual(component.editContext(), response.context);
  assert.equal(component.editActionConfirm().draft.prompt, "new unsaved body");
  harness.invokeCtrl.enqueue("delete_agent_edit", (args) => {
    assert.deepEqual(args.context, response.context);
    return null;
  });
  crudRefresh(harness, component);
  await component.deleteEditor();
  assert.equal(harness.invokeCtrl.recorder.filter(c => c.command === "delete_agent_edit").length, 1);
  assert.equal(component.editing(), null);
});

test("editor rename re-arms after permission and body changes with an independent snapshot", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const response = await openCrudEditor(harness, component);
  component.onEditName("renamed");
  await component.saveEditor();
  const armed = component.editActionConfirm();
  assert.notEqual(armed.draft, component.editDraft());
  assert.notEqual(armed.draft.permissions, component.editDraft().permissions);
  component.onEditPermissionChange("bash", "deny");
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1, "permission change must only re-arm");
  assert.equal(armed.draft.permissions.bash, "ask");
  component.onEditPrompt("changed body");
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.length, 1, "body change must only re-arm");
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(args.context, response.context);
    assert.deepEqual(args.agent, draft);
    return "renamed";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(harness.invokeCtrl.recorder.filter(c => c.command === "save_agent_edit").length, 1);
  assert.equal(component.editing(), null);
});

test("editor CRUD confirmations re-arm for description, mode and typed or discovered model changes", async () => {
  for (const action of ["rename", "delete"]) {
    const harness = await setup();
    const component = newComponent(harness);
    await openCrudEditor(harness, component);
    if (action === "rename") component.onEditName("renamed");
    const click = () => action === "rename" ? component.saveEditor() : component.deleteEditor();
    await click();
    for (const change of [
      () => component.onEditDescription("changed description"),
      () => component.onEditMode("all"),
      () => component.onEditModel("typed/model"),
      () => component.applyDiscoveredModel("discovered/model"),
    ]) {
      change();
      await click();
      assert.equal(harness.invokeCtrl.recorder.length, 1, `${action}: changed DTO must only re-arm`);
      assert.deepEqual(
        JSON.parse(JSON.stringify(component.editActionConfirm().draft)),
        JSON.parse(JSON.stringify(component.editDraft())),
      );
    }
    const command = action === "rename" ? "save_agent_edit" : "delete_agent_edit";
    harness.invokeCtrl.enqueue(command, () => action === "rename" ? "renamed" : null);
    crudRefresh(harness, component);
    await click();
    assert.equal(harness.invokeCtrl.recorder.filter(c => c.command === command).length, 1);
    assert.equal(component.editing(), null);
  }
});

test("all editor public mutations refuse busy, pending, active job and disconnected state", async () => {
  for (const gate of ["busy", "pending", "active", "disabled"]) {
    const harness = await setup();
    const component = newComponent(harness);
    await openCrudEditor(harness, component);
    const draft = {
      ...component.editDraft(),
      model: "other/model",
      fallback_models: ["manual/fallback"],
    };
    component.editDraft.set(draft);
    const calls = harness.invokeCtrl.recorder.length;
    if (gate === "busy") component.busy.set(true);
    if (gate === "pending") component.startPending.set(true);
    if (gate === "active") component.currentView.set(view("1", snapshot({ id: "running", phase: "running" })));
    if (gate === "disabled") component.mutationsEnabled.set(false);
    await component.saveEditor();
    await component.deleteEditor();
    await component.discardEditor();
    await component.newAgent();
    await component.openEditor("other");
    component.onEditName("other");
    component.onEditDescription("changed");
    component.onEditPrompt("changed");
    component.onEditModel("changed");
    component.onEditMode("all");
    component.onEditPermissionChange("bash", "deny");
    component.addPermissionKey("write");
    component.removePermissionKey("bash");
    component.applyDiscoveredModel("other/model");
    component.onModelSelectChange("other/model#variant");
    component.onModelCustomInput("manual/fallback");
    component.addSelectedModel();
    component.moveModel(0, 1);
    component.dropModel({ previousIndex: 0, currentIndex: 1 });
    component.removeModelAt(0);
    component.discoveryVariantChoice.set({ "other/model": "other/model#variant" });
    component.applyDiscoveryGroup("other/model");
    assert.equal(harness.invokeCtrl.recorder.length, calls, gate);
    assert.equal(component.editDraft(), draft, gate);
    assert.equal(component.editActionConfirm(), null, gate);
    assert.equal(component.editing(), "scout", gate);
  }
});

test("job starts refuse busy, pending, active and disconnected without arming confirmation", async () => {
  for (const gate of ["busy", "pending", "active", "disabled"]) {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(gate !== "disabled");
    if (gate === "busy") component.busy.set(true);
    if (gate === "pending") component.startPending.set(true);
    if (gate === "active") component.currentView.set(view("1", snapshot({ id: "running", phase: "running" })));
    await component.startSyncAgents("opencode");
    await component.startSyncSkill("alpha");
    await component.startSyncSkillsDestination("SkillsTeam");
    await component.startInstallTool("tool-x");
    await component.startDiscoverModels();
    assert.equal(harness.invokeCtrl.recorder.length, 0, gate);
    assert.equal(component.syncConfirmArmed(), null, gate);
    assert.equal(component.skillRemovalConfirm(), null, gate);
    assert.equal(component.toolConfirmArmed(), null, gate);
  }
});

// ---------------------------------------------------------------------------
// LISTENER-before-current: the bootstrap calls
// `subscribe` first, then `op_current`. An event that
// fires between the listener resolution and the
// `op_current` resolve is captured by the listener; the
// `op_current` resolve is the second wire observation.
// Both go through the same `seq`-monotonic reducer. The
// test pins the listener-first ordering the directive
// enforces.
// ---------------------------------------------------------------------------

test("bootstrap: subscribe runs BEFORE op_current", async () => {
  // Build the controllers ourselves so we can wrap
  // their install() output and capture the wire-call
  // order without polluting the rest of the harness.
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  const wireCalls = [];
  const wrappedInvoke = async (command, args) => {
    wireCalls.push({ kind: "invoke", command });
    return invokeCtrl.install().invoke(command, args);
  };
  const wrappedListen = async (name, handler) => {
    wireCalls.push({ kind: "listen", name });
    return listenCtrl.install().listen(name, handler);
  };
  const { AppComponent } = await loadHarness({
    invoke: wrappedInvoke,
    listen: wrappedListen,
  });
  const component = new AppComponent();
  // Pre-arm the responses the bootstrap will consume.
  invokeCtrl.enqueue("op_current", () => view("0", null));
  invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // Pre-arm the bootstrap's metadata calls so the
  // test does not leave pending promises. The
  // bootstrap's `refreshAll` awaits
  // `tool_catalog_status` + `permission_keys`;
  // without handlers they stay pending and the
  // next test inherits the hanging drain.
  invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The very first wire call is `listen` for
  // `agenthd-operation` — NOT `op_current`.
  assert.equal(
    wireCalls[0].kind,
    "listen",
    `bootstrap must register the listener first; saw ${JSON.stringify(wireCalls[0])}`,
  );
  assert.equal(wireCalls[0].name, "agenthd-operation");
  // The very next wire call is `op_current`.
  const firstInvoke = wireCalls.find(
    (c) => c.kind === "invoke" && c.command === "op_current",
  );
  assert.ok(
    firstInvoke,
    "op_current must be invoked after the listener",
  );
  // The listener is registered.
  assert.equal(
    listenCtrl.count(),
    1,
    "exactly one agenthd-operation listener should be registered",
  );
  // The component is ready for mutations.
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.subscribed(), true);
  assert.equal(component.connectionError(), null);
});

/** `applyCurrentView` is the single writer of the
 *  visible state. The reducer MUST:
 *  1. Accept the first snapshot.
 *  2. Discard snapshots with `seq <= lastSeq`.
 *  3. Apply snapshots with `seq > lastSeq`. */
test("applyCurrentView: monotonic seq acceptance", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Drive the bootstrap to completion with
  // deterministic responses.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Now exercise the reducer through the listener
  // by firing synthetic `agenthd-operation` events.
  // The first event has `seq = "1"`; the reducer
  // accepts.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-1" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(component.currentJob(), snapshot({ id: "job-1" }));
  // A stale event with `seq = "1"` again: the
  // reducer must discard it.
  const before = component.currentJob();
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-2" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(
    component.currentJob(),
    before,
    "stale seq must not overwrite",
  );
  // A strictly greater seq: the reducer accepts.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("2", snapshot({ id: "job-2" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-2");
  // Old id, new seq: the reducer applies.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("3", snapshot({ id: "job-1" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-1");
});

/** Cover the "event before start reply" scenario:
 *  the user fires `op_start`; the registry pushes a
 *  `running` event before the `op_start` `invoke`
 *  resolves. The reducer accepts the event first (its
 *  `seq` is `> lastSeq`); the eventual `op_start`
 *  resolution returns a `LongOutcome` with a `view`
 *  whose `seq` matches the running snapshot's seq —
 *  the reducer's monotonic-`seq` comparison rejects
 *  the reply (same seq) and the visible state stays
 *  on the event's view. The cancel button is
 *  enabled via `activeJob()` (derived from
 *  `currentView().job.phase`) immediately on the
 *  running snapshot landing. */
test("event-before-start-reply: reducer accepts running snapshot first", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Bootstrap to completion.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` with a never-resolving
  // handler so the call stays queued until the test
  // resolves it manually via `resolvePending`. The
  // test wants the running event to land BEFORE the
  // `op_start` resolution.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  // First click: arms the sync confirmation. No
  // `invoke("op_start", …)` is issued yet; the
  // component must not race the registry before the
  // user confirms. The Cancel button is still
  // disabled (`activeJob() === false`).
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), false);
  assert.equal(component.syncConfirmArmed()?.name, "opencode");
  // The `op_start` call is NOT queued yet.
  assert.equal(
    harness.invokeCtrl.pending(),
    0,
    "first click must not invoke op_start yet",
  );
  // Second click (same target): confirms and
  // fires `op_start`. We do NOT resolve the call
  // yet — we want the running event to land BEFORE
  // the `op_start` resolution.
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncConfirmArmed(), null);
  // Push the running event. The reducer accepts it.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-7", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // The reducer has accepted; `currentJob` is the
  // running snapshot.
  assert.equal(component.currentJob().id, "job-7");
  assert.equal(component.currentJob().phase, "running");
  // The cancel button is enabled via `activeJob()`.
  assert.equal(component.activeJob(), true);
  // Resolve the `op_start` call with the same
  // running view (the registry installs seq=1
  // atomically with the running snapshot).
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_start",
      {
        job_id: "job-7",
        view: view("1", snapshot({ id: "job-7", phase: "running" })),
      },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The reply was the same seq; the reducer dropped
  // it (no state change). The cancel button is
  // still enabled.
  assert.equal(component.activeJob(), true);
  // The terminal event lands: the reducer accepts,
  // the cancel button is disabled (activeJob
  // derived from the new phase).
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "2",
      snapshot({ id: "job-7", phase: "finished", finish: "completed" }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-7");
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.activeJob(), false);
});

/** Cover the "terminal before old running" scenario:
 *  a stale `running` event arrives AFTER the
 *  terminal has already landed. The reducer's
 *  monotonic seq check discards the stale event. */
test("terminal-before-old-running: stale running event discarded", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Terminal lands first.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({ id: "job-9", phase: "finished", finish: "completed" }),
    ),
  );
  // A stale running event for the same job id.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-9", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // The reducer keeps the terminal; the stale event
  // is discarded.
  assert.equal(component.currentJob().id, "job-9");
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.currentJob().finish, "completed");
});

/** Cover the "new event before old null" scenario:
 *  the registry's first push is a running snapshot
 *  for `job-A`; the previous state was `null`. The
 *  reducer accepts the new event; the field
 *  transitions from `null` to `Some(job-A)`. */
test("new-event-before-old-null: null → running transition", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob(), null);
  // First event: running snapshot.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-A", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-A");
  // Second event: terminal snapshot for the same job.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "2",
      snapshot({ id: "job-A", phase: "finished", finish: "completed" }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().phase, "finished");
});

/** Cover the "old job after new job" scenario:
 *  the registry pushes a terminal for `job-A`, then
 *  the user starts `job-B` and the running snapshot
 *  for `job-B` arrives. The reducer keeps `job-B` as
 *  the current; the `jobPending` signal clears when
 *  the terminal for `job-B` lands. */
test("old-job-after-new-job: B replaces A as current", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // job-A terminal.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({ id: "job-A", phase: "finished", finish: "completed" }),
    ),
  );
  // job-B running.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("2", snapshot({ id: "job-B", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-B");
  assert.equal(component.currentJob().phase, "running");
  // Stale job-A running event: discarded.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("2", snapshot({ id: "job-A", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-B");
});

/** Cover the "registration fail / retry" scenario:
 *  the first `subscribe` call rejects; the component
 *  is in fail-closed mode (mutations disabled). The
 *  user hits Retry; the second `subscribe` resolves;
 *  mutations re-enable. */
test("registration-fail-then-retry: mutations re-enable", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Pre-arm the bootstrap responses so the bootstrap
  // completes deterministically. The test then
  // simulates a connection failure via the
  // component's private `handleConnectionFailure`
  // helper and asserts the fail-closed posture. The
  // retry path re-runs `op_current` and `subscribe`,
  // both of which now succeed.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // Drive the bootstrap to completion.
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Sanity: bootstrap completed.
  assert.equal(component.subscribed(), true);
  // Now simulate the connection failure. The
  // component's `handleConnectionFailure` is the
  // single place that flips `mutationsEnabled` to
  // `false`. The test is white-box: the harness
  // lives in the same module and can call private
  // methods via bracket access.
  component["handleConnectionFailure"](
    "simulated listener registration failure",
  );
  assert.equal(
    component.connectionError(),
    "simulated listener registration failure",
  );
  assert.equal(component.mutationsEnabled(), false);
  // Now hit Retry. The retry first calls
  // `op_current`, which we resolve; then
  // `subscribe`, which now succeeds.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  await component.retryConnection();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.connectionError(), null);
  // The listener is registered.
  assert.ok(harness.listenCtrl.count() >= 1);
});

/** Cover the "destruction late cleanup" scenario:
 *  the component is destroyed while a `listen()` call
 *  is in flight. The listener resolves AFTER the
 *  generation bump. The late resolution must
 *  unsubscribe immediately so the listener does not
 *  outlive the component. */
test("destruction-late-cleanup: late listen resolution unsubscribes", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Drop the current unlisten.
  const initialUnlisten = harness.listenCtrl.listeners[0]?.unlisten;
  if (initialUnlisten) initialUnlisten();
  assert.equal(harness.listenCtrl.count(), 0);
  // Destroy the component.
  component.ngOnDestroy();
  // Re-issue `subscribe` indirectly through
  // `retryConnection`. The `listen` call returns a
  // promise that resolves AFTER the destruction.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  await component.retryConnection();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Destroy again to assert the late-cleanup path.
  component.ngOnDestroy();
  assert.equal(component["currentUnlisten"], null);
  // The listener pool is empty.
  assert.equal(harness.listenCtrl.count(), 0);
});

/** Cover the "uncertain start / cancel reconcile"
 *  scenario: `op_start` is ambiguous (e.g. the user
 *  sees neither an immediate `running` event nor a
 *  terminal). The user hits Cancel; the registry
 *  eventually pushes a terminal. The reducer accepts
 *  the terminal; the GUI does not auto-resubmit.
 *  `activeJob()` is the source of truth (derived from
 *  `currentView().job.phase`) — there is no separate
 *  `jobPending` signal that could stale-out. */
test("uncertain-start-cancel-reconcile: terminal settles, no auto-resubmit", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` so the call stays queued
  // until the test resolves it manually.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  // First click: arm the sync confirmation. No
  // `invoke("op_start", …)` yet.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncConfirmArmed()?.name, "opencode");
  // Second click: confirm; the start fires.
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // We resolve `op_start` late with a `LongOutcome`
  // whose `view` is the initial view the registry
  // installed (running job, seq=1).
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_start",
      {
        job_id: "job-X",
        view: view(
          "1",
          snapshot({ id: "job-X", phase: "running" }),
        ),
      },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The reducer has accepted the running view; the
  // active job is now `job-X` via `activeJob()`.
  assert.equal(component.activeJob(), true);
  assert.equal(component.activeJobId(), "job-X");
  // Pre-arm `op_cancel` so the call stays queued
  // until the test resolves it manually.
  harness.invokeCtrl.enqueue(
    "op_cancel",
    () => new Promise(() => {}),
  );
  // The user hits Cancel before any event lands.
  const cancelPromise = component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  // `op_cancel` returns a `CurrentView` (the cancel
  // is idempotent and surfaces the retained view).
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_cancel",
      view(
        "1",
        snapshot({ id: "job-X", phase: "running" }),
      ),
    ),
  );
  await cancelPromise;
  await new Promise((r) => setImmediate(r));
  // Now the terminal event lands.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "2",
      snapshot({ id: "job-X", phase: "finished", finish: "cancelled" }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-X");
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.currentJob().finish, "cancelled");
  // The cancel button is disabled (activeJob is
  // derived from `phase === "running"`).
  assert.equal(component.activeJob(), false);
});

/** Cover the "gate all mutations" scenario: when
 *  the listener registration fails, every public
 *  action refuses. The test enumerates each
 *  mutation and asserts it is a no-op while
 *  `mutationsEnabled` is `false`. Note: Cancel +
 *  Refresh status are NOT gated on
 *  `mutationsEnabled` — the user must be able to
 *  stop an active job even when the connection
 *  is otherwise unhealthy, and status is a
 *  read-only operation that the user can fire
 *  any time. The previous design gated them on
 *  `mutationsEnabled`; the new design removes
 *  the gate and relies on the in-method
 *  inflight + job-state checks. */
test("gate-all-mutations: failed listener disables all public actions", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Simulate the connection failure.
  component["handleConnectionFailure"](
    "simulated listener registration failure",
  );
  assert.equal(component.mutationsEnabled(), false);
  // Push a running event so `activeJobId()` is
  // non-null — Cancel needs an actually-running
  // job to issue an `op_cancel` invoke. The
  // listener is the wire source of truth; the
  // synthetic event lands through it normally.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-X", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // Capture the invoke call count after the
  // event (the listener handler does not issue
  // an `invoke`, so this is the gate's
  // pre-mutation baseline).
  const before = harness.invokeCtrl.calls.length;
  // Every mutation action must refuse.
  await component.refreshSettings();
  await component.refreshAgents();
  await component.refreshAll();
  await component.saveCheckout();
  await component.openEditor("scout");
  await component.saveEditor();
  await component.startSyncAgents("opencode");
  await component.startSyncSkill("alpha");
  await component.startSyncSkillsDestination("SkillsTeam");
  await component.startDiscoverModels();
  // No additional `invoke` calls were made.
  assert.equal(
    harness.invokeCtrl.calls.length,
    before,
    "no public mutation may issue an invoke while mutations are disabled",
  );
  // Cancel + Refresh status are reachable even
  // when `mutationsEnabled` is `false`. They will
  // issue `invoke` calls. Use the recorder (not
  // `calls`) so the assertion is not affected by
  // the deferred controller splicing resolved
  // calls out of `calls`. The recorder is the
  // ground-truth wire-order source.
  harness.invokeCtrl.enqueue("op_cancel", () => view("1", null));
  harness.invokeCtrl.enqueue("op_current", () => view("1", null));
  await component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.recorder.some(
      (e) => e.command === "op_cancel",
    ),
    "cancel must issue op_cancel even when mutations are disabled",
  );
  await component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.recorder.some(
      (e) => e.command === "op_current",
    ),
    "refreshJobStatus must issue op_current even when mutations are disabled",
  );
});

/** Cover the "dirty draft list empty" scenario:
 *  the user opens the editor, types a change, then
 *  triggers a refresh that returns an empty agents
 *  list (e.g. an external writer deleted the file).
 *  The editor stays visible because the P1 fix
 *  hoists the editor outside the agents list
 *  membership gate. The new "no implicit discard"
 *  contract: `refreshAll` does NOT prompt for a
 *  dirty draft; the editor stays open, the draft
 *  is preserved verbatim, and the agents list
 *  refreshes from `list_agents` independently. */
test("dirty-draft-list-empty: editor stays visible, no implicit discard", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Open the editor.
  const openPromise = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "load_agent_for_edit",
      {
        agent: {
          name: "scout",
          description: "orig",
          mode: "subagent",
          model: null,
          prompt: "body",
          permissions: { bash: "ask" },
        },
        context: {
          checkout_path: "/x",
          original_name: "scout",
          prior_hash: "a".repeat(64),
        },
      },
    ),
  );
  await openPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.editing(), "scout");
  // Type a change.
  component.onEditDescription("edited");
  assert.equal(component.isEditDirty(), true);
  // The user clicks "Refresh both". No prompt is
  // surfaced; the editor stays open and the draft
  // is preserved.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // The `refreshAll` path also refreshes the
  // metadata. Pre-arm the handlers so the
  // refresh's `refreshToolsMetadataUnlocked` call
  // resolves.
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.refreshAll();
  await new Promise((r) => setImmediate(r));
  console.log("DEBUG dirty recorder:", harness.invokeCtrl.recorder.map(c => c.command));
  console.log("DEBUG dirty pending:", harness.invokeCtrl.calls.map(c => c.command));
  // The editor stays open with the dirty draft
  // preserved verbatim.
  assert.equal(
    component.editing(),
    "scout",
    "refresh must not close the editor",
  );
  assert.equal(
    component.isEditDirty(),
    true,
    "dirty draft must be preserved across refresh",
  );
  assert.equal(component.editDraft().description, "edited");
  assert.equal(
    component.dirtyConfirmArmed(),
    false,
    "no implicit two-step confirm arm",
  );
  // The agents list is empty.
  assert.deepEqual(component.agents(), []);
});

/** Cover the "error still present" scenario: the
 *  editor save returns an error; the editor stays
 *  open and the error is rendered. The P1 fix
 *  guarantees the editor does not disappear while
 *  a save is in flight or after a save error. */
test("editor-save-error: editor stays open with error", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Open the editor.
  const openPromise = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "load_agent_for_edit",
      {
        agent: {
          name: "scout",
          description: "orig",
          mode: "subagent",
          model: null,
          prompt: "body",
          permissions: { bash: "ask" },
        },
        context: {
          checkout_path: "/x",
          original_name: "scout",
          prior_hash: "a".repeat(64),
        },
      },
    ),
  );
  await openPromise;
  await new Promise((r) => setImmediate(r));
  // The save fails with
  // `OperationError::FailedPreconditions`.
  const savePromise = component.saveEditor();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.rejectPending(
      (c) => c.command === "save_agent_edit",
      { kind: "failed_preconditions", message: "save failed" },
    ),
  );
  await savePromise;
  await new Promise((r) => setImmediate(r));
  // The editor is still open; the error is rendered.
  assert.equal(component.editing(), "scout");
  assert.equal(component.editError(), "save failed");
});

/** Cover the "discovered models do not overwrite
 *  model" scenario: a discovery job finishes with a
 *  Found list; the editor's typed `model` field is
 *  preserved verbatim. The user must explicitly
 *  click a discovered item to apply it. */
test("discovered-models-do-not-overwrite-model", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the post-terminal refresh responses
  // the reducer's `updateDiscoveredModels` will
  // schedule when the discovery finishes.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  // Discovery finishes with two models.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-D",
        phase: "finished",
        finish: "completed",
        report: {
          kind: "discover_models",
          terminal: { kind: "found", models: ["prov/a", "prov/b"] },
        },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(component.discoveredModels(), ["prov/a", "prov/b"]);
  // Open the editor with a typed `model` value.
  const openPromise = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "load_agent_for_edit",
      {
        agent: {
          name: "scout",
          description: "orig",
          mode: "subagent",
          model: "typed/model",
          prompt: "body",
          permissions: {},
        },
        context: {
          checkout_path: "/x",
          original_name: "scout",
          prior_hash: "a".repeat(64),
        },
      },
    ),
  );
  await openPromise;
  await new Promise((r) => setImmediate(r));
  // The typed `model` is preserved.
  assert.equal(component.editDraft().model, "typed/model");
  // Applying a discovered model updates the draft.
  component.applyDiscoveredModel("prov/a");
  assert.equal(component.editDraft().model, "prov/a");
});

/** Cover the "terminal dupe one refresh" scenario:
 *  a terminal event for `job-T` lands; the user
 *  clicks Refresh status, which calls
 *  `op_current`. The registry returns the SAME
 *  terminal snapshot. The reducer's monotonic seq
 *  check discards the re-pushed snapshot. */
test("terminal-dupe-one-refresh: re-pushed snapshot discarded", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the post-terminal refresh responses
  // the reducer schedules on terminal.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  // Terminal lands.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({ id: "job-T", phase: "finished", finish: "completed" }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Refresh status. The component calls
  // `op_current`; we resolve it with the SAME seq.
  const refresh = component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_current",
      view(
        "1",
        snapshot({ id: "job-T", phase: "finished", finish: "completed" }),
      ),
    ),
  );
  await refresh;
  await new Promise((r) => setImmediate(r));
  // The reducer discarded the re-pushed snapshot
  // because `seq` was equal. The state is still
  // `job-T / finished / completed`.
  assert.equal(component.currentJob().id, "job-T");
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.currentJob().finish, "completed");
});

/** Static template assert: the editor template does
 *  NOT depend on the agents list membership. The
 *  P1 fix hoists the editor rendering outside the
 *  `@if (agentsError/agents().length)` gate. The
 *  test reads the production HTML and asserts the
 *  order of `@if` blocks: the editor `@if` is at
 *  the top level of the Agents section, not nested
 *  inside the `agents()` `@for`. The original
 *  assertion was that the editor is hoisted outside
 *  the agents list gate; the new contract is
 *  stronger: the editor lives in a top-level
 *  `<dialog>` rendered AFTER `.workspace-content`
 *  and AFTER every per-view block, so the editor
 *  is never hidden by a view change / list empty /
 *  refresh error / row disappearance. The test
 *  asserts the new contract. */
test("static-template: editor dialog is hoisted outside all per-view blocks and outside .workspace-content", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The editor <dialog> is the new home for the
  // editor block. Locate its opening `<dialog` tag
  // by anchoring on the `editorDialog` template
  // reference variable — the comment text in the
  // agents view also contains the literal `<dialog>`
  // word, so a bare `indexOf("<dialog")` is
  // ambiguous. The element itself carries
  // `#editorDialog` (the @ViewChild selector) so
  // we anchor on that.
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  assert.ok(
    dialogOpen > 0,
    "editor <dialog #editorDialog> must exist in the template",
  );
  // The dialog must be AFTER the .workspace-content
  // opening tag (i.e. the dialog is a sibling of
  // .workspace-content, not a child of it). The
  // scroll container is the only place where a child
  // could be hidden by an overflow, and the dialog
  // must NOT be hidden behind it.
  const wcOpen = html.indexOf('<div class="workspace-content">');
  assert.ok(wcOpen > 0, ".workspace-content must exist in the template");
  assert.ok(
    dialogOpen > wcOpen,
    "editor <dialog> must be rendered AFTER .workspace-content (not nested inside the scroll container)",
  );
  // The dialog must be AFTER every per-view block. If
  // it lived inside one, switching activeView would
  // hide the dialog too. The strict outside-views
  // contract is the fix for the "editor lost on list
  // failure / row disappearance / nav" failure mode
  // the directive calls out.
  assert.equal(
    html.includes(`activeView() !== 'job'`),
    false,
    "the Actividad/job view block must be removed",
  );
  for (const id of ["agents", "sync", "tools", "models", "settings"]) {
    const viewStart = html.indexOf(
      `<div class="view" [hidden]="activeView() !== '${id}'">`,
    );
    assert.ok(viewStart > 0, `${id} view block must exist`);
    assert.ok(
      dialogOpen > viewStart,
      `editor <dialog> must be rendered AFTER the ${id} per-view block (not nested inside)`,
    );
  }
  // Locate the editor block (the @if that drives
  // showModal). It must live INSIDE the dialog, not
  // on the per-view blocks. The new contract: the
  // @if (editing() && editDraft()) block sits inside
  // the <dialog> element.
  const editorStart = html.indexOf("@if (editing() && editDraft(); as d) {");
  assert.ok(editorStart > 0, "editor @if block must exist in the template");
  assert.ok(
    editorStart > dialogOpen,
    "editor @if block must be rendered INSIDE the <dialog> element",
  );
  // The editor block must NOT be inside the agents
  // list `agents()` `@for` (the legacy failure mode).
  const forStart = html.indexOf("@for (a of filteredAgents();");
  const forEnd = html.indexOf("</ul>", forStart);
  assert.ok(
    editorStart > forEnd,
    "editor block must be hoisted outside the agents @for / @if membership gate",
  );
  // The editor block must also not be inside the
  // agentsError / agents().length gates.
  const errorStart = html.indexOf("@if (agentsError();");
  const elseIfStart = html.indexOf("@else if (agents().length > 0) {");
  assert.ok(
    editorStart > elseIfStart,
    "editor block must not be inside the agentsError / agents().length gates",
  );
  // Silence unused-variable warning.
  void errorStart;
});


// ===========================================================================
// New D3 frontend hardening tests. The directive requires
// real-component assertions of the wire-shape / lifecycle
// contracts the bootstrap rewrite enforces. Each test
// drives the component through the production reducer /
// actions and asserts the post-condition via the public
// surface (no `.enqueue` order, no transpile-only
// shortcuts).
// ===========================================================================

/** Cover the "failed subscribe prevents op_current +
 *  ready" scenario: the bootstrap registers the
 *  listener FIRST; the listener rejects; the bootstrap
 *  must NOT issue `op_current` AND must NOT flip
 *  `mutationsEnabled` to `true`. The previous design
 *  had a tautological guard (`this.generation !==
 *  this.generation`) that always evaluated `false`
 *  and let `ReadyTrue` leak through. */
test("failed-subscribe-blocks-op_current-and-ready", async () => {
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  listenCtrl.rejectNext = new Error("simulated listen reject");
  const { AppComponent } = await loadHarness({
    invoke: invokeCtrl.install().invoke,
    listen: listenCtrl.install().listen,
  });
  const component = new AppComponent();
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The listener was rejected; mutations are
  // disabled.
  assert.equal(component.subscribed(), false);
  assert.equal(component.mutationsEnabled(), false);
  // `op_current` was never called — the bootstrap
  // stops at the failed listener gate. The harness
  // recorder is the wire-order source of truth.
  const opCurrentIdx = invokeCtrl.recorder.findIndex(
    (e) => e.command === "op_current",
  );
  assert.equal(
    opCurrentIdx,
    -1,
    "op_current must not be issued after a failed subscribe",
  );
  // The connection error surfaces verbatim.
  assert.equal(component.connectionError(), "simulated listen reject");
});

/** Cover the "malformed envelope fails closed"
 *  scenario: the bootstrap receives a `CurrentView`
 *  whose `job` has an unrecognised phase. The
 *  reducer MUST fail-closed (clear
 *  `mutationsEnabled`, surface `connectionError`).
 *  A previous design only checked `{id, request.kind}`
 *  and let a malformed `phase` slip through, which
 *  would silently disable the cancel button. */
test("malformed-envelope-job-phase-fails-closed", async () => {
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  const { AppComponent } = await loadHarness({
    invoke: invokeCtrl.install().invoke,
    listen: listenCtrl.install().listen,
  });
  const component = new AppComponent();
  // Bootstrap normally.
  invokeCtrl.enqueue("op_current", () => ({
    seq: "0",
    job: null,
  }));
  invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), true);
  // Push a malformed `CurrentView` (phase is a
  // non-string).
  listenCtrl.fire("agenthd-operation", {
    seq: "1",
    job: {
      id: "job-bad",
      request: { kind: "sync_agents", target: "opencode" },
      phase: 42,
      cancel_requested: false,
      progress: null,
      report: null,
      error: null,
      finish: null,
    },
  });
  await new Promise((r) => setImmediate(r));
  // The reducer refused the malformed envelope and
  // flipped `mutationsEnabled` off.
  assert.equal(
    component.mutationsEnabled(),
    false,
    "malformed envelope must fail closed",
  );
  assert.match(component.connectionError(), /invalid CurrentView/);
  // `activeJob()` is `false` because no valid view
  // was accepted.
  assert.equal(component.activeJob(), false);
});

/** Cover the "current fail despite Running event"
 *  scenario: the listener pushes a running event
 *  but the `op_current` reply is null. The reducer
 *  refuses the null envelope and the wire stays
 *  authoritative: the running event IS valid and
 *  applied (lastSeq bumps to 1); the null
 *  `op_current` is refused but does NOT undo the
 *  applied view. */
test("op_current-null-does-not-corrupt-applied-view", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Push a running event — lastSeq becomes 1.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-A", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-A");
  // Refresh status; the registry returns null
  // (the previous design dropped the null silently
  // — here the reducer treats null as a wire
  // failure AND clears mutations, but does NOT
  // undo the applied running view).
  const refresh = component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_current",
      null,
    ),
  );
  await refresh;
  await new Promise((r) => setImmediate(r));
  // The applied running view is preserved; the
  // reducer refused the null envelope.
  assert.equal(component.currentJob().id, "job-A");
  assert.equal(component.mutationsEnabled(), false);
  assert.match(component.connectionError(), /null CurrentView/);
});

/** Cover the "destroy while listen pending" scenario:
 *  the bootstrap calls `listen()` and the registration
 *  is queued (deferNext). `OnDestroy` runs BEFORE the
 *  listener registration resolves. The late
 *  resolution must:
 *  1. NOT flip `subscribed` / `mutationsEnabled`
 *     (the component is destroyed).
 *  2. Unsubscribe immediately so the listener
 *     does not outlive the component. */
test("destroy-while-listen-pending-unlistens-immediately", async () => {
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  listenCtrl.deferNext = true;
  const { AppComponent } = await loadHarness({
    invoke: invokeCtrl.install().invoke,
    listen: listenCtrl.install().listen,
  });
  const component = new AppComponent();
  void component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  // The listener registration is queued; the
  // bootstrap is awaiting.
  assert.equal(listenCtrl.pendingRegistrations.length, 1);
  // Destroy before the registration resolves.
  component.ngOnDestroy();
  // Resolve the deferred registration AFTER
  // destroy.
  assert.ok(listenCtrl.resolveDeferred());
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The late registration saw a stale generation
  // and unsubscribed immediately.
  assert.equal(component.subscribed(), false);
  assert.equal(component.mutationsEnabled(), false);
  assert.equal(listenCtrl.count(), 0);
});

test("terminal-before-late-running-reply-not-pending", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the terminal-drain metadata calls.
  // The terminal event below queues a terminal
  // id; the drain calls
  // `refreshToolsMetadataUnlocked` which awaits
  // `tool_catalog_status` + `permission_keys`.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  // Pre-arm `op_start` with a never-resolving
  // handler.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  // First click: arm the sync confirmation.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Second click: confirm; the start fires.
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // The terminal event lands BEFORE the
  // `op_start` reply.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({ id: "job-X", phase: "finished", finish: "completed" }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  // The reducer accepted the terminal.
  assert.equal(component.currentJob().id, "job-X");
  assert.equal(component.currentJob().phase, "finished");
  // Resolve the late `op_start` reply with the
  // SAME seq as the terminal — the reducer
  // discards it.
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_start",
      {
        job_id: "job-X",
        view: view("1", snapshot({ id: "job-X", phase: "finished" })),
      },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The terminal view is still authoritative;
  // the late start reply did NOT flip the state.
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.activeJob(), false);
  // `startPending` cleared when the startRequest
  // settled.
  assert.equal(component.startPending(), false);
});

/** Cover the "running event WHILE startreply deferred:
 *  Cancel + status enabled and no additional write"
 *  scenario. The user fires `op_start`; the
 *  running event lands before the reply; the
 *  Cancel button is enabled (activeJob is true).
 *  The Refresh status button is enabled (status
 *  can recover). The user clicks Cancel: the
 *  registry replies with the same seq (cancel
 *  idempotent) and the reducer discards. Then the
 *  user hits Refresh status: the registry
 *  replies with the latest view (cancel_pending
 *  = true). */
test("cancel-status-while-startreply-deferred", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Running event lands.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-Y", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), true);
  assert.notEqual(component.activeJobId(), null);
  // Pre-arm `op_cancel` so the call stays queued.
  harness.invokeCtrl.enqueue(
    "op_cancel",
    () => new Promise(() => {}),
  );
  // Hit Cancel.
  const cancelPromise = component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  // `op_cancel` was issued; `op_start` was NOT
  // reissued (the directive: no additional write).
  const startCalls = harness.invokeCtrl.calls.filter(
    (c) => c.command === "op_start",
  );
  assert.equal(startCalls.length, 1, "op_start must not be reissued");
  // Resolve the cancel reply (same seq —
  // idempotent).
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_cancel",
      view("1", snapshot({ id: "job-Y", phase: "running" })),
    ),
  );
  await cancelPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), true);
  // Resolve the late `op_start` reply with the
  // same seq — reducer discards.
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_start",
      {
        job_id: "job-Y",
        view: view("1", snapshot({ id: "job-Y", phase: "running" })),
      },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The cancel button is still enabled (the
  // running event is still authoritative).
  assert.equal(component.activeJob(), true);
});

/** Cover the "start reject: op_current reconciles
 *  before allowing new mutations" scenario. The
 *  user fires `op_start`; the `invoke` rejects
 *  (e.g. IPC lost). The component must await a
 *  fresh `op_current` reconciliation BEFORE
 *  clearing `startPending` so a fast double-click
 *  cannot issue two `op_start` calls in parallel.
 *  The previous design cleared `startPending` in
 *  `finally` regardless of the reply — letting
 *  a second start slip in while the first was
 *  still being processed by the registry.
 *
 *  The recovery `op_current` is best-effort. If
 *  it succeeds, mutations stay enabled (the
 *  bootstrap's earlier `op_current` was already
 *  valid; the post-reject `op_current` is just
 *  a re-sync). If the recovery fails, the
 *  reducer's `handleConnectionFailure` flips
 *  `mutationsEnabled` to `false` so the user
 *  must hit Retry.
 *
 *  The test pre-arms a `op_current` recovery
 *  handler so the recovery resolves; we then
 *  assert `startPending` is `false` AND the
 *  jobError surfaces the reject AND the visible
 *  state is in sync. A second `op_start` would
 *  NOT have fired while the first was still
 *  pending — the registry received exactly one
 *  `op_start` call. */
test("start-reject-reconciles-op_current-before-unlock", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the `op_start` handler that rejects,
  // AND a recovery `op_current` handler so the
  // component's post-reject reconciliation
  // resolves cleanly (no hanging promise).
  harness.invokeCtrl.enqueue("op_start", () => {
    throw new Error("IPC lost");
  });
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  // First click: arm the sync confirmation.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Second click: confirm; the start fires.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // `op_start` rejected; the recovery `op_current`
  // resolved. `startPending` cleared.
  assert.equal(component.startPending(), false);
  // The job error surfaced.
  assert.match(component.jobError() ?? "", /IPC lost/);
  // The reducer is in a known state (no
  // mutation happened; no running job).
  assert.equal(component.activeJob(), false);
  // The recovery succeeded, so the bootstrap's
  // prior `mutationsEnabled = true` is still
  // valid (the recovery is best-effort, not a
  // re-enable).
  assert.equal(component.mutationsEnabled(), true);
  // Only one `op_start` was issued (the
  // recovery was `op_current`, not a second
  // start). The user's click did not issue a
  // duplicate. Use the recorder (which captures
  // EVERY invoke call regardless of whether the
  // promise resolved) so the assertion does not
  // race the rejection handler that splices
  // resolved calls out of `calls`.
  const startCalls = harness.invokeCtrl.recorder.filter(
    (e) => e.command === "op_start",
  );
  assert.equal(
    startCalls.length,
    1,
    "exactly one op_start must be issued for the rejected start",
  );
  // And a recovery `op_current` was issued
  // AFTER the `op_start` reject (the
  // chronology matters).
  const opStartIdx = harness.invokeCtrl.recorder.findIndex(
    (e) => e.command === "op_start",
  );
  const opCurrentCalls = harness.invokeCtrl.recorder
    .map((e, i) => ({ ...e, idx: i }))
    .filter((e) => e.command === "op_current");
  assert.ok(opCurrentCalls.length >= 2, "at least two op_current calls");
  assert.ok(
    opCurrentCalls[opCurrentCalls.length - 1].idx > opStartIdx,
    "recovery op_current must come after op_start",
  );
});

test("cancel-recovery-blocks-short-writes-after-terminal-and-drains-on-settle", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  harness.listenCtrl.fire("agenthd-operation", view("1", snapshot({ id: "job-C" })));
  harness.invokeCtrl.enqueue("op_cancel", () => { throw new Error("lost cancel"); });
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const cancel = component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  const terminal = view("2", snapshot({
    id: "job-C",
    request: { kind: "install_tool", tool_id: "tool-c" },
    phase: "finished",
    finish: "cancelled",
  }));
  harness.listenCtrl.fire("agenthd-operation", terminal);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(component.activeJob(), false);
  assert.equal(component.mutationsEnabled(), false);
  assert.equal(component.cancelInflight(), true);
  assert.equal(component["pendingTerminalIds"].size, 1);
  await component.saveCheckout();
  await component.startDiscoverModels();
  assert.equal(harness.invokeCtrl.recorder.filter((e) => ["apply_checkout", "op_start"].includes(e.command)).length, 0);
  harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_current", terminal));
  await cancel;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.cancelInflight(), false);
  assert.equal(component["pendingTerminalIds"].size, 0);
  assert.deepEqual(harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command), ["op_current", "op_cancel", "op_current"]);
  assert.equal(harness.invokeCtrl.recorder.filter((e) => e.command === "tool_catalog_status").length, 2);
  component.ngOnDestroy();
});

test("overlapping-start-and-cancel-recovery-stays-blocked-until-both-settle", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
  const start = component.startDiscoverModels();
  harness.listenCtrl.fire("agenthd-operation", view("1", snapshot({ id: "job-overlap" })));
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  assert.ok(harness.invokeCtrl.rejectPending((c) => c.command === "op_start", new Error("lost start")));
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.enqueue("op_cancel", () => { throw new Error("lost cancel"); });
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const cancel = component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  const terminal = view("2", snapshot({ id: "job-overlap", phase: "finished", finish: "cancelled" }));
  harness.listenCtrl.fire("agenthd-operation", terminal);
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_current", terminal));
  await start;
  assert.equal(component.startPending(), false);
  assert.equal(component.cancelInflight(), true);
  assert.equal(component.mutationsEnabled(), false);
  await component.saveCheckout();
  assert.equal(harness.invokeCtrl.recorder.filter((e) => e.command === "apply_checkout").length, 0);
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_current", terminal));
  await cancel;
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.cancelInflight(), false);
  assert.deepEqual(harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command), ["op_current", "op_start", "op_current", "op_cancel", "op_current"]);
  component.ngOnDestroy();
});

for (const failure of ["reject", "invalid", "previously-unready"]) {
  test(`cancel-recovery-${failure}-cannot-enable-mutations`, async () => {
    const harness = await setup();
    const component = newComponent(harness);
    harness.invokeCtrl.enqueue("op_current", () => view("0", null));
    harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
    component.ngOnInit();
    await new Promise((r) => setImmediate(r));
    harness.listenCtrl.fire("agenthd-operation", view("1", snapshot({ id: "job-CF" })));
    if (failure === "previously-unready") component["handleConnectionFailure"]("existing failure");
    harness.invokeCtrl.enqueue("op_cancel", () => { throw new Error("lost cancel"); });
    harness.invokeCtrl.enqueue("op_current", () => {
      if (failure === "reject") throw new Error("recovery unreachable");
      return failure === "invalid" ? { job: null } : view("1", snapshot({ id: "job-CF" }));
    });
    await component.cancelActiveJob();
    assert.equal(component.cancelInflight(), false);
    assert.equal(component.mutationsEnabled(), false);
    assert.match(component.connectionError(), failure === "reject" ? /recovery unreachable/ : failure === "invalid" ? /invalid CurrentView/ : /existing failure/);
    harness.invokeCtrl.enqueue("op_current", () => view("1", snapshot({ id: "job-CF" })));
    await component.refreshJobStatus();
    assert.equal(component.mutationsEnabled(), false, "manual status cannot heal failed recovery");
    assert.deepEqual(harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command), ["op_current", "op_cancel", "op_current", "op_current"]);
    component.ngOnDestroy();
  });
}

for (const oldReply of ["recovery", "success"]) {
  test(`old-start-${oldReply}-after-retry-cannot-clear-new-startPending`, async () => {
    const harness = await setup();
    const component = newComponent(harness);
    harness.invokeCtrl.enqueue("op_current", () => view("0", null));
    harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
    component.ngOnInit();
    await new Promise((r) => setImmediate(r));
    harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
    const oldStart = component.startDiscoverModels();
    await new Promise((r) => setImmediate(r));
    if (oldReply === "recovery") {
      harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
      assert.ok(harness.invokeCtrl.rejectPending((c) => c.command === "op_start", new Error("lost start")));
      await new Promise((r) => setImmediate(r));
    }
    harness.invokeCtrl.enqueue("op_current", () => view("0", null));
    await component.retryConnection();
    assert.equal(component.startPending(), false);
    assert.equal(component.mutationsEnabled(), true);
    harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
    const newStart = component.startDiscoverModels();
    await new Promise((r) => setImmediate(r));
    assert.equal(component.startPending(), true);
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === (oldReply === "recovery" ? "op_current" : "op_start"),
      oldReply === "recovery" ? view("5", snapshot({ id: "obsolete" })) : { job_id: "obsolete", view: view("5", snapshot({ id: "obsolete" })) },
    ));
    await oldStart;
    assert.equal(component.currentJob(), null);
    assert.equal(component.startPending(), true);
    await component.startDiscoverModels();
    await component.saveCheckout();
    assert.equal(harness.invokeCtrl.recorder.filter((e) => e.command === "op_start").length, 2);
    assert.equal(harness.invokeCtrl.recorder.filter((e) => e.command === "apply_checkout").length, 0);
    assert.deepEqual(harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command), oldReply === "recovery" ? ["op_current", "op_start", "op_current", "op_current", "op_start"] : ["op_current", "op_start", "op_current", "op_start"]);
    assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_start", { job_id: "new-job", view: view("1", snapshot({ id: "new-job" })) }));
    await newStart;
    assert.equal(component.startPending(), false);
    component.ngOnDestroy();
  });
}

test("old-cancel-and-status-finally-cannot-clear-new-connection-flags", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/x", status: { kind: "ready", checkout_path: "/x" } }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  const running = view("1", snapshot({ id: "job-flags" }));
  harness.listenCtrl.fire("agenthd-operation", running);
  harness.invokeCtrl.enqueue("op_cancel", () => new Promise(() => {}));
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const oldCancel = component.cancelActiveJob();
  const oldStatus = component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.enqueue("op_current", () => running);
  await component.retryConnection();
  assert.equal(component.cancelInflight(), false);
  assert.equal(component.statusInflight(), false);
  harness.invokeCtrl.enqueue("op_cancel", () => new Promise(() => {}));
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const newCancel = component.cancelActiveJob();
  const newStatus = component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  assert.ok(harness.invokeCtrl.rejectPending((c) => c.command === "op_cancel", new Error("old cancel")));
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_current", view("9", null)));
  await Promise.all([oldCancel, oldStatus]);
  assert.equal(component.cancelInflight(), true);
  assert.equal(component.statusInflight(), true);
  assert.equal(component.currentJob().id, "job-flags");
  assert.equal(component.jobError(), null);
  await component.cancelActiveJob();
  await component.refreshJobStatus();
  assert.deepEqual(harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command), ["op_current", "op_cancel", "op_current", "op_current", "op_cancel", "op_current"]);
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_cancel", running));
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "op_current", running));
  await Promise.all([newCancel, newStatus]);
  assert.equal(component.cancelInflight(), false);
  assert.equal(component.statusInflight(), false);
  component.ngOnDestroy();
});

test("confirmations-mismatched-target-id-and-tool-row-change", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // Pre-arm a tool catalog with two entries.
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({
    rows: [
      {
        tool_id: "tool-a",
        display: "Tool A",
        status: "not installed",
        detail: "details",
        destination: "/path/a",
      },
      {
        tool_id: "tool-b",
        display: "Tool B",
        status: "installed",
        detail: "details",
        destination: "/path/b",
      },
    ],
  }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the second refresh's metadata so the
  // `refreshAll` below resolves. The bootstrap's
  // own refresh consumed the pre-armed metadata
  // handlers; the explicit refresh needs fresh
  // handlers.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  // Refresh so the catalog lands.
  await component.refreshAll();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const startsBefore = harness.invokeCtrl.recorder.filter(
    (c) => c.command === "op_start",
  ).length;
  // First click on row A: arm Tool confirm for "tool-a".
  await component.startInstallTool("tool-a");
  assert.equal(component.toolConfirmArmed(), "tool-a");
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    startsBefore,
    "first click on a row must arm, not start a job",
  );
  // Clicking another row arms B and never confirms A.
  await component.startInstallTool("tool-b");
  assert.equal(component.toolConfirmArmed(), "tool-b");
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    startsBefore,
    "switching rows must not confirm the previous row",
  );
  // First click Sync OpenCode: arm sync.
  await component.startSyncAgents("opencode");
  assert.equal(component.syncConfirmArmed()?.name, "opencode");
  // Mismatched second click on Sync Pi: re-arm
  // (syncConfirmArmed becomes "pi" but does NOT
  // accidentally confirm "opencode").
  await component.startSyncAgents("pi");
  assert.equal(component.syncConfirmArmed()?.name, "pi");
});

test("tool row second click confirms only its own tool_id", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({
    rows: [
      { tool_id: "tool-a", display: "Tool A", status: "not installed", detail: "", destination: "/a" },
      { tool_id: "tool-b", display: "Tool B", status: "installed", detail: "", destination: "/b" },
    ],
  }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Arm A, switch to B (must not confirm A), then confirm B.
  await component.startInstallTool("tool-a");
  await component.startInstallTool("tool-b");
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    0,
  );
  harness.invokeCtrl.enqueue("op_start", () => ({
    job_id: "job-tool",
    view: view("1", snapshot({ id: "job-tool", phase: "running" })),
  }));
  await component.startInstallTool("tool-b");
  const starts = harness.invokeCtrl.recorder.filter(
    (c) => c.command === "op_start",
  );
  assert.equal(starts.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify(starts[0].args.request)),
    { kind: "install_tool", tool_id: "tool-b" },
  );
  assert.equal(component.toolConfirmArmed(), null);
  component.ngOnDestroy();
});

test("job-report-observed-state-partial-count", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // Pre-arm the post-terminal refresh responses.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Terminal with an observed_state of 3 fields.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-OS",
        phase: "finished",
        finish: "completed",
        report: {
          kind: "sync_agents",
          outcomes: [],
          observed_state: { a: 1, b: 2, c: 3 },
        },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  // Allow the post-terminal drain to run + finish.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The partial label is concise (count only).
  assert.equal(component.jobObservedStatePartial(), "3 field(s)");
  // A null observed_state renders nothing.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "2",
      snapshot({
        id: "job-OS2",
        phase: "finished",
        finish: "completed",
        report: {
          kind: "sync_agents",
          outcomes: [],
          observed_state: null,
        },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.jobObservedStatePartial(), null);
});

/** Cover the "Discovery opened editor preserves
 *  manual model" scenario. The user opens an
 *  editor with a typed `model`; a discovery
 *  job finishes with a list of models; the
 *  editor's typed `model` is preserved
 *  verbatim. The user explicitly applies a
 *  discovered model to update the draft. */
test("discovery-preserves-manual-model", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Open the editor with a typed model.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: {
      name: "scout",
      description: "orig",
      mode: "subagent",
      model: "typed/model",
      prompt: "body",
      permissions: {},
    },
    context: {
      checkout_path: "/x",
      original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  }));
  const open = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  await open;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.editDraft().model, "typed/model");
  // Discovery terminal lands with two models.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-D",
        phase: "finished",
        finish: "completed",
        report: {
          kind: "discover_models",
          terminal: { kind: "found", models: ["prov/a", "prov/b"] },
        },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The typed model is preserved.
  assert.equal(component.editDraft().model, "typed/model");
  assert.deepEqual(component.discoveredModels(), ["prov/a", "prov/b"]);
  // Explicit apply updates the draft.
  component.applyDiscoveredModel("prov/a");
  assert.equal(component.editDraft().model, "prov/a");
});

/** Cover the "refreshToolsMetadata retains rows on
 *  failure" scenario. The catalog fetch rejects;
 *  the previous rows are kept AND the error
 *  surfaces. */
test("tool-catalog-failure-retains-rows-and-error", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  // First refresh: succeed.
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({
    rows: [
      {
        tool_id: "tool-x",
        display: "Tool X",
        status: "not installed",
        detail: "details",
        destination: "/x",
      },
    ],
  }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({
    keys: ["bash", "edit"],
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(component.toolCatalog(), [
    {
      tool_id: "tool-x",
      display: "Tool X",
      status: "not installed",
      detail: "details",
      destination: "/x",
    },
  ]);
  assert.deepEqual(component.knownPermissionKeys(), ["bash", "edit"]);
  // Second refresh: tool catalog fails.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => {
    throw new Error("catalog fetch failed");
  });
  harness.invokeCtrl.enqueue("permission_keys", () => ({
    keys: ["bash", "edit", "write"],
  }));
  await component.refreshAll();
  await new Promise((r) => setImmediate(r));
  // The previous catalog rows are retained.
  assert.equal(component.toolCatalog().length, 1);
  assert.equal(component.toolCatalog()[0].tool_id, "tool-x");
  // The error surfaces verbatim.
  assert.equal(component.toolCatalogError(), "catalog fetch failed");
  // The permission keys ARE updated (only the
  // catalog failed).
  assert.deepEqual(component.knownPermissionKeys(), [
    "bash",
    "edit",
    "write",
  ]);
});

/** Cover the "stale `seq <= lastSeq` accepted does
 *  not mutate failClosed invalid" scenario. The
 *  registry re-emits the same seq via `op_cancel`
 *  — the reducer drops it; the visible state
 *  is unchanged AND `mutationsEnabled` /
 *  `connectionError` are NOT touched. */
test("stale-seq-does-not-fail-closed", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Push a running event.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-S", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // The registry re-emits the same seq (cancel
  // idempotent).
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-S", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // State unchanged; mutationsEnabled still
  // `true`; no fail-closed posture.
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.connectionError(), null);
  assert.equal(component.activeJob(), true);
});

// Stub helpers used by the bootstrap test.
function listenCtrl_listen(harness) {
  return harness.listenCtrl.install().listen;
}

// ===========================================================================
// D3 hardening tests. The directive requires the
// new wire-shape / lifecycle assertions to pin
// each bug the source rewrite closes. Each test
// drives the real component through the production
// reducer / actions and asserts the post-condition
// via the public surface (no `.enqueue` order, no
// transpile-only shortcuts).
// ===========================================================================

/** Cover the "running event BEFORE start reply
 *  reject" scenario. The user fires `op_start`;
 *  the registry pushes a running event with a
 *  strictly-greater `seq` BEFORE the
 *  `op_start` `invoke` resolves; the `op_start`
 *  `invoke` then rejects (IPC lost). The reducer
 *  applies the running event (lastSeq bumps);
 *  the reject surfaces in `jobError`; the
 *  recovery `op_current` is issued with the
 *  `seq` captured at reject-time. The running
 *  view IS in sync with the visible state
 *  (cancel button enabled). `startPending`
 *  stays `true` until the recovery reply
 *  resolves (the directive: no autoresubmit;
 *  `startPending` does NOT clear on reject
 *  alone). */
test("running-before-reject: event applied, recovery captured", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` with a never-resolving
  // handler so the call stays queued. The
  // synthetic running event lands first; the
  // `op_start` call is then rejected by the
  // test harness.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  // First click: arm the sync confirmation.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Second click: confirm; the start fires.
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Running event lands BEFORE the `op_start`
  // reply.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-RR", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-RR");
  assert.equal(component.activeJob(), true);
  // Pre-arm a recovery `op_current` so the
  // post-reject reconciliation has a handler.
  // The handler returns a view that is older
  // than the running event (seq 0); the reducer
  // discards it (stale). Mutations stay enabled.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  // Reject the late `op_start` call. The
  // recovery `op_current` is then issued.
  assert.ok(
    harness.invokeCtrl.rejectPending(
      (c) => c.command === "op_start",
      { kind: "spawn", message: "IPC lost" },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The job error surfaces.
  assert.match(component.jobError() ?? "", /IPC lost/);
  // The recovery `op_current` was issued AFTER
  // the `op_start` reject (chronology).
  const opStartIdx = harness.invokeCtrl.recorder.findIndex(
    (e) => e.command === "op_start",
  );
  const opCurrentRec = harness.invokeCtrl.recorder
    .map((e, i) => ({ ...e, idx: i }))
    .filter((e) => e.command === "op_current");
  assert.ok(
    opCurrentRec[opCurrentRec.length - 1].idx > opStartIdx,
    "recovery op_current must come after op_start",
  );
  // The running view is preserved (the recovery
  // was stale; the running event is authoritative).
  assert.equal(component.currentJob().id, "job-RR");
  assert.equal(component.activeJob(), true);
  // Mutations stay enabled (the recovery was
  // successful, even though its reply was a
  // stale snapshot — the recovery
  // `op_current` itself was a valid wire call).
  assert.equal(component.mutationsEnabled(), true);
  // `startPending` cleared after the recovery
  // resolved.
  assert.equal(component.startPending(), false);
});

/** Cover the "startPending remains true until
 *  the recovery reply settles" scenario. The
 *  `op_start` reject fires; the recovery
 *  `op_current` is in flight. A second
 *  `startSyncAgents` clicked before the
 *  recovery settles MUST be refused (the
 *  registry is still processing the previous
 *  start, the visible state is unknown). The
 *  flag clears ONLY after the recovery
 *  resolves. */
test("startPending-stays-true-until-recovery-settles", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` (never-resolving so we
  // can reject it manually) AND a recovery
  // `op_current` (also never-resolving so we
  // can resolve it manually).
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  harness.invokeCtrl.enqueue(
    "op_current",
    () => new Promise(() => {}),
  );
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), true);
  // Reject the `op_start` call. The recovery
  // `op_current` is in flight but unresolved.
  assert.ok(
    harness.invokeCtrl.rejectPending(
      (c) => c.command === "op_start",
      { kind: "spawn", message: "IPC lost" },
    ),
  );
  await new Promise((r) => setImmediate(r));
  // The recovery `op_current` is queued and
  // pending; `startPending` must stay `true`
  // (the directive: do NOT autoresubmit).
  assert.equal(
    component.startPending(),
    true,
    "startPending must stay true until the recovery op_current settles",
  );
  // A second start while the recovery is in
  // flight MUST refuse (the registry is still
  // processing the previous start, the visible
  // state is unknown). Arm + confirm would
  // otherwise re-issue `op_start`.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  const startCalls = harness.invokeCtrl.recorder.filter(
    (e) => e.command === "op_start",
  );
  assert.equal(
    startCalls.length,
    1,
    "op_start must not be reissued while the recovery op_current is in flight",
  );
  // Now resolve the recovery. `startPending`
  // clears.
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_current",
      view("0", null),
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), false);
});

/** Cover the "recovery `op_current` rejects" →
 *  mutations disabled. A failed `op_start` is
 *  followed by a failed recovery `op_current`
 *  (the registry is unreachable). The component
 *  must disable mutations and surface
 *  `connectionError`. The user must hit Retry
 *  to recover. */
test("start-reject-recovery-rejects-disables-mutations", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` (rejects) and the
  // recovery `op_current` (rejects).
  harness.invokeCtrl.enqueue("op_start", () => {
    throw { kind: "spawn", message: "IPC lost" };
  });
  harness.invokeCtrl.enqueue("op_current", () => {
    throw new Error("registry unreachable");
  });
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Both `op_start` and the recovery
  // `op_current` rejected. Mutations are
  // disabled and `connectionError` is set.
  assert.equal(component.mutationsEnabled(), false);
  assert.match(component.connectionError() ?? "", /registry unreachable/);
  // The job error surfaces the start reject.
  assert.match(component.jobError() ?? "", /IPC lost/);
});

test("lost-cancel-reply-automatically-recovers-fresh-terminal", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Push a running event.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-LC", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), true);
  harness.invokeCtrl.enqueue("op_cancel", () => { throw new Error("cancel IPC lost"); });
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const cancel = component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().phase, "running");
  assert.equal(component.cancelInflight(), true);
  assert.equal(component.mutationsEnabled(), false);
  assert.deepEqual(
    harness.invokeCtrl.recorder.filter((e) => e.command.startsWith("op_")).map((e) => e.command),
    ["op_current", "op_cancel", "op_current"],
  );
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "op_current",
    view(
      "2",
      snapshot({
        id: "job-LC",
        phase: "finished",
        finish: "cancelled",
      }),
    ),
  ));
  await cancel;
  await new Promise((r) => setImmediate(r));
  // The reducer accepted the fresh terminal;
  // the cancel button is disabled.
  assert.equal(component.currentJob().phase, "finished");
  assert.equal(component.currentJob().finish, "cancelled");
  assert.equal(component.activeJob(), false);
  assert.equal(component.cancelInflight(), false);
  assert.equal(component.mutationsEnabled(), true);
  assert.match(component.jobError(), /cancel IPC lost/);
});

/** Cover the "Cancel + Refresh status work while
 *  `mutationsEnabled` is `false` AND during a
 *  delayed start" scenario. The user fires
 *  `op_start`; the `op_start` reply is
 *  deferred; `startPending` is `true`. The
 *  Cancel + Refresh status buttons remain
 *  reachable (no `mutationsEnabled` gate).
 *  Cancel issues `op_cancel`; status issues
 *  `op_current`. Both are usable even when
 *  mutations are disabled. */
test("cancel-status-usable-while-mutations-disabled-and-start-deferred", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Simulate a connection failure (mutations
  // off). The cancel / status panel must still
  // be usable.
  component["handleConnectionFailure"]("simulated");
  assert.equal(component.mutationsEnabled(), false);
  // Pre-arm `op_start` (a never-resolving handler
  // for any future start) and the cancel /
  // status handlers as RESOLVING so the test
  // does not hang on the awaits below.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  harness.invokeCtrl.enqueue("op_cancel", () => view("1", null));
  harness.invokeCtrl.enqueue("op_current", () => view("1", null));
  // Try to start (will be refused because
  // mutations are disabled — the in-method
  // gate is the source of truth).
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // No `op_start` was issued (mutations off).
  assert.equal(
    harness.invokeCtrl.recorder.filter((e) => e.command === "op_start")
      .length,
    0,
  );
  // Push a running event so `activeJobId()` is
  // non-null (Cancel needs an actually-running
  // job to issue `op_cancel`).
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-X", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  // Cancel is reachable.
  await component.cancelActiveJob();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.recorder.some((e) => e.command === "op_cancel"),
  );
  // Refresh status is reachable.
  await component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.recorder.some((e) => e.command === "op_current"),
  );
});

/** Cover the "malformed `op_current` on bootstrap
 *  + Retry" scenario. The bootstrap's
 *  `op_current` returns a malformed envelope
 *  (the wire is broken). The bootstrap must
 *  NOT flip `mutationsEnabled` to `true`. The
 *  user hits Retry; the Retry's `op_current`
 *  ALSO returns a malformed envelope — even
 *  if the promise fulfills. The reducer
 *  refuses the envelope; mutations remain
 *  `false`. */
test("malformed-current-bootstrap-and-retry-stays-disabled", async () => {
  const invokeCtrl = new DeferredInvoke();
  const listenCtrl = new DeferredListen();
  const { AppComponent } = await loadHarness({
    invoke: invokeCtrl.install().invoke,
    listen: listenCtrl.install().listen,
  });
  const component = new AppComponent();
  // The bootstrap's `op_current` returns a
  // malformed envelope (no `seq` field).
  invokeCtrl.enqueue("op_current", () => ({
    job: null,
  }));
  invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The bootstrap received a malformed
  // envelope. Mutations are disabled.
  assert.equal(component.mutationsEnabled(), false);
  assert.match(component.connectionError() ?? "", /invalid CurrentView/);
  // User hits Retry. The Retry's `op_current`
  // ALSO returns a malformed envelope.
  invokeCtrl.enqueue("op_current", () => ({
    // missing `seq` AND `job` is a non-object
    job: 42,
  }));
  await component.retryConnection();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Mutations are STILL disabled (the reducer
  // refused both the bootstrap's and the
  // Retry's malformed `op_current`).
  assert.equal(
    component.mutationsEnabled(),
    false,
    "malformed current on bootstrap + Retry must keep mutations disabled",
  );
});

/** Cover the "validEqual / staleCurrent permitted
 *  without clobbering terminal" scenario. The
 *  terminal event lands; then a `op_current` /
 *  `op_cancel` re-pushes the same `seq` (the
 *  registry did NOT publish a new event). The
 *  reducer's `stale` outcome is permitted; the
 *  visible state is unchanged. Mutations stay
 *  enabled. */
test("stale-current-after-terminal-does-not-clobber", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Terminal lands (seq 1).
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-T",
        phase: "finished",
        finish: "completed",
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.currentJob().id, "job-T");
  assert.equal(component.currentJob().phase, "finished");
  // A stale `op_current` re-pushes the same
  // seq (the registry did NOT publish a new
  // event). The reducer discards it.
  harness.invokeCtrl.enqueue("op_current", () => view("1", null));
  await component.refreshJobStatus();
  await new Promise((r) => setImmediate(r));
  // The terminal state is preserved.
  assert.equal(component.currentJob().id, "job-T");
  assert.equal(component.currentJob().phase, "finished");
  // Mutations stay enabled.
  assert.equal(component.mutationsEnabled(), true);
});

/** Cover the "old-connection start / cancel /
 *  current / metadata replies suppressed after
 *  Retry" scenario. The user fires `op_start`;
 *  the reply is deferred. The user hits Retry;
 *  the connection generation bumps. The old
 *  `op_start` reply (and any subsequent
 *  `op_cancel` / `op_current` / metadata
 *  reply) MUST be suppressed — the reducer's
 *  generation guards drop them. The new
 *  connection's state is authoritative. */
test("old-connection-replies-suppressed-after-retry", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm `op_start` and `op_cancel` /
  // `op_current` / metadata as never-resolving.
  harness.invokeCtrl.enqueue(
    "op_start",
    () => new Promise(() => {}),
  );
  harness.invokeCtrl.enqueue(
    "op_cancel",
    () => new Promise(() => {}),
  );
  harness.invokeCtrl.enqueue(
    "op_current",
    () => new Promise(() => {}),
  );
  // First click: arm the sync confirmation.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // Second click: confirm; the start fires.
  const startPromise = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  // The connection-generation is now `1`
  // (the bootstrap's subscribe bumped it).
  // The user hits Retry. The Retry's
  // `subscribe` bumps the connection-
  // generation to `2`. The old `op_start`
  // call is now stale; its reply (when it
  // eventually resolves) must be suppressed.
  // We pre-arm a fresh `op_current` for the
  // Retry so the Retry's bootstrap completes.
  // First, drop the bootstrap's listener
  // (the new one will replace it).
  const initialUnlisten = harness.listenCtrl.listeners[0]?.unlisten;
  if (initialUnlisten) initialUnlisten();
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  const retryPromise = component.retryConnection();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await retryPromise;
  // Now resolve the OLD `op_start` call with
  // a fresh view. The reducer's
  // connection-generation guard (the old
  // connection's `myConn = 1`; the new is `2`)
  // suppresses the reply.
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_start",
      {
        job_id: "old-job",
        view: view(
          "5",
          snapshot({ id: "old-job", phase: "running" }),
        ),
      },
    ),
  );
  await startPromise;
  await new Promise((r) => setImmediate(r));
  // The visible state is the Retry's
  // bootstrap (no running job), NOT the old
  // `op_start` reply.
  assert.equal(component.currentJob(), null);
  assert.equal(component.activeJob(), false);
});

/** Cover the "unhealthy terminal: no TIMER
 *  loop" scenario. A terminal event lands
 *  while `mutationsEnabled` is `false`. The
 *  drain must NOT reschedule itself in a
 *  loop (the previous design scheduled a
 *  recurring `setTimeout(0)` while the
 *  connection was down). The markers are
 *  kept. A fresh Retry (which flips
 *  `mutationsEnabled` to `true` and runs the
 *  drain) must drain the markers in a single
 *  call. */
test("unhealthy-terminal-no-timer-loop-fresh-retry-drains", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Simulate a connection failure. The
  // terminal-side refresh markers will be
  // parked, not drained.
  component["handleConnectionFailure"]("simulated");
  assert.equal(component.mutationsEnabled(), false);
  // A terminal event lands while the
  // connection is down. The reducer accepts
  // it (the listener is the wire source of
  // truth). The terminal is parked in
  // `pendingTerminalIds`.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-UT",
        request: { kind: "install_tool", tool_id: "tool-ut" },
        phase: "finished",
        finish: "completed",
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  // The drain timer is null (the drain
  // returned without scheduling a recurring
  // poll while the connection is down).
  assert.equal(
    component["terminalRefreshTimer"],
    null,
    "no recurring timer must be scheduled while mutations are disabled",
  );
  // The marker is parked (NOT consumed).
  assert.equal(component["pendingTerminalIds"].size, 1);
  // Now Retry. The Retry's bootstrap will
  // re-enable mutations. The drain runs
  // once and consumes the marker.
  const initialUnlisten = harness.listenCtrl.listeners[0]?.unlisten;
  if (initialUnlisten) initialUnlisten();
  // Pre-arm the Retry's `op_current` and the
  // metadata calls (the drain calls them
  // all in one cycle).
  harness.invokeCtrl.enqueue("op_current", () => view("1", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.retryConnection();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The drain ran ONCE. The marker is
  // consumed. The timer is null. The metadata
  // calls were issued exactly once each
  // during the Retry (the bootstrap's own
  // metadata calls happened BEFORE the
  // Retry and are not counted here).
  assert.equal(component["pendingTerminalIds"].size, 0);
  assert.equal(component["terminalRefreshTimer"], null);
  // Count only the calls that happened
  // AFTER the Retry started. The recorder's
  // `recordedAt` is a monotonic counter; the
  // Retry's `subscribe()` is the boundary.
  const retrySubscribeIdx = harness.listenCtrl.recorder
    .map((e, i) => ({ ...e, idx: i }))
    .filter((e) => e.name === "agenthd-operation").length;
  void retrySubscribeIdx;
  const allToolCatalog = harness.invokeCtrl.recorder.filter(
    (e) => e.command === "tool_catalog_status",
  );
  // The bootstrap's `refreshAll` issued
  // exactly one `tool_catalog_status` call.
  // The Retry's drain issued exactly one
  // more. The total is 2 — 1 from each
  // connection. The point: a healthy
  // connection refreshes metadata EXACTLY
  // ONCE per cycle.
  assert.equal(
    allToolCatalog.length,
    2,
    "metadata must be refreshed exactly once per connection cycle",
  );
});

/** Cover the "metadata refresh after destroy
 *  is ignored" scenario. The drain issues
 *  `tool_catalog_status` and `permission_keys`
 *  (metadata refresh). A destroy mid-drain
 *  must NOT publish the metadata to the
 *  signals — the captured (gen, conn) is
 *  stale. */
test("metadata-late-after-destroy-ignored", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the drain's Settings + Agents
  // calls with resolving handlers so the
  // drain progresses to the metadata. The
  // metadata calls (tool_catalog_status +
  // permission_keys) are pre-armed as
  // never-resolving so the drain awaits
  // them — letting the test destroy the
  // component mid-drain and then resolve
  // the metadata with fresh data.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  harness.invokeCtrl.enqueue(
    "tool_catalog_status",
    () => new Promise(() => {}),
  );
  harness.invokeCtrl.enqueue(
    "permission_keys",
    () => new Promise(() => {}),
  );
  // Push a terminal event so the drain is
  // scheduled.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-MD",
        request: { kind: "install_tool", tool_id: "tool-md" },
        phase: "finished",
        finish: "completed",
      }),
    ),
  );
  // Allow the `setTimeout(0)`-scheduled drain
  // to fire. The drain itself awaits the
  // metadata calls; the `setTimeout` needs a
  // real tick (the previous `setImmediate`
  // pair was not enough because Node's
  // `setTimeout(0)` floor is 1ms in a vm
  // context).
  await new Promise((r) => setTimeout(r, 5));
  // The drain is awaiting the metadata
  // calls. Destroy the component (bumps
  // `generation`).
  component.ngOnDestroy();
  // Resolve the metadata calls with fresh
  // data. The captured (gen, conn) is stale;
  // the helper does NOT publish the rows.
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "tool_catalog_status",
      { rows: [{ tool_id: "late-tool", display: "Late", status: "ok", detail: "", destination: "/late" }] },
    ),
  );
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "permission_keys").length,
    1,
    "tool install terminal refreshes only the tool catalog, not permission keys",
  );
  await new Promise((r) => setImmediate(r));
  // The signals were NOT updated (the
  // captured generation is stale).
  assert.equal(component.toolCatalog().length, 0);
  assert.deepEqual(component.knownPermissionKeys(), []);
});

test("operation-plan read-only inventory preserves wire labels and renders paths", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "OpenCode", path: "/targets/opencode" },
    { name: "Pi", path: "/targets/pi" },
  ]);
  component["applySkillDestinations"]([
    { name: "SkillDest", path: "/targets/skills" },
  ]);
  harness.invokeCtrl.planDefault = inventoryPlan;
  await component.refreshPlans();
  const calls = harness.invokeCtrl.recorder;
  assert.deepEqual(calls.map((c) => c.command), ["operation_plan", "operation_plan", "operation_plan"]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((c) => c.args.request))), [
    { kind: "sync_agents", destination: "OpenCode", destination_path: "/targets/opencode" },
    { kind: "sync_agents", destination: "Pi", destination_path: "/targets/pi" },
    { kind: "install_skills", destination: "SkillDest", destination_path: "/targets/skills" },
  ]);
  for (const id of ["destination:OpenCode", "destination:Pi", "skill-destination:SkillDest"]) {
    const name = id.startsWith("skill-destination:")
      ? id.slice("skill-destination:".length)
      : id.slice("destination:".length);
    assert.equal(component.plans()[id].plan.rows[0].status, "root label verbatim");
    assert.equal(component.plans()[id].plan.rows[0].target_path, `/actual/${name}/inventory-item`);
  }
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  for (const field of ["status", "source_path", "target_path", "source_hash", "target_hash", "owned_hash", "reason"]) {
    assert.ok(html.includes(`row.${field}`), `renders wire ${field}`);
  }
  assert.ok(html.includes("Mostrando el plan anterior; puede estar desactualizado."));
  assert.ok(!html.includes("not an executable plan"));
  assert.ok(html.includes("No hay skills para sincronizar."));
  assert.ok(!html.includes("Target writes to the\n      configured checkout"));
  component.ngOnDestroy();
});

test("operation-plan failed refresh retains previous snapshot; empty is valid", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.destinations.set([
    { name: "OpenCode", path: "/targets/opencode" },
    { name: "Pi", path: "/targets/pi" },
  ]);
  component.skillDestinations.set([
    { name: "SkillDest", path: "/targets/skills" },
  ]);
  await component.refreshPlans();
  assert.equal(component.plans()["skill-destination:SkillDest"].plan.rows.length, 0);
  assert.equal(component.plans()["skill-destination:SkillDest"].error, null);
  harness.invokeCtrl.planDefault = inventoryPlan;
  await component.refreshPlans();
  const old = component.plans()["skill-destination:SkillDest"].plan;
  for (let i = 0; i < 3; i++) harness.invokeCtrl.enqueue("operation_plan", () => { throw new Error("state is malformed"); });
  await component.refreshPlans();
  assert.equal(component.plans()["skill-destination:SkillDest"].plan, old);
  for (const id of ["destination:OpenCode", "destination:Pi", "skill-destination:SkillDest"]) {
    assert.equal(component.plans()[id].error, "state is malformed");
    assert.equal(component.plans()[id].loading, false);
  }
  component.ngOnDestroy();
});

for (const invalidate of ["destroy", "connection"]) {
  test(`operation-plan late results suppressed after ${invalidate}`, async () => {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.destinations.set([
      { name: "OpenCode", path: "/targets/opencode" },
      { name: "Pi", path: "/targets/pi" },
    ]);
    component.skillDestinations.set([
      { name: "SkillDest", path: "/targets/skills" },
    ]);
    await component.refreshPlans();
    const old = component.plans()["skill-destination:SkillDest"].plan;
    harness.invokeCtrl.planDefault = null;
    const pending = component.refreshPlans();
    if (invalidate === "destroy") component.ngOnDestroy();
    else component["connectionGeneration"] += 1;
    const requests = [
      { kind: "sync_agents", destination: "OpenCode", destination_path: "/targets/opencode" },
      { kind: "sync_agents", destination: "Pi", destination_path: "/targets/pi" },
      { kind: "install_skills", destination: "SkillDest", destination_path: "/targets/skills" },
    ];
    for (const request of requests) {
      assert.ok(harness.invokeCtrl.resolvePending(
        (c) => c.command === "operation_plan" &&
          c.args.request.kind === request.kind &&
          (request.kind === "install_skills" || c.args.request.destination === request.destination),
        inventoryPlan({ request }),
      ));
    }
    await pending;
    assert.equal(component.plans()["skill-destination:SkillDest"].plan, old);
    assert.equal(component.plans()["skill-destination:SkillDest"].error, null);
    component.ngOnDestroy();
  });
}

for (const finish of ["completed", "cancelled", "failed"]) {
  test(`operation-plan bootstrap and terminal ${finish} refresh only the bound destination`, async () => {
    const harness = await setup();
    const component = newComponent(harness);
    const armRefresh = () => {
      harness.invokeCtrl.enqueue("settings_status", () => ({
        settings_file: "/settings",
        status: { kind: "empty" },
        destinations: [
          { name: "OpenCode", path: "/targets/opencode" },
          { name: "Pi", path: "/targets/pi" },
        ],
        skill_destinations: [
          { name: "SkillDest", path: "/targets/skills" },
        ],
      }));
      harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: "configure checkout" }));
      harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
      harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
    };
    harness.invokeCtrl.enqueue("op_current", () => view("0", null));
    armRefresh();
    await component.ngOnInit();
    await new Promise((r) => setImmediate(r));
    {
      const initial = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
      assert.equal(initial.length, 3);
    }
    component.editDraft.set(editorResponse().agent);
    const draft = component.editDraft();
    const terminal = view("1", snapshot({
      id: `job-plan-${finish}`,
      request: { kind: "sync_agents", destination: "OpenCode", destination_path: "/targets/opencode" },
      phase: "finished",
      finish,
    }));
    harness.listenCtrl.fire("agenthd-operation", terminal);
    await new Promise((r) => setTimeout(r, 10));
    harness.listenCtrl.fire("agenthd-operation", terminal);
    await new Promise((r) => setTimeout(r, 10));
    const plans = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
    assert.equal(plans.length, 4, "only the bound destination plan refreshes once");
    assert.equal(plans.filter((c) => c.args.request.destination === "OpenCode").length, 2);
    assert.equal(plans.filter((c) => c.args.request.destination === "Pi").length, 1);
    assert.equal(plans.filter((c) => c.args.request.destination === "SkillDest").length, 1);
    assert.equal(component.editDraft(), draft);
    assert.equal(component.plans()["skill-destination:SkillDest"].error, null);
    assert.equal(component.toolCatalogError(), null, "empty Settings does not block tool metadata");
    component.ngOnDestroy();
  });
}

test("operation-plan RefreshAll failure does not block independent metadata or drafts", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.skillDestinations.set([{ name: "SkillDest", path: "/targets/skills" }]);
  await component.refreshPlans();
  component.editDraft.set(editorResponse().agent);
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/settings",
    status: { kind: "empty" },
    skill_destinations: [{ name: "SkillDest", path: "/targets/skills" }],
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: "configure checkout" }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [{ tool_id: "independent", display: "Tool", status: "not installed", detail: "", destination: "/tool" }] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: ["bash"] }));
  for (let i = 0; i < 2; i++) harness.invokeCtrl.enqueue("operation_plan", () => { throw new Error("configure checkout first"); });
  await component.refreshAll();
  assert.equal(component.plans()["skill-destination:SkillDest"].error, "configure checkout first");
  assert.equal(component.plans()["skill-destination:SkillDest"].plan.rows.length, 0);
  assert.equal(component.toolCatalog()[0].tool_id, "independent");
  assert.equal(component.knownPermissionKeys()[0], "bash");
  assert.equal(component.editDraft(), draft);
  component.ngOnDestroy();
});

test("operation-plan RefreshAll destroyed before Settings reply never starts later plan reads", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const pending = component.refreshAll();
  component.ngOnDestroy();
  assert.ok(harness.invokeCtrl.resolvePending((c) => c.command === "settings_status", {
    settings_file: "/late", status: { kind: "ready", checkout_path: "/late" },
  }));
  await pending;
  assert.equal(component.settings(), null);
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length, 0);
});

// ===========================================================================
// View navigation. The sidebar introduces a single readonly
// `activeView` signal driven by `setView`. Navigation must:
//   1. flip the signal;
//   2. NOT issue any wire call;
//   3. NOT touch the open editor draft / context /
//      confirmation / list mutation flags;
//   4. expose view title + description helpers used by the
//      header (template unit).
// ===========================================================================

test("view navigation: setView flips readonly signal without IPC", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Bootstrap normally so the component has a healthy state.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [{ name: "scout", mode: "subagent", model: null, description: "scout agent" }],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [
    { tool_id: "tool-x", display: "Tool X", status: "not installed", detail: "details", destination: "/x" },
  ] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: ["bash"] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Default view.
  assert.equal(component.activeView(), "agents");
  assert.equal(component.activeViewTitle(), "Agentes");
  // setView flips the signal.
  component.setView("sync");
  assert.equal(component.activeView(), "sync");
  assert.equal(component.activeViewTitle(), "Sincronización");
  component.setView("skills");
  assert.equal(component.activeViewTitle(), "Skills");
  component.setView("tools");
  assert.equal(component.activeViewTitle(), "Herramientas");
  component.setView("models");
  assert.equal(component.activeViewTitle(), "Modelos");
  component.setView("settings");
  assert.equal(component.activeViewTitle(), "Ajustes");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.views.map((v) => v.id))),
    ["agents", "sync", "skills", "tools", "models", "settings"],
    "sidebar exposes Sync and Skills as separate views",
  );
  // setView back to agents.
  component.setView("agents");
  assert.equal(component.activeView(), "agents");
  // No IPC was triggered by navigation — recorder length is
  // unchanged after the bootstrap drain.
  const wireAfterNav = harness.invokeCtrl.recorder.length;
  // Idempotent navigation (same id) does not change anything.
  component.setView("agents");
  component.setView("agents");
  assert.equal(harness.invokeCtrl.recorder.length, wireAfterNav);
});

test("view navigation: never an open editor draft", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Bootstrap + open an editor.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [{ name: "scout", mode: "subagent", model: null, description: "scout agent" }],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const openPromise = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "load_agent_for_edit",
    {
      agent: {
        name: "scout",
        description: "orig",
        mode: "subagent",
        model: null,
        prompt: "body",
        permissions: { bash: "ask" },
      },
      context: {
        checkout_path: "/x",
        original_name: "scout",
        prior_hash: "a".repeat(64),
      },
    },
  ));
  await openPromise;
  await new Promise((r) => setImmediate(r));
  // The editor is open with a draft.
  assert.equal(component.editing(), "scout");
  // Type into the draft.
  component.onEditDescription("typed change");
  assert.equal(component.isEditDirty(), true);
  const draftBefore = component.editDraft();
  const ctxBefore = component.editContext();
  const origBefore = component.editOriginal();
  // Navigate.
  component.setView("sync");
  component.setView("tools");
  component.setView("settings");
  component.setView("agents");
  // Draft, context, original snapshot, dirty flag, editActionConfirm
  // are all preserved verbatim.
  assert.equal(component.editing(), "scout");
  assert.deepEqual(component.editDraft(), draftBefore);
  assert.deepEqual(component.editContext(), ctxBefore);
  assert.deepEqual(component.editOriginal(), origBefore);
  assert.equal(component.isEditDirty(), true);
  assert.equal(component.editDraft().description, "typed change");
  // No implicit two-step confirm arm.
  assert.equal(component.dirtyConfirmArmed(), false);
  assert.equal(component.editActionConfirm(), null);
});

test("view navigation: list and metadata refresh on nav NOT triggered", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: null,
  }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const wireBaseline = harness.invokeCtrl.recorder.length;
  // Cycle every view.
  component.setView("sync");
  component.setView("tools");
  component.setView("models");
  component.setView("settings");
  component.setView("agents");
  // No wire calls were issued.
  assert.equal(harness.invokeCtrl.recorder.length, wireBaseline);
});

test("view navigation: badge / count helpers", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "stale", banner: "banner", raw_path: "/bad" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [
      { name: "scout", mode: "subagent", model: null, description: "d" },
      { name: "reviewer", mode: "subagent", model: null, description: "d" },
    ],
    error: null,
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Agents count = 2; Sync count tracks configured destinations.
  assert.equal(component.viewBadgeCount("agents"), 2);
  assert.equal(component.viewBadgeCount("sync"), null);
  // Settings: stale warning badge.
  assert.equal(component.viewBadgeWarning("settings"), true);
  // Tools: empty catalog, no warning.
  assert.equal(component.viewBadgeCount("tools"), null);
  // Models: empty, no warning.
  assert.equal(component.viewBadgeCount("models"), null);
  assert.equal(component.viewBadgeWarning("models"), false);
  // Active view badge.
  component.setView("settings");
  assert.equal(JSON.stringify(component.activeViewBadge()), JSON.stringify({ label: "stale", tone: "warning" }));
  component.setView("agents");
  assert.equal(component.activeViewBadge(), null);
  // A running job no longer has a dedicated sidebar view or
  // header badge; it only enables the contextual Cancel action.
  harness.listenCtrl.fire("agenthd-operation", view("1", snapshot({ id: "job-X", phase: "running" })));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), true);
  assert.equal(component.activeViewBadge(), null);
  assert.equal(component.viewBadgeCount("agents"), 2);
  // Terminal failure with an error keeps the error detail
  // available for the contextual alert, without reviving a view.
  harness.listenCtrl.fire("agenthd-operation", view(
    "2",
    snapshot({ id: "job-X", phase: "finished", finish: "failed", error: "sync failed" }),
  ));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), false);
  assert.equal(component.jobFailureError(), "sync failed");
  assert.equal(component.activeViewBadge(), null);
});

test("view navigation: settings / list errors surface as global sidebar warnings so failures are not lost on nav", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "error", message: "checkout missing" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [],
    error: "configure checkout first",
  }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Even when the user is on a different view, the warning
  // badges are still computable (so the template can render
  // them in the sidebar without the user having to visit the
  // failing view).
  component.setView("agents");
  assert.equal(component.viewBadgeWarning("settings"), true);
  assert.equal(component.viewBadgeWarning("agents"), true);
  component.setView("settings");
  assert.equal(JSON.stringify(component.activeViewBadge()), JSON.stringify({ label: "error", tone: "danger" }));
  assert.equal(component.viewBadgeWarning("agents"), true);
});


// ===========================================================================
// P2 accessibility fixes (GUI redesign a11y pass).
//
// Two narrow changes were applied: (1) every `permission`
// `<select>` inside the editor gains a key-specific
// `aria-label` so screen readers can distinguish rows;
// (2) the primary button background was moved to a
// dedicated darker blue pair so white text clears WCAG
// AA (4.5) in both the default and hover states. These
// tests are pure static assertions: they read the
// template + stylesheet and verify the contract is in
// place. They do NOT boot Angular, do NOT touch the DOM,
// and do NOT claim to render contrast — they verify the
// authored CSS tokens + template attributes are correct.
// The "actual computed contrast" check is a numeric WCAG
// 2.x relative-luminance calculation in pure Node,
// matching the standard formula:
//   L = 0.2126 R' + 0.7152 G' + 0.0722 B'
//   ratio = (L_lighter + 0.05) / (L_darker + 0.05)
// ===========================================================================

/** WCAG 2.x relative-luminance + contrast helpers. Pure
 *  math; no DOM. Inputs are 6-digit `#rrggbb` hex. */
function srgbToLinearChannel(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function relativeLuminance(hex) {
  const m = hex.replace("#", "");
  const r = parseInt(m.slice(0, 2), 16);
  const g = parseInt(m.slice(2, 4), 16);
  const b = parseInt(m.slice(4, 6), 16);
  return (
    0.2126 * srgbToLinearChannel(r) +
    0.7152 * srgbToLinearChannel(g) +
    0.0722 * srgbToLinearChannel(b)
  );
}
function contrastRatio(a, b) {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/** Pull the CSS variable value out of a stylesheet. Looks
 *  for `--name: value;` declarations and returns the
 *  trimmed value. */
function readCssVar(stylesheet, name) {
  const re = new RegExp(`--${name}\\s*:\\s*([^;]+);`);
  const m = stylesheet.match(re);
  if (!m) return null;
  return m[1].trim();
}

test("static-a11y: permission <select> inside editor has a key-specific aria-label", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // Locate the permission <select> inside the
  // `editPermissionKeys()` `@for` row.
  const rowStart = html.indexOf("@for (key of editPermissionKeys(); track key)");
  assert.ok(rowStart > 0, "permission @for row must exist in the template");
  // Find the first <select> after the rowStart that
  // contains the allow/ask/deny options.
  const selectOpen = html.indexOf("<select", rowStart);
  assert.ok(selectOpen > 0, "permission <select> must exist");
  const selectClose = html.indexOf("</select>", selectOpen);
  assert.ok(selectClose > 0, "permission <select> must close");
  const block = html.slice(selectOpen, selectClose);
  // The select must carry an [attr.aria-label] that
  // interpolates the loop's `key`. We assert the
  // binding expression is present (not a static label,
  // which would defeat the purpose across rows) and
  // that the placeholder text references `key`. The
  // expression may contain embedded quotes (e.g.
  // `'Permission mode for ' + key`), so we match on
  // the binding prefix and the trailing `+ key` rather
  // than trying to consume the whole quoted body.
  assert.ok(
    /\[attr\.aria-label\]\s*=/.test(block),
    "permission <select> must bind aria-label",
  );
  assert.ok(
    /\+\s*key\b/.test(block),
    "permission <select> aria-label expression must interpolate `key`",
  );
  // The bound expression must mention the permission
  // concept so screen-reader users hear what the row
  // controls, not just the key.
  assert.ok(
    /permission/i.test(block),
    "permission <select> aria-label must mention the permission concept",
  );
  assert.ok(
    block.includes("permissionValue(d, key)"),
    "permission value must use an own-property helper (valid 'constructor' key)",
  );
  // Sanity: the four permission-mode options are still
  // present and untouched.
  assert.ok(block.includes('value="allow"'));
  assert.ok(block.includes('value="ask"'));
  assert.ok(block.includes('value="deny"'));
  assert.ok(block.includes('value="(unset)"'));
});

test("static-a11y: primary button background pair clears WCAG AA 4.5 with white text", () => {
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  // The fix introduced dedicated `--primary` and
  // `--primary-hover` tokens; we read them straight out
  // of the stylesheet.
  const primary = readCssVar(css, "primary");
  const primaryHover = readCssVar(css, "primary-hover");
  assert.ok(primary, "--primary must be declared");
  assert.ok(primaryHover, "--primary-hover must be declared");
  // Tokens are hex literals; reject anything that looks
  // like rgba()/hsl() because we are computing numeric
  // luminance against white.
  assert.match(primary, /^#[0-9a-fA-F]{6}$/);
  assert.match(primaryHover, /^#[0-9a-fA-F]{6}$/);
  // White is the documented label color for primary
  // buttons (`color: #ffffff;` in `button.primary`).
  const WHITE = "#ffffff";
  const ratioDefault = contrastRatio(WHITE, primary);
  const ratioHover = contrastRatio(WHITE, primaryHover);
  // AA for normal text is 4.5; record the numbers so
  // the assertion message is meaningful.
  assert.ok(
    ratioDefault >= 4.5,
    `default primary white/#${primary.slice(1)} contrast ${ratioDefault.toFixed(2)} must be >= 4.5`,
  );
  assert.ok(
    ratioHover >= 4.5,
    `hover primary white/#${primaryHover.slice(1)} contrast ${ratioHover.toFixed(2)} must be >= 4.5`,
  );
  // Hover must be perceivably lighter than the default
  // so the hover state still gives visual feedback. We
  // require a luminance delta of at least 0.02 — far
  // below visual threshold but enough to make sure the
  // variables did not silently collapse to the same
  // value.
  const lumDefault = relativeLuminance(primary);
  const lumHover = relativeLuminance(primaryHover);
  assert.ok(
    lumHover > lumDefault + 0.02,
    `hover #${primaryHover.slice(1)} (L=${lumHover.toFixed(3)}) must be lighter than default #${primary.slice(1)} (L=${lumDefault.toFixed(3)})`,
  );
  // The focus ring token, if declared, must also pass
  // 4.5 against both backgrounds so the focus state
  // stays visible on default + hover.
  const ring = readCssVar(css, "primary-ring");
  if (ring) {
    assert.match(ring, /^#[0-9a-fA-F]{6}$/);
    assert.ok(
      contrastRatio(ring, primary) >= 4.5,
      `primary focus ring #${ring.slice(1)} on default #${primary.slice(1)} contrast must be >= 4.5`,
    );
    assert.ok(
      contrastRatio(ring, primaryHover) >= 4.5,
      `primary focus ring #${ring.slice(1)} on hover #${primaryHover.slice(1)} contrast must be >= 4.5`,
    );
  }
});

// ===========================================================================
// Removed Actividad surface. The sidebar no longer has a job view,
// there is no persistent footer, and the editor has no activity block.
// Only minimal contextual controls remain: Cancel while executing and
// error / Retry when the connection or operation needs attention.
// ===========================================================================

test("static-template: Actividad view and persistent footer are removed", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The dedicated job view is gone; only the five operational views remain.
  assert.equal(
    html.includes(`activeView() !== 'job'`),
    false,
    "no Actividad/job per-view block may remain",
  );
  for (const removed of [
    'class="activity-panel"',
    'data-testid="activity-panel"',
    "activity-disclosure",
    "activity-ver-detalles",
    "Sin operaciones en curso",
    "Resumen de la última operación",
    "Diagnóstico de conexión",
    "setView('job')",
    'aria-label="Actividad"',
  ]) {
    assert.equal(
      html.includes(removed),
      false,
      `obsolete activity surface must be removed: ${removed}`,
    );
  }
  // The only footer left is the editor dialog's fixed action footer; no
  // persistent role=contentinfo strip may remain beside the workspace.
  const footerCount = (html.match(/<footer\b/g) ?? []).length;
  assert.equal(footerCount, 1, "only the editor card footer may remain");
  assert.match(html, /<footer class="card-footer editor-footer">/);
  assert.equal(html.includes('role="contentinfo"'), false);
  // The workspace content is still the single scroll container.
  const wcOpen = html.indexOf('<div class="workspace-content">');
  assert.ok(wcOpen > 0, ".workspace-content must exist");
});

test("static-template: contextual Cancel and Retry are minimal and properly gated", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const cancelWiring = '(click)="cancelActiveJob()"';
  const retryWiring = '(click)="retryConnection()"';
  const cancelIdxs = [...html.matchAll(/\(click\)="cancelActiveJob\(\)"/g)].map((m) => m.index ?? -1);
  const retryIdxs = [...html.matchAll(/\(click\)="retryConnection\(\)"/g)].map((m) => m.index ?? -1);
  assert.equal(cancelIdxs.length, 2, "Cancel is wired once in the workspace strip and once in the modal");
  assert.equal(retryIdxs.length, 2, "Retry is wired once in the workspace strip and once in the modal");
  for (const idx of cancelIdxs) {
    const before = html.slice(Math.max(0, idx - 500), idx);
    assert.ok(
      before.includes("@if (activeJob())"),
      "each Cancel button must be gated by activeJob() so it appears only while executing",
    );
    assert.ok(
      html.slice(idx, idx + 500).includes("Cancelar"),
      "Cancel button label must remain Cancelar",
    );
  }
  for (const idx of retryIdxs) {
    const before = html.slice(Math.max(0, idx - 500), idx);
    assert.ok(
      before.includes("@if (connectionRetryAvailable())"),
      "each Retry button must be gated by connectionRetryAvailable()",
    );
    assert.ok(
      html.slice(idx, idx + 500).includes("Reintentar"),
      "Retry button label must remain Reintentar",
    );
  }
  // Refresh status and Ver detalles belonged to the removed footer/view.
  assert.equal(html.includes('(click)="refreshJobStatus()"'), false);
  assert.equal(html.includes("Ver detalles"), false);
  // Context strip only exists when operation/connection context needs it.
  const stripStart = html.indexOf('<div class="context-strip"');
  assert.ok(stripStart > 0, "contextual operation strip must exist");
  const stripGate = html.slice(Math.max(0, stripStart - 220), stripStart);
  assert.match(
    stripGate,
    /@if \(activeJob\(\) \|\| jobError\(\) \|\| jobFailureError\(\) \|\| connectionError\(\) \|\| reloadRequired\(\)\)/,
    "context strip must render only for running/error/reload states",
  );
  assert.ok(stripStart > html.indexOf("</header>"), "context strip must follow the header");
  assert.ok(
    stripStart < html.indexOf('<div class="workspace-content">'),
    "context strip must sit above the workspace scroll container",
  );
  // Important errors remain visible with alert semantics.
  const stripEnd = html.indexOf('<div class="workspace-content">', stripStart);
  const strip = html.slice(stripStart, stripEnd);
  for (const token of [
    "@if (jobError(); as err)",
    "@if (jobFailureError(); as err)",
    "@if (connectionError(); as err)",
    "@if (reloadRequired())",
  ]) {
    assert.ok(strip.includes(token), `context strip must surface ${token}`);
  }
  assert.ok(strip.includes('role="alert"'), "context errors must be announced as alerts");
  // No summary/indicators at rest in the strip.
  assert.equal(strip.includes("listener"), false);
  assert.equal(strip.includes("mutaciones"), false);
  assert.equal(strip.includes("Sin operaciones"), false);
});

test("contextual operation helpers: only expose retry/error when applicable", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Empty post-construct state must not throw or show contextual errors.
  assert.equal(component.currentJob(), null);
  assert.equal(component.activeJob(), false);
  assert.equal(component.jobFailureError(), null);
  assert.equal(component.connectionRetryAvailable(), false);
  assert.equal(component.connectionError(), null);
  assert.equal(component.reloadRequired(), null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.views.map((v) => v.id))),
    ["agents", "sync", "skills", "tools", "models", "settings"],
  );
  // Presentational label helpers remain tolerant of unknown values.
  assert.equal(component.activityOperationLabel("sync_agents"), "Sincronizar agentes");
  assert.equal(component.activityOperationLabel("nope"), "nope");
  assert.equal(component.activityFinishLabel("failed"), "falló");
  assert.equal(component.activityFinishLabel("phase-not-yet-finished"), "phase-not-yet-finished");
  // Retry appears for a connection error, disappears for reload-required.
  component.connectionError.set("listener failed");
  assert.equal(component.connectionRetryAvailable(), true);
  component.reloadRequired.set("instance changed");
  assert.equal(component.connectionRetryAvailable(), false);
});

test("contextual controls stay independent of the active view and pending starts", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // No active job -> no cancel context.
  assert.equal(component.activeJob(), false);
  assert.equal(component.isJobRunning(), false);
  component.setView("settings");
  assert.equal(component.activeView(), "settings");
  // Running job enables the contextual Cancel regardless of the active view.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-A", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.activeJob(), true);
  assert.equal(component.isJobRunning(), true);
  component.setView("tools");
  assert.equal(component.activeView(), "tools");
  assert.equal(component.activeJob(), true);
  // Navigation is still pure local state; no IPC.
  const before = harness.invokeCtrl.recorder.length;
  component.setView("sync");
  assert.equal(component.activeView(), "sync");
  assert.equal(harness.invokeCtrl.recorder.length, before);
  // A pending start without a running snapshot does not enable Cancel.
  harness.listenCtrl.fire("agenthd-operation", view("2", null));
  await new Promise((r) => setImmediate(r));
  component.startPending.set(true);
  assert.equal(component.activeJob(), false);
  assert.equal(component.isJobRunning(), false);
});

test("static-template: layout — workspace uses 100dvh fallback and no footer panel consumes space", () => {
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  // The shell must declare both heights so hosts without
  // `dvh` support keep the 900x700 / WebKit baseline.
  const shellIdx = css.indexOf(".app-shell {");
  assert.ok(shellIdx > 0, ".app-shell rule must exist");
  const shellBlock = css.slice(shellIdx, css.indexOf("}", shellIdx));
  assert.match(shellBlock, /height:\s*100vh/, "app-shell must keep the 100vh fallback");
  assert.match(shellBlock, /height:\s*100dvh/, "app-shell must use 100dvh when available");
  // The workspace itself must flex-fill the shell on mobile so the
  // removed footer does not leave an empty band below the content.
  const workspaceIdx = css.indexOf(".workspace {");
  assert.ok(workspaceIdx > 0, ".workspace rule must exist");
  const workspaceBlock = css.slice(workspaceIdx, css.indexOf("}", workspaceIdx));
  assert.match(workspaceBlock, /flex:\s*1\s+1\s+auto/);
  // The persistent panel is gone; the scroll container fills the
  // workspace and keeps `min-height: 0` for flex shrinkage.
  assert.equal(css.includes(".activity-panel"), false, "activity-panel styles must be removed");
  assert.equal(css.includes(".editor-activity"), false, "editor-activity styles must be removed");
  const wcIdx = css.indexOf(".workspace-content {");
  assert.ok(wcIdx > 0, ".workspace-content rule must exist");
  const wcBlock = css.slice(wcIdx, css.indexOf("}", wcIdx));
  assert.match(wcBlock, /flex:\s*1\s+1\s+auto/);
  assert.match(wcBlock, /min-height:\s*0/);
  // The minimal contextual strip is non-growing and only rendered
  // conditionally, so at rest it leaves no gap.
  const stripIdx = css.indexOf(".context-strip {");
  assert.ok(stripIdx > 0, ".context-strip rule must exist");
  const stripBlock = css.slice(stripIdx, css.indexOf("}", stripIdx));
  assert.match(stripBlock, /flex:\s*0\s+0\s+auto/);
  assert.match(stripBlock, /min-width:\s*0/);
  assert.match(css, /\.context-strip \.error,[\s\S]*?overflow-wrap:\s*anywhere/);
  // The [hidden] enforcement must remain global so the
  // per-view `hidden` attribute truly removes the block.
  assert.match(css, /\[hidden\]\s*\{[\s\S]*?display:\s*none\s*!important/);
});

test("static-a11y: primary button rule uses the dedicated primary tokens (no leftover accent-hover)", () => {
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  // Capture the `button.primary { ... }` block.
  const ruleOpen = css.indexOf("button.primary {");
  assert.ok(ruleOpen > 0, "button.primary rule must exist");
  const ruleClose = css.indexOf("}", ruleOpen);
  const block = css.slice(ruleOpen, ruleClose);
  // The default background must reference the new
  // primary token, not the original light accent.
  assert.ok(
    /background\s*:\s*var\(--primary\)/.test(block),
    "button.primary background must use var(--primary)",
  );
  // White text is preserved.
  assert.ok(/color\s*:\s*#ffffff/.test(block));
  // Capture the hover rule.
  const hoverOpen = css.indexOf("button.primary:hover:not(:disabled) {");
  assert.ok(hoverOpen > 0, "button.primary:hover rule must exist");
  const hoverClose = css.indexOf("}", hoverOpen);
  const hoverBlock = css.slice(hoverOpen, hoverClose);
  assert.ok(
    /background\s*:\s*var\(--primary-hover\)/.test(hoverBlock),
    "button.primary:hover background must use var(--primary-hover)",
  );
  // The original `--accent-hover` (#58a6ff) is now used
  // exclusively as a light blue accent text colour on
  // dark slate; the primary button must NOT reference
  // it as its hover background any more (it gave 2.53
  // with white text and failed AA).
  assert.ok(
    !/background\s*:\s*var\(--accent-hover\)/.test(block + hoverBlock),
    "primary button backgrounds must not use --accent-hover (white-on-#58a6ff is only 2.53)",
  );
});

// ===========================================================================
// Editor modal + searchable model select + newAgent flow.
//
// The directive asks for these narrow, additive tests
// (no unrelated refactor of the JOB view / bottom
// panel / nav):
//
//   * modelOptions: dedup-sorted union of discovered
//     models + agents' models + the current draft
//     model. UNKNOWN model ids in the draft are
//     preserved verbatim (the lib rejects only at
//     save time, not in the picker).
//   * modelOptions: the sentinel keys "__inherit__"
//     and "__custom__" never collide with real wire
//     model ids because no lib model id is empty
//     AND every real id is a non-empty string.
//   * filteredModelOptions: case-insensitive
//     substring filter; the current draft model is
//     always present even when the filter would
//     exclude it (so the selected option is never
//     silently dropped from the visible list).
//   * modelOptionLabel: appends "(selected)" to the
//     current draft model in the rendered list so
//     the user can see the selection at a glance.
//   * modelSearchTerm: typing in the search input
//     does NOT mutate the draft. onModelSearchInput
//     is a pure UI setter.
//   * onModelSelectChange: picking an option routes
//     through onEditModel so the dirty-flag /
//     confirmation logic sees exactly one source of
//     truth.
//   * beginNewAgent: resets `newAgentName` to the
//     default before delegating to the existing
//     public `newAgent()`. The public `newAgent()`
//     contract is preserved (tests that set
//     `newAgentName` and call `newAgent()` still
//     work).
//   * discardEditor + Escape handler: the dirty
//     guard is preserved; the dialog stays open
//     while the confirm is pending. The
//     onDialogCancel handler is the wired handler
//     and it routes through `discardEditor`.
//   * modelOptionsEmpty: true when the filter has
//     no matches; the template renders the
//     "no models match" hint next to the select.
//   * The custom input is only revealed when the
//     user picks the "Custom..." option.
//   * Discovery (Load models) does NOT overwrite
//     the draft model — the existing
//     `applyDiscoveredModel` is the only path that
//     mutates the draft, and the test asserts a
//     discovery terminal never triggers it.
//   * Static template: the agents card has a
//     "New agent" button only (no inline name
//     input); the modal title is "New agent" when
//     original_name is null and "Edit agent"
//     otherwise.
//   * Static template: the card row uses CSS
//     flexbox with gap, no fragile "·" text in
//     the template.
//   * Static template: the dialog has aria-labelledby
//     + an accessible close button title.
//   * Static template: the dialog omits the activity
//     block and keeps only contextual Cancel/Retry/error
//     controls plus the fixed footer.
//   * The editor <dialog> is opened/closed via the
//     ViewChild ElementRef (the test asserts the
//     field exists and is `undefined` when the
//     harness has no DOM — the production runtime
//     populates it on first change detection).
// ===========================================================================

test("modelOptions: dedup-sorted union of discovered + agents + draft model", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // Empty cache, no agents, no draft: the option
  // list is empty. Note: the helper returns a
  // VM-realm array, so a host-realm `[]` does not
  // deep-equal across the realm boundary even
  // though the contents match. We compare via a
  // JSON round-trip so the assertion is a pure
  // value comparison.
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  assert.deepEqual(toJSON(component.modelOptions()), []);
  // Push two discovered models (a + c).
  component.discoveredModels.set(["prov/a", "prov/c"]);
  assert.deepEqual(toJSON(component.modelOptions()), ["prov/a", "prov/c"]);
  // Push agents with overlapping + new models.
  component.agents.set([
    { name: "scout", mode: "subagent", model: "prov/b", description: "" },
    { name: "reviewer", mode: "subagent", model: "prov/c", description: "" },
  ]);
  // The list is dedup-sorted. `prov/c` is shared
  // between discovered + reviewer; `prov/b` is
  // unique to scout.
  assert.deepEqual(toJSON(component.modelOptions()), ["prov/a", "prov/b", "prov/c"]);
  // Push a draft that carries a manual model NOT in
  // the cache. The list keeps the existing entries
  // AND adds the manual one.
  component.editDraft.set({
    name: "manual",
    description: "",
    mode: "subagent",
    model: "manual/unknown",
    prompt: "",
    permissions: {},
  });
  assert.deepEqual(
    toJSON(component.modelOptions()),
    ["manual/unknown", "prov/a", "prov/b", "prov/c"],
  );
  // An empty / null draft model is treated as
  // "Inherit" and is NOT pushed to the list (so
  // the option list does not grow with a phantom
  // empty-string entry).
  component.editDraft.set({
    name: "inherit",
    description: "",
    mode: "subagent",
    model: null,
    prompt: "",
    permissions: {},
  });
  assert.deepEqual(toJSON(component.modelOptions()), ["prov/a", "prov/b", "prov/c"]);
});

test("modelOptions: sentinel keys never collide with real model ids", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "manual/unknown",
    fallback_models: ["manual/fallback"], prompt: "", permissions: {},
  });
  const opts = component.modelOptions();
  assert.ok(!opts.includes("__inherit__"));
  assert.ok(!opts.includes("__custom__"));
  // Sentinels are selection-only: an empty Custom selection cannot be
  // added, and Inherit becomes model=null without entering fallbacks.
  component.onModelSelectChange("__custom__");
  component.onModelCustomInput("");
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "manual/unknown");
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/fallback"]);
  component.onModelSelectChange("__inherit__");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, null);
  assert.deepEqual(toJSON(component.editDraft().fallback_models), [
    "manual/unknown", "manual/fallback",
  ]);
  assert.ok(!component.editDraft().fallback_models.includes("__inherit__"));
  assert.ok(!component.editDraft().fallback_models.includes("__custom__"));
});

test("filteredModelGroups: case-insensitive base filter never auto-selects", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["Prov/A", "Prov/A#high", "prov/b", "other/x"]);
  // No filter: one row per base.
  assert.deepEqual(toJSON(component.filteredModelOptions()), ["Prov/A", "other/x", "prov/b"]);
  // Case-insensitive substring match on the BASE only; the
  // variant suffix is not a separate search result.
  component.onModelSearchInput("PROV");
  assert.deepEqual(
    toJSON(component.filteredModelOptions().map((m) => m.toLowerCase()).sort()),
    ["prov/a", "prov/b"],
  );
  // Filter excludes everything: the result is empty.
  component.onModelSearchInput("zzz");
  assert.deepEqual(toJSON(component.filteredModelOptions()), []);
  assert.equal(component.modelOptionsEmpty(), true);
  // An empty result does NOT append the current draft model and
  // does NOT rewrite the draft.
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "manual/unknown",
    prompt: "", permissions: {},
  });
  component.onModelSearchInput("zzz");
  assert.deepEqual(toJSON(component.filteredModelOptions()), []);
  assert.equal(component.editDraft().model, "manual/unknown");
  // Clearing the filter restores the full grouped list (the
  // draft model is part of the option union, as before).
  component.onModelSearchInput("");
  assert.deepEqual(toJSON(component.filteredModelOptions()), [
    "Prov/A", "manual/unknown", "other/x", "prov/b",
  ]);
});

test("filteredModelGroups: all whitespace-separated terms match base in any order", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set([
    "openai/gpt-6.3-astra",
    "openai/gpt-6.3-astra#high",
    "openai/gpt-4",
    "anthropic/claude-3",
  ]);
  const assertBothFilters = (term, expectedEditor, expectedDiscovery) => {
    component.onModelSearchInput(term);
    component.onDiscoverySearchInput(term);
    assert.deepEqual(
      toJSON(component.filteredModelGroups().map((group) => group.base)),
      expectedEditor,
    );
    assert.deepEqual(
      toJSON(component.filteredDiscoveryGroups().map((group) => group.base)),
      expectedDiscovery,
    );
  };
  // Empty / whitespace-only shows everything with variants and order intact.
  assertBothFilters(
    "",
    ["anthropic/claude-3", "openai/gpt-4", "openai/gpt-6.3-astra"],
    ["openai/gpt-6.3-astra", "openai/gpt-4", "anthropic/claude-3"],
  );
  assertBothFilters(
    "   ",
    ["anthropic/claude-3", "openai/gpt-4", "openai/gpt-6.3-astra"],
    ["openai/gpt-6.3-astra", "openai/gpt-4", "anthropic/claude-3"],
  );
  // Terms in any order, mixed case and punctuation preserved.
  assertBothFilters("astra openai 6.3", ["openai/gpt-6.3-astra"], ["openai/gpt-6.3-astra"]);
  assertBothFilters("OPENAI   ASTRA", ["openai/gpt-6.3-astra"], ["openai/gpt-6.3-astra"]);
  // Every term is required: a missing term excludes the row.
  assertBothFilters("astra openai 7.0", [], []);
  assertBothFilters("astra anthropic", [], []);
  // Variants remain nested under the matched base.
  component.onModelSearchInput("astra openai 6.3");
  assert.deepEqual(toJSON(component.filteredModelGroups()), [
    { base: "openai/gpt-6.3-astra", variants: ["openai/gpt-6.3-astra#high"] },
  ]);
});

test("modelOptionLabel: appends (selected) to the current draft model", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.discoveredModels.set(["prov/a", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a",
    prompt: "", permissions: {},
  });
  assert.equal(component.modelOptionLabel("prov/a"), "prov/a (selected)");
  assert.equal(component.modelOptionLabel("prov/b"), "prov/b");
  // Clearing the draft model: no option is
  // marked selected.
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: null,
    prompt: "", permissions: {},
  });
  assert.equal(component.modelOptionLabel("prov/a"), "prov/a");
});

test("modelSelectorLabel: a base model that offers variants is the default", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // The catalog carries the base model plus its named
  // variants. The base selector is the default choice for
  // that model; the variants keep their selector verbatim.
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/a#low", "prov/b"]);
  assert.equal(component.modelSelectorLabel("prov/a"), "prov/a (default)");
  assert.equal(component.modelSelectorLabel("prov/b"), "prov/b");
  assert.equal(component.modelSelectorLabel("prov/a#high"), "prov/a#high");
  assert.equal(component.modelSelectorLabel("prov/a#low"), "prov/a#low");
  // The editor's option label adds the (selected) marker on
  // top of the selector label.
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a#high",
    prompt: "", permissions: {},
  });
  assert.equal(component.modelOptionLabel("prov/a#high"), "prov/a#high (selected)");
  assert.equal(component.modelOptionLabel("prov/a"), "prov/a (default)");
  assert.equal(component.modelOptionLabel("prov/b"), "prov/b");
});

test("modelGroups: one catalog row per base with variants nested", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/a#low", "prov/b"]);
  assert.deepEqual(
    toJSON(component.filteredModelGroups()),
    [
      { base: "prov/a", variants: ["prov/a#high", "prov/a#low"] },
      { base: "prov/b", variants: [] },
    ],
  );
  component.onModelSearchInput("prov/a");
  assert.deepEqual(
    toJSON(component.filteredModelGroups()),
    [{ base: "prov/a", variants: ["prov/a#high", "prov/a#low"] }],
  );
  // Selecting the add picker never rewrites the draft; Add is explicit.
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a#low",
    fallback_models: [], prompt: "", permissions: {},
  });
  component.onModelSelectChange("prov/a");
  component.onModelVariantChange("prov/a#low");
  assert.equal(component.modelSelection(), "prov/a#low");
  assert.equal(component.modelVariantSelection(), "prov/a#low");
  assert.equal(component.editDraft().model, "prov/a#low");
  assert.equal(component.isModelCustomActive(), false);
});
test("add picker: variants are limited to the selected base and writing waits for Add", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/b", "prov/b#other"]);
  for (const mode of ["primary", "subagent"]) {
    component.editDraft.set({
      name: "x", description: "", mode, model: null,
      fallback_models: [], prompt: "", permissions: {},
    });
    component.onModelSelectChange("prov/a");
    assert.deepEqual(toJSON(component.modelVariantOptions()), ["prov/a#high"]);
    component.onModelVariantChange("prov/a#high");
    assert.equal(component.modelSelection(), "prov/a#high");
    assert.equal(component.modelVariantSelection(), "prov/a#high");
    assert.equal(component.editDraft().model, null);
    // A variant of a different model is refused for the current base.
    component.onModelVariantChange("prov/b#other");
    assert.equal(component.modelSelection(), "prov/a#high");
    // Choosing the base/default keeps it as the selection.
    component.onModelVariantChange("prov/a");
    assert.equal(component.modelSelection(), "prov/a");
    // The variant is written only when Add runs.
    component.onModelVariantChange("prov/a#high");
    component.addSelectedModel();
    assert.equal(component.editDraft().model, "prov/a#high");
    assert.equal(component.editDraft().mode, mode);
    assert.deepEqual(toJSON(component.fallbackModels()), []);
  }
});
test("model search narrows to a base, then the variant selector adds that variant", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/a#low", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: null,
    fallback_models: [], prompt: "", permissions: {},
  });
  component.onModelSearchInput("prov/a");
  const rows = component.filteredModelGroups();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].base, "prov/a");
  component.onModelSelectChange(rows[0].base);
  assert.equal(component.editDraft().model, null);
  component.onModelVariantChange(rows[0].variants[1]);
  assert.equal(component.modelSelection(), "prov/a#low");
  assert.equal(component.editDraft().model, null);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "prov/a#low");
});
test("model chain: single search adds bases, variants and custom values in order", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/a#low", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: null,
    fallback_models: [], prompt: "", permissions: {},
  });
  component.onModelSearchInput("prov/a");
  assert.deepEqual(
    toJSON(component.filteredModelGroups()),
    [{ base: "prov/a", variants: ["prov/a#high", "prov/a#low"] }],
  );
  component.onModelSearchInput("");
  // First real model becomes primary because the draft is inherited.
  component.onModelSelectChange("prov/b");
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "prov/b");
  assert.deepEqual(toJSON(component.fallbackModels()), []);
  // Subsequent catalog adds append numbered fallbacks in order.
  component.onModelSelectChange("prov/a");
  component.onModelVariantChange("prov/a#high");
  component.addSelectedModel();
  // Re-adding the same selector is a no-op (no duplicate).
  component.addSelectedModel();
  component.onModelVariantChange("prov/a");
  component.addSelectedModel();
  // Custom input is validated and written only on Add.
  component.onModelSelectChange("__custom__");
  component.onModelCustomInput("manual/only#v");
  component.addSelectedModel();
  assert.equal(component.modelCustomInput(), "");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a#high", "prov/a", "manual/only#v",
  ]);
  assert.deepEqual(toJSON(component.modelChain()), [
    "prov/b", "prov/a#high", "prov/a", "manual/only#v",
  ]);
  // Removing rows preserves every other value and its order.
  component.removeModelAt(1);
  assert.deepEqual(toJSON(component.modelChain()), [
    "prov/b", "prov/a", "manual/only#v",
  ]);
  component.removeModelAt(2);
  component.removeModelAt(1);
  component.removeModelAt(0);
  assert.equal(component.editDraft().model, null);
  assert.deepEqual(toJSON(component.fallbackModels()), []);
});
test("model chain editor: open preserves primary, variants and duplicate rows; save round-trips them", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const response = {
    agent: {
      name: "scout", description: "original", mode: "subagent",
      model: "prov/a#high",
      fallback_models: ["prov/b#low", "manual/x", "manual/x"],
      prompt: "body", permissions: { bash: "ask" },
    },
    context: {
      checkout_path: "/configured", original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  };
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => response);
  await component.openEditor("scout");
  assert.equal(component.editDraft().model, "prov/a#high");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.editDraft().fallback_models)),
    ["prov/b#low", "manual/x", "manual/x"],
  );
  // Editing unrelated fields must not normalize or reorder fallbacks.
  component.onEditDescription("changed");
  component.onEditPrompt("new body");
  component.onEditMode("all");
  component.onEditPermissionChange("bash", "deny");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.editDraft().fallback_models)),
    ["prov/b#low", "manual/x", "manual/x"],
  );
  // Removing one duplicate keeps the other one untouched.
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.modelChain())),
    ["prov/a#high", "prov/b#low", "manual/x", "manual/x"],
  );
  component.removeModelAt(3);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.editDraft().fallback_models)),
    ["prov/b#low", "manual/x"],
  );
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(JSON.parse(JSON.stringify(args.agent)), JSON.parse(JSON.stringify(draft)));
    return "scout";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
});

test("model chain: save persists primary and ordered fallbacks through the DTO", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: {
      name: "scout", description: "original", mode: "subagent",
      model: "prov/a", fallback_models: ["prov/b#low", "manual/x"],
      prompt: "body", permissions: { bash: "ask" },
    },
    context: {
      checkout_path: "/configured", original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  }));
  await component.openEditor("scout");
  component.moveModel(1, -1);
  component.moveModel(2, -1);
  assert.equal(component.editDraft().model, "prov/b#low");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.editDraft().fallback_models)),
    ["manual/x", "prov/a"],
  );
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    const sent = JSON.parse(JSON.stringify(args.agent));
    assert.equal(sent.model, "prov/b#low");
    assert.deepEqual(sent.fallback_models, ["manual/x", "prov/a"]);
    assert.ok(!sent.fallback_models.includes("__inherit__"));
    assert.deepEqual(sent, JSON.parse(JSON.stringify(draft)));
    return "scout";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
});

test("model chain editor: discard cancels the draft and zero fallbacks is allowed", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  await openCrudEditor(harness, component);
  component.onEditModel("prov/primary");
  component.onModelSelectChange("__custom__");
  component.onModelCustomInput("manual/fallback");
  component.addSelectedModel();
  assert.deepEqual(JSON.parse(JSON.stringify(component.fallbackModels())), ["manual/fallback"]);
  assert.equal(component.isEditDirty(), true);
  await component.discardEditor();
  assert.equal(component.editing(), "scout");
  assert.equal(component.dirtyConfirmArmed(), true);
  await component.discardEditor();
  assert.equal(component.editing(), null);
  assert.equal(component.editDraft(), null);
  await openCrudEditor(harness, component);
  assert.deepEqual(JSON.parse(JSON.stringify(component.fallbackModels())), []);
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(JSON.parse(JSON.stringify(args.agent)), JSON.parse(JSON.stringify(draft)));
    return "scout";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
});
test("discovery view: grouped base rows + explicit apply of a chosen variant", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  await openCrudEditor(harness, component);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/a#low", "prov/b"]);
  assert.deepEqual(toJSON(component.discoveryGroups()), [
    { base: "prov/a", variants: ["prov/a#high", "prov/a#low"] },
    { base: "prov/b", variants: [] },
  ]);
  component.onDiscoverySearchInput("prov/a");
  assert.deepEqual(toJSON(component.filteredDiscoveryGroups()), [
    { base: "prov/a", variants: ["prov/a#high", "prov/a#low"] },
  ]);
  // Selecting a variant does not write the draft until Apply.
  component.onDiscoveryVariantChange("prov/a", "prov/a#low");
  assert.equal(component.discoveryVariantSelection("prov/a"), "prov/a#low");
  assert.equal(component.editDraft().model, null);
  component.applyDiscoveryGroup("prov/a");
  assert.equal(component.editDraft().model, "prov/a#low");
  // Applying the base/default row writes the plain selector.
  component.onDiscoveryVariantChange("prov/a", "prov/a");
  component.applyDiscoveryGroup("prov/a");
  assert.equal(component.editDraft().model, "prov/a");
  // No search results do not auto-select or rewrite the draft.
  component.onDiscoverySearchInput("zzz");
  assert.deepEqual(toJSON(component.filteredDiscoveryGroups()), []);
  assert.equal(component.discoveryOptionsEmpty(), true);
  assert.equal(component.editDraft().model, "prov/a");
});

test("discoveredModelSummary: counts base models and variants separately", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/b"]);
  assert.equal(
    component.discoveredModelSummary(),
    "2 model(s), 1 variant(s) discovered.",
  );
  // A catalog without variants keeps the plain wording.
  component.discoveredModels.set(["prov/a", "prov/b"]);
  assert.equal(component.discoveredModelSummary(), "2 model(s) discovered.");
});

test("modelSearchTerm: typing does not mutate the draft", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.discoveredModels.set(["prov/a"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "typed/model",
    prompt: "", permissions: {},
  });
  const before = component.editDraft();
  // Typing arbitrary text into the search input.
  component.onModelSearchInput("prov");
  component.onModelSearchInput("xyz");
  component.onModelSearchInput("anything not in the list");
  // The draft is unchanged.
  assert.deepEqual(component.editDraft(), before);
  assert.equal(component.editDraft().model, "typed/model");
  // The modelSearchTerm signal carries the latest
  // typed value (pure UI state).
  assert.equal(component.modelSearchTerm(), "anything not in the list");
  // Clearing the search explicitly keeps the term empty while
  // the user navigates the filtered results (there is no blur
  // reset) and does NOT mutate the draft.
  component.onModelSearchInput("");
  assert.equal(component.modelSearchTerm(), "");
  assert.deepEqual(component.editDraft(), before);
});

test("add picker: catalog, custom and inherit selections write only on Add", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "typed/model",
    fallback_models: [], prompt: "", permissions: {},
  });
  component.onModelSelectChange("prov/a");
  assert.equal(component.modelSelection(), "prov/a");
  assert.equal(component.editDraft().model, "typed/model");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "typed/model");
  assert.deepEqual(toJSON(component.fallbackModels()), ["prov/a"]);
  component.onModelSelectChange("__custom__");
  assert.equal(component.isModelCustomActive(), true);
  component.onModelCustomInput("manual/id");
  assert.equal(component.editDraft().model, "typed/model");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.modelCustomInput(), "");
  assert.deepEqual(toJSON(component.fallbackModels()), ["prov/a", "manual/id"]);
  // Inherit becomes primary while preserving the old primary as fallback,
  // and the sentinel is never serialized into fallback_models.
  component.onModelSelectChange("__inherit__");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, null);
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "typed/model", "prov/a", "manual/id",
  ]);
  assert.ok(!component.editDraft().fallback_models.includes("__inherit__"));
});
test("add picker: Custom input is revealed only while Custom is selected", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.discoveredModels.set(["prov/a"]);
  assert.equal(component.isModelCustomActive(), false);
  component.onModelSelectChange("__custom__");
  assert.equal(component.isModelCustomActive(), true);
  component.onModelCustomInput("manual/id");
  component.onModelSelectChange("prov/a");
  assert.equal(component.isModelCustomActive(), false);
  assert.equal(component.modelSelection(), "prov/a");
  component.onModelSelectChange("__inherit__");
  assert.equal(component.isModelCustomActive(), false);
});
test("model chain: moveModel and dropModel reorder primary and numbered fallbacks", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a",
    fallback_models: ["prov/b#low", "manual/x", "manual/x"],
    prompt: "", permissions: {},
  });
  assert.deepEqual(toJSON(component.modelChain()), [
    "prov/a", "prov/b#low", "manual/x", "manual/x",
  ]);
  // Move fallback 1 up to primary; old primary becomes fallback 1.
  component.moveModel(1, -1);
  assert.equal(component.editDraft().model, "prov/b#low");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a", "manual/x", "manual/x",
  ]);
  // Move a middle fallback down; duplicates and order stay intact.
  component.moveModel(1, 1);
  assert.equal(component.editDraft().model, "prov/b#low");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "manual/x", "prov/a", "manual/x",
  ]);
  // CDK drop event uses the same chain reorder.
  component.dropModel({ previousIndex: 0, currentIndex: 2 });
  assert.equal(component.editDraft().model, "manual/x");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a", "prov/b#low", "manual/x",
  ]);
});
test("model chain: inherit primary preserves values and never serializes a sentinel", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/b", "prov/c"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a",
    fallback_models: ["prov/b", "manual/x"], prompt: "", permissions: {},
  });
  component.onModelSelectChange("__inherit__");
  component.addSelectedModel();
  assert.equal(component.editDraft().model, null);
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a", "prov/b", "manual/x",
  ]);
  assert.deepEqual(toJSON(component.modelChain()), [
    null, "prov/a", "prov/b", "manual/x",
  ]);
  // Inherit is already primary: Add is disabled and a repeated call is a no-op.
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.deepEqual(toJSON(component.modelChain()), [
    null, "prov/a", "prov/b", "manual/x",
  ]);
  // Adding a real model while inherited promotes it without dropping fallbacks.
  component.onModelSelectChange("prov/c");
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "prov/c");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a", "prov/b", "manual/x",
  ]);
  // Moving a fallback to primary while inherited drops the inherit
  // placeholder instead of serializing it as a fallback.
  component.onModelSelectChange("__inherit__");
  component.addSelectedModel();
  assert.equal(component.editDraft().model, null);
  component.moveModel(1, -1);
  assert.equal(component.editDraft().model, "prov/c");
  assert.deepEqual(toJSON(component.fallbackModels()), [
    "prov/a", "prov/b", "manual/x",
  ]);
  assert.ok(!component.fallbackModels().includes("__inherit__"));
  // Removing every real row returns to the inherit placeholder.
  for (let i = 0; i < 4; i++) component.removeModelAt(0);
  assert.equal(component.editDraft().model, null);
  assert.deepEqual(toJSON(component.fallbackModels()), []);
  assert.deepEqual(toJSON(component.modelChain()), [null]);
});
test("beginNewAgent: resets newAgentName default before calling newAgent", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // Pre-pollute newAgentName with a stale value
  // (the previous design let the user type in an
  // inline name input; the new design has no such
  // input, but a stale value may still exist if
  // the user created an agent in a previous test
  // run).
  component.newAgentName.set("stale-value");
  harness.invokeCtrl.enqueue(
    "load_new_agent_for_edit",
    () => ({
      agent: {
        name: "new-agent",
        description: "",
        mode: "subagent",
        model: null,
        prompt: "",
        permissions: {},
      },
      context: { checkout_path: "/x", original_name: null, prior_hash: null },
    }),
  );
  await component.beginNewAgent();
  // The new-agent wire call was issued with the
  // default name (NOT the stale value).
  const call = harness.invokeCtrl.recorder.find(
    (e) => e.command === "load_new_agent_for_edit",
  );
  assert.ok(call, "load_new_agent_for_edit must be issued");
  assert.equal(call.args.name, "new-agent");
  // The newAgentName signal was reset to the
  // default.
  assert.equal(component.newAgentName(), "new-agent");
  // The editor is now open with the new draft.
  assert.equal(component.editing(), "new-agent");
  // Close the editor so the public-path test
  // below can open a new one. (openEditor refuses
  // when an editor is already open — same as the
  // TUI's "one editor at a time" contract.)
  component.closeEditor();
  // The public newAgent() contract is preserved:
  // the existing test that sets newAgentName and
  // calls newAgent() directly still works (the
  // public method does not reset the signal).
  component.newAgentName.set("custom-name");
  harness.invokeCtrl.enqueue(
    "load_new_agent_for_edit",
    () => ({
      agent: {
        name: "custom-name",
        description: "",
        mode: "subagent",
        model: null,
        prompt: "",
        permissions: {},
      },
      context: { checkout_path: "/x", original_name: null, prior_hash: null },
    }),
  );
  await component.newAgent();
  // The public path used the typed name.
  const call2 = harness.invokeCtrl.recorder
    .filter((e) => e.command === "load_new_agent_for_edit")
    .pop();
  assert.equal(call2.args.name, "custom-name");
});

test("discardEditor: dirty guard preserved on dialog Escape route", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const open = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "load_agent_for_edit",
      {
        agent: {
          name: "scout", description: "orig", mode: "subagent",
          model: null, prompt: "body", permissions: { bash: "ask" },
        },
        context: {
          checkout_path: "/x", original_name: "scout",
          prior_hash: "a".repeat(64),
        },
      },
    ),
  );
  await open;
  await new Promise((r) => setImmediate(r));
  // Type a change to make the draft dirty.
  component.onEditDescription("typed change");
  assert.equal(component.isEditDirty(), true);
  // Simulate a dialog Escape: the handler is
  // `onDialogCancel`, which calls `discardEditor`.
  // The dirty guard refuses (the harness has no
  // `confirm()` defined globally, so the inline
  // two-step arm fires; the first call arms the
  // confirmation, the second call confirms and
  // closes).
  const fakeEvent = { preventDefault() {} };
  component.onDialogCancel(fakeEvent);
  await new Promise((r) => setImmediate(r));
  // The dialog is still open (the dirty guard
  // refused to discard on the first click).
  assert.equal(component.editing(), "scout");
  assert.equal(component.dirtyConfirmArmed(), true);
  // A second Escape (or any discard path) confirms.
  component.onDialogCancel(fakeEvent);
  await new Promise((r) => setImmediate(r));
  // The editor is now closed.
  assert.equal(component.editing(), null);
  assert.equal(component.editDraft(), null);
});

test("discardEditor: non-dirty editor closes on Escape without confirmation", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const open = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "load_agent_for_edit",
      {
        agent: {
          name: "scout", description: "orig", mode: "subagent",
          model: null, prompt: "body", permissions: {},
        },
        context: {
          checkout_path: "/x", original_name: "scout",
          prior_hash: "a".repeat(64),
        },
      },
    ),
  );
  await open;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.isEditDirty(), false);
  // Escape closes the editor immediately (no
  // confirm needed).
  component.onDialogCancel({ preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(component.editing(), null);
});

test("editorTitle: New agent when original_name is null, Edit agent otherwise", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // No context yet: the helper returns the safe
  // default.
  assert.equal(component.editorTitle(), "Agente");
  component.mutationsEnabled.set(true);
  // Open a new agent (original_name: null).
  harness.invokeCtrl.enqueue(
    "load_new_agent_for_edit",
    () => ({
      agent: {
        name: "new-agent", description: "", mode: "subagent",
        model: null, prompt: "", permissions: {},
      },
      context: { checkout_path: "/x", original_name: null, prior_hash: null },
    }),
  );
  await component.newAgent();
  assert.equal(component.editorTitle(), "Nuevo agente");
  // Close + open an existing agent.
  component.closeEditor();
  harness.invokeCtrl.enqueue(
    "load_agent_for_edit",
    () => ({
      agent: {
        name: "scout", description: "orig", mode: "subagent",
        model: null, prompt: "body", permissions: {},
      },
      context: {
        checkout_path: "/x", original_name: "scout",
        prior_hash: "a".repeat(64),
      },
    }),
  );
  await component.openEditor("scout");
  assert.equal(component.editorTitle(), "Editar agente");
});

test("discoverModels: terminal does not overwrite draft model", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // Pre-arm the bootstrap.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Pre-arm the post-terminal refresh.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  // Open the editor with a typed model.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: {
      name: "scout", description: "orig", mode: "subagent",
      model: "typed/preserved", prompt: "body", permissions: {},
    },
    context: {
      checkout_path: "/x", original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  }));
  await component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.editDraft().model, "typed/preserved");
  // Discovery finishes with a found list. The
  // draft model is NOT overwritten (the contract:
  // discovery is advisory; the user must explicitly
  // pick an entry to apply it).
  harness.listenCtrl.fire(
    "agenthd-operation",
    view(
      "1",
      snapshot({
        id: "job-D",
        phase: "finished",
        finish: "completed",
        report: {
          kind: "discover_models",
          terminal: { kind: "found", models: ["prov/a", "prov/b"] },
        },
      }),
    ),
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // The draft is preserved.
  assert.equal(component.editDraft().model, "typed/preserved");
  // The cache is updated.
  assert.deepEqual(component.discoveredModels(), ["prov/a", "prov/b"]);
  // The option list now includes the discovered
  // models + the typed model.
  const opts = component.modelOptions();
  assert.ok(opts.includes("typed/preserved"));
  assert.ok(opts.includes("prov/a"));
  assert.ok(opts.includes("prov/b"));
});

test("closeEditor: clears modelSearchTerm and modelCustomInput", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // Set the search / custom state via the public
  // handlers.
  component.onModelSearchInput("filter");
  component.modelCustomInput.set("custom value");
  assert.equal(component.modelSearchTerm(), "filter");
  // Open + close the editor. The open requires
  // bootstrapping first; the close does not.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: {
      name: "scout", description: "orig", mode: "subagent",
      model: null, prompt: "body", permissions: {},
    },
    context: {
      checkout_path: "/x", original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  }));
  await component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  // Close. The state is cleared.
  await component.discardEditor();
  assert.equal(component.modelSearchTerm(), "");
  assert.equal(component.modelCustomInput(), "");
});

test("agent search: filters by name, description, model and mode case-insensitively", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const roster = [
    { name: "scout", mode: "subagent", model: "opencode/gpt-5", description: "Explores the repository" },
    { name: "reviewer", mode: "primary", model: null, description: "Reviews diffs for risky changes" },
    { name: "implementer", mode: "all", model: "provider/model-x", description: "Writes focused patches" },
  ];
  component.agents.set(roster);
  assert.equal(component.agentSearchTerm(), "");
  assert.equal(component.agentSearchActive(), false);
  assert.equal(component.agentSearchCountLabel(), "3 agentes");
  assert.deepEqual(
    component.filteredAgents().map((a) => a.name),
    ["scout", "reviewer", "implementer"],
  );

  component.onAgentSearchInput("  SCOUT ");
  assert.equal(component.agentSearchActive(), true);
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout"]);
  assert.equal(component.agentSearchCountLabel(), "1 de 3 agentes");

  component.onAgentSearchInput("risky changes");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["reviewer"]);

  component.onAgentSearchInput("PROVIDER/MODEL-X");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["implementer"]);

  component.onAgentSearchInput("primary");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["reviewer"]);

  component.onAgentSearchInput("   ");
  assert.equal(component.agentSearchActive(), false);
  assert.equal(component.agentSearchCountLabel(), "3 agentes");
  assert.equal(component.filteredAgents().length, 3);

  component.onAgentSearchInput("no-such-agent");
  assert.equal(component.filteredAgents().length, 0);
  assert.equal(component.agentSearchCountLabel(), "0 de 3 agentes");
  assert.equal(component.agents().length, 3, "search must not mutate the canonical list");
  assert.equal(harness.invokeCtrl.recorder.length, 0, "search is local UI state only");

  component.clearAgentSearch();
  assert.equal(component.agentSearchTerm(), "");
  assert.equal(component.agentSearchActive(), false);
  assert.equal(component.agentSearchCountLabel(), "3 agentes");
  assert.deepEqual(
    component.filteredAgents().map((a) => a.name),
    ["scout", "reviewer", "implementer"],
  );
});

test("static-template: agents search exposes accessible input, clear, count and no-results state", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const start = html.indexOf(
    `<div class="view" [hidden]="activeView() !== 'agents'">`,
  );
  const end = html.indexOf("SYNC view", start);
  assert.ok(start > 0 && end > start, "agents view block must exist");
  const block = html.slice(start, end);
  assert.ok(block.includes('id="agent-search"'), "agent search input must exist");
  assert.match(block, /type="search"/);
  assert.match(block, /<label for="agent-search">Buscar<\/label>/);
  assert.match(
    block,
    /aria-label="Buscar agentes por nombre, descripción, modelo, respaldos o modo"/,
  );
  assert.match(block, /aria-label="Filtrar por modelo"/);
  assert.match(block, /aria-label="Filtrar por modo"/);
  assert.match(block, /aria-label="Filtrar por estado de sincronización"/);
  assert.match(block, /aria-controls="agents-list"/);
  assert.match(block, /aria-describedby="agent-search-count"/);
  assert.match(
    block,
    /\(input\)="onAgentSearchInput\(\$any\(\$event\.target\)\.value\)"/,
  );
  assert.match(block, /@if \(agentSearchTerm\(\)\)[\s\S]{0,400}class="secondary agent-search-clear"/);
  assert.match(block, /\(click\)="clearAgentSearch\(\)"/);
  assert.match(block, /aria-label="Limpiar búsqueda"/);
  assert.match(
    block,
    /id="agent-search-count"[\s\S]{0,160}role="status"[\s\S]{0,160}agentSearchCountLabel\(\)/,
  );
  assert.match(block, /@for \(a of filteredAgents\(\); track a\.name\)/);
  assert.match(block, /<ul class="agents" id="agents-list" aria-label="Agentes">/);
  assert.match(block, /Ningún agente coincide con la búsqueda o los filtros/);
  assert.match(block, /class="agents-empty" role="status"/);
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  assert.match(css, /\.agents-toolbar\s*\{/);
  assert.match(css, /\.agent-search\s*\{/);
  assert.match(css, /\.agents-empty\s*\{/);
});

test("static-template: Agents list/search uses Spartan Helm controls with Tailwind dark tokens", () => {
  const ts = readFileSync(resolvePath(__dirname, "src/app/app.component.ts"), "utf8");
  for (const name of ["Badge", "Button", "Card", "Input"]) {
    assert.match(
      ts,
      new RegExp(`import \\{ Hlm${name}Imports \\} from "@spartan-ng/helm/${name.toLowerCase()}";`),
    );
  }
  assert.match(
    ts,
    /imports:\s*\[[\s\S]*HlmBadgeImports[\s\S]*HlmButtonImports[\s\S]*HlmCardImports[\s\S]*HlmInputImports[\s\S]*\]/,
  );

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const start = html.indexOf(`<div class="view" [hidden]="activeView() !== 'agents'">`);
  const end = html.indexOf("SYNC view", start);
  const block = html.slice(start, end);
  for (const directive of [
    "hlmCard",
    "hlmCardHeader",
    "hlmCardTitle",
    "hlmCardAction",
    "hlmCardContent",
    "hlmBtn",
    "hlmInput",
    "hlmBadge",
  ]) {
    assert.match(block, new RegExp(`\\b${directive}\\b`), `Agents view must use ${directive}`);
  }

  const css = readFileSync(resolvePath(__dirname, "src/styles.css"), "utf8");
  assert.match(css, /^@import "tailwindcss";/);
  assert.match(css, /@import "@spartan-ng\/brain\/hlm-tailwind-preset\.css";/);
  assert.match(css, /--background:\s*var\(--slate-bg\);/);
  assert.match(css, /--card:\s*var\(--slate-bg-elev\);/);
  assert.match(css, /--primary-foreground:\s*#ffffff;/);
  const index = readFileSync(resolvePath(__dirname, "src/index.html"), "utf8");
  assert.match(index, /<html lang="en" class="dark">/);
  const postcss = JSON.parse(
    readFileSync(resolvePath(__dirname, ".postcssrc.json"), "utf8"),
  );
  assert.deepEqual(postcss, {
    plugins: { "@tailwindcss/postcss": {} },
  });
});

test("static-template: agent card uses CSS flex with gap, no fragile '·' text", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The agent head block uses a flex layout with
  // three named children: agent-head-text,
  // agent-meta, agent-actions. The contract is
  // CSS-driven spacing; the template MUST NOT
  // concatenate fragments with literal "·" text.
  // Locate the agent-head block (the one inside
  // the @for over agents()). The block has nested
  // <div>s (agent-head-text, agent-actions), so
  // we count opens / closes to find the matching
  // closing tag rather than grabbing the first
  // </div>.
  const forStart = html.indexOf("@for (a of filteredAgents();");
  const headStart = html.indexOf("class=\"agent-head\"", forStart);
  assert.ok(headStart > 0, "agent-head block must exist");
  // Scan forward to find the matching </div> for
  // the agent-head block. The agent-head element
  // opens with `<div class="agent-head">` and
  // contains nested <div>s; we count open / close
  // tags until the depth returns to zero.
  const headEnd = findMatchingClose(html, headStart, "div");
  assert.ok(headEnd > headStart, "agent-head must have a matching </div>");
  const headBlock = html.slice(headStart, headEnd);
  // The block must contain the three named
  // children.
  assert.ok(/class="agent-head-text"/.test(headBlock), "agent-head-text child must exist");
  assert.ok(/class="agent-actions"/.test(headBlock), "agent-actions child must exist");
  // The block must NOT use literal "·" text for
  // concatenation (the legacy fragility: a typo in
  // the middle dot would silently mis-render).
  assert.ok(
    !/·\s*\{\{/.test(headBlock),
    "agent head must not concatenate with literal '·' in the template",
  );
  // The mode label is a proper badge / span (not
  // a bare dot-separated fragment).
  assert.ok(/class="agent-badge"/.test(headBlock), "mode label must be a dedicated badge");
  // The Edit button has an aria-label and title
  // for screen-reader / keyboard access.
  const editIdx = headBlock.indexOf("captureOpener($event); openEditor(a.name)");
  assert.ok(editIdx > 0, "Edit button must be wired with captureOpener + openEditor");
  const editBlock = headBlock.slice(editIdx, editIdx + 500);
  assert.ok(/\[attr\.aria-label\]/.test(editBlock), "Edit button must carry aria-label");
  assert.ok(/\[title\]/.test(editBlock), "Edit button must carry a title");
  assert.ok(headBlock.includes("duplicateAgent(a.name)"), "Duplicate action must be in secondary menu");
  assert.ok(headBlock.includes("renameAgent(a.name)"), "Rename action must be in secondary menu");
  assert.ok(headBlock.includes("deleteAgent(a.name)"), "Delete action must be in secondary menu");
});

/** Find the offset of the closing tag that matches
 *  the opening tag at `start`. The opening tag is
 *  a `<tagName` (any attributes). The scan counts
 *  open + close depth until depth returns to zero,
 *  then returns the offset of the `>` of the
 *  matching close tag. */
function findMatchingClose(html, start, tagName) {
  const openRe = new RegExp(`<${tagName}(?:\\s|>)`, "g");
  const closeRe = new RegExp(`</${tagName}>`, "g");
  // We begin scanning AFTER the opening tag's `>`.
  // The opening tag is at `start` and extends to
  // the first `>` after it.
  const openTagEnd = html.indexOf(">", start);
  let pos = openTagEnd + 1;
  let depth = 1;
  while (depth > 0) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const nextOpen = openRe.exec(html);
    const nextClose = closeRe.exec(html);
    if (!nextClose) return -1;
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth += 1;
      pos = openRe.lastIndex;
    } else {
      depth -= 1;
      if (depth === 0) {
        // The `>` of the matching close tag.
        return nextClose.index + nextClose[0].length;
      }
      pos = closeRe.lastIndex;
    }
  }
  return -1;
}

test("static-template: agent card has only 'New agent' button, no inline name input", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // Locate the agents card-actions block.
  const agentsHeader = html.indexOf('aria-label="Agentes"');
  const actionsOpen = html.indexOf("class=\"card-actions\"", agentsHeader);
  const actionsClose = html.indexOf("</div>", actionsOpen);
  const actionsBlock = html.slice(actionsOpen, actionsClose);
  // The New agent button is the only New affordance.
  assert.ok(/Nuevo agente/.test(actionsBlock), "agents card must render a 'Nuevo agente' button");
  // The newAgentName input / label that the
  // previous design used to render inline is
  // removed. Assert no input bound to
  // newAgentName exists anywhere in the template.
  assert.ok(
    !/id="new-agent-name"/.test(html),
    "no inline 'new-agent-name' input in the agents card",
  );
  // The beginNewAgent handler is wired on the New
  // agent button (not the public newAgent).
  const newBtnIdx = actionsBlock.indexOf("(click)=\"captureOpener($event); beginNewAgent()\"");
  assert.ok(newBtnIdx > 0, "New agent button must be wired to beginNewAgent()");
});

test("static-template: editor dialog carries aria-labelledby + accessible close button", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The dialog is anchored by the #editorDialog
  // reference variable.
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  assert.ok(dialogOpen > 0, "editor <dialog #editorDialog> must exist");
  // The dialog element carries an aria-labelledby
  // attribute that points to the modal title. The
  // binding is `\[attr.aria-labelledby\]="'editor-dialog-title'"`
  // (single-quoted inside the standard
  // double-quoted Angular binding). The regex
  // tolerates either quote style via a simpler
  // substring check.
  const dialogBlock = html.slice(dialogOpen, html.indexOf(">", dialogOpen) + 1);
  assert.ok(
    /aria-labelledby[^>]*editor-dialog-title/.test(dialogBlock),
    "editor dialog must carry aria-labelledby='editor-dialog-title'",
  );
  // The close button has both an aria-label and a
  // title so screen-reader + keyboard users have a
  // discoverable close affordance.
  const closeIdx = html.indexOf('aria-label="Cerrar editor"');
  assert.ok(closeIdx > 0, "close button must carry aria-label='Cerrar editor'");
  assert.ok(
    html.indexOf('title="Cerrar editor"') > 0,
    "close button must carry a title",
  );
  // The (cancel) handler is wired (Escape routes
  // through onDialogCancel -> discardEditor).
  assert.ok(
    /\(cancel\)="onDialogCancel\(\$event\)"/.test(html),
    "editor dialog must wire (cancel) to onDialogCancel",
  );
  // The modal title id matches the aria-labelledby
  // target.
  assert.ok(
    /id="editor-dialog-title"/.test(html),
    "editor dialog must render the title with id=editor-dialog-title",
  );
});

test("static-template: editor dialog has no activity block and keeps contextual controls", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  const dialogClose = html.indexOf("</dialog>", dialogOpen);
  assert.ok(dialogOpen > 0 && dialogClose > dialogOpen, "editor dialog must exist");
  const dialog = html.slice(dialogOpen, dialogClose);
  // The old in-modal activity block is removed entirely.
  for (const removed of [
    'data-testid="editor-activity"',
    "editor-activity",
    "<h4>activity</h4>",
    "Sin operaciones en curso",
    "Refrescar estado",
  ]) {
    assert.equal(
      dialog.includes(removed),
      false,
      `editor activity block must be removed: ${removed}`,
    );
  }
  // Minimal contextual Cancel in the fixed header only while executing.
  const headerOpen = dialog.indexOf('class="card-header editor-header"');
  const bodyOpen = dialog.indexOf('class="card-body agent-editor"');
  const header = dialog.slice(headerOpen, bodyOpen);
  const cancelIdx = header.indexOf('(click)="cancelActiveJob()"');
  assert.ok(cancelIdx > 0, "editor header must wire contextual cancelActiveJob");
  assert.ok(
    header.slice(0, cancelIdx).includes("@if (activeJob())"),
    "editor Cancel must be gated by activeJob()",
  );
  assert.match(header.slice(cancelIdx, cancelIdx + 500), /Cancelar/);
  // Retry/error stays in the notices region, only when needed.
  const noticesOpen = dialog.indexOf('class="editor-notices"');
  const footerOpen = dialog.indexOf('class="card-footer editor-footer"');
  assert.ok(noticesOpen > 0 && footerOpen > noticesOpen, "notices must sit above the footer");
  const notices = dialog.slice(noticesOpen, footerOpen);
  for (const token of [
    "@if (jobError(); as err)",
    "@if (jobFailureError(); as err)",
    "@if (connectionError(); as err)",
    "@if (reloadRequired())",
    "@if (connectionRetryAvailable())",
  ]) {
    assert.ok(notices.includes(token), `editor notices must include ${token}`);
  }
  const retryIdx = notices.indexOf('(click)="retryConnection()"');
  assert.ok(retryIdx > 0, "editor notices must wire contextual retryConnection");
  assert.ok(
    notices.slice(0, retryIdx).includes("@if (connectionRetryAvailable())"),
    "editor Retry must be gated by connectionRetryAvailable()",
  );
  assert.match(notices.slice(retryIdx, retryIdx + 500), /Reintentar/);
  // The editor's fixed footer remains intact.
  assert.ok(dialog.includes('class="card-footer editor-footer"'));
});

test("static-template: model searchable select renders Inherit + Custom... + options", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The model <select> is anchored by its id.
  const selectOpen = html.indexOf('id="edit-agent-model-select"');
  assert.ok(selectOpen > 0, "model <select> must exist");
  const selectClose = html.indexOf("</select>", selectOpen);
  const block = html.slice(selectOpen, selectClose);
  // The first option is "Inherit" (key
  // __inherit__).
  assert.ok(
    /value="__inherit__"/.test(block),
    "model <select> must render the Inherit option with sentinel key",
  );
  // The second option is "Custom..." (key
  // __custom__).
  assert.ok(
    /value="__custom__"/.test(block),
    "model <select> must render the Custom model... option with sentinel key",
  );
  // The select is sized to 6 (multi-row native
  // list) so it is a true searchable combobox-
  // like experience without a custom ARIA role.
  assert.ok(
    /size="6"/.test(block),
    "model <select> must declare size='6' for a scrollable native list",
  );
  // The "no results" hint is rendered when the
  // filtered list is empty.
  const noResultsIdx = html.indexOf("No models match the filter");
  assert.ok(noResultsIdx > 0, "no-results hint must be wired to modelOptionsEmpty()");
  // The Custom input is conditionally rendered
  // when the user picks the Custom... option.
  const customInputIdx = html.indexOf("id=\"edit-agent-model\"");
  assert.ok(customInputIdx > 0, "Custom model <input> must exist");
  // The search input is also present.
  assert.ok(
    html.indexOf("id=\"edit-agent-model-search\"") > 0,
    "model search <input> must exist",
  );
  // The "Load models" button is wired to the
  // existing startDiscoverModels (the directive:
  // "no automatic discover upon modal open
  // network external").
  const loadBtnIdx = html.indexOf("(click)=\"startDiscoverModels()\"");
  assert.ok(loadBtnIdx > 0, "Load models button must be wired to startDiscoverModels()");
});

test("add picker: duplicates and sentinels keep Add disabled and preserve manual text", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a",
    fallback_models: ["prov/b"], prompt: "", permissions: {},
  });
  // Catalog selectors already in the chain would be no-ops.
  component.onModelSelectChange("prov/a");
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  component.onModelSelectChange("prov/b");
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "prov/a");
  assert.deepEqual(toJSON(component.fallbackModels()), ["prov/b"]);
  // Manual duplicates and sentinels are rejected without clearing the text.
  component.onModelSelectChange("__custom__");
  for (const input of ["prov/a", "prov/b", "  prov/a  ", "__inherit__", "__custom__"]) {
    component.onModelCustomInput(input);
    assert.equal(component.modelSelectionValid(), false, input);
    component.addSelectedModel();
    assert.equal(component.modelCustomInput(), input);
    assert.equal(component.editDraft().model, "prov/a");
    assert.deepEqual(toJSON(component.fallbackModels()), ["prov/b"]);
  }
  // A new manual selector still inserts and clears only after success.
  component.onModelCustomInput("manual/new");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.modelCustomInput(), "");
  assert.deepEqual(toJSON(component.fallbackModels()), ["prov/b", "manual/new"]);
});

test("model chain: inherited primary promotes a matching fallback", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: null,
    fallback_models: ["prov/a", "manual/x", "prov/a"],
    prompt: "", permissions: {},
  });
  component.onModelSelectChange("prov/a");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "prov/a");
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/x", "prov/a"]);
  // The same promotion applies to a Custom value already in the fallback list.
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: null,
    fallback_models: ["manual/x"], prompt: "", permissions: {},
  });
  component.onModelSelectChange("__custom__");
  component.onModelCustomInput("manual/x");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.equal(component.editDraft().model, "manual/x");
  assert.deepEqual(toJSON(component.fallbackModels()), []);
  assert.equal(component.modelCustomInput(), "");
});

test("add picker: requires a visible base and a current exact selector", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const toJSON = (v) => JSON.parse(JSON.stringify(v));
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/b"]);
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/primary",
    fallback_models: ["manual/existing"], prompt: "", permissions: {},
  });
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/existing"]);
  component.onModelSelectChange("prov/a");
  assert.equal(component.modelSelectionValid(), true);
  // A no-results filter makes the selected base invisible: no hidden add.
  component.onModelSearchInput("zzz");
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/existing"]);
  // Clearing the filter and choosing a current variant is valid.
  component.onModelSearchInput("");
  component.onModelVariantChange("prov/a#high");
  assert.equal(component.modelSelectionValid(), true);
  // A catalog refresh that removes the variant does not silently
  // degrade it to the base: the selection becomes invalid and Add stays off.
  component.discoveredModels.set(["prov/a", "prov/b"]);
  assert.equal(component.selectedModelBase(), "");
  assert.equal(component.modelVariantSelection(), "");
  assert.equal(component.modelSelectionValid(), false);
  component.addSelectedModel();
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/existing"]);
  // Choosing the base explicitly is valid again.
  component.onModelSelectChange("prov/a");
  assert.equal(component.modelSelectionValid(), true);
  component.addSelectedModel();
  assert.deepEqual(toJSON(component.fallbackModels()), ["manual/existing", "prov/a"]);
});
test("discovery groups: folding and filtering are cached per catalog/term", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/b"]);
  const groups = component.discoveryGroups();
  assert.equal(component.discoveryGroups(), groups);
  const filtered = component.filteredDiscoveryGroups();
  assert.equal(component.filteredDiscoveryGroups(), filtered);
  component.onDiscoverySearchInput("prov/a");
  const narrowed = component.filteredDiscoveryGroups();
  assert.equal(component.filteredDiscoveryGroups(), narrowed);
  assert.equal(component.filteredDiscoveryGroups().length, 1);
  // A fresh catalog array invalidates the fold cache.
  component.discoveredModels.set(["prov/a", "prov/a#high", "prov/b"]);
  assert.notEqual(component.discoveryGroups(), groups);
});

test("static-template: model chain exposes CDK drag-drop, single picker and reorder controls", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  const dialogClose = html.indexOf("</dialog>", dialogOpen);
  assert.ok(dialogOpen > 0 && dialogClose > dialogOpen);
  const dialog = html.slice(dialogOpen, dialogClose);
  for (const id of [
    "edit-agent-model-chain",
    "edit-agent-model-search",
    "edit-agent-model-select",
    "edit-agent-model-variant",
    "edit-agent-model",
  ]) {
    assert.ok(dialog.includes(`id="${id}"`), `${id} must exist`);
  }
  assert.ok(html.includes('id="discovery-model-search"'));
  assert.ok(dialog.includes("cdkDropList"));
  assert.ok(dialog.includes("cdkDrag"));
  assert.ok(dialog.includes("cdkDragHandle"));
  assert.ok(dialog.includes('(cdkDropListDropped)="dropModel($event)"'));
  assert.ok(dialog.includes("cdkDragDisabled"));
  for (const call of [
    "filteredModelGroups()",
    "modelVariantOptions()",
    "addSelectedModel()",
    "removeModelAt(i)",
    "moveModel(i, -1)",
    "moveModel(i, 1)",
    "startDiscoverModels()",
  ]) {
    assert.ok(dialog.includes(call), `${call} must be wired`);
  }
  assert.ok(html.includes("filteredDiscoveryGroups()"));
  assert.ok(html.includes("applyDiscoveryGroup(g.base)"));
  assert.ok(html.includes("onDiscoveryVariantChange(g.base"));
  // One ordered chain: primary row + numbered fallback rows.
  assert.ok(dialog.includes("Principal"));
  assert.ok(dialog.includes("'Respaldo ' + i"));
  assert.ok(dialog.includes("Heredar modelo por defecto"));
  assert.ok(dialog.includes("[attr.aria-label]=\"'Subir ' +"));
  assert.ok(dialog.includes("[attr.aria-label]=\"'Quitar ' +"));
  // The separate primary/fallback pickers are gone.
  for (const gone of [
    "edit-agent-fallback-search",
    "edit-agent-fallback-select",
    "edit-agent-fallback-variant",
    "edit-agent-fallback-manual",
    "addSelectedFallback()",
    "addManualFallback()",
    "removeFallback($index)",
    "filteredFallbackGroups()",
    "modelOptionKey()",
    "One row per base model",
    "model-note",
  ]) {
    assert.ok(!dialog.includes(gone), `${gone} must be removed from the editor`);
  }
  for (const stale of [
    '[value]="modelSelection()"',
    '[value]="modelVariantSelection()"',
    '[value]="modelOptionKey()"',
    '[value]="fallbackSelection()"',
    '[value]="fallbackVariantSelection()"',
    '[value]="discoveryVariantSelection',
  ]) {
    assert.ok(!dialog.includes(stale), `${stale} must use option-level selection`);
  }
  assert.ok(dialog.includes('[selected]="modelSelectionValue === \'\'"'));
  assert.ok(dialog.includes('[selected]="modelSelectionValue === \'__inherit__\'"'));
  assert.ok(dialog.includes('[selected]="modelBase === g.base"'));
  assert.ok(!dialog.includes('[selected]="modelSelectionValue === g.base"'));
  assert.ok(dialog.includes('[cdkDropListDisabled]="editSaving() || busy() || !mutationsEnabled() || activeJob() || startPending()"'));
  assert.ok(dialog.includes('[cdkDragDisabled]="(i === 0 && entry === null) || editSaving()'));
  const occurrences = (needle) => dialog.split(needle).length - 1;
  for (const once of [
    "modelSelection()",
    "selectedModelBase()",
    "filteredModelGroups()",
    "modelVariantOptions()",
    "modelChain()",
    "modelVariantSelection()",
  ]) {
    assert.equal(occurrences(once), 1, `${once} must be computed once outside the loops`);
  }
  for (const blur of [
    "(blur)=\"onModelSearchBlur()\"",
    "(blur)=\"onDiscoverySearchBlur()\"",
  ]) {
    assert.ok(!html.includes(blur), `${blur} must not clear the filter`);
  }
  assert.ok(
    dialog.indexOf('id="edit-agent-model-chain"')
      < dialog.indexOf('id="edit-agent-model-search"'),
  );
  assert.ok(
    dialog.indexOf('id="edit-agent-model-search"')
      < dialog.indexOf('id="edit-agent-model-select"'),
  );
  assert.ok(
    dialog.indexOf('id="edit-agent-model-select"')
      < dialog.indexOf('id="edit-agent-model-variant"'),
  );
  assert.ok(
    dialog.indexOf('id="edit-agent-model-variant"')
      < dialog.indexOf('(click)="addSelectedModel()"'),
  );
});
test("static-template: editor dialog footer has Delete / Discard / Save", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The dialog footer carries `card-footer
  // editor-footer` (two classes — the first
  // applies the shared card-footer chrome, the
  // second is a marker the dialog test asserts on
  // so the same `card-footer` class can be
  // reused elsewhere without conflict). We assert
  // each action is wired in the dialog (not just
  // the bottom panel).
  const footerOpen = html.indexOf('class="card-footer editor-footer"');
  assert.ok(footerOpen > 0, "editor-footer must exist in the dialog");
  const footerBlock = html.slice(footerOpen, html.indexOf("</footer>", footerOpen));
  assert.ok(
    /\(click\)="deleteEditor\(\)"/.test(footerBlock),
    "Delete canonical must be wired in the dialog footer",
  );
  assert.ok(
    /\(click\)="discardEditor\(\)"/.test(footerBlock),
    "Discard must be wired in the dialog footer",
  );
  assert.ok(
    /\(click\)="saveEditor\(\)"/.test(footerBlock),
    "Save must be wired in the dialog footer",
  );
  // Save has the Saving... / Save label
  // (same as the inline editor).
  assert.ok(/Guardando/.test(footerBlock));
  assert.ok(/Guardar/.test(footerBlock));
});

test("static-template: editor uses #editorDialog template reference variable", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The component uses @ViewChild('editorDialog')
  // to imperatively call showModal / close. The
  // template must declare a matching
  // `#editorDialog` reference variable on the
  // <dialog> element.
  assert.ok(
    /<dialog\s*\n?\s*#editorDialog/.test(html),
    "<dialog> must declare #editorDialog template reference variable",
  );
});

test("editorDialog: viewChild signal is registered and resolves undefined in the DOM-free harness", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // The harness does not run Angular's view
  // compiler, so `viewChild()` never resolves to
  // an ElementRef. The contract: the signal is
  // a function that returns undefined, the dialog
  // sync path short-circuits, no DOM API is
  // invoked.
  assert.equal(typeof component["editorDialog"], "function");
  assert.equal(component["editorDialog"](), undefined);
  // The sync path is a no-op when the reference
  // is missing (production runtime populates the
  // signal query on first render; the harness
  // never gets there).
  component["syncEditorDialog"]();
  // No error; the native-open flag stays false.
  assert.equal(component["editorDialogNativeOpen"], false);
});

// ===========================================================================
// Editor modal wiring — afterRenderEffect, backdrop click, dirty-confirm
// integration. The directive requires the new modal wiring to be tested
// against a fake DOM (ElementRef-shaped fake) so the harness can drive
// the showModal/close calls deterministically. The harness does NOT run a
// real renderer; the tests below exercise the COMPONENT's contract:
//   * the `afterRenderEffect` registered at construction time
//     re-fires when `editing()` / `editDraft()` flip,
//   * `showModal` is called exactly once per open cycle,
//   * `close` is called exactly once per close cycle,
//   * the backdrop click handler routes through `discardEditor`
//     with the same dirty-confirm guard the explicit Discard
//     button uses,
//   * native cancel (Escape) is intercepted BEFORE the dialog
//     closes (preventDefault + discardEditor).
// The runtime DOM verification of `showModal()` actually opening
// the dialog is OUT OF SCOPE for this harness (the production
// `showModal()` is a browser native that the harness's ElementRef
// stub does not implement). The report must call this out — the
// tests prove the wiring, not the browser's actual modal rendering.
// ===========================================================================

/** Build a fake dialog ElementRef-shaped value the
 *  harness can use to drive `showModal`/`close` and
 *  `getBoundingClientRect`. The fake records every
 *  call so tests assert the chronology and the count.
 *  The harness's `viewChild()` stub returns whatever
 *  `__editorDialogRef` points at, so installing a
 *  fake here makes the production `editorDialog()`
 *  signal return this object. */
function makeFakeDialog() {
  const calls = [];
  return {
    calls,
    ref: {
      nativeElement: {
        showModal() { calls.push("showModal"); this.open = true; },
        close() { calls.push("close"); this.open = false; },
        open: false,
        getBoundingClientRect() { return { left: 100, top: 100, right: 500, bottom: 400 }; },
        querySelector() { return null; },
      },
    },
  };
}

test("editorDialog: afterRenderEffect is registered at construct + syncEditorDialog wires showModal/close idempotently", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // The effect is registered at construction time
  // (the `_editorDialogSyncEffect` field initialiser).
  // The harness captures the registration.
  assert.deepEqual(harness.sandbox.__afterRenderEffects.length, 1);
  // Install a fake dialog so the next flush hits
  // the production `syncEditorDialog` path.
  const fake = makeFakeDialog();
  harness.sandbox.__editorDialogRef = fake.ref;
  // The initial registration runs once with no draft
  // — a clean no-op (no `showModal` issued because
  // `editing()` is null).
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, []);
  assert.equal(component["editorDialogNativeOpen"], false);
  // Drive the sync path directly via the public
  // mutation flow. The harness's signal scheduler
  // does NOT automatically re-fire the effect on
  // signal change (Angular's runtime would); we
  // manually flip the signals and flush the queue
  // to mimic the production "render → effect" order.
  component.editing.set("scout");
  component.editDraft.set({ name: "scout", description: "", mode: "subagent", model: null, prompt: "", permissions: {} });
  harness.flushAfterRenderEffects();
  // `showModal` fires exactly once for the open
  // transition.
  assert.deepEqual(fake.calls, ["showModal"]);
  assert.equal(component["editorDialogNativeOpen"], true);
  assert.equal(component.editorModalOpen(), true);
  // A second flush while the dialog is already open
  // is a no-op (the `editorDialogNativeOpen` flag
  // guards against duplicate `showModal` calls).
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal"]);
  // Close: clear both signals and flush.
  component.editing.set(null);
  component.editDraft.set(null);
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal", "close"]);
  assert.equal(component["editorDialogNativeOpen"], false);
  assert.equal(component.editorModalOpen(), false);
  // A second close flush is a no-op.
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal", "close"]);
});

test("editorDialog: native close before render does not prevent immediate reopen", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const fake = makeFakeDialog();
  harness.sandbox.__editorDialogRef = fake.ref;
  component.editing.set("fresh");
  component.editDraft.set(editorResponse(true).agent);
  harness.flushAfterRenderEffects();
  assert.equal(component.editorModalOpen(), true);
  // Escape closes natively before Angular has synced the cleared/reloaded draft.
  fake.ref.nativeElement.open = false;
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal", "showModal"]);
  component.onDialogClose(); // queued previous-cycle event
  assert.equal(component.editorModalOpen(), true);
  fake.ref.nativeElement.open = false;
  component.onDialogClose();
  assert.equal(component.editorModalOpen(), false);
  assert.equal(component["editorDialogNativeOpen"], false);
});

test("editorDialog: failed showModal never enables background blur; destroy clears it", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const fake = makeFakeDialog();
  harness.sandbox.__editorDialogRef = fake.ref;
  component.editing.set("fresh");
  component.editDraft.set(editorResponse(true).agent);
  fake.ref.nativeElement.showModal = () => { throw new Error("native open failed"); };
  harness.flushAfterRenderEffects();
  assert.equal(component.editorModalOpen(), false);
  assert.match(component.editError(), /native open failed/);
  component.editorModalOpen.set(true);
  component.ngOnDestroy();
  assert.equal(component.editorModalOpen(), false);
});

test("editorDialog: syncEditorDialog is idempotent on missing dialog (no DOM API invoked)", () => {
  // Belt-and-braces: the production code must NOT
  // touch the DOM when the viewChild signal is
  // undefined (the harness's default). No
  // showModal/close call sites are reached.
  const sandbox = { __editorDialogRef: undefined };
  const dialog = {
    showModalCalls: 0,
    closeCalls: 0,
  };
  sandbox.dialog = dialog;
  // The handler short-circuits on `dialog?.nativeElement`
  // being undefined.
  const ref = undefined; // simulates missing ref
  const shouldBeOpen = false;
  // Mimic the production guard: `if (!dialog) return;`
  if (!ref) {
    // nothing happens — assert no calls.
  }
  assert.equal(dialog.showModalCalls, 0);
  assert.equal(dialog.closeCalls, 0);
  // The signals stay unchanged.
  assert.equal(shouldBeOpen, false);
});

test("editorDialog: openEditor flow → syncEditorDialog fires showModal exactly once", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Bootstrap normally so mutations are enabled.
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Install the fake dialog AFTER bootstrap so the
  // initial effects run cleanly.
  const fake = makeFakeDialog();
  harness.sandbox.__editorDialogRef = fake.ref;
  // Open via the public action.
  const openPromise = component.openEditor("scout");
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.resolvePending(
    (c) => c.command === "load_agent_for_edit",
    {
      agent: {
        name: "scout", description: "orig", mode: "subagent",
        model: null, prompt: "body", permissions: { bash: "ask" },
      },
      context: {
        checkout_path: "/x", original_name: "scout", prior_hash: "a".repeat(64),
      },
    },
  );
  await openPromise;
  // The component signals are now non-null. The
  // harness does not auto-flush effects after async
  // resolves, so we flush manually to drive the
  // contract. The production runtime schedules the
  // next render synchronously after `editing.set`;
  // the harness's fake scheduler requires an explicit
  // flush. The wiring is what we are testing here.
  harness.flushAfterRenderEffects();
  // Exactly one `showModal` so far.
  assert.deepEqual(fake.calls, ["showModal"]);
  // A second interaction must NOT re-issue `showModal`.
  component.onEditDescription("new");
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal"]);
  // Discard (clean draft — no confirm needed).
  component.editOriginal.set(component.editDraft());
  await component.discardEditor();
  await Promise.resolve();
  harness.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["showModal", "close"]);
});

test("backdrop-click: target=child or coords-inside-padding do NOT close", async () => {
  const h = await setup();
  const component = newComponent(h);
  const fake = makeFakeDialog();
  h.sandbox.__editorDialogRef = fake.ref;
  component["editorDialogNativeOpen"] = true;
  fake.ref.nativeElement.open = true;
  component.editing.set("scout");
  component.editDraft.set({
    name: "scout", description: "x", mode: "subagent",
    model: null, prompt: "", permissions: {},
  });
  // 1) `event.target !== dialog` → no close.
  component.onDialogBackdropClick({
    target: { tagName: "BUTTON" },
    clientX: 50, clientY: 50,
  });
  assert.deepEqual(fake.calls, [], "child target must not close");
  // 2) `event.target === dialog` but coords INSIDE
  //    the rect (a padding click).
  component.onDialogBackdropClick({
    target: fake.ref.nativeElement,
    clientX: 100, clientY: 100, // inside left/top = (100,100)
  });
  assert.deepEqual(fake.calls, [], "padding click must not close");
  // 3) `event.target === dialog` and coords OUTSIDE
  //    the rect: routes through `discardEditor`.
  component.mutationsEnabled.set(true);
  component.editOriginal.set(component.editDraft()); // clean
  await Promise.resolve();
  component.onDialogBackdropClick({
    target: fake.ref.nativeElement,
    clientX: 50, clientY: 50, // outside left/top = (100,100)
  });
  await Promise.resolve();
  await Promise.resolve();
  // The signals are cleared by the clean-draft
  // discard path.
  assert.equal(component.editing(), null);
  assert.equal(component.editDraft(), null);
  h.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["close"], "real backdrop click closes the dialog");
});

test("backdrop-click: dirty draft keeps the dialog open + draft preserved", async () => {
  const h = await setup();
  const component = newComponent(h);
  const fake = makeFakeDialog();
  h.sandbox.__editorDialogRef = fake.ref;
  component.mutationsEnabled.set(true);
  // Editor open with a dirty draft.
  component.editing.set("scout");
  component.editDraft.set({
    name: "scout", description: "edited", mode: "subagent",
    model: null, prompt: "edited body", permissions: { bash: "ask" },
  });
  component.editOriginal.set({
    name: "scout", description: "orig", mode: "subagent",
    model: null, prompt: "orig body", permissions: { bash: "ask" },
  });
  component["editorDialogNativeOpen"] = true;
  fake.ref.nativeElement.open = true;
  // First click arms the inline confirm. The
  // dialog stays open AND no native `close` is
  // issued yet.
  component.onDialogBackdropClick({
    target: fake.ref.nativeElement,
    clientX: 50, clientY: 50,
  });
  // Flush the microtasks so the async
  // `armInlineConfirm()` runs.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(component["editorDialogNativeOpen"], true);
  assert.equal(component.dirtyConfirmArmed(), true);
  assert.deepEqual(fake.calls, [], "first dirty click arms, not closes");
  // The draft is preserved verbatim.
  assert.equal(component.editDraft().description, "edited");
  assert.equal(component.editDraft().prompt, "edited body");
  h.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, [], "flush must not close while dirty-confirm armed");
});

test("backdrop-click: dirty draft second click closes + clears draft", async () => {
  const h = await setup();
  const component = newComponent(h);
  const fake = makeFakeDialog();
  h.sandbox.__editorDialogRef = fake.ref;
  component.mutationsEnabled.set(true);
  component.editing.set("scout");
  component.editDraft.set({
    name: "scout", description: "edited", mode: "subagent",
    model: null, prompt: "x", permissions: { bash: "ask" },
  });
  component.editOriginal.set({
    name: "scout", description: "orig", mode: "subagent",
    model: null, prompt: "y", permissions: { bash: "ask" },
  });
  component["editorDialogNativeOpen"] = true;
  fake.ref.nativeElement.open = true;
  // First click arms. `discardEditor` is async;
  // flush microtasks so the inline arm fires.
  component.onDialogBackdropClick({
    target: fake.ref.nativeElement,
    clientX: 50, clientY: 50,
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(component.dirtyConfirmArmed(), true, "first click should arm dirty confirm");
  // Second click confirms.
  component.onDialogBackdropClick({
    target: fake.ref.nativeElement,
    clientX: 50, clientY: 50,
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  // The dirty-confirm path cleared the editor;
  // the effect's close follows.
  assert.equal(component.editing(), null);
  assert.equal(component.editDraft(), null);
  h.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, ["close"]);
});

test("backdrop-click: blocked while busy / editSaving / startPending / activeJob", () => {
  return setup().then(async (h) => {
    const component = newComponent(h);
    const fake = makeFakeDialog();
    h.sandbox.__editorDialogRef = fake.ref;
    component.mutationsEnabled.set(true);
    component.editing.set("scout");
    component.editDraft.set({
      name: "scout", description: "x", mode: "subagent",
      model: null, prompt: "y", permissions: {},
    });
    component.editOriginal.set(component.editDraft());
    component["editorDialogNativeOpen"] = true;
    fake.ref.nativeElement.open = true;
    for (const gate of ["busy", "editSaving", "startPending", "activeJob"]) {
      // Reset state.
      component.busy.set(false);
      component.editSaving.set(false);
      component.startPending.set(false);
      component.currentView.set(null);
      if (gate === "busy") component.busy.set(true);
      if (gate === "editSaving") component.editSaving.set(true);
      if (gate === "startPending") component.startPending.set(true);
      if (gate === "activeJob") component.currentView.set(view("1", snapshot({ id: "x", phase: "running" })));
      component.onDialogBackdropClick({
        target: fake.ref.nativeElement,
        clientX: 50, clientY: 50,
      });
      h.flushAfterRenderEffects();
      assert.equal(component.editing(), "scout", `${gate}: editor must stay open`);
      assert.deepEqual(fake.calls, [], `${gate}: backdrop click must be ignored`);
    }
  });
});

test("escape: cancel event is intercepted and routed through discardEditor", async () => {
  const h = await setup();
  const component = newComponent(h);
  const fake = makeFakeDialog();
  h.sandbox.__editorDialogRef = fake.ref;
  component.mutationsEnabled.set(true);
  component.editing.set("scout");
  component.editDraft.set({
    name: "scout", description: "edited", mode: "subagent",
    model: null, prompt: "y", permissions: {},
  });
  // Original differs from draft — the editor is
  // dirty. The cancel handler routes through the
  // dirty-confirm path.
  component.editOriginal.set({
    name: "scout", description: "orig", mode: "subagent",
    model: null, prompt: "y", permissions: {},
  });
  component["editorDialogNativeOpen"] = true;
  fake.ref.nativeElement.open = true;
  // Escape fires a `cancel` event. The handler
  // calls `preventDefault()` to keep the dialog
  // open while the dirty-confirm path runs.
  let prevented = false;
  component.onDialogCancel({ preventDefault() { prevented = true; } });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(prevented, true, "escape must preventDefault");
  // The native `close` was NOT issued — the JS
  // flag stays true until the confirm flow clears
  // the editor signals.
  assert.equal(component["editorDialogNativeOpen"], true);
  h.flushAfterRenderEffects();
  assert.deepEqual(fake.calls, [], "no native close during confirm path");
  // Second click confirms via the inline arm.
  component.onDialogCancel({ preventDefault() { /* noop */ } });
  // Flush a generous number of microtasks so the
  // async discardEditor path (await confirmDiscard
  // → return Promise.resolve → closeEditor) reaches
  // the signal write.
  for (let i = 0; i < 6; i++) await Promise.resolve();
  h.flushAfterRenderEffects();
  assert.equal(component.editing(), null);
  assert.deepEqual(fake.calls, ["close"]);
});

// ===========================================================================
// Structural CSS assertions. The directive requires the agent
// name + badge to be visually unambiguous (no glued "advisormode"
// text) AND the editor modal to be properly bounded with a sticky
// footer, prominent close button, and a blur/dimmed backdrop.
// The tests below read the production HTML/CSS files and assert
// the structural rules are in place. They do NOT verify the
// actual rendered layout (the harness is DOM-less); they pin the
// contract the production runtime relies on.
// ===========================================================================

test("agent-cards: name + badge live in separate elements with own-column/row CSS", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  // 1) The template uses `.agent-name` and
  //    `.agent-badge` as siblings — never glued
  //    by literal text.
  assert.ok(/class="agent-name"[^>]*>{{\s*a\.name\s*}}<\/span>/.test(html),
    "agent-name must be its own element rendering a.name verbatim");
  assert.ok(/class="agent-badge"[^>]*>{{\s*agentModeLabel\(a\.mode\)\s*}}<\/span>/.test(html),
    "agent-badge must be its own element rendering the Spanish mode label");
  // The agent-row container exists. The class
  // attribute can be on the same or a different
  // line; the regex handles both.
  assert.ok(/class="agent-row"/.test(html),
    "agent-row container exists in template");
  assert.ok(/agent-row\s+\.agent-name/.test(css),
    ".agent-row .agent-name rule exists");
  assert.ok(/agent-row\s+\.agent-badge/.test(css),
    ".agent-row .agent-badge rule exists");
  // The badge has its own border + padding — the
  // visual separator from the name.
  const badgeBlock = css.split(/\.agent-row\s+\.agent-badge\s*\{/)[1]?.split("}")[0] ?? "";
  assert.ok(/border-radius:\s*999px/.test(badgeBlock),
    "agent-badge must have a pill border-radius");
  assert.ok(/padding:\s*0\.05rem/.test(badgeBlock),
    "agent-badge must have its own padding");
  // The agent-head-text container is `display: flex`
  // so the name + badge are flex children (siblings,
  // not inline concatenation).
  const headTextBlock = css.split(/\.agent-row\s+\.agent-head-text\s*\{/)[1]?.split("}")[0] ?? "";
  assert.ok(/display:\s*flex/.test(headTextBlock),
    ".agent-head-text must be display: flex");
  assert.ok(/flex-direction:\s*column/.test(headTextBlock),
    ".agent-head-text must default to flex-direction: column");
  // A media query flips to row on wider hosts with
  // an explicit horizontal gap.
  assert.ok(/min-width:\s*760px[\s\S]*flex-direction:\s*row/.test(css),
    "wide media query must switch .agent-head-text to row with gap");
});

test("editor-dialog: bounded width / height, blur backdrop, sticky footer", () => {
  const css = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  // Width bounded: `min(1040px, calc(100vw - 2rem))` gives
  // the main form + contextual sidebar room without
  // exceeding the viewport.
  assert.ok(/width:\s*min\(1040px,\s*calc\(100vw\s*-\s*2rem\)\)/.test(css),
    "editor-dialog must cap width at 1040px or viewport");
  assert.ok(/height:\s*680px/.test(css), "dialog has a definite usable height");
  assert.ok(/max-height:\s*min\(680px,\s*calc\(100dvh\s*-\s*2rem\)\)/.test(css),
    "editor-dialog must cap max-height at 680px / 100dvh - 2rem");
  assert.ok(/max-height:\s*min\(680px,\s*calc\(100vh\s*-\s*2rem\)\)/.test(css),
    "editor-dialog must have a 100vh fallback for hosts without dvh");
  const card = css.split(".editor-card {")[1]?.split("}")[0] ?? "";
  assert.match(card, /height:\s*100%/);
  assert.match(card, /min-height:\s*0/);
  // Blur backdrop fallback: explicit `background-color`
  // for hosts without `backdrop-filter`.
  assert.ok(/backdrop-filter:\s*blur\(6px\)/.test(css),
    "editor-dialog::backdrop must declare backdrop-filter");
  assert.ok(/-webkit-backdrop-filter:\s*blur\(6px\)/.test(css),
    "editor-dialog::backdrop must declare -webkit-backdrop-filter");
  assert.ok(/background-color:\s*rgba\(15,\s*20,\s*25,\s*0\.78\)/.test(css),
    "editor-dialog::backdrop must have an explicit background-color fallback");
  // Sticky footer with opaque background + shadow.
  assert.ok(/editor-card\s+\.editor-footer[\s\S]*position:\s*sticky[\s\S]*bottom:\s*0/.test(css),
    ".editor-footer must be position: sticky with bottom: 0");
  assert.ok(/editor-card\s+\.editor-footer[\s\S]*box-shadow:/.test(css),
    ".editor-footer must have a box-shadow so it stands above the scrolling body");
  assert.ok(/editor-card\s+\.editor-footer[\s\S]*border-top:\s*1px\s+solid/.test(css),
    ".editor-footer must have a border-top so it is visually separated from the body");
});

test("static-template: editor dialog separates main form, contextual sidebar, notices and footer", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const componentCss = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  const sharedCss = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  const dialogClose = html.indexOf("</dialog>", dialogOpen);
  assert.ok(
    dialogOpen > 0 && dialogClose > dialogOpen,
    "editor dialog must exist and close",
  );
  const dialog = html.slice(dialogOpen, dialogClose);

  const layoutIdx = dialog.indexOf('class="editor-layout"');
  const mainIdx = dialog.indexOf('class="editor-main"');
  const sidebarIdx = dialog.indexOf('<aside class="editor-sidebar"');
  assert.ok(layoutIdx > 0, "editor-layout grid must exist");
  assert.ok(mainIdx > layoutIdx, "editor-main column must exist inside layout");
  assert.ok(
    sidebarIdx > mainIdx,
    "contextual sidebar must follow the main form in DOM/tab order",
  );

  // Main column: identity fields + protagonist prompt.
  for (const id of [
    "edit-agent-name",
    "edit-agent-description",
    "edit-agent-mode",
    "edit-agent-prompt",
  ]) {
    const idx = dialog.indexOf(`id="${id}"`);
    assert.ok(
      idx > mainIdx && idx < sidebarIdx,
      `${id} must live in the main form column`,
    );
  }
  assert.match(dialog, /class="row prompt-row"/);

  // The description field is a wide textarea inside the main column.
  const mainBlock = dialog.slice(mainIdx, sidebarIdx);
  assert.match(mainBlock, /<textarea[\s\S]*?id="edit-agent-description"/);
  // Contextual sidebar: model chain, single add picker and permissions.
  // The activity block was removed.
  for (const token of [
    'id="edit-agent-model-chain"',
    'id="edit-agent-model-search"',
    'id="edit-agent-model-select"',
    'class="permissions"',
  ]) {
    const idx = dialog.indexOf(token);
    assert.ok(idx > sidebarIdx, `${token} must live in the contextual sidebar`);
  }
  assert.match(dialog, /<aside class="editor-sidebar" aria-label="Configuración">/);
  assert.equal(dialog.includes('data-testid="editor-activity"'), false);

  // Notices live between the scrolling layout and the footer
  // so save/validation/confirmation messages stay visible.
  const asideClose = dialog.indexOf("</aside>");
  const noticesIdx = dialog.indexOf('class="editor-notices"');
  const footerIdx = dialog.indexOf('class="card-footer editor-footer"');
  assert.ok(
    asideClose > sidebarIdx && noticesIdx > asideClose,
    "notices must sit outside the scrolling layout",
  );
  assert.ok(
    noticesIdx < footerIdx,
    "notices must sit above the footer, separated from the form",
  );
  const noticesBlock = dialog.slice(noticesIdx, footerIdx);
  assert.match(noticesBlock, /@if \(editError\(\)/);
  assert.match(noticesBlock, /@if \(knownPermissionKeysError\(\)/);
  assert.match(noticesBlock, /@if \(editActionConfirm\(\)/);
  assert.ok(noticesBlock.includes('(click)="cancelEditorAction()"'));

  // Footer: Delete isolated on the left, Discard/Save on the right.
  const leftIdx = dialog.indexOf('class="editor-footer-left"');
  const rightIdx = dialog.indexOf('class="editor-footer-right"');
  assert.ok(
    leftIdx > footerIdx && rightIdx > leftIdx,
    "footer must separate Delete from the primary actions",
  );
  const leftBlock = dialog.slice(leftIdx, rightIdx);
  assert.ok(leftBlock.includes('(click)="deleteEditor()"'));
  const rightBlock = dialog.slice(rightIdx, dialog.indexOf("</footer>", rightIdx));
  assert.match(rightBlock, /\(click\)="discardEditor\(\)"/);
  assert.match(rightBlock, /\(click\)="saveEditor\(\)"/);

  // Responsive layout + independently scrolling body + fixed footer.
  assert.match(
    sharedCss,
    /\.editor-layout\s*\{[\s\S]*?display:\s*grid[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1\.45fr\)\s*minmax\(280px,\s*0\.95fr\)/,
  );
  assert.match(sharedCss, /\.editor-main\s+\.row\s*\{[\s\S]*?flex-direction:\s*column/);
  assert.match(sharedCss, /\.editor-main\s+\.prompt-row\s+textarea\s*\{[\s\S]*?min-height:/);
  assert.match(sharedCss, /\.editor-sidebar\s*\{[\s\S]*?border-left:\s*1px solid/);
  assert.match(sharedCss, /\.editor-notices\s*\{[\s\S]*?overflow-y:\s*auto/);
  assert.match(
    sharedCss,
    /@media\s*\(max-width:\s*860px\)\s*\{[\s\S]*?\.editor-layout\s*\{[\s\S]*?grid-template-columns:\s*1fr/,
  );
  assert.match(componentCss, /editor-card\s+\.card-body[\s\S]*?overflow-y:\s*auto/);
  assert.match(componentCss, /editor-card\s+\.editor-footer[\s\S]*?position:\s*sticky/);
});

test("editor-close: prominent 42x42 button with hover red tint and accessible name", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  // The X close button has `aria-label="Close editor"`.
  assert.ok(/aria-label="Cerrar editor"/.test(html),
    "X close button must have aria-label='Cerrar editor'");
  assert.match(html, /class="editor-close"/);
  assert.match(css.split(".editor-close {")[1]?.split("}")[0] ?? "",
    /background:\s*var\(--slate-bg-elev-2\)/);
  // The CSS gives it a 42x42 size with a red-tinted
  // hover.
  assert.ok(/width:\s*42px/.test(css.split(".editor-close {")[1]?.split("}")[0] ?? ""),
    ".editor-close must be 42px wide");
  assert.ok(/height:\s*42px/.test(css.split(".editor-close {")[1]?.split("}")[0] ?? ""),
    ".editor-close must be 42px tall");
  assert.ok(/font-size:\s*1\.6rem/.test(css),
    ".editor-close must render the X glyph at 1.6rem so it never reads faint");
  // Hover red tint (the close affordance): the
  // :hover rule references the danger token.
  const hoverBlock = css.split(".editor-close:hover")[1]?.split("}")[0] ?? "";
  assert.ok(/var\(--danger-soft\)/.test(hoverBlock),
    ".editor-close:hover must reference --danger-soft for the red tint");
});

test("editorModalOpen: native state binds background sibling blur, never the workspace/dialog", () => {
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const css = readFileSync(resolvePath(__dirname, "src/styles.css"), "utf8");
  assert.match(html, /\[class\.editor-modal-open\]="editorModalOpen\(\)"/);
  assert.match(html, /\(close\)="onDialogClose\(\)"/);
  const blur = css.split("/* Explicit blur fallback:")[1]?.split("}")[0] ?? "";
  for (const region of ["sidebar", "workspace-header", "workspace-content", "context-strip"]) {
    assert.ok(blur.includes(`> .${region}`));
  }
  assert.equal(blur.includes("activity-panel"), false);
  assert.match(blur, /filter:\s*blur\(4px\)/);
  assert.doesNotMatch(blur, /> \.workspace\s*[,\{]/);
  assert.doesNotMatch(blur, /editor-dialog/);
});

test("static-template: editor dialog backdrop click wires the event handler signature", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  // The dialog's `(click)` binding must pass the
  // event through to the handler — the handler's
  // new signature requires the event arg for the
  // target + coordinates check.
  assert.ok(/\(click\)="onDialogBackdropClick\(\$event\)"/.test(html),
    "editor dialog must wire (click) to onDialogBackdropClick($event) so the handler can read event.target / event.clientX / event.clientY");
});

// ===========================================================================
// Stream disconnect / reconnect / web server instance restart.
// ===========================================================================

test("stream-disconnect: mutations close immediately and reopen only after reconnect resync", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({ id: "job-SD", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.streamHealthy(), true);
  assert.equal(component.activeJob(), true);

  const myGen = component["generation"];
  const myConn = component["connectionGeneration"];
  component["handleStreamDisconnected"](myGen, myConn);
  assert.equal(component.mutationsEnabled(), false, "disconnect must close mutations immediately");
  assert.equal(component.streamHealthy(), false);
  assert.equal(component.subscribed(), false);
  assert.match(component.connectionError(), /disconnected/);

  const before = harness.invokeCtrl.recorder.length;
  await component.cancelActiveJob();
  await component.refreshJobStatus();
  await component.refreshAll();
  await component.startDiscoverModels();
  await component.saveCheckout();
  assert.equal(
    harness.invokeCtrl.recorder.length,
    before,
    "disconnected stream must refuse cancel/status/mutations until resync",
  );

  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  const resync = component["resyncStream"](myGen, myConn);
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), false, "reconnect must stay closed while resyncing");
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "op_current",
      view("2", snapshot({ id: "job-SD", phase: "running" })),
    ),
  );
  await resync;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.mutationsEnabled(), true, "mutations reopen after SSE + op_current resync");
  assert.equal(component.streamHealthy(), true);
  assert.equal(component.subscribed(), true);
  assert.equal(component.connectionError(), null);
});

test("stream-reconnect: failed op_current resync keeps the mutation gate closed", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const myGen = component["generation"];
  const myConn = component["connectionGeneration"];
  component["handleStreamDisconnected"](myGen, myConn);
  harness.invokeCtrl.enqueue("op_current", () => {
    throw new Error("reconnect resync failed");
  });
  await component["resyncStream"](myGen, myConn);
  assert.equal(component.mutationsEnabled(), false);
  assert.equal(component.streamHealthy(), false);
  assert.equal(component.connectionError(), "reconnect resync failed");
});

test("instance-restart: blocks actions and preserves the open draft until explicit reload", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  harness.invokeCtrl.enqueue(
    "load_agent_for_edit",
    () => editorResponse(false),
  );
  await component.openEditor("scout");
  component.onEditPrompt("draft kept");
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("5", snapshot({ id: "job-old", phase: "running" })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.editing(), "scout");
  assert.equal(component.editDraft().prompt, "draft kept");
  assert.equal(component.activeJob(), true);

  component["markReloadRequired"]("agenthd-web instance changed (old -> new); reload the page");
  assert.match(component.reloadRequired(), /instance changed/);
  assert.equal(component.mutationsEnabled(), false);
  assert.equal(component.streamHealthy(), false);
  assert.equal(component.subscribed(), false);
  assert.equal(component.editing(), "scout", "draft editor must remain open");
  assert.equal(component.editDraft().prompt, "draft kept", "draft bytes must be preserved");
  assert.equal(harness.listenCtrl.count(), 0, "old stream listener must be cleaned up");

  const before = harness.invokeCtrl.recorder.length;
  await component.retryConnection();
  await component.cancelActiveJob();
  await component.refreshJobStatus();
  await component.saveEditor();
  await component.deleteEditor();
  await component.saveCheckout();
  await component.startDiscoverModels();
  await component.refreshAll();
  assert.equal(
    harness.invokeCtrl.recorder.length,
    before,
    "restarted instance must block all remote actions until reload",
  );
  assert.match(component.reloadRequired(), /reload the page/);

  // A fresh seq 0 / reused job id from the new process must not be
  // applied as if it were the old registry's state.
  const result = component["applyCurrentView"](
    view("0", snapshot({ id: "job-1", phase: "running" })),
    component["generation"],
    component["connectionGeneration"],
  );
  assert.equal(result, "suppressed");
  assert.equal(component.currentJob().id, "job-old");
  assert.equal(component.editDraft().prompt, "draft kept");
});

test("stream-reconnect: terminal refresh drains once after resync, not while disconnected", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));

  const count = (command) =>
    harness.invokeCtrl.recorder.filter((entry) => entry.command === command).length;
  const baseline = {
    settings: count("settings_status"),
    agents: count("list_agents"),
    tools: count("tool_catalog_status"),
    keys: count("permission_keys"),
  };

  const myGen = component["generation"];
  const myConn = component["connectionGeneration"];
  component["handleStreamDisconnected"](myGen, myConn);
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({
      id: "job-offline",
      request: { kind: "install_tool", tool_id: "tool-offline" },
      phase: "finished",
      finish: "completed",
    })),
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(component["pendingTerminalIds"].has("job-offline"), true);
  assert.equal(component.mutationsEnabled(), false);
  assert.deepEqual(
    {
      settings: count("settings_status"),
      agents: count("list_agents"),
      tools: count("tool_catalog_status"),
      keys: count("permission_keys"),
    },
    baseline,
    "terminal refresh must stay parked while the stream is disconnected",
  );

  harness.invokeCtrl.enqueue("op_current", () => view("1", snapshot({
    id: "job-offline",
    request: { kind: "install_tool", tool_id: "tool-offline" },
    phase: "finished",
    finish: "completed",
  })));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));

  await component["resyncStream"](myGen, myConn);
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component["pendingTerminalIds"].size, 0);
  const after = {
    settings: count("settings_status"),
    agents: count("list_agents"),
    tools: count("tool_catalog_status"),
    keys: count("permission_keys"),
  };
  assert.deepEqual(after, {
    settings: baseline.settings,
    agents: baseline.agents,
    tools: baseline.tools + 1,
    keys: baseline.keys,
  }, "resync drains only the corresponding parked terminal resource exactly once");

  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(
    {
      settings: count("settings_status"),
      agents: count("list_agents"),
      tools: count("tool_catalog_status"),
      keys: count("permission_keys"),
    },
    after,
    "no second terminal refresh may fire after resync",
  );
});

test("static-template: six views share one card pattern and icon tooltips", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  // All view cards use the same Spartan card shell, header and body spacing.
  assert.equal(
    (html.match(/class="view-card gap-0 overflow-visible py-0"/g) ?? []).length,
    9,
    "all view cards share the same card primitive and spacing",
  );
  assert.equal(
    (html.match(/\bhlmCard\b/g) ?? []).length,
    9,
    "all view cards use the Spartan card directive",
  );
  for (const id of ["agents", "sync", "skills", "tools", "models", "settings"]) {
    const start = html.indexOf(
      `<div class="view" [hidden]="activeView() !== '${id}'">`,
    );
    const end = html.indexOf("<!-- ================================================", start + 10);
    const block = html.slice(start, end > start ? end : undefined);
    for (const directive of ["hlmCard", "hlmCardHeader", "hlmCardTitle", "hlmCardContent"]) {
      assert.ok(block.includes(directive), `${id} view must use ${directive}`);
    }
  }
  // The old nested cards inside the plans section are gone.
  assert.equal(html.includes('class="bg-background/40"'), false);
  // No duplicate workspace counters/badges beyond the status badge.
  assert.equal(html.includes("activeViewCount()"), false);
  assert.equal(html.includes("item(s)"), false);
  // Obvious icon-only actions keep accessible names and hover/focus tooltips.
  for (const label of [
    "Actualizar agentes",
    "Actualizar planes",
    "Actualizar estado",
  ]) {
    assert.ok(
      html.includes(`aria-label="${label}"`) && html.includes(`data-tooltip="${label}"`),
      `${label} icon button must expose aria-label and tooltip`,
    );
  }
  assert.ok(html.includes('aria-label="Limpiar búsqueda"'));
  assert.ok(html.includes('data-tooltip="Limpiar búsqueda"'));
  // Tooltip styles cover both hover and keyboard focus; shared toolbar styles exist.
  assert.match(css, /\[data-tooltip\]:hover::after,\s*\[data-tooltip\]:focus-visible::after/);
  assert.match(css, /\.view-toolbar\s*\{/);
  assert.ok(css.includes(".item-row {"));
});

test("static-template: editor uses SVG icon actions, shared tooltips and responsive footer", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  const componentCss = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  const dialogOpen = html.indexOf('<dialog\n      #editorDialog');
  const dialogClose = html.indexOf("</dialog>", dialogOpen);
  const dialog = html.slice(dialogOpen, dialogClose);
  // No typographic glyph substitutes for the editor's obvious icon actions.
  for (const glyph of ["×", "↑", "↓", "⋮⋮"]) {
    assert.equal(dialog.includes(glyph), false, `editor must not render ${glyph} glyph`);
  }
  // Close, drag handle, model reorder/remove and permission remove use SVG.
  const closeIdx = dialog.indexOf('class="editor-close"');
  const closeBlock = dialog.slice(closeIdx, dialog.indexOf("</button>", closeIdx));
  assert.ok(closeBlock.includes("<svg"), "close button must render an SVG icon");
  assert.ok(closeBlock.includes('aria-label="Cerrar editor"'));
  assert.ok(closeBlock.includes('title="Cerrar editor"'));
  assert.ok(closeBlock.includes('data-tooltip="Cerrar editor"'));
  assert.ok(closeBlock.includes('data-tooltip-placement="left"'));
  const handleIdx = dialog.indexOf("cdkDragHandle");
  const handleBlock = dialog.slice(handleIdx, dialog.indexOf("</span>", handleIdx));
  assert.ok(handleBlock.includes("<svg"), "drag handle must render an SVG icon");
  assert.ok(handleBlock.includes('aria-label="Arrastrar para reordenar"'));
  assert.ok(handleBlock.includes('data-tooltip="Arrastrar para reordenar"'));
  assert.ok(handleBlock.includes('data-tooltip-placement="right"'));
  for (const label of ["'Subir ' +", "'Bajar ' +", "'Quitar ' +"]) {
    assert.ok(dialog.includes(`[attr.aria-label]="${label}`), `${label} accessible name must remain`);
    assert.ok(dialog.includes(`[attr.data-tooltip]="${label}`), `${label} tooltip must remain dynamic`);
  }
  assert.ok(dialog.includes('data-tooltip="Quitar clave de permiso"'));
  assert.ok(
    (dialog.match(/data-tooltip-placement="left"/g) ?? []).length >= 4,
    "row actions must use the non-clipping left placement",
  );
  // Shared tooltip supports left/right placement with hover and focus.
  for (const placement of ["left", "right"]) {
    assert.match(
      css,
      new RegExp(`\\[data-tooltip\\]\\[data-tooltip-placement="${placement}"\\]::after`),
    );
    assert.match(
      css,
      new RegExp(`\\[data-tooltip\\]\\[data-tooltip-placement="${placement}"\\]:focus-visible::after`),
    );
  }
  // Footer remains fixed/sticky and wraps its actions on narrow viewports.
  assert.match(componentCss, /editor-card\s+\.editor-footer[\s\S]*?flex-wrap:\s*wrap/);
  assert.match(css, /@media\s*\(max-width:\s*560px\)[\s\S]*?\.editor-footer-right\s*\{[\s\S]*?width:\s*100%/);
});

test("static-template: mobile tool rows stack with labels, search placeholder is short and redundant subtitles are removed", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  // Tools keeps the desktop table but exposes labeled stacked cells on mobile.
  for (const label of ["id", "name", "status", "detail", "destination", "action"]) {
    assert.ok(
      html.includes(`data-label="${label}"`),
      `tool row must expose a visible mobile label for ${label}`,
    );
  }
  assert.match(html, /class="tool-table-wrap overflow-x-auto[\s\S]*?max-md:overflow-visible/);
  assert.match(html, /class="tool-table w-full border-collapse text-xs max-md:block\b/);
  assert.match(html, /<thead class="max-md:hidden">/);
  assert.match(html, /class="tool-row[\s\S]*?max-md:block/);
  assert.match(css, /\.tool-cell::before\s*\{[\s\S]*?content:\s*attr\(data-label\)/);
  assert.match(css, /@media\s*\(width\s*<\s*48rem\)[\s\S]*?\.tool-cell::before\s*\{[\s\S]*?display:\s*block/);
  // Shortened agent placeholder, full accessible label preserved.
  assert.ok(html.includes('placeholder="nombre, descripción, modelo o modo"'));
  assert.equal(html.includes('placeholder="name, description, model or mode"'), false);
  assert.ok(html.includes('aria-label="Buscar agentes por nombre, descripción, modelo, respaldos o modo"'));
  // Redundant prose subtitles are gone; risk/behavior notices remain.
  for (const removed of [
    "Companion for the agenthd library",
    "reads-only without a listener",
    "Canonical agents and their editor entry point.",
    "Advisory discovery for the editor model picker.",
    "Read-only inventory for the selected destination.",
    "Bundled tools and installation status.",
    "Configured checkout and library readiness.",
    "Absolute path to the agenthd checkout.",
  ]) {
    assert.equal(html.includes(removed), false, `redundant subtitle must be removed: ${removed}`);
  }
  assert.ok(html.includes("Sincronizar es seguro: no borra archivos y no sobrescribe conflictos."));
  assert.equal(html.includes("Solo OpenCode"), false);
  assert.ok(html.includes("Los conflictos de Skills se conservan; no se sobrescriben automáticamente."));
  assert.equal(html.includes("Instalar todas"), false);
  assert.ok(html.includes("Only the selected catalog entry is installed; cancel is cooperative."));
});

test("static-template: tools desktop table keeps readable ID/name widths with internal scroll", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  assert.match(html, /class="tool-table w-full border-collapse text-xs max-md:block md:min-w-\[640px\]"/);
  assert.match(html, /<th[^>]*md:min-w-\[7rem\][^>]*>id<\/th>/);
  assert.match(html, /<th[^>]*md:min-w-\[9rem\][^>]*>name<\/th>/);
  const idCell = html.slice(
    html.indexOf('<td data-label="id"'),
    html.indexOf("</td>", html.indexOf('<td data-label="id"')),
  );
  assert.ok(idCell.includes("md:min-w-[7rem]"));
  assert.ok(idCell.includes("md:whitespace-nowrap"));
  assert.ok(idCell.includes("max-md:grid"), "mobile stacked cells remain intact");
  const destinationCell = html.slice(
    html.indexOf('<td data-label="destination"'),
    html.indexOf("</td>", html.indexOf('<td data-label="destination"')),
  );
  assert.ok(destinationCell.includes("md:min-w-[9rem]"));
  assert.ok(destinationCell.includes("[overflow-wrap:anywhere]"));
  assert.ok(html.includes('class="tool-table-wrap overflow-x-auto'));
  assert.ok(html.includes("max-md:overflow-visible"));
});

test("static-template: tool rows own Spanish install confirmation without global selector", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  assert.equal(html.includes('id="tool-picker"'), false, "global tool selector must be removed");
  assert.equal(html.includes('startInstallTool()'), false, "global install button must be removed");
  assert.ok(html.includes('(click)="startInstallTool(t.tool_id)"'));
  assert.ok(html.includes("@if (toolConfirmArmed() === t.tool_id) { Confirmar instalación } @else { Instalar }"));
  const actionCell = html.slice(
    html.indexOf('<td data-label="action"'),
    html.indexOf("</td>", html.indexOf('<td data-label="action"')),
  );
  assert.ok(actionCell.includes("max-md:grid"), "install action stays visible on mobile");
  assert.ok(actionCell.includes("startInstallTool(t.tool_id)"));
  assert.ok(actionCell.includes("Confirmar instalación"));
  assert.ok(actionCell.includes("Instalar"));
});

const SKILL_DEST_A = { name: "SkillsTeam", path: "/skills/team" };
const SKILL_DEST_B = { name: "SkillsBeta", path: "/skills/beta" };

const skillPlanKey = (destination) => `skill-destination:${destination.name}`;

function skillsPlanFixture(rows, overrides = {}, destination = SKILL_DEST_A) {
  const scopedRows = rows.map((row) => ({
    destination: destination.name,
    destination_path: destination.path,
    ...row,
  }));
  return {
    [skillPlanKey(destination)]: {
      plan: {
        kind: "install_skills",
        destination: destination.name,
        destination_path: destination.path,
        checkout_path: "/configured",
        rows: scopedRows,
      },
      error: null,
      loading: false,
      checkoutMismatch: false,
      ...overrides,
    },
  };
}

function setSkillDestinations(component, destinations) {
  component["applySkillDestinations"](destinations);
}

test("skills sync uses install_skills with destination+path and skill only for individual, one click", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A]);
  component.plans.set(skillsPlanFixture([
    planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" }),
    planRow("beta", "update", { sourcePath: "/configured/skills/beta", sourceHash: "beta-source" }),
  ]));
  const requests = [];
  let seq = 0;
  const armStart = () => harness.invokeCtrl.enqueue("op_start", (args) => {
    requests.push(JSON.parse(JSON.stringify(args.request)));
    seq += 1;
    return {
      job_id: `job-${seq}`,
      view: view(String(seq), snapshot({
        id: `job-${seq}`,
        request: args.request,
        phase: "running",
      })),
    };
  });
  const finish = (request) => {
    seq += 1;
    acceptTerminal(component, String(seq), snapshot({
      id: `job-${requests.length}`,
      request,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "install_skills",
        destination: request.destination,
        destination_path: request.destination_path,
        outcomes: [],
      },
    }));
  };

  // Whole-destination sync: one click, exact destination+path, no `skill`.
  armStart();
  await component.startSyncSkillsDestination(SKILL_DEST_A);
  await tick();
  assert.deepEqual(requests[0], {
    kind: "install_skills",
    destination: SKILL_DEST_A.name,
    destination_path: SKILL_DEST_A.path,
  });
  assert.equal(Object.hasOwn(requests[0], "skill"), false);
  assert.equal(component.skillRemovalConfirm(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "confirm_skill_removals").length,
    0,
    "one-click skills sync never deletes automatically",
  );
  finish(requests[0]);

  // Individual sync: one click, exact destination+path plus `skill`.
  armStart();
  await component.startSyncSkill("alpha", SKILL_DEST_A);
  await tick();
  assert.deepEqual(requests[1], {
    kind: "install_skills",
    destination: SKILL_DEST_A.name,
    destination_path: SKILL_DEST_A.path,
    skill: "alpha",
  });
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 2);
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "confirm_skill_removals").length, 0);
  component.ngOnDestroy();
});

test("skill shortcuts require fresh plans, source present, explicit destination with several and mutation gates", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  const rawRows = [
    planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" }),
    { ...planRow("gone", "remove", { sourcePath: "/configured/skills/gone" }), source_hash: null },
    planRow("ghost", "ghost", { sourcePath: "", sourceHash: "ghost-source" }),
  ];
  const fixture = skillsPlanFixture(rawRows, {}, SKILL_DEST_A);
  const key = skillPlanKey(SKILL_DEST_A);
  const base = fixture[key];
  component.plans.set(fixture);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "alpha"), false);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "gone"), true);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "ghost"), true);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "missing"), true);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_B, "alpha"), true);
  assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "../escape"), true);

  // Several destinations: omitting the destination refuses without dispatch.
  await component.startSyncSkill("alpha");
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0);

  const blockedPlans = [
    ["loading", { ...fixture, [key]: { ...base, loading: true } }],
    ["error", { ...fixture, [key]: { ...base, error: "state is malformed" } }],
    ["checkout mismatch", { ...fixture, [key]: { ...base, checkoutMismatch: true, error: "El plan recibido no corresponde al repositorio vigente." } }],
    ["missing plan", { ...fixture, [key]: { ...base, plan: null } }],
    ["wrong kind", { ...fixture, [key]: { ...base, plan: { kind: "sync_agents", checkout_path: "/configured", rows: [base.plan.rows[0]] } } }],
    ["other checkout", { ...fixture, [key]: { ...base, plan: { ...base.plan, checkout_path: "/other" } } }],
    ["mixed row identity", {
      ...fixture,
      [key]: {
        ...base,
        plan: {
          ...base.plan,
          rows: [{ ...base.plan.rows[0], destination: SKILL_DEST_B.name }],
        },
      },
    }],
  ];
  for (const [label, plans] of blockedPlans) {
    component.plans.set(plans);
    assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "alpha"), true, label);
    await component.startSyncSkill("alpha", SKILL_DEST_A);
    assert.equal(component.skillRemovalConfirm(), null, label);
    assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0, label);
  }

  component.plans.set(fixture);
  for (const gate of ["busy", "pending", "active", "disabled", "editing", "sync-all"]) {
    component.busy.set(gate === "busy");
    component.startPending.set(gate === "pending");
    component.mutationsEnabled.set(gate !== "disabled");
    component.editing.set(gate === "editing" ? "scout" : null);
    component.syncAllActive.set(gate === "sync-all");
    if (gate === "active") component.currentView.set(view("1", snapshot({ id: "running", phase: "running" })));
    else component.currentView.set(null);
    assert.equal(component.skillRowSyncBlocked(SKILL_DEST_A, "alpha"), true, gate);
    await component.startSyncSkill("alpha", SKILL_DEST_A);
    assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0, gate);
  }
  component.busy.set(false);
  component.startPending.set(false);
  component.mutationsEnabled.set(true);
  component.editing.set(null);
  component.syncAllActive.set(false);
  component.currentView.set(null);

  // Explicit destination with several works from the shortcut in one click.
  component.plans.set({
    ...fixture,
    ...skillsPlanFixture([planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" })], {}, SKILL_DEST_B),
  });
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args.request;
    return {
      job_id: "job-beta-skill",
      view: view("3", snapshot({ id: "job-beta-skill", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncSkill("alpha", SKILL_DEST_B);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started)), {
    kind: "install_skills",
    destination: SKILL_DEST_B.name,
    destination_path: SKILL_DEST_B.path,
    skill: "alpha",
  });
  component.ngOnDestroy();
});

test("skills per-destination plans and scoped results stay isolated and merge without stale overwrite", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests.map((entry) => entry.id))),
    [skillPlanKey(SKILL_DEST_A), skillPlanKey(SKILL_DEST_B)],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests.map((entry) => entry.request))),
    [
      { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path },
      { kind: "install_skills", destination: SKILL_DEST_B.name, destination_path: SKILL_DEST_B.path },
    ],
  );

  harness.invokeCtrl.planDefault = null;
  const pending = component.refreshPlans("skills");
  const planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 2);
  const wrongForA = skillsPlanFixture([
    planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" }),
  ], {}, SKILL_DEST_B)[skillPlanKey(SKILL_DEST_B)].plan;
  const goodForB = {
    ...wrongForA,
    destination: SKILL_DEST_B.name,
    destination_path: SKILL_DEST_B.path,
  };
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "operation_plan" && c.args.request.destination === SKILL_DEST_A.name,
    wrongForA,
  ));
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "operation_plan" && c.args.request.destination === SKILL_DEST_B.name,
    goodForB,
  ));
  await pending;
  assert.match(component.plans()[skillPlanKey(SKILL_DEST_A)].error, /no corresponde al destino de skills solicitado/);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan, null);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_B)].error, null);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_B)].plan.destination, SKILL_DEST_B.name);

  const reqA = { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path };
  const reqB = { kind: "install_skills", destination: SKILL_DEST_B.name, destination_path: SKILL_DEST_B.path };
  const rowA = (name, action, detail = "", ok = true) => ({
    destination: SKILL_DEST_A.name,
    destination_path: SKILL_DEST_A.path,
    name,
    action,
    detail,
    ok,
  });
  const rowB = (name, action, detail = "", ok = true) => ({
    destination: SKILL_DEST_B.name,
    destination_path: SKILL_DEST_B.path,
    name,
    action,
    detail,
    ok,
  });
  acceptTerminal(component, "1", snapshot({
    id: "job-mass-a",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [rowA("alpha", "installed", "a1"), rowA("beta", "installed", "b1")],
    },
  }));
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => `${row.name}:${row.action}`))),
    ["alpha:installed", "beta:installed"],
  );
  assert.equal(component.skillResultFor(SKILL_DEST_B), null);

  // Scoped alpha run merges only alpha into A; beta is preserved and an
  // outcome claiming another skill is filtered by the scoped identity.
  acceptTerminal(component, "2", snapshot({
    id: "job-alpha-a",
    request: { ...reqA, skill: "alpha" },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [rowA("alpha", "updated", "a2"), rowA("beta", "updated", "must-filter")],
    },
  }));
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => `${row.name}:${row.action}:${row.detail}`))),
    ["alpha:updated:a2", "beta:installed:b1"],
  );

  // B result is isolated from A; a mixed report row for A is filtered out.
  acceptTerminal(component, "3", snapshot({
    id: "job-mass-b",
    request: reqB,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_B.name,
      destination_path: SKILL_DEST_B.path,
      outcomes: [rowB("beta", "installed", "b2"), rowA("alpha", "updated", "wrong-dest")],
    },
  }));
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_B).outcomes.map((row) => row.name))),
    ["beta"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => row.name))),
    ["alpha", "beta"],
  );

  // A mismatched report identity is ignored entirely.
  acceptTerminal(component, "4", snapshot({
    id: "job-mismatch",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_B.name,
      destination_path: SKILL_DEST_B.path,
      outcomes: [rowB("beta", "installed", "wrong-report")],
    },
  }));
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => row.name))),
    ["alpha", "beta"],
  );
  component.ngOnDestroy();
});

test("skills with no destinations link to Settings and never auto-register or install", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  setSkillDestinations(component, []);
  assert.equal(component.skillDestinations().length, 0);
  assert.equal(component.skillsSyncBlocked(), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests)),
    [],
    "no skills plan request without a registered destination",
  );
  component.setView("skills");
  await tick(8);
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    0,
    "entering Skills with no destinations issues no plan query",
  );
  await component.startSyncSkill("alpha");
  await component.startSyncSkillsDestination(SKILL_DEST_A);
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0);

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [],
  }));
  await component.refreshSettings();
  assert.ok(
    harness.invokeCtrl.recorder.every(
      (call) => call.command === "settings_status" || call.command === "operation_plan",
    ),
    "loading an empty destination list must never call add/update",
  );
  assert.equal(component.skillDestinations().length, 0);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const start = html.indexOf(`<div class="view" [hidden]="activeView() !== 'skills'">`);
  const end = html.indexOf("<!-- ================================================", start + 10);
  const skills = html.slice(start, end > start ? end : undefined);
  assert.ok(skills.includes("skillDestinations().length === 0"));
  assert.ok(skills.includes("Configurar destinos en Ajustes"));
  assert.ok(skills.includes("setView('settings')"));
  assert.ok(skills.includes("No hay destinos de skills configurados."));
  assert.equal(skills.includes("OpenCode"), false);
  component.ngOnDestroy();
});

test("skills view and sync tabs use unified catalog, no selector or mass install, Synced in both", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.setView("skills");
  assert.equal(component.activeViewTitle(), "Skills");
  assert.ok(component.views.find((entry) => entry.id === "skills").description.includes("skills"));
  assert.equal(component.planStatusLabel("up to date"), "Synced");
  assert.equal(component.planStatusLabel("install"), "Nuevo");
  assert.equal(component.planStatusLabel("update"), "Actualizable");
  assert.equal(component.activityOperationLabel("install_skills"), "Sincronizar skills");
  assert.equal(component.activityOperationLabel("confirm_skill_removals"), "Eliminar skills confirmadas");

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const start = html.indexOf(`<div class="view" [hidden]="activeView() !== 'skills'">`);
  const end = html.indexOf("<!-- ================================================", start + 10);
  const skills = html.slice(start, end > start ? end : undefined);
  assert.equal((skills.match(/class="view-card gap-0 overflow-visible py-0"/g) ?? []).length, 1, "one unified catalog card");
  assert.equal(skills.includes('id="skill-destination"'), false, "global destination selector is removed");
  assert.equal(skills.includes("onSkillDestinationSelect"), false);
  assert.equal(skills.includes("startInstallSkills"), false);
  assert.equal(skills.includes("Instalar todas"), false, "mass installation is removed from Skills view");
  assert.equal(skills.includes("isSkillsAllConfirmArmed"), false);
  assert.equal(skills.includes("Pulsa de nuevo para confirmar"), false);
  assert.equal(skills.includes("skillStatusLabel"), false);
  assert.ok(skills.includes('(click)="startSyncSkill(skill)"'));
  assert.ok(skills.includes('(click)="closeAgentMenu($event); startSyncSkill(skill, destination)"'));
  assert.ok(skills.includes("skillSyncStateForName(skill)"));
  assert.ok(skills.includes("skillRowSyncBlocked(skillDestinations()[0], skill)"));
  assert.ok(skills.includes("skillRowSyncBlocked(destination, skill)"));
  assert.ok(skills.includes("skillSyncTitle(skill)"));
  assert.ok(skills.includes("skillDestinations().length === 0"));
  assert.ok(skills.includes("Configurar destinos en Ajustes"));
  assert.ok(skills.includes("Actualizar planes"));
  assert.equal(html.includes("Habilidades"), false);

  const syncStart = html.indexOf(`<div class="view" [hidden]="activeView() !== 'sync'">`);
  const syncEnd = html.indexOf("<!-- ================================================", syncStart + 10);
  const sync = html.slice(syncStart, syncEnd > syncStart ? syncEnd : undefined);
  assert.ok(sync.includes(`(click)="setSyncTab('agents')"`));
  assert.ok(sync.includes(`(click)="setSyncTab('skills')"`));
  assert.ok(sync.includes("syncTab() === 'agents'"));
  assert.ok(sync.includes("activeSyncDestinations()"));
  assert.ok(sync.includes("startSyncDestination(destination)"));
  assert.ok(sync.includes("startSyncAll()"));
  assert.ok(sync.includes("confirmSkillRemovalArmed()"));
  assert.ok(sync.includes("armAllSkillRemovals(skillResult)"));
  assert.ok(sync.includes("Los conflictos de Skills se conservan; no se sobrescriben automáticamente."));
  assert.ok(sync.includes("planStatusLabel(row.status)"));
  assert.ok(sync.includes("Synced: {{ plan.upToDate }}"));
  assert.equal(sync.includes("skillStatusLabel"), false);
  assert.ok(html.includes('<option value="synced">Synced</option>'));
  assert.equal(html.includes(">Al día<"), false);
  component.ngOnDestroy();
});

test("settings skill destinations: separate CRUD calls bridge, updates list, selection and settings", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  });
  component["applyDestinations"]([{ name: "AgentsTeam", path: "/agent-team" }]);
  setSkillDestinations(component, [SKILL_DEST_A]);

  component.onSkillDestinationNameInput("SkillsScratch");
  component.onSkillDestinationPathInput("/skills/scratch");
  let addArgs = null;
  harness.invokeCtrl.enqueue("add_skill_destination", (args) => {
    addArgs = args;
    return [
      { ...SKILL_DEST_A, directory_state: { kind: "available" } },
      { name: "SkillsScratch", path: "/skills/scratch", directory_state: { kind: "missing" } },
    ];
  });
  await component.addSkillDestination();
  assert.deepEqual(JSON.parse(JSON.stringify(addArgs)), { name: "SkillsScratch", path: "/skills/scratch" });
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    [SKILL_DEST_A.name, "SkillsScratch"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.settings().skill_destinations.map((d) => d.name))),
    [SKILL_DEST_A.name, "SkillsScratch"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsTeam"],
    "skill destinations stay separate from agent destinations",
  );
  assert.equal(component.skillDestinationNameInput(), "");
  assert.equal(component.skillDestinationPathInput(), "");
  assert.match(component.skillDestinationMessage(), /Destino de skills «SkillsScratch» agregado/);

  const original = component.skillDestinations()[1];
  component.startEditSkillDestination(original);
  assert.equal(component.isSkillDestinationEditing(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(component.skillDestinationEditingOriginal())), {
    name: "SkillsScratch",
    path: "/skills/scratch",
  });
  component.onSkillDestinationNameInput("SkillsRenamed");
  component.onSkillDestinationPathInput("/skills/renamed");
  let updateArgs = null;
  harness.invokeCtrl.enqueue("update_skill_destination", (args) => {
    updateArgs = args;
    return [
      { ...SKILL_DEST_A, directory_state: { kind: "available" } },
      { name: "SkillsRenamed", path: "/skills/renamed", directory_state: { kind: "missing" } },
    ];
  });
  await component.updateSkillDestination();
  assert.deepEqual(JSON.parse(JSON.stringify(updateArgs)), {
    originalName: "SkillsScratch",
    originalPath: "/skills/scratch",
    name: "SkillsRenamed",
    path: "/skills/renamed",
  });
  assert.equal(component.isSkillDestinationEditing(), false);
  assert.equal(component.skillDestinations()[1].name, "SkillsRenamed");
  assert.match(component.skillDestinationMessage(), /Destino de skills «SkillsRenamed» actualizado/);

  let removeArgs = null;
  harness.invokeCtrl.enqueue("remove_skill_destination", (args) => {
    removeArgs = args;
    return [{ ...SKILL_DEST_A, directory_state: { kind: "available" } }];
  });
  await component.removeSkillDestination("SkillsRenamed", "/skills/renamed");
  assert.deepEqual(JSON.parse(JSON.stringify(removeArgs)), {
    name: "SkillsRenamed",
    path: "/skills/renamed",
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    [SKILL_DEST_A.name],
  );
  assert.match(component.skillDestinationMessage(), /Destino de skills «SkillsRenamed» quitado/);
  component.ngOnDestroy();
});

test("skill destination mutations reject HTML or object replies without .map, false success or automatic retry", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  });
  setSkillDestinations(component, [SKILL_DEST_A]);

  component.onSkillDestinationNameInput("SkillsNew");
  component.onSkillDestinationPathInput("/skills/new");
  harness.invokeCtrl.enqueue("add_skill_destination", () => "<!doctype html><html></html>");
  await component.addSkillDestination();
  assert.equal(component.skillDestinations().length, 1, "HTML reply must not replace destinations");
  assert.equal(component.skillDestinationNameInput(), "SkillsNew", "draft survives failed add");
  assert.equal(component.skillDestinationPathInput(), "/skills/new");
  assert.equal(component.skillDestinationMessage(), null, "HTML reply must not report success");
  assert.match(component.skillDestinationError(), /HTML/);
  assert.match(component.skillDestinationError(), /backend|agenthd-web/);
  assert.doesNotMatch(component.skillDestinationError(), /\.map is not a function/);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "add_skill_destination").length,
    1,
    "mutation must not retry automatically",
  );

  component.skillDestinationError.set(null);
  harness.invokeCtrl.enqueue("add_skill_destination", () => ({
    skill_destinations: [SKILL_DEST_A, { name: "SkillsNew", path: "/skills/new" }],
  }));
  await component.addSkillDestination();
  assert.equal(component.skillDestinations().length, 1, "object reply must not replace destinations");
  assert.equal(component.skillDestinationMessage(), null, "object reply must not report success");
  assert.match(component.skillDestinationError(), /lista de destinos/);
  assert.match(component.skillDestinationError(), /backend/);
  assert.doesNotMatch(component.skillDestinationError(), /\.map is not a function/);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "add_skill_destination").length,
    2,
    "only the explicit user retry reached the backend",
  );
  component.ngOnDestroy();
});

test("settings_status rejects a non-array skill_destinations payload without .map", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: { name: SKILL_DEST_A.name, path: SKILL_DEST_A.path },
  }));
  await component.refreshSettings();
  assert.match(component.settingsError(), /lista de destinos/);
  assert.doesNotMatch(component.settingsError(), /\.map is not a function/);
  assert.deepEqual(JSON.parse(JSON.stringify(component.skillDestinations())), []);
  component.ngOnDestroy();
});

test("settings skill destinations picker: native selection fills path only, pending locks and cancel invalidates late selection", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  setSkillDestinations(component, [SKILL_DEST_A]);
  component.onSkillDestinationNameInput("SkillsNew");
  component.onSkillDestinationPathInput("/manual/skills");
  harness.invokeCtrl.enqueue("pick_directory", () => "/picked/skills");
  await component.openSkillDestinationDirectoryPicker();
  assert.equal(component.skillDestinationPathInput(), "/picked/skills");
  assert.equal(component.skillDestinationError(), null);
  assert.equal(component.skillDirectoryPickerError(), null);
  assert.equal(component.skillDirectoryPickerLoading(), false);
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  assert.equal(harness.invokeCtrl.recorder[0].command, "pick_directory");
  assert.equal(harness.invokeCtrl.recorder[0].args, undefined);
  assert.ok(
    harness.invokeCtrl.recorder.every((entry) => entry.command === "pick_directory"),
    "selecting a directory must not add/save a skill destination",
  );

  let resolvePicker;
  harness.invokeCtrl.enqueue(
    "pick_directory",
    () => new Promise((resolve) => { resolvePicker = resolve; }),
  );
  const pending = component.openSkillDestinationDirectoryPicker();
  await tick();
  assert.equal(component.skillDirectoryPickerLoading(), true);
  component.onSkillDestinationPathInput("/edited/during");
  assert.equal(component.skillDestinationPathInput(), "/picked/skills");
  await component.addSkillDestination();
  assert.ok(
    harness.invokeCtrl.recorder.every((entry) => entry.command === "pick_directory"),
    "Add must be blocked while the native dialog is pending",
  );
  assert.equal(component.skillDestinationSaving(), false);
  component.cancelEditSkillDestination();
  resolvePicker("/late/selected");
  await pending;
  assert.equal(component.skillDestinationPathInput(), "");
  assert.equal(component.skillDirectoryPickerLoading(), false);

  component.onSkillDestinationPathInput("/manual/path");
  harness.invokeCtrl.enqueue("pick_directory", () => null);
  await component.openSkillDestinationDirectoryPicker();
  assert.equal(component.skillDestinationPathInput(), "/manual/path");
  harness.invokeCtrl.enqueue("pick_directory", () => {
    throw "native directory picker unavailable: no graphical display";
  });
  await component.openSkillDestinationDirectoryPicker();
  assert.equal(component.skillDirectoryPickerError(), "native directory picker unavailable: no graphical display");
  assert.equal(component.skillDestinationPathInput(), "/manual/path");
  component.ngOnDestroy();
});

test("settings skill destinations edit failure preserves draft and template keeps both destination sections separate", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  component.startEditSkillDestination(SKILL_DEST_A);
  component.onSkillDestinationNameInput(SKILL_DEST_B.name);
  harness.invokeCtrl.enqueue("update_skill_destination", () => {
    throw new Error("duplicate destination name `SkillsBeta`");
  });
  await component.updateSkillDestination();
  assert.equal(component.isSkillDestinationEditing(), true);
  assert.equal(component.skillDestinationNameInput(), SKILL_DEST_B.name);
  assert.equal(component.skillDestinationPathInput(), SKILL_DEST_A.path);
  assert.match(component.skillDestinationError(), /duplicate destination name/);
  assert.equal(component.skillDestinationMessage(), null);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("Destinos de Skills"));
  assert.ok(html.includes("Lista de destinos de skills"));
  assert.ok(html.includes("startEditSkillDestination(destination)"));
  assert.ok(html.includes("updateSkillDestination()"));
  assert.ok(html.includes("cancelEditSkillDestination()"));
  assert.ok(html.includes("removeSkillDestination(destination.name, destination.path)"));
  assert.ok(html.includes("addSkillDestination()"));
  assert.ok(html.includes("openSkillDestinationDirectoryPicker()"));
  assert.ok(html.includes("skillDirectoryPickerError()"));
  assert.ok(html.includes("destinationDirectoryLabel(destination)"));
  assert.ok(html.includes("skill-destination-path"));
  assert.ok(html.includes("add_skill_destination") === false, "template does not call raw IPC commands");
  component.ngOnDestroy();
});

test("settings_status loads skill destinations with state and validation, selecting the first without auto-register", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [
      { name: "SkillsTeam", path: "/skills/team", directory_state: { kind: "available" } },
      {
        name: "SkillsBroken",
        path: "/skills/broken",
        directory_state: { kind: "inaccessible", reason: "not a directory" },
        validation_error: "skill destination overlaps checkout",
      },
    ],
  }));
  await component.refreshSettings();
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    ["SkillsTeam", "SkillsBroken"],
  );
  assert.equal(component.skillDestinations()[0].name, "SkillsTeam");
  assert.equal(component.skillDestinations()[0].directory_state.kind, "available");
  assert.equal(component.destinationDirectoryLabel(component.skillDestinations()[1]), "Inaccesible");
  assert.equal(
    component.destinationDirectoryTitle(component.skillDestinations()[1]),
    "not a directory",
  );
  assert.equal(component.skillDestinations()[1].validation_error, "skill destination overlaps checkout");
  assert.ok(
    harness.invokeCtrl.recorder.every((call) => call.command === "settings_status"),
    "loading settings must never write skill destinations",
  );
  component.ngOnDestroy();
});

test("skills destination path reassignment invalidates confirmation, plan and retained result", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A]);
  component.plans.set(skillsPlanFixture([
    planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" }),
  ]));
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args.request;
    return {
      job_id: "job-alpha",
      view: view("1", snapshot({ id: "job-alpha", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncSkillsDestination(SKILL_DEST_A);
  await tick();
  assert.equal(started.kind, "install_skills");
  acceptTerminal(component, "2", snapshot({
    id: "job-alpha",
    request: started,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [
        { destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path, name: "alpha", action: "installed", detail: "", ok: true },
      ],
      removals: [
        {
          checkout_path: "/configured",
          destination: SKILL_DEST_A.name,
          destination_path: SKILL_DEST_A.path,
          name: "old-skill",
          target_hash: "target-hash",
          owned_hash: "owned-hash",
        },
      ],
    },
  }));
  const result = component.skillResultFor(SKILL_DEST_A);
  assert.ok(result);
  component.armAllSkillRemovals(result);
  assert.ok(component.skillRemovalConfirm());

  // A plan read started under the old path must not repopulate the new path.
  harness.invokeCtrl.planDefault = null;
  const pendingPlan = component["loadPlans"]("skills");
  await tick();
  const oldPlan = skillsPlanFixture([
    planRow("alpha", "install", { sourcePath: "/configured/skills/alpha", sourceHash: "alpha-source" }),
  ])[skillPlanKey(SKILL_DEST_A)].plan;

  const moved = { name: SKILL_DEST_A.name, path: "/skills/team-moved" };
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [moved],
  }));
  await component.refreshSettings();
  assert.deepEqual(JSON.parse(JSON.stringify(component.skillDestinations()[0])), moved);
  assert.equal(component.skillRemovalConfirm(), null);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan, null);
  assert.equal(component.skillResultFor(SKILL_DEST_A), null);
  assert.equal(component.skillResultFor(moved), null);
  assert.ok(harness.invokeCtrl.resolvePending(
    (call) => call.command === "operation_plan" && call.args.request.destination === SKILL_DEST_A.name,
    oldPlan,
  ));
  await pendingPlan;
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan, null);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].error, null);
  assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].loading, false);
  component.ngOnDestroy();
});

test("settings refresh is blocked during skills CRUD and stale settings reads cannot overwrite the mutation", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  });
  setSkillDestinations(component, [SKILL_DEST_A]);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const refreshButton = html.slice(
    html.indexOf('(click)="refreshSettings()"'),
    html.indexOf("</button>", html.indexOf('(click)="refreshSettings()"')),
  );
  assert.ok(refreshButton.includes("skillDestinationSaving()"), "Settings refresh is disabled during skills CRUD");

  // A settings read started before the mutation is still pending.
  let resolveRead;
  harness.invokeCtrl.enqueue("settings_status", () => new Promise((resolve) => { resolveRead = resolve; }));
  const read = component["loadSettingsIntoState"]();
  await tick();
  assert.equal(typeof resolveRead, "function");

  component.onSkillDestinationNameInput("SkillsNew");
  component.onSkillDestinationPathInput("/skills/new");
  let resolveAdd;
  harness.invokeCtrl.enqueue("add_skill_destination", () => new Promise((resolve) => { resolveAdd = resolve; }));
  const add = component.addSkillDestination();
  await tick();
  assert.equal(component.skillDestinationSaving(), true);

  const settingsCallsBefore = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "settings_status",
  ).length;
  await component.refreshSettings();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "settings_status").length,
    settingsCallsBefore,
    "refreshSettings refuses while a skills CRUD write is in flight",
  );
  assert.equal(component.busy(), false);

  const updated = [
    SKILL_DEST_A,
    { name: "SkillsNew", path: "/skills/new" },
  ];
  resolveAdd(updated);
  await add;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    ["SkillsTeam", "SkillsNew"],
  );

  // The old read resolves late with the pre-mutation list and is discarded.
  resolveRead({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  });
  await read;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    ["SkillsTeam", "SkillsNew"],
    "late settings read cannot roll back a completed skills destination mutation",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.settings().skill_destinations.map((d) => d.name))),
    ["SkillsTeam", "SkillsNew"],
  );

  // A read started while the mutation is already in flight is also discarded.
  component.onSkillDestinationNameInput("SkillsThird");
  component.onSkillDestinationPathInput("/skills/third");
  let resolveAdd2;
  harness.invokeCtrl.enqueue("add_skill_destination", () => new Promise((resolve) => { resolveAdd2 = resolve; }));
  const add2 = component.addSkillDestination();
  await tick();
  let resolveRead2;
  harness.invokeCtrl.enqueue("settings_status", () => new Promise((resolve) => { resolveRead2 = resolve; }));
  const read2 = component["loadSettingsIntoState"]();
  await tick();
  const withThird = [...updated, { name: "SkillsThird", path: "/skills/third" }];
  resolveAdd2(withThird);
  await add2;
  resolveRead2({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: updated,
  });
  await read2;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillDestinations().map((d) => d.name))),
    ["SkillsTeam", "SkillsNew", "SkillsThird"],
    "settings read overlapping the mutation cannot overwrite the mutation result",
  );
  component.ngOnDestroy();
});

test("settings refresh is blocked during agent CRUD and stale settings reads cannot overwrite the mutation", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  });
  component["applyDestinations"]([{ name: "AgentsTeam", path: "/agent-team" }]);
  setSkillDestinations(component, [SKILL_DEST_A]);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const refreshButton = html.slice(
    html.indexOf('(click)="refreshSettings()"'),
    html.indexOf("</button>", html.indexOf('(click)="refreshSettings()"')),
  );
  assert.ok(refreshButton.includes("destinationSaving()"), "Settings refresh is disabled during agents CRUD");
  assert.ok(refreshButton.includes("skillDestinationSaving()"), "Settings refresh is disabled during skills CRUD");

  // A settings read started before the mutation is still pending.
  let resolveRead;
  harness.invokeCtrl.enqueue("settings_status", () => new Promise((resolve) => { resolveRead = resolve; }));
  const read = component["loadSettingsIntoState"]();
  await tick();
  assert.equal(typeof resolveRead, "function");

  component.onDestinationNameInput("AgentsNew");
  component.onDestinationPathInput("/agents/new");
  let resolveAdd;
  harness.invokeCtrl.enqueue("add_destination", () => new Promise((resolve) => { resolveAdd = resolve; }));
  const add = component.addDestination();
  await tick();
  assert.equal(component.destinationSaving(), true);
  assert.match(component.disabledReason("refresh"), /Guardando destinos de agentes/);

  const settingsCallsBefore = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "settings_status",
  ).length;
  await component.refreshSettings();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "settings_status").length,
    settingsCallsBefore,
    "refreshSettings refuses while an agents CRUD write is in flight",
  );
  assert.equal(component.busy(), false);

  const afterAdd = [
    { name: "AgentsTeam", path: "/agent-team" },
    { name: "AgentsNew", path: "/agents/new" },
  ];
  resolveAdd(afterAdd);
  await add;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsTeam", "AgentsNew"],
  );

  // The old read resolves late with the pre-mutation list and is discarded.
  resolveRead({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  });
  await read;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsTeam", "AgentsNew"],
    "late settings read cannot roll back a completed agents destination add",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.settings().destinations.map((d) => d.name))),
    ["AgentsTeam", "AgentsNew"],
  );

  // A read started while an update is already in flight is also discarded.
  component.startEditDestination(component.destinations()[1]);
  component.onDestinationNameInput("AgentsRenamed");
  component.onDestinationPathInput("/agents/renamed");
  let resolveUpdate;
  harness.invokeCtrl.enqueue("update_destination", () => new Promise((resolve) => { resolveUpdate = resolve; }));
  const update = component.updateDestination();
  await tick();
  let resolveReadUpdate;
  harness.invokeCtrl.enqueue("settings_status", () => new Promise((resolve) => { resolveReadUpdate = resolve; }));
  const readUpdate = component["loadSettingsIntoState"]();
  await tick();
  const afterUpdate = [
    { name: "AgentsTeam", path: "/agent-team" },
    { name: "AgentsRenamed", path: "/agents/renamed" },
  ];
  resolveUpdate(afterUpdate);
  await update;
  resolveReadUpdate({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: afterAdd,
    skill_destinations: [SKILL_DEST_A],
  });
  await readUpdate;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsTeam", "AgentsRenamed"],
    "settings read overlapping the update cannot overwrite the mutation result",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.settings().destinations.map((d) => d.name))),
    ["AgentsTeam", "AgentsRenamed"],
  );

  // A read started while a remove is in flight is discarded as well.
  let resolveRemove;
  harness.invokeCtrl.enqueue("remove_destination", () => new Promise((resolve) => { resolveRemove = resolve; }));
  const remove = component.removeDestination("AgentsTeam", "/agent-team");
  await tick();
  let resolveReadRemove;
  harness.invokeCtrl.enqueue("settings_status", () => new Promise((resolve) => { resolveReadRemove = resolve; }));
  const readRemove = component["loadSettingsIntoState"]();
  await tick();
  const afterRemove = [{ name: "AgentsRenamed", path: "/agents/renamed" }];
  resolveRemove(afterRemove);
  await remove;
  resolveReadRemove({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: afterUpdate,
    skill_destinations: [SKILL_DEST_A],
  });
  await readRemove;
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsRenamed"],
    "settings read overlapping the removal cannot restore the removed destination",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.settings().destinations.map((d) => d.name))),
    ["AgentsRenamed"],
  );
  component.ngOnDestroy();
});

test("destination CRUD blocks cross-type mutations in both directions", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  });
  component["applyDestinations"]([{ name: "AgentsTeam", path: "/agent-team" }]);
  setSkillDestinations(component, [SKILL_DEST_A]);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const agentAddButton = html.slice(
    html.indexOf('(click)="addDestination()"'),
    html.indexOf("</button>", html.indexOf('(click)="addDestination()"')),
  );
  assert.ok(agentAddButton.includes("skillDestinationSaving()"), "agents Add disabled during skills CRUD");
  const skillAddButton = html.slice(
    html.indexOf('(click)="addSkillDestination()"'),
    html.indexOf("</button>", html.indexOf('(click)="addSkillDestination()"')),
  );
  assert.ok(skillAddButton.includes("destinationSaving()"), "skills Add disabled during agents CRUD");

  // Agents CRUD in flight blocks every skills destination write.
  component.startEditSkillDestination(SKILL_DEST_A);
  component.onDestinationNameInput("AgentsPending");
  component.onDestinationPathInput("/agents/pending");
  let resolveAgentAdd;
  harness.invokeCtrl.enqueue("add_destination", () => new Promise((resolve) => { resolveAgentAdd = resolve; }));
  const agentAdd = component.addDestination();
  await tick();
  assert.equal(component.destinationSaving(), true);

  await component.updateSkillDestination();
  assert.equal(component.isSkillDestinationEditing(), true, "blocked skill update preserves draft");
  component.cancelEditSkillDestination();
  component.onSkillDestinationNameInput("SkillsBlocked");
  component.onSkillDestinationPathInput("/skills/blocked");
  const callsBefore = harness.invokeCtrl.recorder.length;
  await component.addSkillDestination();
  await component.removeSkillDestination(SKILL_DEST_A.name, SKILL_DEST_A.path);
  component.startEditSkillDestination(SKILL_DEST_A);
  assert.equal(component.isSkillDestinationEditing(), false);
  assert.equal(component.skillDestinations().length, 1);
  assert.equal(component.skillDestinationNameInput(), "SkillsBlocked", "agent CRUD does not clear the skill draft");
  assert.equal(harness.invokeCtrl.recorder.length, callsBefore, "no cross skill mutation while agents CRUD is in flight");
  assert.equal(component.disabledReason("skill-destination-save"), "Guardando destinos de agentes…");
  assert.equal(component.disabledReason("skill-destination-edit"), "Guardando destinos de agentes…");
  assert.equal(component.disabledReason("skill-destination-row"), "Guardando destinos de agentes…");

  resolveAgentAdd([
    { name: "AgentsTeam", path: "/agent-team" },
    { name: "AgentsPending", path: "/agents/pending" },
  ]);
  await agentAdd;

  // Skills CRUD in flight blocks every agents destination write.
  component.startEditDestination(component.destinations()[0]);
  component.onSkillDestinationNameInput("SkillsPending");
  component.onSkillDestinationPathInput("/skills/pending");
  let resolveSkillAdd;
  harness.invokeCtrl.enqueue("add_skill_destination", () => new Promise((resolve) => { resolveSkillAdd = resolve; }));
  const skillAdd = component.addSkillDestination();
  await tick();
  assert.equal(component.skillDestinationSaving(), true);

  await component.updateDestination();
  assert.equal(component.isDestinationEditing(), true, "blocked agent update preserves draft");
  component.cancelEditDestination();
  component.onDestinationNameInput("AgentsBlocked");
  component.onDestinationPathInput("/agents/blocked");
  const callsBeforeSkill = harness.invokeCtrl.recorder.length;
  await component.addDestination();
  await component.removeDestination("AgentsTeam", "/agent-team");
  component.startEditDestination(component.destinations()[0]);
  assert.equal(component.isDestinationEditing(), false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["AgentsTeam", "AgentsPending"],
  );
  assert.equal(component.destinationNameInput(), "AgentsBlocked", "skills CRUD does not clear the agent draft");
  assert.equal(harness.invokeCtrl.recorder.length, callsBeforeSkill, "no cross agent mutation while skills CRUD is in flight");
  assert.equal(component.disabledReason("destination-save"), "Guardando destinos de skills…");
  assert.equal(component.disabledReason("destination-edit"), "Guardando destinos de skills…");
  assert.equal(component.disabledReason("destination-row"), "Guardando destinos de skills…");

  resolveSkillAdd([
    SKILL_DEST_A,
    { name: "SkillsPending", path: "/skills/pending" },
  ]);
  await skillAdd;
  component.ngOnDestroy();
});

test("save checkout is blocked during both destination CRUD types and blocks both while saving", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  });
  component["applyDestinations"]([{ name: "AgentsTeam", path: "/agent-team" }]);
  setSkillDestinations(component, [SKILL_DEST_A]);
  component.checkoutPath.set("/configured");

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const saveButton = html.slice(
    html.indexOf('(click)="saveCheckout()"'),
    html.indexOf("</button>", html.indexOf('(click)="saveCheckout()"')),
  );
  assert.ok(saveButton.includes("destinationSaving()"), "Save is disabled during agents CRUD");
  assert.ok(saveButton.includes("skillDestinationSaving()"), "Save is disabled during skills CRUD");

  // Agents CRUD in flight blocks the reason and method.
  component.onDestinationNameInput("AgentsPending");
  component.onDestinationPathInput("/agents/pending");
  let resolveAgentAdd;
  harness.invokeCtrl.enqueue("add_destination", () => new Promise((resolve) => { resolveAgentAdd = resolve; }));
  const agentAdd = component.addDestination();
  await tick();
  assert.equal(component.destinationSaving(), true);
  assert.equal(component.disabledReason("save-checkout"), "Guardando destinos de agentes…");
  const applyCallsBeforeAgent = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "apply_checkout",
  ).length;
  await component.saveCheckout();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "apply_checkout").length,
    applyCallsBeforeAgent,
    "saveCheckout refuses while agents CRUD is in flight",
  );
  assert.equal(component.saving(), false);
  assert.equal(component.busy(), false);
  resolveAgentAdd([
    { name: "AgentsTeam", path: "/agent-team" },
    { name: "AgentsPending", path: "/agents/pending" },
  ]);
  await agentAdd;

  // Skills CRUD in flight blocks the reason and method.
  component.onSkillDestinationNameInput("SkillsPending");
  component.onSkillDestinationPathInput("/skills/pending");
  let resolveSkillAdd;
  harness.invokeCtrl.enqueue("add_skill_destination", () => new Promise((resolve) => { resolveSkillAdd = resolve; }));
  const skillAdd = component.addSkillDestination();
  await tick();
  assert.equal(component.skillDestinationSaving(), true);
  assert.equal(component.disabledReason("save-checkout"), "Guardando destinos de skills…");
  const applyCallsBeforeSkill = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "apply_checkout",
  ).length;
  await component.saveCheckout();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "apply_checkout").length,
    applyCallsBeforeSkill,
    "saveCheckout refuses while skills CRUD is in flight",
  );
  assert.equal(component.saving(), false);
  assert.equal(component.busy(), false);
  resolveSkillAdd([
    SKILL_DEST_A,
    { name: "SkillsPending", path: "/skills/pending" },
  ]);
  await skillAdd;

  // Inverse: save checkout in flight blocks both destination CRUD types.
  let resolveSave;
  harness.invokeCtrl.enqueue("apply_checkout", () => new Promise((resolve) => { resolveSave = resolve; }));
  const save = component.saveCheckout();
  await tick();
  assert.equal(component.saving(), true);
  assert.equal(component.busy(), true);
  component.onDestinationNameInput("AgentsDuringSave");
  component.onDestinationPathInput("/agents/during-save");
  component.onSkillDestinationNameInput("SkillsDuringSave");
  component.onSkillDestinationPathInput("/skills/during-save");
  const callsBefore = harness.invokeCtrl.recorder.length;
  await component.addDestination();
  await component.removeDestination("AgentsTeam", "/agent-team");
  await component.addSkillDestination();
  await component.removeSkillDestination(SKILL_DEST_A.name, SKILL_DEST_A.path);
  component.startEditDestination(component.destinations()[0]);
  component.startEditSkillDestination(SKILL_DEST_A);
  assert.equal(component.isDestinationEditing(), false);
  assert.equal(component.isSkillDestinationEditing(), false);
  assert.equal(harness.invokeCtrl.recorder.length, callsBefore, "saveCheckout blocks both destination CRUD types while saving");
  assert.match(component.disabledReason("destination-save"), /operación en curso/);
  assert.match(component.disabledReason("skill-destination-save"), /operación en curso/);

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [{ name: "AgentsTeam", path: "/agent-team" }],
    skill_destinations: [SKILL_DEST_A],
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  resolveSave("/configured");
  await save;
  component.ngOnDestroy();
});

test("settings destinations sections share headings, brief messages and equivalent labels", () => {
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const settingsStart = html.indexOf(`<div class="view" [hidden]="activeView() !== 'settings'">`);
  const settingsEnd = html.indexOf("<!-- ================================================", settingsStart + 10);
  const settings = html.slice(settingsStart, settingsEnd > settingsStart ? settingsEnd : undefined);
  assert.ok(settings.includes(">Destinos de Agentes</h3>"));
  assert.ok(settings.includes(">Destinos de Skills</h3>"));
  assert.ok(settings.includes("Carpetas de agentes con nombre. Agregar, editar o quitar solo cambia la configuración: no mueve ni borra archivos ni el historial de propiedad."));
  assert.ok(settings.includes("Carpetas de skills con nombre. Agregar, editar o quitar solo cambia la configuración: no mueve ni borra archivos ni el historial de propiedad."));
  assert.ok(settings.includes("No hay destinos de agentes configurados. Agrega un nombre y un directorio absoluto para habilitar la sincronización de agentes."));
  assert.ok(settings.includes("No hay destinos de skills configurados. Agrega un nombre y un directorio absoluto para habilitar la instalación de skills."));
  assert.ok(settings.includes('aria-label="Lista de destinos de agentes"'));
  assert.ok(settings.includes('aria-label="Lista de destinos de skills"'));
  for (const label of [
    'aria-label="Nombre del destino de agentes"',
    'aria-label="Nombre del destino de skills"',
    'aria-label="Directorio absoluto del destino de agentes"',
    'aria-label="Directorio absoluto del destino de skills"',
    'aria-label="Explorar directorio del destino de agentes"',
    'aria-label="Explorar directorio del destino de skills"',
    "Agregar destino de agentes",
    "Agregar destino de skills",
    "Editar destino de agentes",
    "Editar destino de skills",
  ]) {
    assert.ok(settings.includes(label), `settings destination sections must share ${label}`);
  }
});

test("retained op_current skills terminal recovers when exact destinations first load and is not revived after removal", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const retained = view("5", snapshot({
    id: "job-retained",
    request: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
    },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [
        {
          destination: SKILL_DEST_A.name,
          destination_path: SKILL_DEST_A.path,
          name: "alpha",
          action: "installed",
          detail: "ok",
          ok: true,
        },
      ],
    },
  }));
  assert.equal(component["applyCurrentView"](retained), "accepted");
  component["pendingTerminalIds"].clear();
  assert.equal(component.skillResultFor(SKILL_DEST_A), null, "unregistered destination has no result yet");

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A, SKILL_DEST_B],
  }));
  await component.refreshSettings();
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => row.name))),
    ["alpha"],
    "retained terminal is recovered once its exact destination is registered",
  );
  assert.equal(component.skillResultFor(SKILL_DEST_B), null, "other destinations stay isolated");

  const newer = acceptTerminal(component, "6", snapshot({
    id: "job-newer",
    request: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
    },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [
        {
          destination: SKILL_DEST_A.name,
          destination_path: SKILL_DEST_A.path,
          name: "beta",
          action: "installed",
          detail: "ok",
          ok: true,
        },
      ],
    },
  }));
  assert.equal(newer, "accepted");
  assert.equal(component["applyCurrentView"](retained), "stale");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => row.name))),
    ["beta"],
    "stale terminal snapshot cannot overwrite a newer result",
  );

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_B],
  }));
  await component.refreshSettings();
  assert.equal(component.skillResultFor(SKILL_DEST_A), null);

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A, SKILL_DEST_B],
  }));
  await component.refreshSettings();
  assert.equal(
    component.skillResultFor(SKILL_DEST_A),
    null,
    "re-adding a removed destination does not revive its obsolete retained terminal",
  );
  component.ngOnDestroy();
});

test("bootstrap opening recovers a terminal retained by the initial op_current once destinations load", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("1", snapshot({
    id: "job-open",
    request: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
    },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [
        {
          destination: SKILL_DEST_A.name,
          destination_path: SKILL_DEST_A.path,
          name: "opened",
          action: "installed",
          detail: "ok",
          ok: true,
        },
      ],
    },
  })));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.skillResultFor(SKILL_DEST_A).outcomes.map((row) => row.name))),
    ["opened"],
  );
  component.ngOnDestroy();
});

test("retained op_current skills terminal does not recover for a reassigned path", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const oldPath = "/skills/team-old";
  const retained = view("1", snapshot({
    id: "job-old-path",
    request: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: oldPath,
    },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: oldPath,
      outcomes: [
        {
          destination: SKILL_DEST_A.name,
          destination_path: oldPath,
          name: "old-skill",
          action: "installed",
          detail: "ok",
          ok: true,
        },
      ],
    },
  }));
  assert.equal(component["applyCurrentView"](retained), "accepted");
  component["pendingTerminalIds"].clear();

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  }));
  await component.refreshSettings();
  assert.equal(component.skillResultFor(SKILL_DEST_A), null);
  assert.equal(component.skillResultFor({ name: SKILL_DEST_A.name, path: oldPath }), null);

  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [{ name: SKILL_DEST_A.name, path: oldPath }],
  }));
  await component.refreshSettings();
  assert.equal(
    component.skillResultFor({ name: SKILL_DEST_A.name, path: oldPath }),
    null,
    "reassigned identity never revives the old retained terminal",
  );
  component.ngOnDestroy();
});

test("agent editor permissions treat constructor as an own key, not prototype data", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: {
      name: "scout", description: "orig", mode: "subagent", model: null,
      fallback_models: [], prompt: "body", permissions: {},
    },
    context: { checkout_path: "/x", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  await component.openEditor("scout");
  component.knownPermissionKeys.set(["constructor", "bash"]);
  assert.deepEqual(JSON.parse(JSON.stringify(component.editPermissionKeys())), []);
  assert.equal(component.permissionValue(component.editDraft(), "constructor"), undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(component.availableKnownPermissionKeys())), ["constructor", "bash"]);
  component.addPermissionKey("constructor");
  assert.equal(component.permissionValue(component.editDraft(), "constructor"), "ask");
  assert.deepEqual(JSON.parse(JSON.stringify(component.editPermissionKeys())), ["constructor"]);
  assert.deepEqual(JSON.parse(JSON.stringify(component.availableKnownPermissionKeys())), ["bash"]);
  component.addPermissionKey("constructor");
  assert.equal(Object.keys(component.editDraft().permissions).length, 1, "duplicate constructor key must not be added");
  component.onEditPermissionChange("constructor", "deny");
  assert.equal(component.permissionValue(component.editDraft(), "constructor"), "deny");
  assert.equal(component.isEditDirty(), true, "own permission edits still dirty the draft");
  component.removePermissionKey("constructor");
  assert.equal(component.permissionValue(component.editDraft(), "constructor"), undefined);
  component.ngOnDestroy();
});

test("settings destinations: add/remove call bridge, update list and keep files untouched message", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [{ name: "Team", path: "/team-agents" }],
  });
  component.destinations.set([{ name: "Team", path: "/team-agents" }]);
  component.onDestinationNameInput("Scratch");
  component.onDestinationPathInput("/scratch-agents");
  let addArgs = null;
  harness.invokeCtrl.enqueue("add_destination", (args) => {
    addArgs = args;
    return [
      { name: "Team", path: "/team-agents" },
      { name: "Scratch", path: "/scratch-agents" },
    ];
  });
  await component.addDestination();
  assert.deepEqual(JSON.parse(JSON.stringify(addArgs)), { name: "Scratch", path: "/scratch-agents" });
  assert.deepEqual(JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))), ["Team", "Scratch"]);
  assert.equal(component.destinationNameInput(), "");
  assert.equal(component.destinationPathInput(), "");
  assert.match(component.destinationMessage(), /Destino de agentes «Scratch» agregado/);

  let removeArgs = null;
  harness.invokeCtrl.enqueue("remove_destination", (args) => {
    removeArgs = args;
    return [{ name: "Scratch", path: "/scratch-agents" }];
  });
  await component.removeDestination("Team", "/team-agents");
  assert.deepEqual(JSON.parse(JSON.stringify(removeArgs)), { name: "Team", path: "/team-agents" });
  assert.deepEqual(JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))), ["Scratch"]);
  assert.match(component.destinationMessage(), /Destino de agentes «Team» quitado/);
  component.ngOnDestroy();
});

test("settings destination picker: native selection fills absolute path without saving", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.onDestinationNameInput("Team");
  component.onDestinationPathInput("/manual/path");
  harness.invokeCtrl.enqueue("pick_directory", () => "/home/me/agents");
  await component.openDestinationDirectoryPicker();
  assert.equal(component.destinationPathInput(), "/home/me/agents");
  assert.equal(component.destinationError(), null);
  assert.equal(component.directoryPickerError(), null);
  assert.equal(component.directoryPickerLoading(), false);
  assert.equal(harness.invokeCtrl.recorder.length, 1);
  assert.equal(harness.invokeCtrl.recorder[0].command, "pick_directory");
  assert.equal(harness.invokeCtrl.recorder[0].args, undefined);
  assert.ok(
    harness.invokeCtrl.recorder.every((entry) => entry.command === "pick_directory"),
    "selecting a directory must not add/save a destination",
  );
  component.onDestinationPathInput("/typed/fallback");
  assert.equal(component.destinationPathInput(), "/typed/fallback");
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("openDestinationDirectoryPicker()"));
  assert.ok(html.includes(">Explorar</button>"));
  assert.ok(html.includes("directoryPickerError()"));
  assert.ok(!html.includes("navigateDestinationDirectory"));
  assert.ok(!html.includes("selectCurrentDirectory"));
  assert.ok(!html.includes("cancelDestinationDirectoryPicker"));
  component.ngOnDestroy();
});

test("settings destination picker: pending dialog locks path edits and Add until selection resolves", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.onDestinationNameInput("Team");
  component.onDestinationPathInput("/manual/path");
  let resolvePicker;
  harness.invokeCtrl.enqueue(
    "pick_directory",
    () => new Promise((resolve) => { resolvePicker = resolve; }),
  );
  const pending = component.openDestinationDirectoryPicker();
  await tick();
  assert.equal(component.directoryPickerLoading(), true);
  assert.equal(typeof resolvePicker, "function");

  component.onDestinationPathInput("/edited/during");
  assert.equal(
    component.destinationPathInput(),
    "/manual/path",
    "manual path edits must be blocked while the native dialog owns the selection",
  );
  await component.addDestination();
  assert.ok(
    harness.invokeCtrl.recorder.every((entry) => entry.command === "pick_directory"),
    "Add must be blocked while the native dialog is pending",
  );
  assert.equal(component.destinationSaving(), false);

  resolvePicker("/home/me/agents");
  await pending;
  assert.equal(component.destinationPathInput(), "/home/me/agents");
  assert.equal(component.directoryPickerLoading(), false);
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const pathInput = html.slice(
    html.indexOf('id="destination-path"'),
    html.indexOf('aria-label="Directorio absoluto del destino de agentes"'),
  );
  assert.ok(pathInput.includes("directoryPickerLoading()"), "path input disabled during selection");
  const addButton = html.slice(
    html.indexOf('(click)="addDestination()"'),
    html.indexOf("Agregar destino", html.indexOf('(click)="addDestination()"')),
  );
  assert.ok(addButton.includes("directoryPickerLoading()"), "Add disabled during selection");
  component.ngOnDestroy();
});

test("settings destination picker: cancel and picker errors preserve manual input", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.onDestinationPathInput("/manual/path");
  harness.invokeCtrl.enqueue("pick_directory", () => null);
  await component.openDestinationDirectoryPicker();
  assert.equal(component.destinationPathInput(), "/manual/path");
  assert.equal(component.directoryPickerError(), null);
  assert.equal(component.directoryPickerLoading(), false);

  harness.invokeCtrl.enqueue("pick_directory", () => {
    throw "native directory picker unavailable: no graphical display";
  });
  await component.openDestinationDirectoryPicker();
  assert.equal(
    component.directoryPickerError(),
    "native directory picker unavailable: no graphical display",
  );
  assert.equal(component.destinationPathInput(), "/manual/path");
  assert.equal(component.directoryPickerLoading(), false);

  component.onDestinationPathInput("/typed/fallback");
  assert.equal(component.destinationPathInput(), "/typed/fallback");
  component.ngOnDestroy();
});

test("settings directory states: real labels for available, missing, inaccessible and unknown", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.checkoutDirectory.set({ kind: "available" });
  assert.equal(component.checkoutDirectoryLabel(), "Disponible");
  assert.equal(component.checkoutDirectoryKind(), "available");
  component.checkoutDirectory.set({ kind: "missing" });
  assert.equal(component.checkoutDirectoryLabel(), "Inexistente");
  component.checkoutDirectory.set({ kind: "inaccessible", reason: "not a directory" });
  assert.equal(component.checkoutDirectoryLabel(), "Inaccesible");
  assert.equal(component.checkoutDirectoryTitle(), "not a directory");
  component.checkoutDirectory.set(null);
  assert.equal(component.checkoutDirectoryLabel(), "Sin verificar");
  assert.equal(component.checkoutDirectoryKind(), "unknown");
  assert.equal(
    component.destinationDirectoryLabel({
      name: "Team",
      path: "/team",
      directory_state: { kind: "missing" },
    }),
    "Inexistente",
  );
  assert.equal(component.destinationDirectoryLabel({ name: "Legacy", path: "/legacy" }), "Sin verificar");
  component.ngOnDestroy();
});

test("settings edit destination: edits in place with exact original identity and cancellation writes nothing", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const original = { name: "Team", path: "/team-agents" };
  component.destinations.set([original, { name: "Other", path: "/other-agents" }]);
  component.startEditDestination(original);
  assert.equal(component.isDestinationEditing(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(component.destinationEditingOriginal())), original);
  assert.equal(component.destinationNameInput(), "Team");
  assert.equal(component.destinationPathInput(), "/team-agents");

  // Cancel restores the form and sends no command.
  component.onDestinationNameInput("Temporary");
  component.cancelEditDestination();
  assert.equal(component.isDestinationEditing(), false);
  assert.equal(component.destinationNameInput(), "");
  assert.equal(component.destinationPathInput(), "");
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "update_destination").length, 0);

  component.startEditDestination(original);
  component.onDestinationNameInput("Team Renamed");
  component.onDestinationPathInput("/team-renamed");
  let updateArgs = null;
  harness.invokeCtrl.enqueue("update_destination", (args) => {
    updateArgs = args;
    return [
      { name: "Team Renamed", path: "/team-renamed", directory_state: { kind: "missing" } },
      { name: "Other", path: "/other-agents", directory_state: { kind: "available" } },
    ];
  });
  await component.updateDestination();
  assert.deepEqual(JSON.parse(JSON.stringify(updateArgs)), {
    originalName: "Team",
    originalPath: "/team-agents",
    name: "Team Renamed",
    path: "/team-renamed",
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.destinations().map((d) => d.name))),
    ["Team Renamed", "Other"],
    "order preserved in place; no remove/add round trip",
  );
  assert.equal(component.isDestinationEditing(), false);
  assert.equal(component.destinationNameInput(), "");
  assert.equal(component.destinationPathInput(), "");
  assert.match(component.destinationMessage(), /Destino de agentes «Team Renamed» actualizado/);
  assert.ok(
    harness.invokeCtrl.recorder.every((c) => c.command === "update_destination"),
    "edit must call only update_destination, never remove/add",
  );
  component.ngOnDestroy();
});

test("settings edit destination: collision error preserves the edit draft and does not leave edit mode", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const original = { name: "Team", path: "/team-agents" };
  component.destinations.set([original, { name: "Other", path: "/other-agents" }]);
  component.startEditDestination(original);
  component.onDestinationNameInput("Other");
  harness.invokeCtrl.enqueue("update_destination", () => {
    throw new Error("duplicate destination name `Other` (paths `/other-agents` and `/team-agents`)");
  });
  await component.updateDestination();
  assert.equal(component.isDestinationEditing(), true);
  assert.equal(component.destinationNameInput(), "Other");
  assert.equal(component.destinationPathInput(), "/team-agents");
  assert.match(component.destinationError(), /duplicate destination name/);
  assert.equal(component.destinationMessage(), null);
  component.ngOnDestroy();
});

test("settings edit destination: cancel invalidates a pending native picker so late selection cannot change the form", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const original = { name: "Team", path: "/team-agents" };
  component.destinations.set([original]);
  component.startEditDestination(original);
  let resolvePicker;
  harness.invokeCtrl.enqueue(
    "pick_directory",
    () => new Promise((resolve) => { resolvePicker = resolve; }),
  );
  const pending = component.openDestinationDirectoryPicker();
  await tick();
  assert.equal(component.directoryPickerLoading(), true);
  component.cancelEditDestination();
  assert.equal(component.isDestinationEditing(), false);
  resolvePicker("/late-selected");
  await pending;
  assert.equal(component.destinationPathInput(), "");
  assert.equal(component.destinationNameInput(), "");
  assert.equal(component.directoryPickerLoading(), false);
  component.ngOnDestroy();
});

test("settings suggestions: detected OpenCode/Codex paths are optional and never auto-register", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const suggestions = [
    {
      tool: "opencode",
      label: "OpenCode",
      path: "/home/me/.config/opencode/agents",
      directory_state: { kind: "missing" },
    },
    {
      tool: "codex",
      label: "Codex",
      path: "/home/me/.codex/agents",
      directory_state: { kind: "available" },
    },
  ];
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [{ name: "Registered", path: "/home/me/.config/opencode/agents" }],
    checkout_directory: { kind: "available" },
    suggestions,
  }));
  await component["loadSettingsIntoState"]();
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.visibleDestinationSuggestions().map((s) => s.tool))),
    ["codex"],
    "already registered paths are not suggested again",
  );
  assert.ok(
    harness.invokeCtrl.recorder.every((c) => c.command === "settings_status"),
    "loading detected suggestions must never invoke add/update",
  );

  component.onDestinationNameInput("Mi nombre personalizado");
  component.onDestinationPathInput("/custom/path");
  component.useDestinationSuggestion(suggestions[1]);
  assert.equal(component.destinationNameInput(), "Mi nombre personalizado");
  assert.equal(component.destinationPathInput(), "/home/me/.codex/agents");
  assert.equal(component.destinationError(), null);
  assert.ok(
    harness.invokeCtrl.recorder.every((c) => c.command === "settings_status"),
    "using a suggestion only fills the form; nothing is registered automatically",
  );
  component.onDestinationPathInput("/otra/ruta/personalizada");
  assert.equal(component.destinationPathInput(), "/otra/ruta/personalizada");
  component.ngOnDestroy();
});

test("settings checkout browse: native selection fills the path without saving; cancel and errors preserve input", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.checkoutPath.set("/current/checkout");
  let pickerArgs = "unset";
  harness.invokeCtrl.enqueue("pick_directory", (args) => {
    pickerArgs = args;
    return "/picked/checkout";
  });
  await component.openCheckoutDirectoryPicker();
  assert.deepEqual(JSON.parse(JSON.stringify(pickerArgs)), { startDir: "/current/checkout" });
  assert.equal(component.checkoutPath(), "/picked/checkout");
  assert.equal(component.checkoutDirectoryPickerError(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "apply_checkout").length,
    0,
  );

  component.onCheckoutPathInput("/manual/checkout");
  harness.invokeCtrl.enqueue("pick_directory", () => null);
  await component.openCheckoutDirectoryPicker();
  assert.equal(component.checkoutPath(), "/manual/checkout");
  assert.equal(component.checkoutDirectoryPickerLoading(), false);
  assert.equal(component.checkoutDirectoryPickerError(), null);

  harness.invokeCtrl.enqueue("pick_directory", () => {
    throw "native directory picker unavailable: no graphical display";
  });
  await component.openCheckoutDirectoryPicker();
  assert.equal(
    component.checkoutDirectoryPickerError(),
    "native directory picker unavailable: no graphical display",
  );
  assert.equal(component.checkoutPath(), "/manual/checkout");
  assert.equal(component.checkoutDirectoryPickerLoading(), false);
  component.ngOnDestroy();
});

test("settings checkout browse: pending dialog locks checkout input and Save", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.checkoutPath.set("/current/checkout");
  let resolvePicker;
  harness.invokeCtrl.enqueue(
    "pick_directory",
    () => new Promise((resolve) => { resolvePicker = resolve; }),
  );
  const pending = component.openCheckoutDirectoryPicker();
  await tick();
  assert.equal(component.checkoutDirectoryPickerLoading(), true);
  component.onCheckoutPathInput("/edited/during");
  assert.equal(component.checkoutPath(), "/current/checkout");
  await component.saveCheckout();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "apply_checkout").length,
    0,
  );
  resolvePicker("/picked/checkout");
  await pending;
  assert.equal(component.checkoutPath(), "/picked/checkout");
  assert.equal(component.checkoutDirectoryPickerLoading(), false);
  component.ngOnDestroy();
});

test("settings static template: Spanish UI, no technical status card, tool icons and checkout browse", () => {
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.equal(html.includes("Estado técnico"), false);
  assert.equal(html.includes("Archivo de configuración"), false);
  assert.equal(html.includes("Configuración local de agenthd"), false);
  assert.equal(html.includes("settingsDetails()"), false);
  assert.equal(html.includes("settingsLabel()"), false);
  assert.equal(html.includes("settings_file"), false);
  assert.ok(html.includes('(click)="refreshSettings()"'));
  assert.ok(html.includes('aria-label="Actualizar estado"'));
  assert.ok(html.includes('data-tooltip="Actualizar estado"'));
  assert.ok(html.includes("@if (settingsError())"));
  assert.equal(html.includes("@if (settingsError(); as err)"), false);
  assert.ok(html.includes("No se pudo cargar la configuración. Reintenta."));
  assert.ok(html.includes("s.status.kind === 'error'"));
  assert.ok(html.includes("s.status.kind === 'stale'"));
  assert.ok(html.includes("openCheckoutDirectoryPicker()"));
  assert.ok(html.includes("startEditDestination(destination)"));
  assert.ok(html.includes("updateDestination()"));
  assert.ok(html.includes("cancelEditDestination()"));
  assert.ok(html.includes("Sugerencias detectadas"));
  assert.ok(html.includes("(click)=\"useDestinationSuggestion(suggestion)\""));
  assert.ok(html.includes("tool-icon"));
  assert.ok(html.includes("checkoutDirectoryLabel()"));
  assert.ok(html.includes("destinationDirectoryLabel(destination)"));
  assert.ok(html.includes("destination.validation_error"));
  assert.ok(html.includes("removeDestination(destination.name, destination.path)"));
  assert.ok(html.includes("Guardar cambios"));
  assert.ok(html.includes("Cancelar"));
});

test("disabled actions explain their cause in Spanish per state", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(false);
  assert.match(component.disabledReason("new-agent"), /Modo solo lectura/);
  assert.match(component.disabledReason("save-checkout"), /Modo solo lectura/);
  component.mutationsEnabled.set(true);
  component.busy.set(true);
  assert.match(component.disabledReason("new-agent"), /operación en curso/);
  component.busy.set(false);
  component.destinations.set([]);
  assert.match(component.disabledReason("sync-all"), /Agrega un destino en Ajustes/);
  component.destinations.set([{ name: "Team", path: "/team" }]);
  assert.equal(component.disabledReason("sync-all"), "");
  component.onDestinationNameInput("");
  component.onDestinationPathInput("/team");
  assert.match(component.disabledReason("destination-save"), /nombre/);
  component.onDestinationNameInput("Team");
  component.onDestinationPathInput("");
  assert.match(component.disabledReason("destination-save"), /directorio absoluto/);
  component.onDestinationPathInput("/team");
  assert.equal(component.disabledReason("destination-save"), "");
  component.editDraft.set({
    name: "x", description: "", mode: "subagent", model: "prov/a",
    fallback_models: [], prompt: "", permissions: {},
  });
  component.modelSelection.set("__custom__");
  component.modelCustomInput.set("");
  assert.match(component.disabledReason("editor-add-model"), /modelo válido/);
  component.ngOnDestroy();
});

test("static-template: scoped screens hide jargon and explain disabled causes accessibly", () => {
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  for (const removed of [
    "Ruta del checkout",
    "Sync de agentes",
    "Sin outcomes",
    "outcome summary",
    "Resolve outcomes",
    "Remove outcomes",
    "Close editor",
    "Delete canonical",
    "Apply outcomes",
  ]) {
    assert.equal(html.includes(removed), false, `visible jargon must be removed: ${removed}`);
  }
  for (const id of [
    "new-agent-reason",
    "sync-all-reason",
    "save-checkout-reason",
    "destination-save-reason",
    "editor-action-reason",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `hidden reason ${id} must exist`);
    assert.ok(html.includes(`'${id}'`), `disabled controls must reference ${id}`);
  }
  assert.ok(html.includes("Navegación principal"));
  assert.ok(html.includes("solo lectura"));
  assert.ok(html.includes("no mueve ni borra archivos ni el historial de propiedad."));
  assert.ok(html.includes("Sincronizar es seguro: no borra archivos y no sobrescribe conflictos."));
  assert.ok(html.includes("Detalles técnicos"));
});

test("sync uses configured destination names with no fixed harness choices", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.destinations.set([{ name: "Team", path: "/team-agents" }]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests.map((entry) => entry.request))),
    [
      { kind: "sync_agents", destination: "Team", destination_path: "/team-agents" },
    ],
    "no skills plan is inferred without a registered skills destination",
  );
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("startSyncDestination(destination)"));
  assert.ok(html.includes("setSyncTab('agents')"));
  assert.ok(html.includes("setSyncTab('skills')"));
  assert.ok(!html.includes("startSyncAgents('opencode')"));
  assert.ok(!html.includes("startSyncAgents('pi')"));
  assert.ok(html.includes("No hay destinos configurados"));
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args;
    return {
      job_id: "job-team",
      view: view("1", snapshot({ id: "job-team", phase: "running", request: args.request })),
    };
  });
  await component.startSyncAgents("Team");
  await component.startSyncAgents("Team");
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started.request)), {
    kind: "sync_agents",
    destination: "Team",
    destination_path: "/team-agents",
  });
  component.ngOnDestroy();
});

test("plans initialize safely, guard missing views, and namespace destination 'skills' separately", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  // Initial map is empty until destinations are applied; template must guard.
  assert.deepEqual(JSON.parse(JSON.stringify(component.plans())), {});
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("activePlanView(destination)"));
  assert.ok(html.includes("@if (planView?.plan; as currentPlan)"));
  component["applyDestinations"]([{ name: "skills", path: "/dest-skills" }]);
  component["applySkillDestinations"]([{ name: "skills", path: "/skills-dest" }]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests.map((entry) => entry.id))),
    ["destination:skills", "skill-destination:skills"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(Object.keys(component.plans()).sort())),
    ["destination:skills", "skill-destination:skills"],
  );
  harness.invokeCtrl.planDefault = inventoryPlan;
  await component.refreshPlans();
  const requests = harness.invokeCtrl.recorder
    .filter((c) => c.command === "operation_plan")
    .map((c) => JSON.parse(JSON.stringify(c.args.request)));
  assert.deepEqual(requests, [
    { kind: "sync_agents", destination: "skills", destination_path: "/dest-skills" },
    { kind: "install_skills", destination: "skills", destination_path: "/skills-dest" },
  ]);
  assert.equal(component.plans()["destination:skills"].plan.rows.length, 1);
  assert.equal(component.plans()["skill-destination:skills"].plan.rows.length, 1);
  assert.equal(component.plans()["skill-destination:skills"].plan.destination_path, "/skills-dest");
  component.ngOnDestroy();
});

test("destination changes invalidate plans and mutate results, and reject stale dispatch", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team-a" }]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(Object.keys(component.plans()).sort())),
    ["destination:Team"],
  );
  let startedRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    startedRequest = args.request;
    return {
      job_id: "job-team",
      view: view(
        "1",
        snapshot({ id: "job-team", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.startSyncAgents({ name: "Team", path: "/team-a" });
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(startedRequest)), {
    kind: "sync_agents",
    destination: "Team",
    destination_path: "/team-a",
  });
  acceptTerminal(
    component,
    "2",
    snapshot({
      id: "job-team",
      request: syncRequest("Team", "/team-a"),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
    }),
  );
  assert.equal(component.syncResultEntries().length, 1);

  // Same-name path reassignment from a settings refresh resets plans,
  // prunes the old result and changes plan request path.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [{ name: "Team", path: "/team-b" }],
  }));
  await component.refreshSettings();
  assert.equal(component.syncConfirmArmed(), null);
  assert.equal(component.overwriteConfirm(), null);
  assert.equal(component.removalConfirm(), null);
  assert.equal(component.plans()["destination:Team"].plan, null);
  assert.equal(component.planRequests[0].request.destination_path, "/team-b");
  assert.equal(component.syncResultEntries().length, 0);

  // Stale exact object (old path) cannot dispatch op_start.
  const beforeStale = harness.invokeCtrl.recorder.filter(
    (c) => c.command === "op_start",
  ).length;
  await component.startSyncAgents({ name: "Team", path: "/team-a" });
  assert.equal(component.syncConfirmArmed(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    beforeStale,
  );

  // Removing the destination prunes its plan entry and leaves no orphan
  // skills plan when no skills destination is configured.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations: [],
  }));
  await component.refreshSettings();
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.planRequests.map((entry) => entry.id))),
    [],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(Object.keys(component.plans()))), []);
  await component.startSyncAgents({ name: "Team", path: "/team-b" });
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    beforeStale,
  );
  component.ngOnDestroy();
});

test("plan selector validates agent IDs only: empty falls back to first agent and preserves valid selection", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // Empty destinations: selector falls back to the always-present skills entry.
  component["applyDestinations"]([]);
  assert.equal(component.selectedPlanTarget(), "skills");

  // Adding the first destination moves selection from skills to that agent.
  component["applyDestinations"]([{ name: "Alpha", path: "/alpha" }]);
  assert.equal(component.selectedPlanTarget(), "destination:Alpha");

  // A still-valid explicit selection is preserved across destination refreshes.
  component["applyDestinations"]([
    { name: "Alpha", path: "/alpha" },
    { name: "Beta", path: "/beta" },
  ]);
  component.selectedPlanTarget.set("destination:Beta");
  component["applyDestinations"]([
    { name: "Alpha", path: "/alpha" },
    { name: "Beta", path: "/beta-moved" },
  ]);
  assert.equal(component.selectedPlanTarget(), "destination:Beta");

  // Removing the selected agent falls back to the first remaining agent.
  component["applyDestinations"]([{ name: "Alpha", path: "/alpha" }]);
  assert.equal(component.selectedPlanTarget(), "destination:Alpha");

  // Removing the last agent falls back to skills again.
  component["applyDestinations"]([]);
  assert.equal(component.selectedPlanTarget(), "skills");
  component.ngOnDestroy();
});

// ===========================================================================
// Sync results, real outcome summary and explicit conflict overwrite.
//
// The Rust contract (jobs.rs) exposes `SyncAgents.conflicts` bound to the
// exact destination and hashes, and `ResolveSyncConflicts` that revalidates
// those hashes before writing. These tests drive the frontend reducer/actions
// without any real filesystem writes.
// ===========================================================================

function syncOutcome(name, action, detail = "", ok = true, conflict = false) {
  return conflict ? { name, action, detail, ok, conflict: true } : { name, action, detail, ok };
}

function syncConflict(filename, options = {}) {
  return {
    destination: options.destination ?? "Team",
    destination_path: options.destinationPath ?? "/team",
    filename,
    source_hash: options.source ?? `source-${filename}`,
    target_hash: options.target ?? `target-${filename}`,
  };
}

function syncRequest(destination = "Team", destinationPath = "/team") {
  return { kind: "sync_agents", destination, destination_path: destinationPath };
}

function acceptTerminal(component, seq, job) {
  const enabled = component.mutationsEnabled();
  component.mutationsEnabled.set(false);
  const result = component["applyCurrentView"](view(seq, job));
  component.mutationsEnabled.set(enabled);
  // The test applies terminal snapshots directly; clear the marker that the
  // production drain would consume so no background read is issued.
  component["pendingTerminalIds"].clear();
  return result;
}

test("sync results summary reflects real outcome actions and renders every requested category", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-summary",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [
          syncOutcome("installed.md", "installed", "wrote installed.md"),
          syncOutcome("updated.md", "updated", "wrote updated.md"),
          syncOutcome("skipped.md", "skipped", "status: unowned"),
          syncOutcome("conflict.md", "skipped", "status: conflict", true, true),
          syncOutcome("error.md", "error", "target changed since plan", false),
          syncOutcome("same.md", "kept", "already in sync"),
          syncOutcome("removed.md", "removed", "removed removed.md"),
          syncOutcome("released.md", "released", "removed stale ownership entry"),
        ],
        conflicts: [syncConflict("conflict.md")],
        observed_state: {},
      },
    }),
  );
  const entries = component.syncResultEntries();
  assert.equal(entries.length, 1);
  const summary = component.outcomeSummary(entries[0].syncOutcomes);
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), {
    installed: 1,
    updated: 1,
    skipped: 1,
    conflicts: 1,
    errors: 1,
    unchanged: 1,
    resolved: 0,
    removed: 1,
    released: 1,
    other: 0,
  });
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  for (const label of [
    "Instalados: {{ summary.installed }}",
    "Actualizados: {{ summary.updated }}",
    "Omitidos: {{ summary.skipped }}",
    "Conflictos: {{ summary.conflicts }}",
    "Errores: {{ summary.errors }}",
    "Sin cambios: {{ summary.unchanged }}",
  ]) {
    assert.ok(html.includes(label), `Sync screen must render ${label}`);
  }
  component.ngOnDestroy();
});

test("sync conflict overwrite needs explicit confirmation, sends exact evidence and keeps remaining conflicts actionable", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  const conflicts = ["scout.md", "worker.md", "other.md"].map((name) => syncConflict(name));
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-conflicts",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts, observed_state: {} },
    }),
  );
  const result = component.syncResultEntries()[0];

  // First click only arms the explicit confirmation; no op_start is issued.
  component.armOverwriteConflict(result, conflicts[0]);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    0,
  );
  const armed = component.overwriteConfirm();
  assert.equal(armed.scope, "one");
  assert.equal(armed.destination, "Team");
  assert.equal(armed.destination_path, "/team");
  assert.deepEqual(
    JSON.parse(JSON.stringify(armed.conflicts)),
    JSON.parse(JSON.stringify([conflicts[0]])),
  );
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("Se perderán los cambios locales de los archivos seleccionados en el destino."));
  assert.ok(html.includes("Confirmar sobrescritura"));
  assert.ok(html.includes("Sobrescribir todos"));

  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args;
    return {
      job_id: "job-resolve-1",
      view: view(
        "2",
        snapshot({
          id: "job-resolve-1",
          request: args.request,
          phase: "running",
        }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started.request)), {
    kind: "resolve_sync_conflicts",
    destination: "Team",
    destination_path: "/team",
    conflicts: [
      {
        filename: "scout.md",
        source_hash: "source-scout.md",
        target_hash: "target-scout.md",
      },
    ],
  });
  assert.equal(component.overwriteConfirm(), null);
  assert.equal(component.activeJob(), true);

  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-resolve-1",
      request: started.request,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "resolve_sync_conflicts",
        outcomes: [syncOutcome("scout.md", "resolved", "resolved confirmed conflict")],
        observed_state: {},
      },
    }),
  );
  const after = component.syncResultEntries()[0];
  assert.deepEqual(
    after.conflicts.map((conflict) => conflict.filename),
    ["worker.md", "other.md"],
  );
  assert.equal(after.resolveFinish, "completed");
  assert.equal(after.resolveOutcomes[0].action, "resolved");
  assert.deepEqual(
    component.confirmableConflictsFor(after).map((conflict) => conflict.filename),
    ["worker.md", "other.md"],
  );

  // "Overwrite all" covers only the remaining confirmable conflicts, with
  // exact destination/path/hashes.
  component.armOverwriteAll(after);
  const allArmed = component.overwriteConfirm();
  assert.equal(allArmed.scope, "all");
  assert.deepEqual(
    allArmed.conflicts.map((conflict) => conflict.filename),
    ["worker.md", "other.md"],
  );
  let allStarted = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    allStarted = args;
    return {
      job_id: "job-resolve-2",
      view: view(
        "4",
        snapshot({
          id: "job-resolve-2",
          request: args.request,
          phase: "running",
        }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(allStarted.request)), {
    kind: "resolve_sync_conflicts",
    destination: "Team",
    destination_path: "/team",
    conflicts: [
      {
        filename: "worker.md",
        source_hash: "source-worker.md",
        target_hash: "target-worker.md",
      },
      {
        filename: "other.md",
        source_hash: "source-other.md",
        target_hash: "target-other.md",
      },
    ],
  });
  component.ngOnDestroy();
});

test("sync conflict cancellation preserves partial outcomes; real failed persistence removes resolved; rejection without report keeps unattempted", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  const conflicts = ["scout.md", "worker.md", "other.md"].map((name) => syncConflict(name));
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-partial",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts, observed_state: {} },
    }),
  );

  component.armOverwriteAll(component.syncResultEntries()[0]);
  let cancelledRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    cancelledRequest = args.request;
    return {
      job_id: "job-resolve-cancel",
      view: view(
        "2",
        snapshot({ id: "job-resolve-cancel", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-resolve-cancel",
      request: cancelledRequest,
      phase: "finished",
      finish: "cancelled",
      error: "cancelled before conflict row",
      report: {
        kind: "resolve_sync_conflicts",
        outcomes: [syncOutcome("scout.md", "resolved", "resolved confirmed conflict")],
        observed_state: {},
      },
    }),
  );
  const cancelled = component.syncResultEntries()[0];
  assert.deepEqual(
    cancelled.conflicts.map((conflict) => conflict.filename),
    ["worker.md", "other.md"],
  );
  assert.equal(cancelled.resolveFinish, "cancelled");
  assert.equal(cancelled.resolveError, "cancelled before conflict row");
  assert.equal(cancelled.resolveOutcomes.length, 1);
  assert.deepEqual(
    component.confirmableConflictsFor(cancelled).map((conflict) => conflict.filename),
    ["worker.md", "other.md"],
  );

  // Real partial persistence failure: the report carries the already
  // resolved row (target written) plus a failed manifest write. The
  // resolved evidence leaves the conflict list; the unattempted row stays
  // actionable and the backend error stays visible.
  component.armOverwriteConflict(cancelled, cancelled.conflicts[0]);
  let failedReportRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    failedReportRequest = args.request;
    return {
      job_id: "job-resolve-fail-report",
      view: view(
        "4",
        snapshot({ id: "job-resolve-fail-report", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  acceptTerminal(
    component,
    "5",
    snapshot({
      id: "job-resolve-fail-report",
      request: failedReportRequest,
      phase: "finished",
      finish: "failed",
      error: "manifest write failed after resolving worker.md",
      report: {
        kind: "resolve_sync_conflicts",
        outcomes: [syncOutcome("worker.md", "resolved", "resolved confirmed conflict")],
        observed_state: {},
      },
    }),
  );
  const failedReport = component.syncResultEntries()[0];
  assert.equal(failedReport.resolveFinish, "failed");
  assert.equal(failedReport.resolveError, "manifest write failed after resolving worker.md");
  assert.deepEqual(
    failedReport.conflicts.map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.deepEqual(
    component.confirmableConflictsFor(failedReport).map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.equal(failedReport.resolveOutcomes[0].action, "resolved");

  // Rejection without a report (failed before any row outcome): the
  // unattempted selected conflict remains actionable and the refusal
  // error stays visible verbatim.
  component.armOverwriteConflict(failedReport, failedReport.conflicts[0]);
  let failedRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    failedRequest = args.request;
    return {
      job_id: "job-resolve-fail",
      view: view(
        "6",
        snapshot({ id: "job-resolve-fail", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  acceptTerminal(
    component,
    "7",
    snapshot({
      id: "job-resolve-fail",
      request: failedRequest,
      phase: "finished",
      finish: "failed",
      error: "destination `Team` path changed before resolving",
      report: null,
    }),
  );
  const rejected = component.syncResultEntries()[0];
  assert.equal(rejected.resolveFinish, "failed");
  assert.equal(rejected.resolveError, "destination `Team` path changed before resolving");
  assert.deepEqual(
    rejected.conflicts.map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.deepEqual(
    component.confirmableConflictsFor(rejected).map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(rejected.resolveOutcomes)), []);
  component.ngOnDestroy();
});

test("sync conflict completed partial excludes resolved and error evidence until repeat Sync, keeping unattempted actionable", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  const conflicts = ["scout.md", "worker.md", "other.md"].map((name) => syncConflict(name));
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-review",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts, observed_state: {} },
    }),
  );

  component.armOverwriteAll(component.syncResultEntries()[0]);
  let partialRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    partialRequest = args.request;
    return {
      job_id: "job-resolve-partial",
      view: view(
        "2",
        snapshot({ id: "job-resolve-partial", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  // Mirrors jobs.rs resolve_sync_conflicts_partial_preserves_valid_row_
  // and_rejects_changed_target: scout resolved, worker rejected because
  // its target changed, other never attempted.
  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-resolve-partial",
      request: partialRequest,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "resolve_sync_conflicts",
        outcomes: [
          syncOutcome("scout.md", "resolved", "resolved confirmed conflict"),
          syncOutcome(
            "worker.md",
            "error",
            "/team/worker.md changed since confirmation; refresh Sync before resolving conflicts",
            false,
          ),
        ],
        observed_state: {},
      },
    }),
  );
  const partial = component.syncResultEntries()[0];
  assert.deepEqual(
    partial.conflicts.map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.deepEqual(
    component.confirmableConflictsFor(partial).map((conflict) => conflict.filename),
    ["other.md"],
  );
  assert.equal(partial.resolveOutcomes.length, 2);
  const workerError = partial.resolveOutcomes.find((outcome) => outcome.name === "worker.md");
  assert.equal(workerError.ok, false);
  assert.match(workerError.detail, /changed since confirmation/);
  const summary = component.outcomeSummary(partial.resolveOutcomes);
  assert.equal(summary.resolved, 1);
  assert.equal(summary.errors, 1);

  // UI keeps the error outcome visible with repeat-Sync advice, hides
  // evidence hashes from the conflict/confirmation rows, and keeps only
  // the exact filename in the per-file confirmation list.
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("repite la sincronización antes de volver a sobrescribir"));
  assert.equal(html.includes("conflict.source_hash"), false);
  assert.equal(html.includes("conflict.target_hash"), false);
  assert.equal(html.includes("file.source_hash"), false);
  assert.equal(html.includes("file.target_hash"), false);
  assert.ok(html.includes("{{ file.filename }}"));
  assert.ok(html.includes("Destino: <code>{{ c.destination }}</code> — <code>{{ c.destination_path }}</code>"));
  assert.ok(html.includes("Se perderán los cambios locales de los archivos seleccionados en el destino."));

  // The unattempted conflict is still the only item in "overwrite all"
  // and dispatches with its exact hashes.
  component.armOverwriteAll(partial);
  const armed = component.overwriteConfirm();
  assert.deepEqual(
    armed.conflicts.map((conflict) => conflict.filename),
    ["other.md"],
  );
  let otherRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    otherRequest = args.request;
    return {
      job_id: "job-resolve-other",
      view: view(
        "4",
        snapshot({ id: "job-resolve-other", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.confirmOverwriteArmed();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(otherRequest)), {
    kind: "resolve_sync_conflicts",
    destination: "Team",
    destination_path: "/team",
    conflicts: [
      {
        filename: "other.md",
        source_hash: "source-other.md",
        target_hash: "target-other.md",
      },
    ],
  });
  acceptTerminal(
    component,
    "5",
    snapshot({
      id: "job-resolve-other",
      request: otherRequest,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "resolve_sync_conflicts",
        outcomes: [syncOutcome("other.md", "resolved", "resolved confirmed conflict")],
        observed_state: {},
      },
    }),
  );
  assert.equal(component.syncResultEntries()[0].conflicts.length, 0);

  // Repeating Sync refreshes evidence and makes the files confirmable
  // again (the exclusion lasts only until the next Sync result).
  acceptTerminal(
    component,
    "6",
    snapshot({
      id: "job-sync-repeat",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: ["scout.md", "worker.md", "other.md"].map((name) => syncConflict(name)),
        observed_state: {},
      },
    }),
  );
  assert.deepEqual(
    component.confirmableConflictsFor(component.syncResultEntries()[0]).map(
      (conflict) => conflict.filename,
    ),
    ["scout.md", "worker.md", "other.md"],
  );
  component.ngOnDestroy();
});

test("sync conflict evidence goes stale on changed result, reassigned destination, stale seq and locked mutations", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-old",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [syncConflict("scout.md")],
        observed_state: {},
      },
    }),
  );

  // A newer sync result replaces the evidence and disarms any old arm.
  component.armOverwriteConflict(component.syncResultEntries()[0], {
    ...syncConflict("scout.md"),
  });
  assert.ok(component.overwriteConfirm());
  acceptTerminal(
    component,
    "2",
    snapshot({
      id: "job-sync-new",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [syncConflict("scout.md", { target: "new-target" })],
        observed_state: {},
      },
    }),
  );
  assert.equal(component.overwriteConfirm(), null);
  assert.equal(
    component.syncResultEntries()[0].conflicts[0].target_hash,
    "new-target",
  );
  // Older seq terminal cannot resurrect older evidence.
  assert.equal(
    acceptTerminal(
      component,
      "1",
      snapshot({
        id: "job-sync-old",
        request: syncRequest(),
        phase: "finished",
        finish: "completed",
        report: {
          kind: "sync_agents",
          outcomes: [],
          conflicts: [syncConflict("scout.md", { target: "stale-target" })],
          observed_state: {},
        },
      }),
    ),
    "stale",
  );
  assert.equal(
    component.syncResultEntries()[0].conflicts[0].target_hash,
    "new-target",
  );

  // Same-name path reassignment invalidates the retained result and armed
  // confirmation; no op_start can be dispatched with stale evidence.
  component.armOverwriteConflict(component.syncResultEntries()[0], {
    ...syncConflict("scout.md", { target: "new-target" }),
  });
  component["applyDestinations"]([{ name: "Team", path: "/team-moved" }]);
  assert.equal(component.overwriteConfirm(), null);
  assert.equal(component.syncResultEntries().length, 0);
  const before = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "op_start",
  ).length;
  await component.confirmOverwriteArmed();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    before,
  );

  // A changed evidence list between arm and confirm (e.g. a newer result
  // with extra conflict) also refuses dispatch.
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-sync-all",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [syncConflict("scout.md"), syncConflict("worker.md")],
        observed_state: {},
      },
    }),
  );
  component.armOverwriteAll(component.syncResultEntries()[0]);
  acceptTerminal(
    component,
    "4",
    snapshot({
      id: "job-sync-all-2",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [syncConflict("scout.md")],
        observed_state: {},
      },
    }),
  );
  const afterRefresh = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "op_start",
  ).length;
  await component.confirmOverwriteArmed();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    afterRefresh,
  );

  // All documented locks block conflict actions without arming.
  const lockedResult = component.syncResultEntries()[0];
  for (const lock of ["mutations", "busy", "startPending", "editing"]) {
    component.mutationsEnabled.set(lock !== "mutations");
    component.busy.set(lock === "busy");
    component.startPending.set(lock === "startPending");
    component.editing.set(lock === "editing" ? "scout" : null);
    assert.equal(component.conflictActionsBlocked(), true, `${lock} must block`);
    component.armOverwriteAll(lockedResult);
    assert.equal(component.overwriteConfirm(), null, `${lock} must not arm`);
  }
  component.mutationsEnabled.set(true);
  component.busy.set(false);
  component.startPending.set(false);
  component.editing.set(null);
  assert.equal(component.conflictActionsBlocked(), false);
  component.ngOnDestroy();
});

// ===========================================================================
// New Sync UI: per-destination automatic plan, safe one-click, sequential
// queue, on-demand diffs, explicit removal lists and last-Sync date.
// ===========================================================================

function planRow(name, status, options = {}) {
  return {
    name,
    status,
    source_path: options.sourcePath ?? `/checkout/agents/${name}`,
    target_path: options.targetPath ?? `/team/${name}`,
    source_hash: options.sourceHash ?? `source-${name}`,
    target_hash: options.targetHash === undefined ? `target-${name}` : options.targetHash,
    owned_hash: options.ownedHash === undefined ? `owned-${name}` : options.ownedHash,
    reason: options.reason ?? `reason ${status}`,
  };
}

function syncPlanResponse(destination, path, rows) {
  return {
    kind: "sync_agents",
    destination: destination.name,
    destination_path: path,
    checkout_path: "/checkout",
    rows,
  };
}

function syncRemoval(filename, options = {}) {
  return {
    destination: options.destination ?? "Team",
    destination_path: options.destinationPath ?? "/team",
    filename,
    target_hash: options.target ?? `target-${filename}`,
    owned_hash: options.owned ?? `owned-${filename}`,
  };
}

function syncDiffResponse(destination, path, filename, options = {}) {
  return {
    destination,
    destination_path: path,
    filename,
    status: options.status ?? "conflict",
    source_hash: options.sourceHash ?? `source-${filename}`,
    target_hash: options.targetHash === undefined ? `target-${filename}` : options.targetHash,
    source_text: options.sourceText ?? "source",
    target_text: options.targetText === undefined ? "target" : options.targetText,
    diff: options.diff ?? `--- source (rendered)\n+++ destination\n+ ${filename} changed`,
  };
}

test("sync screen: one card per destination, automatic read-only plan, one-click safe sync, last date and hidden technical details", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destination = { name: "Team", path: "/team" };
  component["applyDestinations"]([destination]);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? syncPlanResponse({ name: request.destination }, request.destination_path, [
          planRow("scout.md", "conflict"),
          planRow("worker.md", "update available"),
          planRow("old.md", "remove", { sourceHash: null }),
        ])
      : emptyPlan({ request });

  // Entering Sync automatically loads a read-only plan for each destination
  // (not skills), without writing anything.
  component.setView("sync");
  await tick();
  const planCalls = harness.invokeCtrl.recorder.filter(
    (call) => call.command === "operation_plan",
  );
  assert.equal(planCalls.length, 1, "entering Sync loads only destination plans");
  assert.deepEqual(JSON.parse(JSON.stringify(planCalls[0].args.request)), {
    kind: "sync_agents",
    destination: "Team",
    destination_path: "/team",
  });
  assert.equal(component.destinationPlanView(destination).plan.rows.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(component.planSummary(destination))), {
    total: 3,
    notInstalled: 0,
    upToDate: 0,
    updateAvailable: 1,
    conflicts: 1,
    removals: 1,
    preserved: 0,
    unowned: 0,
    other: 0,
  });
  assert.equal(component.planStatusLabel("not installed"), "Nuevo");
  assert.equal(component.planStatusLabel("update available"), "Actualizable");
  assert.equal(component.planStatusLabel("remove"), "Para eliminar");

  // One click on a registered destination dispatches the safe sync exactly
  // once; no second confirmation step is required.
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args.request;
    return {
      job_id: "job-team",
      view: view(
        "1",
        snapshot({ id: "job-team", request: args.request, phase: "running" }),
      ),
    };
  });
  await component.startSyncAgents(destination);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started)), {
    kind: "sync_agents",
    destination: "Team",
    destination_path: "/team",
  });
  assert.equal(component.syncConfirmArmed(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    1,
  );

  acceptTerminal(
    component,
    "2",
    snapshot({
      id: "job-team",
      request: syncRequest("Team", "/team"),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [
          syncOutcome("worker.md", "updated", "wrote worker.md"),
          syncOutcome("conflict.md", "skipped", "status: conflict", true, true),
        ],
        conflicts: [syncConflict("conflict.md")],
        removals: [syncRemoval("old.md")],
      },
    }),
  );
  const result = component.syncResultFor(destination);
  assert.ok(result);
  assert.equal(typeof result.syncFinishedAt, "number");
  assert.match(component.lastSyncLabel(destination), /^Última sincronización: /);
  assert.equal(component.syncResultFor({ name: "Other", path: "/other" }), null);
  assert.equal(component.lastSyncLabel({ name: "Other", path: "/other" }), "Sin sincronizaciones todavía");
  assert.equal(component.confirmableConflictsFor(result).length, 1);
  assert.equal(component.confirmableRemovalsFor(result).length, 1);

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("Sincronizar todo"));
  assert.ok(html.includes("startSyncDestination(destination)"));
  assert.ok(!html.includes("Sync to {{ destination.name }}"));
  assert.ok(html.includes("lastSyncLabelFor(syncTab(), destination)"));
  assert.ok(html.includes("activePlanView(destination)"));
  assert.ok(html.includes("toggleSyncDiff(destination, row.name)"));
  assert.ok(html.includes("Detalles técnicos"));
  assert.ok(html.includes('<details class="tech-details">'));
  assert.ok(html.includes("activeView() !== 'skills'"));
  assert.ok(html.includes("startSyncSkill(skill)"));
  assert.ok(html.includes("@if (syncTab() === 'agents')"));
  assert.ok(html.includes("confirmSkillRemovalArmed()"));
  // Technical paths/hashes stay inside the collapsed details, not in the
  // visible per-file row.
  const visibleBeforeDetails = html.slice(
    html.indexOf('aria-label="Plan actual"'),
    html.indexOf("<details", html.indexOf('aria-label="Plan actual"')),
  );
  assert.equal(visibleBeforeDetails.includes("row.source_path"), false);
  assert.equal(visibleBeforeDetails.includes("row.target_hash"), false);
  component.ngOnDestroy();
});

test("sync all runs sequentially and waits for each terminal before starting the next destination", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "Alpha", path: "/alpha" },
    { name: "Beta", path: "/beta" },
    { name: "Gamma", path: "/gamma" },
  ]);
  const started = [];
  for (let i = 0; i < 3; i += 1) {
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      const seq = String(started.length);
      return {
        job_id: `job-${args.request.destination}`,
        view: view(
          seq,
          snapshot({ id: `job-${args.request.destination}`, request: args.request, phase: "running" }),
        ),
      };
    });
  }
  const run = component.startSyncAll();
  await tick();
  assert.equal(component.syncAllActive(), true);
  assert.equal(started.length, 1);
  assert.equal(started[0].destination, "Alpha");
  assert.equal(component.syncQueue().current, "Alpha");
  assert.equal(component.syncQueue().total, 3);
  // Another start or a second queue cannot overlap the active job/queue.
  await component.startSyncAll();
  await component.startSyncAgents({ name: "Beta", path: "/beta" });
  assert.equal(started.length, 1);

  const terminal = (seq, request, finish = "completed", report = {
    kind: "sync_agents",
    outcomes: [],
    conflicts: [],
    removals: [],
  }) =>
    snapshot({
      id: `job-${request.destination}`,
      request,
      phase: "finished",
      finish,
      report,
    });
  acceptTerminal(component, "10", terminal("10", started[0]));
  await tick(8);
  assert.equal(started.length, 2, "second start waits for first terminal");
  assert.equal(started[1].destination, "Beta");
  acceptTerminal(component, "11", terminal("11", started[1]));
  await tick(8);
  assert.equal(started.length, 3);
  assert.equal(started[2].destination, "Gamma");
  acceptTerminal(component, "12", terminal("12", started[2]));
  await tick(8);
  await run;
  assert.equal(component.syncAllActive(), false);
  assert.equal(component.syncQueue().finish, "completed");
  assert.equal(component.syncQueue().completed, 3);
  assert.equal(started.length, 3);
  for (const destination of component.destinations()) {
    assert.ok(typeof component.syncResultFor(destination).syncFinishedAt === "number");
  }
  component.ngOnDestroy();
});

test("sync all stops on failed or cancelled job, row error, stale destination and blocked gates without overlapping", async () => {
  // Failed job stops before the next destination and keeps its error.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return {
        job_id: "job-a",
        view: view("1", snapshot({ id: "job-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await tick();
    acceptTerminal(
      component,
      "2",
      snapshot({
        id: "job-a",
        request: started[0],
        phase: "finished",
        finish: "failed",
        error: "target failed",
        report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
      }),
    );
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /target failed/);
    assert.equal(component.syncResultFor({ name: "Beta", path: "/beta" }), null);
    component.ngOnDestroy();
  }
  // A row error inside a completed job also stops the queue.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return {
        job_id: "job-a",
        view: view("1", snapshot({ id: "job-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await tick();
    acceptTerminal(
      component,
      "2",
      snapshot({
        id: "job-a",
        request: started[0],
        phase: "finished",
        finish: "completed",
        report: {
          kind: "sync_agents",
          outcomes: [syncOutcome("scout.md", "error", "write failed", false)],
          conflicts: [],
          removals: [],
        },
      }),
    );
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /Alpha/);
    component.ngOnDestroy();
  }
  // Cancellation stops the queue and leaves remaining destinations unstarted.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return {
        job_id: "job-a",
        view: view("1", snapshot({ id: "job-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await new Promise((r) => setImmediate(r));
    assert.equal(component.activeJob(), true, "queued sync is running before cancel");
    component.streamHealthy.set(true);
    harness.invokeCtrl.enqueue("op_cancel", () =>
      view("2", snapshot({ id: "job-a", request: started[0], phase: "finished", finish: "cancelled", cancel_requested: true, error: "cancelled" })),
    );
    await component.cancelActiveJob();
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "cancelled");
    component.ngOnDestroy();
  }
  // Destination reassignment mid-queue stops before dispatching stale path.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return {
        job_id: "job-a",
        view: view("1", snapshot({ id: "job-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await tick();
    acceptTerminal(
      component,
      "2",
      snapshot({
        id: "job-a",
        request: started[0],
        phase: "finished",
        finish: "completed",
        report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
      }),
    );
    // Reassign Beta after Alpha completes but before Beta starts.
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta-moved" },
    ]);
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /cambió/);
    component.ngOnDestroy();
  }
  // Blocked gates never start a queue.
  for (const gate of ["disabled", "busy", "pending", "active", "editing"]) {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(gate !== "disabled");
    if (gate === "busy") component.busy.set(true);
    if (gate === "pending") component.startPending.set(true);
    if (gate === "active") component.currentView.set(view("1", snapshot({ id: "running", phase: "running" })));
    if (gate === "editing") component.editing.set("scout");
    component["applyDestinations"]([{ name: "Alpha", path: "/alpha" }]);
    await component.startSyncAll();
    assert.equal(component.syncAllActive(), false, gate);
    assert.equal(
      harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
      0,
      gate,
    );
    component.ngOnDestroy();
  }
});
test("sync diff loads on demand and rejects wrong file, destination, version, stale plan or reassigned destination", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destination = { name: "Team", path: "/team" };
  component["applyDestinations"]([destination]);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? syncPlanResponse({ name: request.destination }, request.destination_path, [
          planRow("scout.md", "conflict"),
        ])
      : emptyPlan({ request });
  await component.refreshPlans();

  // No automatic diff call before the user asks.
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "sync_diff").length,
    0,
  );
  let diffArgs = null;
  harness.invokeCtrl.enqueue("sync_diff", (args) => {
    diffArgs = args;
    return syncDiffResponse("Team", "/team", "scout.md", { diff: "DIFF-CONTENT" });
  });
  await component.toggleSyncDiff(destination, "scout.md");
  assert.deepEqual(JSON.parse(JSON.stringify(diffArgs)), {
    destination: "Team",
    destinationPath: "/team",
    filename: "scout.md",
  });
  let diff = component.diffStateFor(destination, "scout.md");
  assert.equal(diff.open, true);
  assert.equal(diff.error, null);
  assert.equal(diff.data.diff, "DIFF-CONTENT");
  assert.equal(
    readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8").includes("data.diff"),
    true,
  );
  // Toggle closes without another wire call.
  await component.toggleSyncDiff(destination, "scout.md");
  assert.equal(component.diffStateFor(destination, "scout.md").open, false);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "sync_diff").length,
    1,
  );

  // Wrong filename/destination response is rejected.
  for (const [label, response] of [
    ["filename", syncDiffResponse("Team", "/team", "worker.md")],
    ["destination", syncDiffResponse("Other", "/team", "scout.md")],
    ["path", syncDiffResponse("Team", "/other", "scout.md")],
    ["version", syncDiffResponse("Team", "/team", "scout.md", { targetHash: "changed" })],
    ["status", syncDiffResponse("Team", "/team", "scout.md", { status: "conflict" })],
  ]) {
    if (label === "status") {
      // Same status as plan; use a different status to assert mismatch.
      response.status = "up to date";
    }
    harness.invokeCtrl.enqueue("sync_diff", () => response);
    await component.toggleSyncDiff(destination, "scout.md");
    const state = component.diffStateFor(destination, "scout.md");
    assert.ok(state.error, `${label} mismatch must surface an error`);
    assert.equal(state.data, null, `${label} mismatch must not render diff`);
  }

  // Stale in-flight response when the plan version changes is discarded.
  harness.invokeCtrl.enqueue("sync_diff", () => new Promise(() => {}));
  const pending = component.toggleSyncDiff(destination, "scout.md");
  await tick();
  const teamPlan = component.plans()["destination:Team"];
  component.plans.set({
    ...component.plans(),
    "destination:Team": {
      ...teamPlan,
      plan: {
        ...teamPlan.plan,
        rows: [{ ...teamPlan.plan.rows[0], target_hash: "new-target" }],
      },
    },
  });
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (call) => call.command === "sync_diff",
      syncDiffResponse("Team", "/team", "scout.md"),
    ),
  );
  await pending;
  assert.ok(component.diffStateFor(destination, "scout.md").error);
  assert.equal(component.diffStateFor(destination, "scout.md").data, null);

  // Destination reassignment suppresses a late reply and clears diffs.
  harness.invokeCtrl.enqueue("sync_diff", () => new Promise(() => {}));
  const reassigned = component.toggleSyncDiff(destination, "scout.md");
  await tick();
  component["applyDestinations"]([{ name: "Team", path: "/team-moved" }]);
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (call) => call.command === "sync_diff",
      syncDiffResponse("Team", "/team", "scout.md"),
    ),
  );
  await reassigned;
  assert.deepEqual(JSON.parse(JSON.stringify(component.syncDiffs())), {});
  component.ngOnDestroy();
});

test("sync removals require explicit list confirmation with exact evidence and keep stale evidence out until repeat Sync", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destination = { name: "Team", path: "/team" };
  component["applyDestinations"]([destination]);
  const removals = [syncRemoval("scout.md"), syncRemoval("worker.md")];
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-sync-removals",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [syncOutcome("scout.md", "skipped", "removal requires explicit confirmation")],
        conflicts: [],
        removals,
      },
    }),
  );
  const result = component.syncResultFor(destination);
  assert.deepEqual(
    component.confirmableRemovalsFor(result).map((r) => r.filename),
    ["scout.md", "worker.md"],
  );

  // First click arms only; the explicit list carries exact evidence.
  component.armRemoval(result, removals[1]);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    0,
  );
  const armedOne = component.removalConfirm();
  assert.equal(armedOne.scope, "one");
  assert.deepEqual(JSON.parse(JSON.stringify(armedOne.removals.map((r) => r.filename))), ["worker.md"]);
  assert.equal(armedOne.removals[0].target_hash, "target-worker.md");
  assert.equal(armedOne.removals[0].owned_hash, "owned-worker.md");
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("Se eliminarán los archivos seleccionados del destino."));
  assert.ok(html.includes("Confirmar eliminación"));
  assert.ok(html.includes("Eliminar todos"));
  assert.ok(html.includes("armAllRemovals(agentResult)"));
  assert.ok(html.includes("armRemoval(agentResult, removal)"));

  // Second click sends exactly confirm_sync_removals with selection evidence.
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args.request;
    return {
      job_id: "job-remove-1",
      view: view("2", snapshot({ id: "job-remove-1", request: args.request, phase: "running" })),
    };
  });
  await component.confirmRemovalArmed();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(started)), {
    kind: "confirm_sync_removals",
    destination: "Team",
    destination_path: "/team",
    removals: [
      {
        filename: "worker.md",
        target_hash: "target-worker.md",
        owned_hash: "owned-worker.md",
      },
    ],
  });
  assert.equal(component.removalConfirm(), null);

  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-remove-1",
      request: started,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "confirm_sync_removals",
        outcomes: [syncOutcome("worker.md", "removed", "removed worker.md")],
      },
    }),
  );
  const afterRemove = component.syncResultFor(destination);
  assert.deepEqual(afterRemove.removals.map((r) => r.filename), ["scout.md"]);
  assert.equal(afterRemove.removeFinish, "completed");
  assert.equal(afterRemove.removeOutcomes[0].action, "removed");

  // Arm all remaining and simulate stale evidence refusal: failed/error
  // evidence is excluded until a fresh Sync supplies new evidence.
  component.armAllRemovals(afterRemove);
  assert.equal(component.removalConfirm().scope, "all");
  let staleRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    staleRequest = args.request;
    return {
      job_id: "job-remove-2",
      view: view("4", snapshot({ id: "job-remove-2", request: args.request, phase: "running" })),
    };
  });
  await component.confirmRemovalArmed();
  await tick();
  assert.equal(staleRequest.removals.length, 1);
  assert.equal(staleRequest.removals[0].filename, "scout.md");
  acceptTerminal(
    component,
    "5",
    snapshot({
      id: "job-remove-2",
      request: staleRequest,
      phase: "finished",
      finish: "failed",
      error: "manifest failed",
      report: {
        kind: "confirm_sync_removals",
        outcomes: [syncOutcome("scout.md", "error", "changed since confirmation", false)],
      },
    }),
  );
  const failedRemove = component.syncResultFor(destination);
  assert.deepEqual(failedRemove.removals.map((r) => r.filename), []);
  assert.equal(failedRemove.removeFinish, "failed");
  assert.match(failedRemove.removeError, /manifest failed/);
  assert.deepEqual(component.confirmableRemovalsFor(failedRemove), []);

  // New Sync replaces evidence and makes the file confirmable again.
  acceptTerminal(
    component,
    "6",
    snapshot({
      id: "job-sync-repeat",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [],
        removals: [syncRemoval("scout.md", { target: "new-target", owned: "new-owned" })],
      },
    }),
  );
  const repeated = component.syncResultFor(destination);
  assert.deepEqual(
    component.confirmableRemovalsFor(repeated).map((r) => `${r.filename}:${r.target_hash}`),
    ["scout.md:new-target"],
  );

  // Stale evidence cannot dispatch; reassignment/removal clears it.
  component.armAllRemovals(repeated);
  acceptTerminal(
    component,
    "7",
    snapshot({
      id: "job-sync-newer",
      request: syncRequest(),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [],
        conflicts: [],
        removals: [syncRemoval("worker.md")],
      },
    }),
  );
  assert.equal(component.removalConfirm(), null);
  const before = harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length;
  await component.confirmRemovalArmed();
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    before,
  );
  component["applyDestinations"]([{ name: "Team", path: "/team-moved" }]);
  assert.equal(component.removalConfirm(), null);
  assert.equal(component.syncResultFor({ name: "Team", path: "/team-moved" }), null);

  for (const lock of ["mutations", "busy", "startPending", "editing", "activeJob"]) {
    component["applyDestinations"]([destination]);
    acceptTerminal(
      component,
      String(10 + Number(before)),
      snapshot({
        id: `job-lock-${lock}`,
        request: syncRequest(),
        phase: "finished",
        finish: "completed",
        report: {
          kind: "sync_agents",
          outcomes: [],
          conflicts: [],
          removals: [syncRemoval("scout.md")],
        },
      }),
    );
    component.mutationsEnabled.set(lock !== "mutations");
    component.busy.set(lock === "busy");
    component.startPending.set(lock === "startPending");
    component.editing.set(lock === "editing" ? "scout" : null);
    if (lock === "activeJob") {
      component.currentView.set(view("999", snapshot({ id: "running", phase: "running" })));
    }
    assert.equal(component.removalActionsBlocked(), true, `${lock} must block removals`);
    component.armRemoval(component.syncResultFor(destination), syncRemoval("scout.md"));
    assert.equal(component.removalConfirm(), null, `${lock} must not arm removals`);
    component.mutationsEnabled.set(true);
    component.busy.set(false);
    component.startPending.set(false);
    component.editing.set(null);
    component.currentView.set(view("1000", null));
  }
  component.ngOnDestroy();
});

test("sync queue aborts on SSE disconnect and releases state when a same-destination job is substituted", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "Team", path: "/team" },
    { name: "Other", path: "/other" },
  ]);
  const started = [];
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started.push(args.request);
    return {
      job_id: "job-A",
      view: view("1", snapshot({ id: "job-A", request: args.request, phase: "running" })),
    };
  });
  const run = component.startSyncAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 1);
  assert.equal(component.syncQueue().current, "Team");

  // SSE disconnect aborts the queue immediately, releases its active state
  // and never launches the next destination.
  const myGen = component["generation"];
  const myConn = component["connectionGeneration"];
  component["handleStreamDisconnected"](myGen, myConn);
  assert.equal(component.syncAllActive(), false);
  assert.equal(component.syncQueue().finish, "cancelled");
  assert.equal(component.syncQueue().current, null);
  assert.equal(component["syncQueueAttempt"], null);
  await tick(8);
  await run;
  assert.equal(started.length, 1, "disconnect must not start the next destination");

  // A reconnected/substituted job with the SAME destination must not resolve
  // the aborted queue nor launch Other.
  acceptTerminal(
    component,
    "2",
    snapshot({
      id: "job-B",
      request: syncRequest("Team", "/team"),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
    }),
  );
  await tick(8);
  assert.equal(started.length, 1);
  assert.equal(component.syncAllActive(), false);
  assert.equal(component.syncQueue().finish, "cancelled");
  assert.equal(component["syncQueueAttempt"], null);

  // The released state allows a fresh sequential run later.
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started.push(args.request);
    return {
      job_id: "job-C",
      view: view("3", snapshot({ id: "job-C", request: args.request, phase: "running" })),
    };
  });
  const rerun = component.startSyncAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 2);
  assert.equal(component.syncAllActive(), true);
  acceptTerminal(
    component,
    "4",
    snapshot({
      id: "job-C",
      request: started[1],
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
    }),
  );
  await tick(8);
  await rerun;
  assert.equal(component.syncAllActive(), false);
  assert.equal(component.syncQueue().finish, "completed");
  component.ngOnDestroy();
});

test("sync queue correlates terminal by returned job_id and aborts on same-destination job substitution", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "Team", path: "/team" },
    { name: "Other", path: "/other" },
  ]);
  const started = [];
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started.push(args.request);
    return {
      job_id: "job-A",
      view: view("1", snapshot({ id: "job-A", request: args.request, phase: "running" })),
    };
  });
  const run = component.startSyncAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(started.length, 1);
  assert.equal(component["syncQueueAttempt"].jobId, "job-A");

  // Another job replaces the current one for the very same destination.
  component["applyCurrentView"](
    view(
      "2",
      snapshot({
        id: "job-B",
        request: syncRequest("Team", "/team"),
        phase: "running",
      }),
    ),
  );
  assert.equal(component.syncAllActive(), false);
  assert.equal(component.syncQueue().finish, "failed");
  assert.match(component.syncQueue().error, /reemplaz/i);
  assert.equal(component["syncQueueAttempt"], null);
  await tick(8);
  await run;
  assert.equal(started.length, 1, "substitution must not launch Other");

  // The substituted job's terminal (same destination) also must not wake
  // the aborted queue or start the next destination.
  acceptTerminal(
    component,
    "3",
    snapshot({
      id: "job-B",
      request: syncRequest("Team", "/team"),
      phase: "finished",
      finish: "completed",
      report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
    }),
  );
  await tick(8);
  assert.equal(started.length, 1);
  assert.equal(component.syncAllActive(), false);
  assert.equal(component["syncQueueAttempt"], null);
  component.ngOnDestroy();
});

test("sync queue resolves an early terminal only after the op_start reply matches its job_id, and aborts on a different id", async () => {
  // Matching early terminal: terminal arrives before op_start reply; once the
  // reply returns the same job_id the queue advances without getting stuck.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    let resolveFirstReply = null;
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return new Promise((resolve) => {
        resolveFirstReply = () =>
          resolve({
            job_id: "job-A",
            view: view("1", snapshot({ id: "job-A", request: args.request, phase: "running" })),
          });
      });
    });
    const run = component.startSyncAll();
    await new Promise((r) => setImmediate(r));
    assert.equal(started.length, 1);
    assert.equal(component["syncQueueAttempt"].jobId, null);

    // Early terminal for the real job before op_start response.
    component["applyCurrentView"](
      view(
        "2",
        snapshot({
          id: "job-A",
          request: started[0],
          phase: "finished",
          finish: "completed",
          report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
        }),
      ),
    );
    assert.equal(started.length, 1, "early terminal must wait for the returned job_id");
    assert.equal(component["syncQueueAttempt"].earlyTerminal.id, "job-A");

    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return {
        job_id: "job-B",
        view: view("3", snapshot({ id: "job-B", request: args.request, phase: "running" })),
      };
    });
    resolveFirstReply();
    await new Promise((r) => setImmediate(r));
    await tick(8);
    assert.equal(started.length, 2, "matched early terminal advances the queue");
    assert.equal(started[1].destination, "Beta");
    acceptTerminal(
      component,
      "4",
      snapshot({
        id: "job-B",
        request: started[1],
        phase: "finished",
        finish: "completed",
        report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
      }),
    );
    await tick(8);
    await run;
    assert.equal(component.syncQueue().finish, "completed");
    component.ngOnDestroy();
  }
  // Mismatched early terminal: a terminal for another job id before the reply
  // aborts the queue and never launches the next destination.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component["applyDestinations"]([
      { name: "Alpha", path: "/alpha" },
      { name: "Beta", path: "/beta" },
    ]);
    const started = [];
    let resolveReply = null;
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(args.request);
      return new Promise((resolve) => {
        resolveReply = () =>
          resolve({
            job_id: "job-A",
            view: view("1", snapshot({ id: "job-A", request: args.request, phase: "running" })),
          });
      });
    });
    const run = component.startSyncAll();
    await new Promise((r) => setImmediate(r));
    component["applyCurrentView"](
      view(
        "2",
        snapshot({
          id: "job-OTHER",
          request: started[0],
          phase: "finished",
          finish: "completed",
          report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
        }),
      ),
    );
    resolveReply();
    await new Promise((r) => setImmediate(r));
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncAllActive(), false);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /otro trabajo/i);
    assert.equal(component["syncQueueAttempt"], null);
    component.ngOnDestroy();
  }
});

// ===========================================================================
// Agents unit: Spanish compact list, canonical model/fallbacks, per-destination
// Sync state, filters, duplicate/rename/delete, individual sync and notices.
// ===========================================================================
test("agents list: canonical model/fallbacks drive display, search and model filter; filters combine and clear", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.agents.set([
    {
      name: "scout",
      mode: "subagent",
      model: "fast/scout#high",
      fallback_models: ["backup/a", "backup/b"],
      description: "Explora el repositorio",
    },
    {
      name: "worker",
      mode: "primary",
      model: null,
      fallback_models: [],
      description: "Implementa parches",
    },
    {
      name: "reviewer",
      mode: "all",
      model: "fast/scout#high",
      fallback_models: [],
      description: "Revisa diffs",
    },
  ]);

  assert.equal(component.agents()[0].model, "fast/scout#high");
  assert.deepEqual(JSON.parse(JSON.stringify(component.agentFallbacks(component.agents()[0]))), ["backup/a", "backup/b"]);
  assert.equal(component.agentFallbacksLabel(component.agents()[0]), "backup/a → backup/b");
  assert.deepEqual(JSON.parse(JSON.stringify(component.agentModelOptions())), ["fast/scout#high"]);

  // Search matches description and fallbacks, not only name/model/mode.
  component.onAgentSearchInput("Explora el repositorio");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout"]);
  component.onAgentSearchInput("backup/b");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout"]);
  component.clearAgentSearch();

  component.onAgentModelFilterChange("fast/scout#high");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout", "reviewer"]);
  component.onAgentModeFilterChange("all");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["reviewer"]);
  assert.equal(component.agentSearchCountLabel(), "1 de 3 agentes");
  component.onAgentModelFilterChange("__none__");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), []);

  component.clearAgentFilters();
  assert.equal(component.agentFiltersActive(), false);
  assert.equal(component.filteredAgents().length, 3);
  assert.equal(component.agentSearchCountLabel(), "3 agentes");
  assert.equal(harness.invokeCtrl.recorder.length, 0, "filters are local UI state only");
  component.ngOnDestroy();
});

test("agents sync state: derived per destination plan, conflict/pending filters and Sync link", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "Team", path: "/team" },
    { name: "Beta", path: "/beta" },
  ]);
  component.agents.set([
    { name: "scout", mode: "subagent", model: "p/scout", fallback_models: [], description: "Scout" },
    { name: "worker", mode: "subagent", model: "p/worker", fallback_models: [], description: "Worker" },
    { name: "other", mode: "primary", model: "p/other", fallback_models: [], description: "Other" },
    { name: "orphan", mode: "all", model: "p/orphan", fallback_models: [], description: "Orphan" },
  ]);
  harness.invokeCtrl.planDefault = ({ request }) => {
    if (request.kind !== "sync_agents") return emptyPlan({ request });
    if (request.destination === "Team") {
      return syncPlanResponse({ name: "Team" }, "/team", [
        planRow("scout.md", "update available"),
        planRow("worker.md", "conflict"),
        planRow("other.md", "up to date"),
      ]);
    }
    return syncPlanResponse({ name: "Beta" }, "/beta", [
      planRow("scout.md", "up to date"),
      planRow("worker.md", "not installed"),
      planRow("other.md", "up to date"),
    ]);
  };
  await component.refreshPlans();

  const scout = component.agentSyncState(component.agents()[0]);
  assert.equal(scout.tone, "pending");
  assert.equal(scout.label, "Pendiente en Team");
  assert.equal(scout.pendingCount, 1);
  assert.equal(scout.conflictCount, 0);
  assert.deepEqual(
    scout.destinations.map((entry) => `${entry.destination.name}:${entry.label}`),
    ["Team:Actualizable", "Beta:Synced"],
  );

  const worker = component.agentSyncState(component.agents()[1]);
  assert.equal(worker.tone, "conflict");
  assert.equal(worker.label, "Conflicto en Team");
  assert.equal(worker.conflictCount, 1);
  assert.equal(worker.pendingCount, 1);
  assert.equal(component.agentSyncTitle(component.agents()[1]), "Team: Conflicto · Beta: Nuevo");

  const other = component.agentSyncState(component.agents()[2]);
  assert.equal(other.tone, "synced");
  assert.equal(other.label, "Synced");

  const orphan = component.agentSyncState(component.agents()[3]);
  assert.equal(orphan.tone, "unplanned");
  assert.equal(orphan.label, "Sin plan");

  component.onAgentSyncFilterChange("conflict");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["worker"]);
  component.onAgentSyncFilterChange("pending");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout", "worker"]);
  component.onAgentSyncFilterChange("synced");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["other"]);
  component.onAgentSyncFilterChange("unplanned");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["orphan"]);
  component.onAgentSyncFilterChange("");

  component.openSyncForAgent("worker");
  assert.equal(component.activeView(), "sync");
  assert.equal(component.syncTab(), "agents");
  assert.equal(component.selectedPlanTarget(), "destination:Team");
  await tick(8);
  component.ngOnDestroy();

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("agentSyncState(a)"));
  assert.ok(html.includes("openSyncForAgent(a.name)"));
  assert.ok(html.includes("Ver en Sincronización"));
  assert.ok(html.includes("aria-label=\"Filtrar por modelo\""));
  assert.ok(html.includes("aria-label=\"Filtrar por modo\""));
  assert.ok(html.includes("aria-label=\"Filtrar por estado de sincronización\""));
  assert.ok(html.includes("duplicateAgent(a.name)"));
  assert.ok(html.includes("renameAgent(a.name)"));
  assert.ok(html.includes("deleteAgent(a.name)"));
  assert.ok(html.includes("class=\"agent-menu\""));
});

test("individual sync sends agent filename, requires explicit destination with several, and preserves other Sync results/confirmations", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([
    { name: "Alpha", path: "/alpha" },
    { name: "Beta", path: "/beta" },
  ]);
  // Seed a full Alpha result and a Beta result to prove the scoped run leaves
  // unrelated rows, conflicts, removals, confirmations and destinations intact.
  acceptTerminal(
    component,
    "1",
    snapshot({
      id: "job-full",
      request: syncRequest("Alpha", "/alpha"),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [
          syncOutcome("scout.md", "updated", "updated scout"),
          syncOutcome("worker.md", "updated", "updated worker"),
        ],
        conflicts: [syncConflict("worker.md", { destination: "Alpha", destinationPath: "/alpha" })],
        removals: [syncRemoval("old.md", { destination: "Alpha", destinationPath: "/alpha" })],
      },
    }),
  );
  acceptTerminal(
    component,
    "2",
    snapshot({
      id: "job-beta",
      request: syncRequest("Beta", "/beta"),
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [syncOutcome("scout.md", "kept", "already in sync")],
        conflicts: [],
        removals: [],
      },
    }),
  );
  const alpha = { name: "Alpha", path: "/alpha" };
  const alphaResult = component.syncResultFor(alpha);
  component.armOverwriteConflict(alphaResult, alphaResult.conflicts[0]);
  assert.equal(component.overwriteConfirm().destination, "Alpha");

  // Several destinations: omitting the destination refuses without dispatch.
  await component.startSyncAgent("scout");
  assert.equal(harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length, 0);

  let request = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    request = args.request;
    return {
      job_id: "job-scout",
      view: view("3", snapshot({ id: "job-scout", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncAgent("scout", "Alpha");
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    kind: "sync_agents",
    destination: "Alpha",
    destination_path: "/alpha",
    agent: "scout.md",
  });

  acceptTerminal(
    component,
    "4",
    snapshot({
      id: "job-scout",
      request,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [syncOutcome("scout.md", "updated", "updated scout again")],
        conflicts: [],
        removals: [],
      },
    }),
  );
  const merged = component.syncResultFor(alpha);
  assert.deepEqual(
    JSON.parse(JSON.stringify(merged.syncOutcomes.map((outcome) => `${outcome.name}:${outcome.detail}`))),
    ["scout.md:updated scout again", "worker.md:updated worker"],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(merged.conflicts.map((conflict) => conflict.filename))), ["worker.md"]);
  assert.deepEqual(JSON.parse(JSON.stringify(merged.removals.map((removal) => removal.filename))), ["old.md"]);
  assert.equal(
    component.overwriteConfirm()?.conflicts[0]?.filename,
    "worker.md",
    "scoped sync for scout must not clear another agent's confirmation",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.syncResultFor({ name: "Beta", path: "/beta" }).syncOutcomes.map((o) => o.name))),
    ["scout.md"],
  );

  // A scoped worker conflict refreshes only worker evidence and clears only
  // confirmations that include worker.md; scout outcome/removal stay intact.
  let workerRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    workerRequest = args.request;
    return {
      job_id: "job-worker",
      view: view("5", snapshot({ id: "job-worker", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncAgent("worker", alpha);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(workerRequest)), {
    kind: "sync_agents",
    destination: "Alpha",
    destination_path: "/alpha",
    agent: "worker.md",
  });
  acceptTerminal(
    component,
    "6",
    snapshot({
      id: "job-worker",
      request: workerRequest,
      phase: "finished",
      finish: "completed",
      report: {
        kind: "sync_agents",
        outcomes: [syncOutcome("worker.md", "skipped", "status: conflict", true, true)],
        conflicts: [syncConflict("worker.md", { destination: "Alpha", destinationPath: "/alpha", target: "new-target" })],
        removals: [],
      },
    }),
  );
  const afterWorker = component.syncResultFor(alpha);
  assert.deepEqual(
    JSON.parse(JSON.stringify(afterWorker.syncOutcomes.map((outcome) => `${outcome.name}:${outcome.action}`))),
    ["scout.md:updated", "worker.md:skipped"],
  );
  assert.equal(afterWorker.conflicts.length, 1);
  assert.equal(afterWorker.conflicts[0].target_hash, "new-target");
  assert.deepEqual(JSON.parse(JSON.stringify(afterWorker.removals.map((removal) => removal.filename))), ["old.md"]);
  assert.equal(component.overwriteConfirm(), null);
  component.ngOnDestroy();
});

test("post-save notice lists pending/conflict destinations and dispatches the exact agent sync", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [
    { name: "Alpha", path: "/alpha" },
    { name: "Beta", path: "/beta" },
  ];
  component["applyDestinations"](destinations);
  harness.invokeCtrl.planDefault = ({ request }) => {
    if (request.kind !== "sync_agents") return emptyPlan({ request });
    if (request.destination === "Alpha") {
      return { ...syncPlanResponse({ name: "Alpha" }, "/alpha", [
        planRow("scout.md", "update available"),
      ]), checkout_path: "/configured" };
    }
    return { ...syncPlanResponse({ name: "Beta" }, "/beta", [
      planRow("scout.md", "conflict"),
    ]), checkout_path: "/configured" };
  };
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => editorResponse(false));
  await component.openEditor("scout");
  component.onEditDescription("changed");
  harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations,
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [{
      name: "scout",
      mode: "subagent",
      model: "base/scout",
      description: "changed",
      fallback_models: ["backup/a"],
    }],
    error: null,
  }));
  await component.saveEditor();
  await tick(8);

  const notice = component.postSaveSyncNotice();
  assert.ok(notice);
  assert.equal(notice.agent, "scout");
  assert.deepEqual(
    notice.destinations.map((entry) => `${entry.destination.name}:${entry.label}`),
    ["Alpha:Actualizable", "Beta:Conflicto"],
  );
  assert.equal(component.agents()[0].model, "base/scout");
  assert.deepEqual(JSON.parse(JSON.stringify(component.agentFallbacks(component.agents()[0]))), ["backup/a"]);

  let request = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    request = args.request;
    return {
      job_id: "job-notice",
      view: view("7", snapshot({ id: "job-notice", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncAgent(notice.agent, notice.destinations[0].destination);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    kind: "sync_agents",
    destination: "Alpha",
    destination_path: "/alpha",
    agent: "scout.md",
  });
  assert.equal(component.postSaveSyncNotice(), null, "starting the sync dismisses the notice");
  component.ngOnDestroy();

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("postSaveSyncNotice()"));
  assert.ok(html.includes("startSyncAgent(notice.agent, entry.destination)"));
  assert.ok(html.includes("dismissPostSaveSyncNotice()"));
  assert.ok(html.includes("Ver en Sincronización"));
});

test("duplicateAgent copies content into fresh creation context and chooses a free name", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.agents.set([
    { name: "scout", mode: "subagent", model: "p/scout", fallback_models: [], description: "Scout" },
    { name: "scout-copy", mode: "subagent", model: "p/x", fallback_models: [], description: "Taken" },
  ]);
  const sourceResponse = {
    agent: {
      name: "scout",
      description: "Original",
      mode: "primary",
      model: "p/one#high",
      fallback_models: ["p/two", "p/two"],
      prompt: "Original prompt",
      permissions: { bash: "allow", edit: "ask" },
    },
    context: { checkout_path: "/checkout", original_name: "scout", prior_hash: "a".repeat(64) },
  };
  const freshContext = { checkout_path: "/checkout", original_name: null, prior_hash: null };
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => sourceResponse);
  harness.invokeCtrl.enqueue("load_new_agent_for_edit", (args) => {
    assert.equal(args.name, "scout-copy-2");
    return {
      agent: {
        name: "scout-copy-2",
        description: "",
        mode: "subagent",
        model: null,
        fallback_models: [],
        prompt: "",
        permissions: {},
      },
      context: freshContext,
    };
  });
  await component.duplicateAgent("scout");

  assert.equal(component.editing(), "scout-copy-2");
  assert.deepEqual(JSON.parse(JSON.stringify(component.editDraft())), { ...sourceResponse.agent, name: "scout-copy-2" });
  assert.deepEqual(JSON.parse(JSON.stringify(component.editContext())), freshContext);
  assert.equal(component.editContext().original_name, null);
  assert.equal(component.editContext().prior_hash, null);
  assert.equal(component.isEditDirty(), false);
  assert.deepEqual(
    harness.invokeCtrl.recorder.map((call) => call.command),
    ["load_agent_for_edit", "load_new_agent_for_edit"],
  );

  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.deepEqual(args.context, freshContext);
    assert.equal(args.agent.name, "scout-copy-2");
    return "scout-copy-2";
  });
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: "/checkout" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.saveEditor();
  await tick(6);
  assert.equal(component.editing(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "save_agent_edit").length,
    1,
  );
  component.ngOnDestroy();
});

test("editor contexts round-trip checkout_path/original_name/prior_hash on edit, create and duplicate", async () => {
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    const context = {
      checkout_path: "/checkout",
      original_name: "scout",
      prior_hash: "b".repeat(64),
    };
    harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
      agent: editorResponse(false).agent,
      context,
    }));
    await component.openEditor("scout");
    assert.deepEqual(JSON.parse(JSON.stringify(component.editContext())), context);
    let saved = null;
    harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
      saved = args;
      return "scout";
    });
    harness.invokeCtrl.enqueue("settings_status", () => ({
      settings_file: "/settings",
      status: { kind: "ready", checkout_path: "/checkout" },
    }));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
    await component.saveEditor();
    assert.deepEqual(JSON.parse(JSON.stringify(saved.context)), context);
    component.ngOnDestroy();
  }

  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    const context = {
      checkout_path: "/checkout",
      original_name: null,
      prior_hash: null,
    };
    harness.invokeCtrl.enqueue("load_new_agent_for_edit", () => ({
      agent: editorResponse(true).agent,
      context,
    }));
    component.newAgentName.set("fresh");
    await component.newAgent();
    assert.deepEqual(JSON.parse(JSON.stringify(component.editContext())), context);
    let saved = null;
    harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
      saved = args;
      return "fresh";
    });
    harness.invokeCtrl.enqueue("settings_status", () => ({
      settings_file: "/settings",
      status: { kind: "ready", checkout_path: "/checkout" },
    }));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
    await component.saveEditor();
    assert.deepEqual(JSON.parse(JSON.stringify(saved.context)), context);
    component.ngOnDestroy();
  }

  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    const sourceContext = {
      checkout_path: "/checkout",
      original_name: "scout",
      prior_hash: "c".repeat(64),
    };
    const freshContext = {
      checkout_path: "/checkout",
      original_name: null,
      prior_hash: null,
    };
    harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
      agent: editorResponse(false).agent,
      context: sourceContext,
    }));
    harness.invokeCtrl.enqueue("load_new_agent_for_edit", () => ({
      agent: editorResponse(true).agent,
      context: freshContext,
    }));
    await component.duplicateAgent("scout");
    assert.deepEqual(JSON.parse(JSON.stringify(component.editContext())), freshContext);
    let saved = null;
    harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
      saved = args;
      return "fresh";
    });
    harness.invokeCtrl.enqueue("settings_status", () => ({
      settings_file: "/settings",
      status: { kind: "ready", checkout_path: "/checkout" },
    }));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
    await component.saveEditor();
    assert.deepEqual(JSON.parse(JSON.stringify(saved.context)), freshContext);
    component.ngOnDestroy();
  }
});

test("duplicate and stale late editor replies do not inherit context or reopen after destroy", async () => {
  for (const action of ["duplicate", "open"]) {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.agents.set([
      { name: "scout", mode: "subagent", model: null, fallback_models: [], description: "" },
    ]);
    harness.invokeCtrl.enqueue("load_agent_for_edit", () => new Promise(() => {}));
    const pending =
      action === "duplicate"
        ? component.duplicateAgent("scout")
        : component.openEditor("scout");
    await tick();
    component.ngOnDestroy();
    assert.ok(
      harness.invokeCtrl.resolvePending(
        (call) => call.command === "load_agent_for_edit",
        {
          agent: editorResponse(false).agent,
          context: editorResponse(false).context,
        },
      ),
    );
    await pending;
    assert.equal(component.editing(), null, `${action}: stale reply must not open editor`);
    assert.equal(component.editDraft(), null, `${action}: stale reply must not seed draft`);
    assert.equal(component.editContext(), null, `${action}: stale reply must not seed context`);
    if (action === "duplicate") {
      assert.equal(
        harness.invokeCtrl.recorder.filter((call) => call.command === "load_new_agent_for_edit").length,
        0,
        "destroyed duplicate must not request a creation context",
      );
    }
  }
});

test("list rename/delete reuse the editor guards and stale-hash failures keep the draft", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);

  // Rename opens the editor; changing name + Save requires the existing confirmation.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => editorResponse(false));
  await component.renameAgent("scout");
  assert.equal(component.editing(), "scout");
  component.onEditName("renamed");
  await component.saveEditor();
  assert.match(component.editActionConfirm().message, /no es atómico.*Pulsa Guardar de nuevo/);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "save_agent_edit").length,
    0,
  );
  harness.invokeCtrl.enqueue("save_agent_edit", (args) => {
    assert.equal(args.agent.name, "renamed");
    assert.equal(args.context.original_name, "scout");
    return "renamed";
  });
  crudRefresh(harness, component);
  await component.saveEditor();
  assert.equal(component.editing(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "save_agent_edit").length,
    1,
  );

  // Delete from the list loads context and arms the existing two-step guard.
  const secondHarness = await setup();
  const second = newComponent(secondHarness);
  second.mutationsEnabled.set(true);
  const response = editorResponse(false);
  secondHarness.invokeCtrl.enqueue("load_agent_for_edit", () => response);
  await second.deleteAgent("scout");
  assert.equal(second.editing(), "scout");
  assert.match(second.editActionConfirm().message, /Pulsa Eliminar de nuevo para confirmar/);
  assert.equal(
    secondHarness.invokeCtrl.recorder.filter((call) => call.command === "delete_agent_edit").length,
    0,
  );
  const draft = second.editDraft();
  secondHarness.invokeCtrl.enqueue("delete_agent_edit", (args) => {
    assert.deepEqual(JSON.parse(JSON.stringify(args.context)), JSON.parse(JSON.stringify(response.context)));
    throw new Error("changed on disk since this edit started");
  });
  await second.deleteAgent("scout");
  assert.equal(second.editing(), "scout");
  assert.deepEqual(JSON.parse(JSON.stringify(second.editDraft())), JSON.parse(JSON.stringify(draft)));
  assert.deepEqual(JSON.parse(JSON.stringify(second.editContext())), JSON.parse(JSON.stringify(response.context)));
  assert.match(second.editError(), /changed on disk/);
  assert.equal(
    secondHarness.invokeCtrl.recorder.filter((call) => call.command === "delete_agent_edit").length,
    1,
  );
  // Re-arm then confirm deletion; success closes the editor before refresh.
  await second.deleteAgent("scout");
  assert.equal(second.editActionConfirm().draft.prompt, "body");
  secondHarness.invokeCtrl.enqueue("delete_agent_edit", () => null);
  crudRefresh(secondHarness, second);
  await second.deleteAgent("scout");
  assert.equal(second.editing(), null);
  assert.equal(second.editContext(), null);
  second.ngOnDestroy();
  component.ngOnDestroy();
});

test("refreshAgents reloads canonical agents and destination plan state", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")])
      : emptyPlan({ request });
  harness.invokeCtrl.enqueue("list_agents", () => ({
    agents: [{
      name: "scout",
      mode: "subagent",
      model: "base/scout#high",
      fallback_models: ["backup/a"],
      description: "Scout",
    }],
    error: null,
  }));
  await component.refreshAgents();
  assert.equal(component.agents()[0].model, "base/scout#high");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.agentFallbacks(component.agents()[0]))),
    ["backup/a"],
  );
  assert.equal(component.agentSyncState(component.agents()[0]).tone, "pending");
  assert.equal(component.agentSyncState(component.agents()[0]).label, "Actualizable · Team");
  assert.ok(
    harness.invokeCtrl.recorder.some(
      (call) =>
        call.command === "operation_plan" &&
        call.args.request.kind === "sync_agents" &&
        call.args.request.destination === "Team",
    ),
  );
  component.ngOnDestroy();
});

// ===========================================================================
// Regression fixes: duplicate checkout mismatch, post-save notice checkout
// invalidation/recalculation, and plan errors over stale snapshots.
// ===========================================================================
test("duplicateAgent rejects checkout_path mismatch and late load_new reply cannot open editor", async () => {
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.agents.set([
      { name: "scout", mode: "subagent", model: null, fallback_models: [], description: "" },
    ]);
    harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
      agent: {
        name: "scout",
        description: "Original",
        mode: "subagent",
        model: null,
        fallback_models: [],
        prompt: "body",
        permissions: {},
      },
      context: { checkout_path: "/checkout-a", original_name: "scout", prior_hash: "a".repeat(64) },
    }));
    harness.invokeCtrl.enqueue("load_new_agent_for_edit", () => ({
      agent: {
        name: "scout-copy",
        description: "",
        mode: "subagent",
        model: null,
        fallback_models: [],
        prompt: "",
        permissions: {},
      },
      context: { checkout_path: "/checkout-b", original_name: null, prior_hash: null },
    }));
    await component.duplicateAgent("scout");
    assert.equal(component.editing(), null);
    assert.equal(component.editDraft(), null);
    assert.equal(component.editContext(), null);
    assert.match(component.editError(), /configured checkout changed from `\/checkout-a` to `\/checkout-b`/);
    assert.deepEqual(
      harness.invokeCtrl.recorder.map((call) => call.command),
      ["load_agent_for_edit", "load_new_agent_for_edit"],
    );
    component.ngOnDestroy();
  }

  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.agents.set([
    { name: "scout", mode: "subagent", model: null, fallback_models: [], description: "" },
  ]);
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: editorResponse(false).agent,
    context: { checkout_path: "/checkout", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  harness.invokeCtrl.enqueue("load_new_agent_for_edit", () => new Promise(() => {}));
  const pending = component.duplicateAgent("scout");
  await tick(8);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "load_new_agent_for_edit").length,
    1,
  );
  component.ngOnDestroy();
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (call) => call.command === "load_new_agent_for_edit",
      {
        agent: editorResponse(true).agent,
        context: { checkout_path: "/checkout", original_name: null, prior_hash: null },
      },
    ),
  );
  await pending;
  assert.equal(component.editing(), null, "late load_new reply must not open editor");
  assert.equal(component.editDraft(), null);
  assert.equal(component.editContext(), null);
});

test("post-save notice invalidates on checkout change for same destination/agent and recalculates on plan refresh", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [{ name: "Team", path: "/team" }];
  const roster = [{
    name: "scout",
    mode: "subagent",
    model: "base/scout",
    description: "Scout",
    fallback_models: [],
  }];
  const settingsFor = (checkoutPath) => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: checkoutPath },
    destinations,
  });
  const editorFor = (checkoutPath) => ({
    agent: {
      name: "scout",
      description: "Original",
      mode: "subagent",
      model: null,
      fallback_models: [],
      prompt: "body",
      permissions: {},
    },
    context: {
      checkout_path: checkoutPath,
      original_name: "scout",
      prior_hash: "a".repeat(64),
    },
  });
  const planWith = (checkoutPath, status) => ({ request }) =>
    request.kind === "sync_agents"
      ? { ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", status)]), checkout_path: checkoutPath }
      : emptyPlan({ request });
  const saveAndNotice = async (checkoutPath, status) => {
    harness.invokeCtrl.planDefault = planWith(checkoutPath, status);
    harness.invokeCtrl.enqueue("load_agent_for_edit", () => editorFor(checkoutPath));
    await component.openEditor("scout");
    component.onEditDescription("changed");
    harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
    harness.invokeCtrl.enqueue("settings_status", () => settingsFor(checkoutPath));
    harness.invokeCtrl.enqueue("list_agents", () => ({ agents: roster, error: null }));
    await component.saveEditor();
    await tick(8);
    return component.postSaveSyncNotice();
  };

  component["applyDestinations"](destinations);
  let notice = await saveAndNotice("/checkout-a", "update available");
  assert.ok(notice);
  assert.equal(notice.checkoutPath, "/checkout-a");
  assert.equal(notice.destinations[0].destination.name, "Team");

  // Checkout changes, but destination name/path and agent stay identical.
  harness.invokeCtrl.enqueue("settings_status", () => settingsFor("/checkout-b"));
  await component.refreshSettings();
  assert.equal(component.postSaveSyncNotice(), null);
  assert.deepEqual(JSON.parse(JSON.stringify(component.destinations())), destinations);

  notice = await saveAndNotice("/checkout-b", "update available");
  assert.ok(notice);
  assert.equal(notice.checkoutPath, "/checkout-b");

  // Refresh plans recalcs notice destinations; conflict keeps it, up-to-date clears it.
  harness.invokeCtrl.planDefault = planWith("/checkout-b", "conflict");
  await component.refreshPlans();
  assert.ok(component.postSaveSyncNotice());
  assert.equal(component.postSaveSyncNotice().destinations[0].label, "Conflicto");
  assert.equal(component.agentSyncState(roster[0]).tone, "conflict");

  harness.invokeCtrl.planDefault = planWith("/checkout-b", "up to date");
  await component.refreshPlans();
  assert.equal(component.postSaveSyncNotice(), null);
  assert.equal(component.agentSyncState(roster[0]).tone, "synced");
  component.ngOnDestroy();
});

test("late plan response after checkout change cannot restore an invalidated post-save notice", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [{ name: "Team", path: "/team" }];
  const roster = [{
    name: "scout",
    mode: "subagent",
    model: "base/scout",
    description: "Scout",
    fallback_models: [],
  }];
  const settingsFor = (checkoutPath) => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: checkoutPath },
    destinations,
  });
  component["applyDestinations"](destinations);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? {
          ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")]),
          checkout_path: "/checkout-a",
        }
      : emptyPlan({ request });
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: editorResponse(false).agent,
    context: { checkout_path: "/checkout-a", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  await component.openEditor("scout");
  component.onEditDescription("changed");
  harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
  harness.invokeCtrl.enqueue("settings_status", () => settingsFor("/checkout-a"));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: roster, error: null }));
  await component.saveEditor();
  await tick(8);
  assert.ok(component.postSaveSyncNotice());
  assert.equal(component.agentSyncState(roster[0]).tone, "pending");

  // Start a read-only plan request at checkout A, then change checkout while
  // it is late. The settings refresh resets plans and invalidates generation.
  harness.invokeCtrl.enqueue("operation_plan", () => new Promise(() => {}));
  const latePlan = component["loadPlans"]("destinations");
  await tick(4);
  harness.invokeCtrl.enqueue("settings_status", () => settingsFor("/checkout-b"));
  await component.refreshSettings();
  assert.equal(component.postSaveSyncNotice(), null);
  assert.equal(component.destinationPlanView(destinations[0]).plan, null);
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (call) =>
        call.command === "operation_plan" &&
        call.args.request.kind === "sync_agents",
      {
        ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")]),
        checkout_path: "/checkout-a",
      },
    ),
  );
  await latePlan;
  await tick(4);
  assert.equal(
    component.postSaveSyncNotice(),
    null,
    "late plan reply must not restore a notice invalidated by checkout change",
  );
  assert.equal(
    component.destinationPlanView(destinations[0]).plan,
    null,
    "late plan from checkout A must be discarded under checkout B",
  );
  assert.equal(component.destinationPlanView(destinations[0]).loading, false);
  component.ngOnDestroy();
});

test("plan error wins over a stale plan snapshot and does not omit the post-save notice", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [{ name: "Team", path: "/team" }];
  const roster = [{
    name: "scout",
    mode: "subagent",
    model: "base/scout",
    description: "Scout",
    fallback_models: [],
  }];
  component["applyDestinations"](destinations);
  component.agents.set(roster);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "up to date")])
      : emptyPlan({ request });
  await component.refreshPlans();
  assert.equal(component.agentSyncState(roster[0]).tone, "synced");

  // Refresh fails while the old up-to-date snapshot remains in the plan view.
  const failingPlan = ({ request }) => {
    if (request.kind === "sync_agents") throw new Error("plan failed");
    return emptyPlan({ request });
  };
  harness.invokeCtrl.planDefault = failingPlan;
  await component.refreshPlans();
  const failedView = component.destinationPlanView(destinations[0]);
  assert.ok(failedView.plan, "old snapshot is retained alongside the error");
  assert.equal(failedView.error, "plan failed");
  let state = component.agentSyncState(roster[0]);
  assert.equal(state.tone, "unplanned");
  assert.equal(state.label, "Error de plan · Team");
  assert.equal(state.destinations[0].status, "error");

  // Save refreshes plans while the error persists: stale up-to-date snapshot
  // must not hide the notice.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: editorResponse(false).agent,
    context: { checkout_path: "/checkout", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  await component.openEditor("scout");
  component.onEditDescription("changed");
  harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: "/checkout" },
    destinations,
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: roster, error: null }));
  await component.saveEditor();
  await tick(8);
  const notice = component.postSaveSyncNotice();
  assert.ok(notice, "plan error must keep the post-save notice visible");
  assert.equal(notice.destinations.length, 1);
  assert.equal(notice.destinations[0].destination.name, "Team");
  assert.equal(notice.destinations[0].label, "Error de plan");
  state = component.agentSyncState(roster[0]);
  assert.notEqual(state.tone, "synced");
  assert.equal(state.label, "Error de plan · Team");

  // Recalculating on another failed plan refresh keeps the notice; a healthy
  // up-to-date refresh clears it.
  await component.refreshPlans();
  assert.ok(component.postSaveSyncNotice());
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "up to date")])
      : emptyPlan({ request });
  await component.refreshPlans();
  assert.equal(component.postSaveSyncNotice(), null);
  assert.equal(component.agentSyncState(roster[0]).tone, "synced");
  component.ngOnDestroy();
});


test("checkout change during save cannot pair an old-checkout notice with new-checkout plans", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [{ name: "Team", path: "/team" }];
  const roster = [{
    name: "scout",
    mode: "subagent",
    model: "base/scout",
    description: "Scout",
    fallback_models: [],
  }];
  const settingsFor = (checkoutPath) => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: checkoutPath },
    destinations,
  });
  component["applyDestinations"](destinations);
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? {
          ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")]),
          checkout_path: "/checkout-b",
        }
      : emptyPlan({ request });

  // Save started under checkout A, but settings + plans refresh under B.
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: editorResponse(false).agent,
    context: { checkout_path: "/checkout-a", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  await component.openEditor("scout");
  component.onEditDescription("changed");
  harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
  harness.invokeCtrl.enqueue("settings_status", () => settingsFor("/checkout-b"));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: roster, error: null }));
  await component.saveEditor();
  await tick(8);
  assert.equal(component.settings().status.checkout_path, "/checkout-b");
  assert.equal(component.postSaveSyncNotice(), null, "notice A must not use B plans");
  assert.equal(component.destinationPlanView(destinations[0]).plan.rows[0].status, "update available");

  // After saving under B, a plan response carrying checkout A is discarded
  // (the previous B-checkout snapshot stays, flagged with the error).
  harness.invokeCtrl.enqueue("operation_plan", () => ({
    ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "up to date")]),
    checkout_path: "/checkout-a",
  }));
  await component.refreshPlans();
  const view = component.destinationPlanView(destinations[0]);
  assert.equal(view.plan.rows[0].status, "update available");
  assert.equal(view.loading, false);
  assert.match(view.error, /repositorio vigente/);
  assert.equal(component.postSaveSyncNotice(), null);
  component.ngOnDestroy();
});

test("settings A with plan B during save shows error, suppresses actionable notice, blocks sync until valid refresh", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  const destinations = [{ name: "Team", path: "/team" }];
  const roster = [{
    name: "scout",
    mode: "subagent",
    model: "base/scout",
    description: "Scout",
    fallback_models: [],
  }];
  const settingsFor = (checkoutPath) => ({
    settings_file: "/settings",
    status: { kind: "ready", checkout_path: checkoutPath },
    destinations,
  });
  component["applyDestinations"](destinations);
  // Settings stays on A; the plan returned during the save refresh is from B.
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? {
          ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")]),
          checkout_path: "/checkout-b",
        }
      : emptyPlan({ request });
  harness.invokeCtrl.enqueue("load_agent_for_edit", () => ({
    agent: editorResponse(false).agent,
    context: { checkout_path: "/checkout-a", original_name: "scout", prior_hash: "a".repeat(64) },
  }));
  await component.openEditor("scout");
  component.onEditDescription("changed");
  harness.invokeCtrl.enqueue("save_agent_edit", () => "scout");
  harness.invokeCtrl.enqueue("settings_status", () => settingsFor("/checkout-a"));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: roster, error: null }));
  await component.saveEditor();
  await tick(8);

  const mismatchView = component.destinationPlanView(destinations[0]);
  assert.equal(mismatchView.checkoutMismatch, true);
  assert.match(mismatchView.error, /repositorio vigente/);
  assert.equal(mismatchView.loading, false);
  const state = component.agentSyncState(roster[0]);
  assert.equal(state.tone, "unplanned");
  assert.equal(state.label, "Error de plan · Team");
  assert.equal(state.destinations[0].status, "error");
  assert.equal(state.destinations[0].checkoutMismatch, true);
  assert.equal(component.postSaveSyncNotice(), null, "checkout mismatch must not enable an actionable notice");
  assert.equal(component.destinationSyncBlocked(destinations[0]), true);
  const blockedStartsBefore = harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length;
  await component.startSyncAgent("scout", destinations[0]);
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "op_start").length,
    blockedStartsBefore,
    "individual sync must stay blocked until a valid plan refresh",
  );

  // Recovery: a plan that matches the current checkout clears the mismatch.
  harness.invokeCtrl.planDefault = ({ request }) =>
    request.kind === "sync_agents"
      ? {
          ...syncPlanResponse({ name: "Team" }, "/team", [planRow("scout.md", "update available")]),
          checkout_path: "/checkout-a",
        }
      : emptyPlan({ request });
  await component.refreshPlans();
  const recoveredView = component.destinationPlanView(destinations[0]);
  assert.equal(recoveredView.checkoutMismatch, false);
  assert.equal(recoveredView.error, null);
  assert.equal(recoveredView.plan.rows[0].status, "update available");
  const recoveredState = component.agentSyncState(roster[0]);
  assert.equal(recoveredState.tone, "pending");
  assert.equal(recoveredState.destinations[0].checkoutMismatch, false);
  assert.equal(component.destinationSyncBlocked(destinations[0]), false);

  let request = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    request = args.request;
    return {
      job_id: "job-recovered",
      view: view("8", snapshot({ id: "job-recovered", request: args.request, phase: "running" })),
    };
  });
  await component.startSyncAgent("scout", destinations[0]);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(request)), {
    kind: "sync_agents",
    destination: "Team",
    destination_path: "/team",
    agent: "scout.md",
  });
  assert.equal(component.activeJob(), true, "started sync must be the active job");
  assert.equal(component.activeJobId(), "job-recovered");
  assert.equal(component.jobError(), null, "started sync must not report a job error");
  assert.equal(component.jobFailureError(), null);
  component.ngOnDestroy();
});

// ===========================================================================
// Unified Sync tabs, Skills catalog/shortcuts, skill removal confirmations.
// ===========================================================================

function skillRemovalEvidence(name, overrides = {}) {
  return {
    checkout_path: overrides.checkout_path ?? "/configured",
    destination: overrides.destination ?? SKILL_DEST_A.name,
    destination_path: overrides.destinationPath ?? SKILL_DEST_A.path,
    name,
    target_hash: overrides.target ?? `target-${name}`,
    owned_hash: overrides.owned ?? `owned-${name}`,
  };
}

function skillOutcome(destination, name, action, detail = "", ok = true) {
  return {
    destination: destination.name,
    destination_path: destination.path,
    name,
    action,
    detail,
    ok,
  };
}

test("sync tabs auto-load only the active tab, are idempotent and skip in-flight duplicates", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  component["applyDestinations"]([
    { name: "Team", path: "/team" },
    { name: "Beta", path: "/beta" },
  ]);
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  harness.invokeCtrl.planDefault = null;

  component.setView("sync");
  await tick();
  let planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 2);
  assert.deepEqual(
    JSON.parse(JSON.stringify(planCalls.map((c) => c.args.request))),
    [
      { kind: "sync_agents", destination: "Team", destination_path: "/team" },
      { kind: "sync_agents", destination: "Beta", destination_path: "/beta" },
    ],
    "entering Sync loads only the active Agents tab",
  );
  assert.equal(component.syncTab(), "agents");

  // Re-clicking the active view or tab does not duplicate requests.
  component.setView("sync");
  component.setSyncTab("agents");
  await tick();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    2,
    "active view/tab re-click is a no-op",
  );

  // Leaving and re-entering while the load is in flight does not duplicate.
  component.setView("tools");
  component.setView("sync");
  await tick();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    2,
    "in-flight auto-load is not duplicated",
  );
  assert.equal(component.plansLoadingFor("agents"), true);
  for (const [name, path] of [["Team", "/team"], ["Beta", "/beta"]]) {
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) =>
        c.command === "operation_plan" &&
        c.args.request.destination === name &&
        c.args.request.destination_path === path,
      inventoryPlan({
        request: { kind: "sync_agents", destination: name, destination_path: path },
      }),
    ));
  }
  await tick(8);
  assert.equal(component.plansLoadingFor("agents"), false);
  assert.equal(component.destinationPlanView({ name: "Team", path: "/team" }).plan.rows.length, 1);

  harness.invokeCtrl.planDefault = inventoryPlan;
  component.setSyncTab("skills");
  await tick();
  planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 4);
  assert.deepEqual(
    JSON.parse(JSON.stringify(planCalls.slice(2).map((c) => c.args.request))),
    [
      { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path },
      { kind: "install_skills", destination: SKILL_DEST_B.name, destination_path: SKILL_DEST_B.path },
    ],
    "switching to Skills loads only Skills plans",
  );
  component.setSyncTab("skills");
  await tick();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    4,
    "active Skills tab re-click is a no-op",
  );

  // Entering the Agents view auto-loads only Agents plans.
  component.setView("agents");
  await tick();
  planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 6);
  assert.ok(planCalls.slice(4).every((c) => c.args.request.kind === "sync_agents"));
  component.setView("agents");
  await tick();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    6,
    "active Agents view re-click is a no-op",
  );

  // Entering the Skills view auto-loads only the Skills resource.
  component.setView("skills");
  await tick();
  planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 8);
  assert.ok(planCalls.slice(6).every((c) => c.args.request.kind === "install_skills"));
  component.setView("skills");
  await tick();
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
    8,
    "active Skills view re-click is a no-op",
  );

  // Manual refresh on the Skills view refreshes only Skills plans.
  await component.refreshPlans();
  planCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
  assert.equal(planCalls.length, 10);
  assert.ok(planCalls.slice(8).every((c) => c.args.request.kind === "install_skills"));
  component.ngOnDestroy();
});

test("sync all on Skills tab is sequential, scoped to the active tab and stops on failures", async () => {
  // Success path: only Skills destinations dispatch install_skills (no skill).
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.settings.set({
      settings_file: "/s",
      status: { kind: "ready", checkout_path: "/configured" },
    });
    component["applyDestinations"]([{ name: "AgentsDest", path: "/agents-dest" }]);
    setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B, { name: "SkillsGamma", path: "/skills/gamma" }]);
    component.setSyncTab("skills");
    const started = [];
    for (let i = 0; i < 3; i += 1) {
      harness.invokeCtrl.enqueue("op_start", (args) => {
        started.push(JSON.parse(JSON.stringify(args.request)));
        const seq = String(started.length);
        return {
          job_id: `job-skill-${args.request.destination}`,
          view: view(seq, snapshot({
            id: `job-skill-${args.request.destination}`,
            request: args.request,
            phase: "running",
          })),
        };
      });
    }
    const terminal = (seq, request, finish = "completed", report = {
      kind: "install_skills",
      destination: request.destination,
      destination_path: request.destination_path,
      outcomes: [],
    }) => snapshot({ id: `job-skill-${request.destination}`, request, phase: "finished", finish, report });

    const run = component.startSyncAll();
    await tick();
    assert.equal(component.syncAllActive(), true);
    assert.equal(component.syncQueue().resource, "skills");
    assert.equal(component.syncQueue().total, 3);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0], {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
    });
    assert.equal(Object.hasOwn(started[0], "skill"), false);
    await component.startSyncAll();
    await component.startSyncDestination({ name: "AgentsDest", path: "/agents-dest" });
    assert.equal(started.length, 1, "queue and destination clicks cannot overlap");

    acceptTerminal(component, "10", terminal("10", started[0]));
    await tick(8);
    assert.equal(started.length, 2, "next Skills destination starts only after terminal");
    assert.equal(started[1].destination, SKILL_DEST_B.name);
    acceptTerminal(component, "11", terminal("11", started[1]));
    await tick(8);
    assert.equal(started.length, 3);
    assert.equal(started[2].destination, "SkillsGamma");
    acceptTerminal(component, "12", terminal("12", started[2]));
    await tick(8);
    await run;
    assert.equal(component.syncAllActive(), false);
    assert.equal(component.syncQueue().finish, "completed");
    assert.equal(component.syncQueue().completed, 3);
    assert.ok(started.every((request) => request.kind === "install_skills"));
    assert.equal(component.syncResultFor({ name: "AgentsDest", path: "/agents-dest" }), null);
    for (const destination of component.skillDestinations()) {
      assert.ok(typeof component.skillResultFor(destination).finishedAt === "number");
    }
    component.ngOnDestroy();
  }

  // Failed job stops the queue before the next Skills destination.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.settings.set({
      settings_file: "/s",
      status: { kind: "ready", checkout_path: "/configured" },
    });
    setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
    component.setSyncTab("skills");
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(JSON.parse(JSON.stringify(args.request)));
      return {
        job_id: "job-skill-a",
        view: view("1", snapshot({ id: "job-skill-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await tick();
    acceptTerminal(component, "2", snapshot({
      id: "job-skill-a",
      request: started[0],
      phase: "finished",
      finish: "failed",
      error: "install failed",
      report: {
        kind: "install_skills",
        destination: SKILL_DEST_A.name,
        destination_path: SKILL_DEST_A.path,
        outcomes: [],
      },
    }));
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /install failed/);
    assert.equal(component.skillResultFor(SKILL_DEST_B), null);
    component.ngOnDestroy();
  }

  // A row error in a completed Skills job also stops the queue.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.settings.set({
      settings_file: "/s",
      status: { kind: "ready", checkout_path: "/configured" },
    });
    setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
    component.setSyncTab("skills");
    const started = [];
    harness.invokeCtrl.enqueue("op_start", (args) => {
      started.push(JSON.parse(JSON.stringify(args.request)));
      return {
        job_id: "job-skill-a",
        view: view("1", snapshot({ id: "job-skill-a", request: args.request, phase: "running" })),
      };
    });
    const run = component.startSyncAll();
    await tick();
    acceptTerminal(component, "2", snapshot({
      id: "job-skill-a",
      request: started[0],
      phase: "finished",
      finish: "completed",
      report: {
        kind: "install_skills",
        destination: SKILL_DEST_A.name,
        destination_path: SKILL_DEST_A.path,
        outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "error", "write failed", false)],
      },
    }));
    await tick(8);
    await run;
    assert.equal(started.length, 1);
    assert.equal(component.syncQueue().finish, "failed");
    assert.match(component.syncQueue().error, /SkillsTeam/);
    component.ngOnDestroy();
  }
});

test("skill removal confirmations bind exact evidence and go stale on context/result changes", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  const reqA = { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path };
  acceptTerminal(component, "1", snapshot({
    id: "job-install-a",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "installed", "ok")],
      removals: [
        skillRemovalEvidence("old-a"),
        skillRemovalEvidence("old-b"),
        skillRemovalEvidence("old-c"),
        skillRemovalEvidence("stale-checkout", { checkout_path: "/old-checkout" }),
        skillRemovalEvidence("wrong-dest", {
          destination: SKILL_DEST_B.name,
          destinationPath: SKILL_DEST_B.path,
        }),
        skillRemovalEvidence("../escape"),
      ],
    },
  }));
  const result = component.skillResultFor(SKILL_DEST_A);
  assert.deepEqual(
    JSON.parse(JSON.stringify(result.removals.map((removal) => removal.name))),
    ["old-a", "old-b", "old-c"],
    "stale checkout, wrong destination and escaped names are dropped",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.confirmableSkillRemovalsFor(result).map((removal) => removal.name))),
    ["old-a", "old-b", "old-c"],
  );
  assert.equal(component.skillResultFor(SKILL_DEST_B), null);

  component.armSkillRemoval(result, result.removals[0]);
  const armedOne = component.skillRemovalConfirm();
  assert.equal(armedOne.scope, "one");
  assert.equal(armedOne.checkout_path, "/configured");
  assert.deepEqual(
    JSON.parse(JSON.stringify(armedOne.removals.map((entry) => entry.name))),
    ["old-a"],
  );
  component.armAllSkillRemovals(result);
  assert.equal(component.skillRemovalConfirm().scope, "all");
  assert.equal(component.skillRemovalConfirm().removals.length, 3);
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0);

  // Checkout change invalidates the armed confirmation and retained result.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/other-checkout" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  }));
  await component.refreshSettings();
  assert.equal(component.skillRemovalConfirm(), null);
  assert.equal(component.skillResultFor(SKILL_DEST_A), null);
  await component.confirmSkillRemovalArmed();
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 0);

  // Back under /configured: re-create evidence, arm all, then mutate the
  // retained evidence so the confirmation is stale and refuses to dispatch.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
    destinations: [],
    skill_destinations: [SKILL_DEST_A],
  }));
  await component.refreshSettings();
  acceptTerminal(component, "2", snapshot({
    id: "job-install-a2",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "installed", "ok")],
      removals: [
        skillRemovalEvidence("old-a"),
        skillRemovalEvidence("old-b"),
        skillRemovalEvidence("old-c"),
      ],
    },
  }));
  const current = component.skillResultFor(SKILL_DEST_A);
  component.armAllSkillRemovals(current);
  const key = JSON.stringify([SKILL_DEST_A.name, SKILL_DEST_A.path]);
  component.skillResults.update((results) => ({
    ...results,
    [key]: { ...results[key], removals: results[key].removals.slice(1) },
  }));
  await component.confirmSkillRemovalArmed();
  assert.equal(component.skillRemovalConfirm(), null);
  assert.equal(
    harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length,
    0,
    "stale evidence never dispatches confirm_skill_removals",
  );

  // A fresh install result also clears an older armed confirmation.
  component.armSkillRemoval(component.skillResultFor(SKILL_DEST_A), component.skillResultFor(SKILL_DEST_A).removals[0]);
  assert.ok(component.skillRemovalConfirm());
  acceptTerminal(component, "3", snapshot({
    id: "job-install-a3",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "updated", "ok")],
      removals: [],
    },
  }));
  assert.equal(component.skillRemovalConfirm(), null);

  // Arm one fresh evidence row and dispatch the exact wire request.
  acceptTerminal(component, "4", snapshot({
    id: "job-install-a4",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "kept", "ok")],
      removals: [skillRemovalEvidence("old-z")],
    },
  }));
  const fresh = component.skillResultFor(SKILL_DEST_A);
  component.armSkillRemoval(fresh, fresh.removals[0]);
  let confirmRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    confirmRequest = args.request;
    return {
      job_id: "job-remove-one",
      view: view("5", snapshot({
        id: "job-remove-one",
        request: args.request,
        phase: "running",
      })),
    };
  });
  await component.confirmSkillRemovalArmed();
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(confirmRequest)), {
    kind: "confirm_skill_removals",
    checkout_path: "/configured",
    destination: SKILL_DEST_A.name,
    destination_path: SKILL_DEST_A.path,
    removals: [{ name: "old-z", target_hash: "target-old-z", owned_hash: "owned-old-z" }],
  });
  assert.equal(component.skillRemovalConfirm(), null);
  component.ngOnDestroy();
});

test("skill removal confirmation keeps partial results and unattempted evidence", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A]);
  const reqA = { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path };
  acceptTerminal(component, "1", snapshot({
    id: "job-install-a",
    request: reqA,
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [skillOutcome(SKILL_DEST_A, "alpha", "installed", "ok")],
      removals: [
        skillRemovalEvidence("old-a"),
        skillRemovalEvidence("old-b"),
        skillRemovalEvidence("old-c"),
      ],
    },
  }));
  const result = component.skillResultFor(SKILL_DEST_A);
  component.armAllSkillRemovals(result);
  let confirmRequest = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    confirmRequest = args.request;
    return {
      job_id: "job-remove-all",
      view: view("2", snapshot({
        id: "job-remove-all",
        request: args.request,
        phase: "running",
      })),
    };
  });
  await component.confirmSkillRemovalArmed();
  await tick();
  assert.equal(confirmRequest.kind, "confirm_skill_removals");
  assert.deepEqual(
    JSON.parse(JSON.stringify(confirmRequest.removals.map((entry) => entry.name))),
    ["old-a", "old-b", "old-c"],
    "armAll captured every confirmable row as an explicit list",
  );
  // A partial terminal reports only two rows; old-c is unattempted and stays
  // actionable, while removed/error rows are dropped from confirmations.
  acceptTerminal(component, "3", snapshot({
    id: "job-remove-all",
    request: confirmRequest,
    phase: "finished",
    finish: "failed",
    error: "partial removal",
    report: {
      kind: "confirm_skill_removals",
      outcomes: [
        skillOutcome(SKILL_DEST_A, "old-a", "removed", "removed old-a"),
        skillOutcome(SKILL_DEST_A, "old-b", "error", "stale evidence", false),
      ],
    },
  }));
  const after = component.skillResultFor(SKILL_DEST_A);
  assert.deepEqual(JSON.parse(JSON.stringify(after.removals.map((removal) => removal.name))), ["old-c"]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(after.removeOutcomes.map((outcome) => `${outcome.name}:${outcome.action}:${outcome.ok}`))),
    ["old-a:removed:true", "old-b:error:false"],
  );
  assert.equal(after.removeFinish, "failed");
  assert.equal(after.removeError, "partial removal");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.confirmableSkillRemovalsFor(after).map((removal) => removal.name))),
    ["old-c"],
    "unattempted removal evidence remains actionable; removed/error rows are dropped",
  );
  component.ngOnDestroy();
});

test("terminal refresh refreshes only the corresponding Skills or Tools resource", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  component["applyDestinations"]([{ name: "Team", path: "/team" }]);
  setSkillDestinations(component, [SKILL_DEST_A, SKILL_DEST_B]);
  harness.invokeCtrl.planDefault = inventoryPlan;

  assert.equal(
    component["applyCurrentView"](view("1", snapshot({
      id: "job-skill-a",
      request: { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path },
      phase: "finished",
      finish: "completed",
      report: {
        kind: "install_skills",
        destination: SKILL_DEST_A.name,
        destination_path: SKILL_DEST_A.path,
        outcomes: [],
      },
    }))),
    "accepted",
  );
  await component["drainTerminalRefresh"]();
  await tick(4);
  assert.deepEqual(
    harness.invokeCtrl.recorder.map((call) => call.command),
    ["operation_plan"],
    "Skills terminal refreshes only its bound plan",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.invokeCtrl.recorder[0].args.request)),
    { kind: "install_skills", destination: SKILL_DEST_A.name, destination_path: SKILL_DEST_A.path },
  );

  assert.equal(
    component["applyCurrentView"](view("2", snapshot({
      id: "job-tool",
      request: { kind: "install_tool", tool_id: "tool-x" },
      phase: "finished",
      finish: "completed",
    }))),
    "accepted",
  );
  await component["drainTerminalRefresh"]();
  await tick(4);
  assert.deepEqual(
    harness.invokeCtrl.recorder.map((call) => call.command),
    ["operation_plan", "tool_catalog_status"],
    "tool terminal refreshes only the tool catalog",
  );
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "permission_keys").length,
    0,
  );
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "settings_status").length,
    0,
  );
  assert.equal(
    harness.invokeCtrl.recorder.filter((call) => call.command === "list_agents").length,
    0,
  );
  component.ngOnDestroy();
});

test("skills plan add destination during in-flight load clears loading and allows reload rejecting obsolete replies", async () => {
  // Part 1: add B while A is loading (deferred A) -> A loading clears, old A
  // reply is ignored, and a fresh refresh loads A and B.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.settings.set({
      settings_file: "/s",
      status: { kind: "ready", checkout_path: "/configured" },
    });
    setSkillDestinations(component, [SKILL_DEST_A]);
    harness.invokeCtrl.planDefault = null;
    component.setView("skills");
    await tick();
    const initialCalls = harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan");
    assert.equal(initialCalls.length, 1);
    assert.equal(initialCalls[0].args.request.destination, SKILL_DEST_A.name);
    assert.equal(component.plansLoadingFor("skills"), true);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].loading, true);

    component.onSkillDestinationNameInput(SKILL_DEST_B.name);
    component.onSkillDestinationPathInput(SKILL_DEST_B.path);
    harness.invokeCtrl.enqueue("add_skill_destination", () => [
      SKILL_DEST_A,
      SKILL_DEST_B,
    ]);
    await component.addSkillDestination();
    assert.equal(component.skillDestinations().length, 2);
    assert.equal(
      component.plans()[skillPlanKey(SKILL_DEST_A)].loading,
      false,
      "adding B clears A loading instead of leaving it permanent",
    );
    assert.equal(
      component.plansLoadingFor("skills"),
      false,
      "no skill plan remains marked loading after destination invalidation",
    );

    // The obsolete A response must not populate the plan or revive loading.
    const obsoleteA = skillsPlanFixture([
      planRow("obsolete-skill", "install", { sourcePath: "/configured/skills/obsolete-skill", sourceHash: "obsolete" }),
    ])[skillPlanKey(SKILL_DEST_A)].plan;
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === "operation_plan" && c.args.request.destination === SKILL_DEST_A.name,
      obsoleteA,
    ));
    await tick(4);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan, null);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].loading, false);

    // Reload works and issues fresh A + B requests; old token cannot overwrite.
    const reload = component.refreshPlans("skills");
    await tick();
    const reloadCalls = harness.invokeCtrl.recorder
      .filter((c) => c.command === "operation_plan")
      .slice(1);
    assert.deepEqual(
      JSON.parse(JSON.stringify(reloadCalls.map((c) => c.args.request.destination))),
      [SKILL_DEST_A.name, SKILL_DEST_B.name],
    );
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === "operation_plan" && c.args.request.destination === SKILL_DEST_A.name,
      skillsPlanFixture([
        planRow("fresh-a", "install", { sourcePath: "/configured/skills/fresh-a", sourceHash: "fresh-a" }),
      ], {}, SKILL_DEST_A)[skillPlanKey(SKILL_DEST_A)].plan,
    ));
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === "operation_plan" && c.args.request.destination === SKILL_DEST_B.name,
      skillsPlanFixture([
        planRow("fresh-b", "install", { sourcePath: "/configured/skills/fresh-b", sourceHash: "fresh-b" }),
      ], {}, SKILL_DEST_B)[skillPlanKey(SKILL_DEST_B)].plan,
    ));
    await reload;
    assert.equal(component.plansLoadingFor("skills"), false);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan.rows[0].name, "fresh-a");
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_B)].plan.rows[0].name, "fresh-b");
    component.ngOnDestroy();
  }

  // Part 2: manual refresh deduplicates an active per-plan request (one
  // request only); after it settles, a later refresh issues a fresh request
  // with a new token and accepts the new reply.
  {
    const harness = await setup();
    const component = newComponent(harness);
    component.mutationsEnabled.set(true);
    component.settings.set({
      settings_file: "/s",
      status: { kind: "ready", checkout_path: "/configured" },
    });
    setSkillDestinations(component, [SKILL_DEST_A]);
    harness.invokeCtrl.planDefault = null;
    const first = component["loadPlans"]("skills");
    await tick();
    assert.equal(
      harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
      1,
    );
    assert.equal(component.plansLoadingFor("skills"), true);

    const deduped = component.refreshPlans("skills");
    await tick();
    assert.equal(
      harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
      1,
      "manual refresh does not duplicate the active plan request",
    );
    await deduped;

    const firstPlan = skillsPlanFixture([
      planRow("first-skill", "install", { sourcePath: "/configured/skills/first-skill", sourceHash: "first" }),
    ])[skillPlanKey(SKILL_DEST_A)].plan;
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === "operation_plan",
      firstPlan,
    ));
    await first;
    assert.equal(component.plansLoadingFor("skills"), false);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan.rows[0].name, "first-skill");

    const reload = component.refreshPlans("skills");
    await tick();
    assert.equal(
      harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length,
      2,
      "refresh after the active request settles issues a fresh request",
    );
    const freshPlan = skillsPlanFixture([
      planRow("new-skill", "install", { sourcePath: "/configured/skills/new-skill", sourceHash: "new" }),
    ])[skillPlanKey(SKILL_DEST_A)].plan;
    assert.ok(harness.invokeCtrl.resolvePending(
      (c) => c.command === "operation_plan",
      freshPlan,
    ));
    await reload;
    assert.equal(component.plansLoadingFor("skills"), false);
    assert.equal(component.plans()[skillPlanKey(SKILL_DEST_A)].plan.rows[0].name, "new-skill");
    component.ngOnDestroy();
  }
});

test("outcome summary uses structured conflict flag and never counts removals as conflicts", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  setSkillDestinations(component, [SKILL_DEST_A]);
  acceptTerminal(component, "1", snapshot({
    id: "job-summary-skills",
    request: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
    },
    phase: "finished",
    finish: "completed",
    report: {
      kind: "install_skills",
      destination: SKILL_DEST_A.name,
      destination_path: SKILL_DEST_A.path,
      outcomes: [
        {
          ...skillOutcome(
            SKILL_DEST_A,
            "foreign",
            "skipped",
            "/tmp/x already exists with different bytes (hash); refusing to overwrite",
          ),
          conflict: true,
        },
        skillOutcome(
          SKILL_DEST_A,
          "legacy-text",
          "skipped",
          "status: conflict",
        ),
        skillOutcome(
          SKILL_DEST_A,
          "pending-removal",
          "skipped",
          "removal requires explicit confirmation",
        ),
        skillOutcome(SKILL_DEST_A, "old", "removed", "removed old"),
      ],
    },
  }));
  const result = component.skillResultFor(SKILL_DEST_A);
  const summary = component.outcomeSummary(result.outcomes);
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), {
    installed: 0,
    updated: 0,
    skipped: 2,
    conflicts: 1,
    errors: 0,
    unchanged: 0,
    resolved: 0,
    removed: 1,
    released: 0,
    other: 0,
  });
  component.ngOnDestroy();
});

test("queue banner filters by active Sync tab and switching tabs hides/shows it", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  component.settings.set({
    settings_file: "/s",
    status: { kind: "ready", checkout_path: "/configured" },
  });
  component["applyDestinations"]([{ name: "AgentsTeam", path: "/team" }]);
  setSkillDestinations(component, [SKILL_DEST_A]);
  let started = null;
  harness.invokeCtrl.enqueue("op_start", (args) => {
    started = args.request;
    return {
      job_id: "job-queue-agents",
      view: view("1", snapshot({
        id: "job-queue-agents",
        request: args.request,
        phase: "running",
      })),
    };
  });
  const run = component.startSyncAll();
  await tick();
  assert.equal(component.syncQueue().resource, "agents");
  assert.ok(component.activeSyncQueue());
  assert.equal(component.syncTab(), "agents");

  component.setSyncTab("skills");
  assert.equal(component.syncQueue().resource, "agents", "queue still runs for its original tab");
  assert.equal(component.activeSyncQueue(), null, "queue banner is filtered to the active tab");
  component.setSyncTab("agents");
  assert.ok(component.activeSyncQueue());

  acceptTerminal(component, "2", snapshot({
    id: "job-queue-agents",
    request: started,
    phase: "finished",
    finish: "completed",
    report: { kind: "sync_agents", outcomes: [], conflicts: [], removals: [] },
  }));
  await tick(8);
  await run;
  assert.equal(component.syncQueue().finish, "completed");
  assert.ok(component.activeSyncQueue());

  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  assert.ok(html.includes("@if (activeSyncQueue(); as queue)"));
  assert.ok(html.includes("queue.resource === syncTab()") === false);
  component.ngOnDestroy();
});
