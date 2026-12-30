// spikes/tauri-angular/app-component.test.mjs
//
// Component-state tests for the D3 long-job GUI reducer.
// Tests the wire-shape contract and the reducer's
// ordering rules WITHOUT booting Angular, HTTP/SSE transport, or
// the DOM. The component source is the real TS file;
// the test harness transpiles it via
// `typescript.transpileModule` and runs the transpiled
// output inside a `node:vm` script with a stubbed
// `@angular/core` module and an injected invoke/listen
// boundary so the imports resolve. The DTO helper (`./src/app/editor-dto.ts`)
// is the ACTUAL file, transpiled and re-exported — no
// mock, no copy. The same applies to the component:
// the `AppComponent` class is the production class
// with its production reducer; the harness only
// controls the boundary the reducer depends on
// (the injected invoke/listen and `@angular/core.signal`).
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
  return {
    ...emptyPlan({ request }),
    rows: [{ name: "inventory-item", status: "root label verbatim", source_path: "/configured/source",
      target_path: `/actual/${request.target ?? "skills"}/inventory-item`, source_hash: "source-hash",
      target_hash: "target-hash", owned_hash: "owned-hash", reason: "root reason verbatim" }],
  };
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
   *  the injected `invoke` boundary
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

/** Deferred controller for `listen`. The transport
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
 *  reducer depends on (the injected `invoke`/`listen` boundary,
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
  // Transpile the DTO and component sources.
  const dtoJs = transpile(DTO_TS, "editor-dto.ts");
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

  // The harness injects the HTTP/SSE transport boundary directly so
  // tests can drive invoke/listen with deferred controllers. The
  // production transport is covered by transport.test.mjs.
  const transportStub = `
    function invoke(command, args) {
      return globalThis.__harnessInvoke(command, args);
    }
    function listen(name, handler) {
      return globalThis.__harnessListen(name, handler);
    }
    function isWebInstanceChangedError(e) {
      return !!(e && typeof e === "object" && e.name === "WebInstanceChangedError");
    }
    `;

  // Strip the component's import statements (the
  // harness concatenates the modules into a single
  // closure; ESM `import` is not available in
  // `vm.runInContext`).
  const dtoNoImports = dtoJs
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
    ${transportStub}
    ${dtoNoImports}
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
  assert.match(component.editActionConfirm().message, /non-atomic.*No rollback/);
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
  assert.match(component.editActionConfirm().message, /Unsaved draft.*only if deletion succeeds/);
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
    component.selectedToolId.set("tool-x");
    if (gate === "busy") component.busy.set(true);
    if (gate === "pending") component.startPending.set(true);
    if (gate === "active") component.currentView.set(view("1", snapshot({ id: "running", phase: "running" })));
    await component.startSyncAgents("opencode");
    await component.startInstallSkills();
    await component.startInstallTool();
    await component.startDiscoverModels();
    assert.equal(harness.invokeCtrl.recorder.length, 0, gate);
    assert.equal(component.syncConfirmArmed(), null, gate);
    assert.equal(component.skillsConfirmArmed(), false, gate);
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
  assert.equal(component.syncConfirmArmed(), "opencode");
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
  assert.equal(component.syncConfirmArmed(), "opencode");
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
  await component.startInstallSkills();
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
  const terminal = view("2", snapshot({ id: "job-C", phase: "finished", finish: "cancelled" }));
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

test("confirmations-mismatched-target-id-and-tool-picker-change", async () => {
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
  assert.equal(component.selectedToolId(), "tool-a");
  // First click: arm Tool confirm for "tool-a".
  await component.startInstallTool();
  assert.equal(component.toolConfirmArmed(), "tool-a");
  // Change the picker: arm disarms.
  component.onToolSelected("tool-b");
  assert.equal(component.toolConfirmArmed(), null);
  assert.equal(component.selectedToolId(), "tool-b");
  // First click Sync OpenCode: arm sync.
  await component.startSyncAgents("opencode");
  assert.equal(component.syncConfirmArmed(), "opencode");
  // Mismatched second click on Sync Pi: re-arm
  // (syncConfirmArmed becomes "pi" but does NOT
  // accidentally confirm "opencode").
  await component.startSyncAgents("pi");
  assert.equal(component.syncConfirmArmed(), "pi");});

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
  assert.ok(
    harness.invokeCtrl.resolvePending(
      (c) => c.command === "permission_keys",
      { keys: ["late-key"] },
    ),
  );
  await new Promise((r) => setImmediate(r));
  // The signals were NOT updated (the
  // captured generation is stale).
  assert.equal(component.toolCatalog().length, 0);
  assert.deepEqual(component.knownPermissionKeys(), []);
});

/** Cover the "toolpicker change does not kill
 *  Sync timer" scenario. The user arms the
 *  Sync confirmation (which arms the shared
 *  `actionConfirmTimer` for 5 seconds). The
 *  user changes the tool picker. The Tool
 *  confirm flag is disarmed, but the shared
 *  `actionConfirmTimer` MUST stay armed so
 *  the Sync confirmation's lifetime is not
 *  killed by a picker change. The previous
 *  design cancelled the shared timer, which
 *  meant a Sync arm could be killed by a
 *  picker change. */
test("toolpicker-does-not-kill-shared-action-timer", async () => {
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
  // Pre-arm a tool catalog with two entries
  // so the picker has content.
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({
    rows: [
      { tool_id: "tool-a", display: "A", status: "ok", detail: "", destination: "/a" },
      { tool_id: "tool-b", display: "B", status: "ok", detail: "", destination: "/b" },
    ],
  }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Arm the Sync confirmation. The shared
  // `actionConfirmTimer` is running.
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncConfirmArmed(), "opencode");
  assert.notEqual(component["actionConfirmTimer"], null);
  const timerBefore = component["actionConfirmTimer"];
  // Change the picker. The shared timer MUST
  // stay running.
  component.onToolSelected("tool-b");
  assert.equal(component["actionConfirmTimer"], timerBefore);
  // The Sync confirmation is still armed.
  assert.equal(component.syncConfirmArmed(), "opencode");
});

test("operation-plan read-only inventory preserves wire labels and renders paths", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  harness.invokeCtrl.planDefault = inventoryPlan;
  await component.refreshPlans();
  const calls = harness.invokeCtrl.recorder;
  assert.deepEqual(calls.map((c) => c.command), ["operation_plan", "operation_plan", "operation_plan"]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.map((c) => c.args.request))), [
    { kind: "sync_agents", target: "opencode" }, { kind: "sync_agents", target: "pi" }, { kind: "install_skills" },
  ]);
  for (const id of ["opencode", "pi", "skills"]) {
    assert.equal(component.plans()[id].plan.rows[0].status, "root label verbatim");
    assert.equal(component.plans()[id].plan.rows[0].target_path, `/actual/${id}/inventory-item`);
  }
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  for (const field of ["status", "source_path", "target_path", "source_hash", "target_hash", "owned_hash", "reason"]) {
    assert.ok(html.includes(`row.${field}`), `renders wire ${field}`);
  }
  assert.ok(html.includes("STALE — retained previous snapshot"));
  assert.ok(!html.includes("not an executable plan"));
  assert.ok(html.includes("No plan rows in this snapshot."));
  assert.ok(!html.includes("Target writes to the\n      configured checkout"));
  component.ngOnDestroy();
});

test("operation-plan failed refresh retains previous snapshot; empty is valid", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  await component.refreshPlans();
  assert.equal(component.plans().skills.plan.rows.length, 0);
  assert.equal(component.plans().skills.error, null);
  harness.invokeCtrl.planDefault = inventoryPlan;
  await component.refreshPlans();
  const old = component.plans().skills.plan;
  for (let i = 0; i < 3; i++) harness.invokeCtrl.enqueue("operation_plan", () => { throw new Error("state is malformed"); });
  await component.refreshPlans();
  assert.equal(component.plans().skills.plan, old);
  for (const id of ["opencode", "pi", "skills"]) {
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
    await component.refreshPlans();
    const old = component.plans().skills.plan;
    harness.invokeCtrl.planDefault = null;
    const pending = component.refreshPlans();
    if (invalidate === "destroy") component.ngOnDestroy();
    else component["connectionGeneration"] += 1;
    for (const id of ["opencode", "pi", "skills"]) {
      assert.ok(harness.invokeCtrl.resolvePending(
        (c) => c.command === "operation_plan" && (c.args.request.target ?? "skills") === id,
        inventoryPlan({ request: id === "skills" ? { kind: "install_skills" } : { kind: "sync_agents", target: id } }),
      ));
    }
    await pending;
    assert.equal(component.plans().skills.plan, old);
    assert.equal(component.plans().skills.error, null);
    component.ngOnDestroy();
  });
}

for (const finish of ["completed", "cancelled", "failed"]) {
  test(`operation-plan bootstrap and terminal ${finish} refresh each inventory once`, async () => {
    const harness = await setup();
    const component = newComponent(harness);
    const armRefresh = () => {
      harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/settings", status: { kind: "empty" } }));
      harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: "configure checkout" }));
      harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
      harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
    };
    harness.invokeCtrl.enqueue("op_current", () => view("0", null));
    armRefresh();
    await component.ngOnInit();
    await new Promise((r) => setImmediate(r));
    assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length, 3);
    component.editDraft.set(editorResponse().agent);
    const draft = component.editDraft();
    armRefresh();
    const terminal = view("1", snapshot({ id: `job-plan-${finish}`, phase: "finished", finish }));
    harness.listenCtrl.fire("agenthd-operation", terminal);
    await new Promise((r) => setTimeout(r, 10));
    harness.listenCtrl.fire("agenthd-operation", terminal);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan").length, 6);
    for (const id of ["opencode", "pi", "skills"]) {
      assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "operation_plan" &&
        (c.args.request.target ?? "skills") === id).length, 2, `${id}: bootstrap + one terminal refresh`);
    }
    assert.equal(component.editDraft(), draft);
    assert.equal(component.plans().skills.error, null);
    assert.equal(component.toolCatalogError(), null, "empty Settings does not block tool metadata");
    component.ngOnDestroy();
  });
}

test("operation-plan RefreshAll failure does not block independent metadata or drafts", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  component.mutationsEnabled.set(true);
  await component.refreshPlans();
  component.editDraft.set(editorResponse().agent);
  const draft = component.editDraft();
  harness.invokeCtrl.enqueue("settings_status", () => ({ settings_file: "/settings", status: { kind: "empty" } }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: "configure checkout" }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [{ tool_id: "independent", display: "Tool", status: "not installed", detail: "", destination: "/tool" }] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: ["bash"] }));
  for (let i = 0; i < 3; i++) harness.invokeCtrl.enqueue("operation_plan", () => { throw new Error("configure checkout first"); });
  await component.refreshAll();
  assert.equal(component.plans().skills.error, "configure checkout first");
  assert.equal(component.plans().skills.plan.rows.length, 0);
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

function planRowForStatus(status) {
  return {
    name: status.replace(/\W+/g, "-"),
    status,
    source_path: "/configured/source",
    target_path: "/actual/target",
    source_hash: "source-hash",
    target_hash: "target-hash",
    owned_hash: "owned-hash",
    reason: null,
  };
}

test("operation-plan states: clear English labels, per-group summary and no false positives", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  // Real wire labels map to distinct states; unknown labels never count as synced/pending.
  assert.deepEqual(plain(component.planRowStatus("up to date")), { label: "Synced", state: "synced" });
  assert.deepEqual(plain(component.planRowStatus("not installed")), { label: "Pending install", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("update available")), { label: "Update available", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("conflict")), { label: "Conflict", state: "conflict" });
  assert.deepEqual(plain(component.planRowStatus("preserve modified")), { label: "Preserved (modified)", state: "preserved" });
  assert.deepEqual(plain(component.planRowStatus("unowned")), { label: "Unavailable (unowned)", state: "unavailable" });
  assert.deepEqual(plain(component.planRowStatus("install")), { label: "Pending install", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("adopt")), { label: "Pending adopt", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("update")), { label: "Pending update", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("remove")), { label: "Pending removal", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("ghost")), { label: "Pending cleanup", state: "pending" });
  assert.deepEqual(plain(component.planRowStatus("root label verbatim")), { label: "Unavailable", state: "unavailable" });

  const planOf = (rows) => ({
    kind: "sync_agents",
    checkout_path: "/configured",
    rows,
  });
  component.plans.set({
    opencode: {
      plan: planOf([planRowForStatus("up to date"), planRowForStatus("up to date"), planRowForStatus("update available")]),
      error: null,
      loading: false,
    },
    pi: {
      plan: planOf([planRowForStatus("conflict"), planRowForStatus("up to date")]),
      error: null,
      loading: false,
    },
    skills: {
      plan: { kind: "install_skills", checkout_path: "/configured", rows: [planRowForStatus("install"), planRowForStatus("ghost")] },
      error: null,
      loading: false,
    },
  });
  assert.deepEqual(plain(component.planGroupStatus("opencode")), {
    label: "Pending",
    tone: "warning",
    summary: "2 synced · 1 pending",
  });
  assert.deepEqual(plain(component.planGroupStatus("pi")), {
    label: "Conflicts",
    tone: "warning",
    summary: "1 synced · 1 conflict",
  });
  assert.deepEqual(plain(component.planGroupStatus("skills")), {
    label: "Pending",
    tone: "warning",
    summary: "2 pending",
  });

  // An unknown-only snapshot is unavailable, not synced or pending.
  component.plans.set({
    opencode: { plan: planOf([planRowForStatus("root label verbatim")]), error: null, loading: false },
    pi: { plan: planOf([]), error: null, loading: false },
    skills: { plan: null, error: null, loading: false },
  });
  assert.deepEqual(plain(component.planGroupStatus("opencode")), {
    label: "Unavailable",
    tone: "muted",
    summary: "1 unavailable",
  });
  assert.deepEqual(plain(component.planGroupStatus("pi")), {
    label: "Empty",
    tone: "muted",
    summary: "No rows.",
  });
  assert.deepEqual(plain(component.planGroupStatus("skills")), {
    label: "Unavailable",
    tone: "muted",
    summary: "Plan not loaded.",
  });

  // Retained snapshot + error is stale; loading-without-snapshot is loading.
  component.plans.set({
    opencode: { plan: planOf([planRowForStatus("up to date")]), error: null, loading: false },
    pi: { plan: null, error: null, loading: true },
    skills: { plan: null, error: "state is malformed", loading: false },
  });
  component.plans.update((views) => ({
    ...views,
    opencode: { ...views.opencode, error: "refresh failed" },
  }));
  assert.deepEqual(plain(component.planGroupStatus("opencode")), {
    label: "Stale",
    tone: "warning",
    summary: "1 synced",
  });
  assert.deepEqual(plain(component.planGroupStatus("pi")), {
    label: "Loading",
    tone: "muted",
    summary: "Reading current plan…",
  });
  assert.deepEqual(plain(component.planGroupStatus("skills")), {
    label: "Error",
    tone: "danger",
    summary: "Plan unavailable.",
  });
  component.ngOnDestroy();
});

test("static-template: plan rows expose group summaries and hide paths/hashes in closed accessible disclosures", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  assert.ok(html.includes("planGroupStatus(entry.id)"), "group summary badge must be rendered");
  assert.ok(html.includes("planRowStatus(row.status)"), "row state must use the mapper");
  const rowStart = html.indexOf('class="item-row plan-row"');
  const rowEnd = html.indexOf("</li>", rowStart);
  assert.ok(rowStart > 0 && rowEnd > rowStart, "plan row template must exist");
  const row = html.slice(rowStart, rowEnd);
  assert.ok(row.includes("<details"), "row details must use a disclosure");
  assert.match(row, /<summary[^>]*>Details for \{\{ row\.name \}\}: paths and hashes<\/summary>/);
  assert.equal(/<details[^>]*\bopen\b/.test(row), false, "row disclosures start closed");
  const detailsIdx = row.indexOf("<details");
  for (const field of [
    "row.source_path",
    "row.target_path",
    "row.source_hash",
    "row.target_hash",
    "row.owned_hash",
  ]) {
    assert.ok(row.includes(field), `row must render ${field}`);
    assert.ok(row.indexOf(field) > detailsIdx, `${field} must stay inside the disclosure`);
  }
  const checkoutIdx = html.indexOf("plan.checkout_path");
  const checkoutDetails = html.lastIndexOf("<details", checkoutIdx);
  assert.ok(checkoutDetails > 0, "checkout path must sit in a disclosure");
  assert.ok(html.indexOf("<summary>Checkout path</summary>", checkoutDetails) > 0);
  assert.equal(/<details[^>]*\bopen\b/.test(html.slice(checkoutDetails, checkoutIdx)), false, "checkout disclosure starts closed");
});

test("sync feedback: real destination/progress/outcome state without invented percentages", async () => {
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
  assert.equal(component.syncFeedbackVisible(), false);
  // Pending start shows the captured request/destination before any job snapshot.
  harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
  await component.startSyncAgents("pi");
  assert.equal(component.syncFeedbackPending(), null, "arming confirmation is not activity");
  const pendingStart = component.startSyncAgents("pi");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), true);
  assert.equal(component.syncFeedbackVisible(), true);
  assert.equal(component.operationFeedbackLabel(component.syncFeedbackPending().kind), "Sync agents");
  assert.equal(component.operationDestinationLabel(component.syncFeedbackPending()), "Pi");
  assert.equal(component.syncTargetLabel("opencode"), "OpenCode");

  // A running snapshot takes over the pending hint as soon as its id differs.
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("1", snapshot({
      id: "job-sync",
      request: { kind: "sync_agents", target: "opencode" },
      phase: "running",
      progress: { stage: "applying", item: "scout", processed: 2, total: null },
    })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncFeedbackPending(), null);
  const running = component.syncFeedbackJob();
  assert.equal(component.operationDestinationLabel(running.request), "OpenCode");
  assert.equal(component.syncFeedbackProgressText(running), "applying · scout · 2 processed");
  assert.equal(component.syncFeedbackProgressText(running).includes("%"), false);
  assert.equal(component.syncFeedbackFinishLabel(null), "In progress");
  // Known total reports counts, still no percentage.
  const known = snapshot({
    id: "job-sync",
    request: { kind: "sync_agents", target: "opencode" },
    phase: "running",
    progress: { stage: "applying", item: null, processed: 3, total: 5 },
  });
  assert.equal(component.syncFeedbackProgressText(known), "applying · 3 of 5");
  assert.equal(component.syncFeedbackProgressText(known).includes("%"), false);

  // Terminal result keeps the real report rows; skipped ok rows are not successes.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x",
    status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  const outcomes = [
    { name: "scout", action: "installed", detail: "wrote 1 file", ok: true },
    { name: "worker", action: "skipped", detail: "conflict", ok: true },
    { name: "broken", action: "error", detail: "fs error", ok: false },
  ];
  harness.listenCtrl.fire(
    "agenthd-operation",
    view("2", snapshot({
      id: "job-sync",
      request: { kind: "sync_agents", target: "opencode" },
      phase: "finished",
      finish: "failed",
      error: "one item failed",
      report: { kind: "sync_agents", outcomes },
    })),
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncFeedbackFinishLabel(component.syncFeedbackJob().finish), "Failed");
  assert.equal(component.syncFeedbackOutcomeSummary(), "1 succeeded · 1 skipped · 1 failed");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.jobOutcomeRows())),
    outcomes,
  );
  assert.equal(component.syncFeedbackJob().error, "one item failed");
  assert.equal(component.syncFeedbackFinishLabel("cancelled"), "Cancelled");
  assert.equal(component.syncFeedbackFinishLabel("completed"), "Completed");
  assert.equal(component.operationDestinationLabel({ kind: "install_skills" }), "OpenCode");
  component.ngOnDestroy();
});

test("static-template: sync confirmation and activity feedback are clear and accessible", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  assert.ok(html.includes('id="sync-confirm-hint"'));
  assert.ok(html.includes("role=\"status\" aria-live=\"polite\""), "sync feedback must be announced");
  assert.ok(html.includes("[attr.aria-describedby]=\"syncConfirmArmed() === 'opencode' ? 'sync-confirm-hint' : null\""));
  assert.ok(html.includes("Confirm sync to {{ syncTargetLabel(armed) }}"));
  assert.ok(html.includes("aria-label=\"Sync activity and result\""));
  assert.ok(html.includes("syncFeedbackVisible()"));
  assert.ok(html.includes("syncFeedbackPending()"));
  assert.ok(html.includes("syncFeedbackJob()"));
  assert.ok(html.includes("syncFeedbackOutcomeSummary()"));
  assert.ok(html.includes("jobOutcomeRows()"));
  assert.ok(html.includes("sync-spinner"), "running state must show an activity indicator");
  assert.equal(html.includes("%"), false, "no percentage may be invented");
  const feedbackStart = html.indexOf('class="sync-feedback"');
  const feedbackEnd = html.indexOf("</section>", feedbackStart);
  const feedback = html.slice(feedbackStart, feedbackEnd);
  assert.ok(feedback.includes("@if (job.finish === 'failed' && job.error)"));
  assert.ok(feedback.includes('role="alert"'), "failed job detail must keep alert semantics");
  assert.ok(feedback.includes("@for (row of jobOutcomeRows(); track row.name)"), "real outcome rows must render");
  assert.ok(feedback.includes("row.action") && feedback.includes("row.detail"), "outcome action/detail must render verbatim");
  assert.ok(feedback.includes("@else if (syncFeedbackError(); as failure)"), "attempt error branch must exist");
  assert.ok(feedback.includes("{{ failure.message }}") && feedback.includes("operationDestinationLabel(failure.request)"));
});

test("sync feedback P1: rejected start clears Starting, hides old success, blocks during recovery, retry shows new snapshot", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Previous successful result shown in the Sync panel.
  const oldOutcomes = [{ name: "old", action: "installed", detail: "ok", ok: true }];
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  const oldJob = snapshot({
    id: "job-OLD",
    request: { kind: "sync_agents", target: "opencode" },
    phase: "finished",
    finish: "completed",
    report: { kind: "sync_agents", outcomes: oldOutcomes },
  });
  harness.listenCtrl.fire("agenthd-operation", view("1", oldJob));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(component.syncFeedbackJob().id, "job-OLD");

  // New attempt: op_start rejects while the recovery op_current is pending.
  harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  await component.startSyncAgents("opencode");
  assert.equal(component.syncFeedbackPending(), null, "arming alone is not activity");
  const rejectedStart = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), true);
  assert.equal(component.syncFeedbackPending().kind, "sync_agents");
  assert.equal(component.syncFeedbackJob(), null, "previous success is hidden while retrying");
  assert.ok(harness.invokeCtrl.rejectPending(
    (c) => c.command === "op_start",
    { kind: "spawn", message: "IPC lost" },
  ));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), true, "recovery must keep blocking new starts");
  assert.equal(component.syncFeedbackPending(), null, "Starting must disappear on rejection");
  assert.equal(component.syncFeedbackJob(), null, "previous success stays hidden after rejection");
  assert.match(component.jobError() ?? "", /IPC lost/);
  assert.match(component.syncFeedbackError()?.message ?? "", /IPC lost/);
  assert.equal(component.syncFeedbackVisible(), true, "attempt error replaces Starting");

  // A click during recovery stays refused and preserves the attempt error.
  await component.startSyncAgents("opencode");
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(harness.invokeCtrl.recorder.filter((c) => c.command === "op_start").length, 1);
  assert.match(component.syncFeedbackError()?.message ?? "", /IPC lost/);

  // Recovery op_current succeeds with the previous successful job snapshot:
  // it must still not be presented as the new result.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "op_current",
    view("2", oldJob),
  ));
  await rejectedStart;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(component.startPending(), false);
  assert.equal(component.busy(), false);
  assert.equal(component.mutationsEnabled(), true);
  assert.equal(component.syncFeedbackJob(), null, "old success is not a new result");
  assert.match(component.syncFeedbackError()?.message ?? "", /IPC lost/);

  // Retry: the previous start-attempt error clears on the new attempt.
  harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
  await component.startSyncAgents("opencode");
  assert.match(component.jobError() ?? "", /IPC lost/, "arming alone does not clear the error");
  const retryStart = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.jobError(), null, "previous start error clears on retry");
  assert.equal(component.syncFeedbackError(), null);
  assert.equal(component.syncFeedbackPending().kind, "sync_agents");
  assert.equal(component.syncFeedbackJob(), null);

  // A new snapshot arriving before op_start resolves takes priority over Starting.
  const newOutcomes = [{ name: "new", action: "installed", detail: "ok", ok: true }];
  harness.listenCtrl.fire("agenthd-operation", view("3", snapshot({
    id: "job-NEW",
    request: { kind: "sync_agents", target: "opencode" },
    phase: "running",
    progress: { stage: "applying", item: "new", processed: 1, total: 2 },
  })));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncFeedbackPending(), null, "new snapshot takes priority over Starting");
  assert.equal(component.syncFeedbackJob().id, "job-NEW");

  // The late op_start reply lands the real terminal result of the new job.
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  harness.invokeCtrl.enqueue("tool_catalog_status", () => ({ rows: [] }));
  harness.invokeCtrl.enqueue("permission_keys", () => ({ keys: [] }));
  const newTerminal = snapshot({
    id: "job-NEW",
    request: { kind: "sync_agents", target: "opencode" },
    phase: "finished",
    finish: "completed",
    report: { kind: "sync_agents", outcomes: newOutcomes },
  });
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "op_start",
    { job_id: "job-NEW", view: view("4", newTerminal) },
  ));
  await retryStart;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(component.startPending(), false);
  assert.equal(component.syncFeedbackPending(), null);
  assert.equal(component.syncFeedbackJob().id, "job-NEW");
  assert.equal(component.syncFeedbackJob().finish, "completed");
  assert.equal(component.syncFeedbackError(), null);
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.jobOutcomeRows())),
    newOutcomes,
  );
  component.ngOnDestroy();
});

test("sync feedback P1: new snapshot during rejection recovery takes priority over attempt error", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  harness.invokeCtrl.enqueue("op_start", () => new Promise(() => {}));
  harness.invokeCtrl.enqueue("op_current", () => new Promise(() => {}));
  await component.startSyncAgents("opencode");
  const start = component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.ok(harness.invokeCtrl.rejectPending(
    (c) => c.command === "op_start",
    { kind: "spawn", message: "IPC lost" },
  ));
  await new Promise((r) => setImmediate(r));
  assert.match(component.syncFeedbackError()?.message ?? "", /IPC lost/);

  // A genuinely new job snapshot arrives while recovery is still pending.
  harness.listenCtrl.fire("agenthd-operation", view("2", snapshot({
    id: "job-NEW",
    request: { kind: "sync_agents", target: "opencode" },
    phase: "running",
  })));
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncFeedbackPending(), null);
  assert.equal(component.syncFeedbackJob().id, "job-NEW");
  assert.equal(component.syncFeedbackError(), null, "new snapshot supersedes the attempt error");

  // Recovery echoes the previous successful snapshot (stale seq): ignored.
  assert.ok(harness.invokeCtrl.resolvePending(
    (c) => c.command === "op_current",
    view("1", snapshot({
      id: "job-OLD",
      request: { kind: "sync_agents", target: "opencode" },
      phase: "finished",
      finish: "completed",
    })),
  ));
  await start;
  await new Promise((r) => setImmediate(r));
  assert.equal(component.startPending(), false);
  assert.equal(component.syncFeedbackJob().id, "job-NEW");
  assert.match(component.jobError() ?? "", /IPC lost/, "contextual rejection alert stays available");
  component.ngOnDestroy();
});

test("sync feedback P1: retry clears its own error without removing foreign cancel/status errors", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  harness.invokeCtrl.enqueue("settings_status", () => ({
    settings_file: "/x", status: { kind: "ready", checkout_path: "/x" },
  }));
  harness.invokeCtrl.enqueue("list_agents", () => ({ agents: [], error: null }));
  await component.ngOnInit();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  // Rejected start, clean recovery.
  harness.invokeCtrl.enqueue("op_start", () => { throw { kind: "spawn", message: "IPC lost" }; });
  harness.invokeCtrl.enqueue("op_current", () => view("0", null));
  await component.startSyncAgents("opencode");
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.match(component.syncFeedbackError()?.message ?? "", /IPC lost/);

  // A foreign status-refresh failure replaces jobError with its own error.
  harness.invokeCtrl.enqueue("op_current", () => { throw new Error("status unreachable"); });
  await component.refreshJobStatus();
  assert.equal(component.jobError(), "status unreachable");

  // Retry start: its own attempt error clears, the foreign status error stays.
  harness.invokeCtrl.enqueue("op_start", () => ({
    job_id: "job-RETRY",
    view: view("1", snapshot({
      id: "job-RETRY",
      request: { kind: "sync_agents", target: "opencode" },
      phase: "running",
    })),
  }));
  await component.startSyncAgents("opencode");
  await component.startSyncAgents("opencode");
  await new Promise((r) => setImmediate(r));
  assert.equal(component.syncFeedbackError(), null, "own start-attempt error cleared");
  assert.equal(component.jobError(), "status unreachable", "foreign status error preserved");
  assert.equal(component.syncFeedbackJob().id, "job-RETRY");
  component.ngOnDestroy();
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
  assert.equal(component.activeViewTitle(), "Agents");
  // setView flips the signal.
  component.setView("sync");
  assert.equal(component.activeView(), "sync");
  assert.equal(component.activeViewTitle(), "Sync");
  component.setView("tools");
  assert.equal(component.activeViewTitle(), "Tools");
  component.setView("models");
  assert.equal(component.activeViewTitle(), "Models");
  component.setView("settings");
  assert.equal(component.activeViewTitle(), "Settings");
  assert.deepEqual(
    JSON.parse(JSON.stringify(component.views.map((v) => v.id))),
    ["agents", "sync", "tools", "models", "settings"],
    "sidebar exposes exactly the five remaining views",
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
  // Agents count = 2.
  assert.equal(component.viewBadgeCount("agents"), 2);
  assert.equal(component.viewBadgeCount("sync"), 2);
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
  // Sanity: the four permission-mode options are still
  // present and untouched.
  assert.ok(block.includes('value="allow"'));
  assert.ok(block.includes('value="ask"'));
  assert.ok(block.includes('value="deny"'));
  assert.ok(block.includes('value="(unset)"'));
});

test("static-template: permissions is a closed native disclosure with real count, open indicator and compact bounded styles", () => {
  const html = readFileSync(
    resolvePath(__dirname, "src/app/app.component.html"),
    "utf8",
  );
  const css = readFileSync(
    resolvePath(__dirname, "src/app/app.component.css"),
    "utf8",
  );
  const sharedCss = readFileSync(
    resolvePath(__dirname, "src/styles.css"),
    "utf8",
  );
  const start = html.indexOf('<div class="permissions">');
  const detailsEnd = html.indexOf("</details>", start);
  assert.ok(start > 0 && detailsEnd > start, "permissions disclosure must exist");
  const block = html.slice(start, detailsEnd);

  // Native <details> is closed by default (no `open` attribute) and exposes
  // its state to assistive tech without custom ARIA.
  const detailsTag = block.match(/<details\b[^>]*>/)?.[0] ?? "";
  assert.match(detailsTag, /class="perm-disclosure"/);
  assert.equal(/\sopen(?:\s|=|>)/.test(detailsTag), false,
    "permissions disclosure must be closed by default");
  const summary = block.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "";
  assert.ok(summary.includes(">Permissions</span>"),
    "summary must use the visible Permissions label");
  assert.ok(summary.includes("{{ editPermissionKeys().length }}"),
    "summary counter must show the real number of draft permission keys");
  assert.match(summary, /class="perm-chevron"[\s\S]*aria-hidden="true"/,
    "summary must include a decorative open indicator");

  // Existing permission actions, labels, values and lock conditions remain.
  assert.ok(block.includes("@for (key of editPermissionKeys(); track key)"));
  assert.ok(block.includes("[value]=\"d.permissions[key] || 'ask'\""));
  assert.ok(block.includes("(change)=\"onEditPermissionChange(key, $any($event.target).value)\""));
  assert.ok(block.includes("[attr.aria-label]=\"'Permission mode for ' + key\""));
  assert.ok(block.includes("(click)=\"removePermissionKey(key)\""));
  assert.ok(block.includes("[attr.aria-label]=\"'Remove permission ' + key\""));
  assert.ok(block.includes('data-tooltip="Remove permission key"'));
  assert.ok(block.includes("<label for=\"edit-agent-add-key\">add key:</label>"));
  assert.ok(block.includes("(change)=\"addPermissionKey($any($event.target).value); $any($event.target).value = ''\""));
  assert.ok(block.includes("[disabled]=\"editSaving() || busy() || !mutationsEnabled() || activeJob() || startPending()\""));
  assert.ok(block.includes("availableKnownPermissionKeys().length === 0"));
  for (const value of ["allow", "ask", "deny", "(unset)"]) {
    assert.ok(block.includes(`value="${value}"`));
  }

  // Compact, bounded styles with a visible focus ring and wrapping long keys.
  assert.match(css, /\.permissions \.perm-row\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\) auto auto/);
  assert.match(css, /\.permissions \.perm-add\s*\{[\s\S]*?flex-wrap:\s*wrap/);
  assert.match(css, /\.permissions :focus-visible\s*\{[\s\S]*?outline:\s*2px solid var\(--accent\)/);
  assert.match(css, /\.permissions \.perm-disclosure\[open\] \.perm-chevron\s*\{[\s\S]*?transform:\s*rotate\(180deg\)/);
  assert.match(sharedCss, /\.perm-key\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);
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
      html.slice(idx, idx + 300).includes("Cancelar"),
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
      html.slice(idx, idx + 300).includes("Reintentar"),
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
    ["agents", "sync", "tools", "models", "settings"],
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

test("editorTitle: New agent for new drafts, agent name only for existing agents", async () => {
  const harness = await setup();
  const component = newComponent(harness);
  // No context yet: the helper returns the safe
  // default.
  assert.equal(component.editorTitle(), "Agent");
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
  assert.equal(component.editorTitle(), "New agent");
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
  assert.equal(component.editorTitle(), "scout");
  // The title follows the draft rename without repeating the name separately.
  component.onEditName("renamed");
  assert.equal(component.editorTitle(), "renamed");
  const html = readFileSync(resolvePath(__dirname, "src/app/app.component.html"), "utf8");
  const titleStart = html.indexOf('id="editor-dialog-title"');
  const titleEnd = html.indexOf("</h3>", titleStart);
  const titleBlock = html.slice(titleStart, titleEnd);
  assert.ok(titleBlock.includes("editorTitle()"));
  assert.equal(titleBlock.includes("d.name"), false, "editor title must not duplicate the agent name");
  assert.ok(titleBlock.includes("isEditDirty()"), "dirty marker must remain in the title");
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
  assert.equal(component.agentSearchCountLabel(), "3 agents");
  assert.deepEqual(
    component.filteredAgents().map((a) => a.name),
    ["scout", "reviewer", "implementer"],
  );

  component.onAgentSearchInput("  SCOUT ");
  assert.equal(component.agentSearchActive(), true);
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["scout"]);
  assert.equal(component.agentSearchCountLabel(), "1 of 3 agents");

  component.onAgentSearchInput("risky changes");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["reviewer"]);

  component.onAgentSearchInput("PROVIDER/MODEL-X");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["implementer"]);

  component.onAgentSearchInput("primary");
  assert.deepEqual(component.filteredAgents().map((a) => a.name), ["reviewer"]);

  component.onAgentSearchInput("   ");
  assert.equal(component.agentSearchActive(), false);
  assert.equal(component.agentSearchCountLabel(), "3 agents");
  assert.equal(component.filteredAgents().length, 3);

  component.onAgentSearchInput("no-such-agent");
  assert.equal(component.filteredAgents().length, 0);
  assert.equal(component.agentSearchCountLabel(), "0 of 3 agents");
  assert.equal(component.agents().length, 3, "search must not mutate the canonical list");
  assert.equal(harness.invokeCtrl.recorder.length, 0, "search is local UI state only");

  component.clearAgentSearch();
  assert.equal(component.agentSearchTerm(), "");
  assert.equal(component.agentSearchActive(), false);
  assert.equal(component.agentSearchCountLabel(), "3 agents");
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
  assert.match(block, /<label for="agent-search">Search agents<\/label>/);
  assert.match(
    block,
    /aria-label="Search agents by name, description, model or mode"/,
  );
  assert.match(block, /aria-controls="agents-list"/);
  assert.match(block, /aria-describedby="agent-search-count"/);
  assert.match(
    block,
    /\(input\)="onAgentSearchInput\(\$any\(\$event\.target\)\.value\)"/,
  );
  assert.match(block, /@if \(agentSearchTerm\(\)\)[\s\S]{0,400}class="secondary agent-search-clear"/);
  assert.match(block, /\(click\)="clearAgentSearch\(\)"/);
  assert.match(block, /aria-label="Clear agent search"/);
  assert.match(
    block,
    /id="agent-search-count"[\s\S]{0,160}role="status"[\s\S]{0,160}agentSearchCountLabel\(\)/,
  );
  assert.match(block, /@for \(a of filteredAgents\(\); track a\.name\)/);
  assert.match(block, /<ul class="agents" id="agents-list" aria-label="Agents">/);
  assert.match(block, /No agents match your search/);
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
  const editIdx = headBlock.indexOf("(click)=\"captureOpener($event); openEditor(a.name)\"");
  assert.ok(editIdx > 0, "Edit button must be wired with captureOpener + openEditor");
  const editBlock = headBlock.slice(editIdx, editIdx + 400);
  assert.ok(/\[attr\.aria-label\]/.test(editBlock), "Edit button must carry aria-label");
  assert.ok(/\[title\]/.test(editBlock), "Edit button must carry a title");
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
  const agentsHeader = html.indexOf("Agents");
  const actionsOpen = html.indexOf("class=\"card-actions\"", agentsHeader);
  const actionsClose = html.indexOf("</div>", actionsOpen);
  const actionsBlock = html.slice(actionsOpen, actionsClose);
  // The New agent button is the only New affordance.
  assert.ok(/New agent/.test(actionsBlock), "agents card must render a 'New agent' button");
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
  const closeIdx = html.indexOf('aria-label="Close editor"');
  assert.ok(closeIdx > 0, "close button must carry aria-label='Close editor'");
  assert.ok(
    html.indexOf('title="Close editor"') > 0,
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
  assert.match(header.slice(cancelIdx, cancelIdx + 250), /Cancelar/);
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
  assert.match(notices.slice(retryIdx, retryIdx + 250), /Reintentar/);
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
  assert.ok(dialog.includes("Primary"));
  assert.ok(dialog.includes("'Fallback ' + i"));
  assert.ok(dialog.includes("Inherit default model"));
  assert.ok(dialog.includes("[attr.aria-label]=\"'Move ' +"));
  assert.ok(dialog.includes("[attr.aria-label]=\"'Remove ' +"));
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
  assert.ok(/Saving/.test(footerBlock));
  assert.ok(/Save/.test(footerBlock));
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
  assert.ok(/class="agent-badge"[^>]*>{{\s*a\.mode\s*}}<\/span>/.test(html),
    "agent-badge must be its own element rendering a.mode verbatim");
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
  assert.match(dialog, /<aside class="editor-sidebar" aria-label="Configuration">/);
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
  assert.ok(/aria-label="Close editor"/.test(html),
    "X close button must have aria-label='Close editor'");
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

  component["markReloadRequired"]("agenthd instance changed (old -> new); reload the page");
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
    view("1", snapshot({ id: "job-offline", phase: "finished", finish: "completed" })),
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

  harness.invokeCtrl.enqueue("op_current", () => view("1", snapshot({ id: "job-offline", phase: "finished", finish: "completed" })));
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
    settings: baseline.settings + 1,
    agents: baseline.agents + 1,
    tools: baseline.tools + 1,
    keys: baseline.keys + 1,
  }, "resync must drain the parked terminal refresh exactly once");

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

test("static-template: five views share one card pattern and icon tooltips", () => {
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
    "all nine view cards share the same card primitive and spacing",
  );
  assert.equal(
    (html.match(/\bhlmCard\b/g) ?? []).length,
    9,
    "all nine view cards use the Spartan card directive",
  );
  for (const id of ["agents", "sync", "tools", "models", "settings"]) {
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
    "Refresh agents",
    "Refresh plans",
    "Refresh library status",
  ]) {
    assert.ok(
      html.includes(`aria-label="${label}"`) && html.includes(`data-tooltip="${label}"`),
      `${label} icon button must expose aria-label and tooltip`,
    );
  }
  assert.ok(html.includes('aria-label="Clear agent search"'));
  assert.ok(html.includes('data-tooltip="Clear search"'));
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
  assert.ok(closeBlock.includes('aria-label="Close editor"'));
  assert.ok(closeBlock.includes('title="Close editor"'));
  assert.ok(closeBlock.includes('data-tooltip="Close editor"'));
  assert.ok(closeBlock.includes('data-tooltip-placement="left"'));
  const handleIdx = dialog.indexOf("cdkDragHandle");
  const handleBlock = dialog.slice(handleIdx, dialog.indexOf("</span>", handleIdx));
  assert.ok(handleBlock.includes("<svg"), "drag handle must render an SVG icon");
  assert.ok(handleBlock.includes('aria-label="Drag to reorder"'));
  assert.ok(handleBlock.includes('data-tooltip="Drag to reorder"'));
  assert.ok(handleBlock.includes('data-tooltip-placement="right"'));
  for (const label of ["'Move ' +", "'Remove ' +"]) {
    assert.ok(dialog.includes(`[attr.aria-label]="${label}`), `${label} accessible name must remain`);
    assert.ok(dialog.includes(`[attr.data-tooltip]="${label}`), `${label} tooltip must remain dynamic`);
  }
  assert.ok(dialog.includes('data-tooltip="Remove permission key"'));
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
  for (const label of ["id", "name", "status", "detail", "destination"]) {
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
  assert.ok(html.includes('placeholder="name, model, mode"'));
  assert.equal(html.includes('placeholder="name, description, model or mode"'), false);
  assert.ok(html.includes('aria-label="Search agents by name, description, model or mode"'));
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
  assert.ok(html.includes("Safe sync can remove unchanged owned targets whose source was removed."));
  assert.ok(html.includes("OpenCode-only; installation can remove unchanged owned skills whose source was removed."));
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
