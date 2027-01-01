// spikes/tauri-angular/transport.test.mjs
//
// Transport contract tests for `src/app/transport.ts`:
// desktop delegates to Tauri IPC; a normal browser uses
// `POST /api/<command>` with the same JSON argument
// object, translates 400 string / 409 OperationError
// payloads, waits for a real SSE stream (instance
// handshake) before resolving `listen`, and cleans up /
// reconnects / detects a changed web server instance.
//
// Run via:
//   node --experimental-strip-types --no-warnings --test \
//     transport.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

let importCounter = 0;
async function freshTransport() {
  return import(`./src/app/transport.ts?test=${++importCounter}`);
}

const GLOBAL_KEYS = [
  "fetch",
  "EventSource",
  "setTimeout",
  "clearTimeout",
  "isTauri",
  "window",
];

async function withGlobals(overrides, fn) {
  const saved = new Map();
  for (const key of GLOBAL_KEYS) {
    saved.set(
      key,
      Object.prototype.hasOwnProperty.call(globalThis, key)
        ? { present: true, value: globalThis[key] }
        : { present: false, value: undefined },
    );
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete globalThis[key];
    } else {
      globalThis[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, entry] of saved) {
      if (entry.present) {
        globalThis[key] = entry.value;
      } else {
        delete globalThis[key];
      }
    }
  }
}

function fakeEventSource() {
  const sources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onmessage = null;
      this.onerror = null;
      this.closed = false;
      this.listeners = new Map();
      sources.push(this);
    }
    addEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }
    removeEventListener(type, listener) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((entry) => entry !== listener),
      );
    }
    emit(type, payload) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) {
        listener({ data: JSON.stringify(payload) });
      }
    }
    instance(instance) {
      this.emit("agenthd-instance", { instance });
    }
    close() {
      this.closed = true;
    }
    message(payload) {
      const data = typeof payload === "string" ? payload : JSON.stringify(payload);
      this.onmessage?.({ data });
    }
    error() {
      this.onerror?.({});
    }
  }
  return { FakeEventSource, sources };
}

function fakeTimers() {
  const timers = new Map();
  let nextTimer = 1;
  return {
    timers,
    setTimeout: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    runNext() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, fn] = first.value;
      timers.delete(id);
      fn();
      return true;
    },
  };
}

test("web invoke POSTs /api/<command> with the same JSON args and returns JSON", async () => {
  const transport = await freshTransport();
  const calls = [];
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify("/tmp/repo"), { status: 200 });
      },
    },
    async () => {
      const result = await transport.invoke("apply_checkout", {
        checkoutPath: "/tmp/repo",
      });
      assert.equal(result, "/tmp/repo");
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/apply_checkout");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.body, JSON.stringify({ checkoutPath: "/tmp/repo" }));
  assert.equal(calls[0].init.headers["X-Agenthd-Instance"], undefined);
});

test("web invoke sends an empty JSON object when args are omitted and accepts null replies", async () => {
  const transport = await freshTransport();
  const bodies = [];
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async (url, init) => {
        bodies.push({ url, body: init.body });
        return new Response("null", { status: 200 });
      },
    },
    async () => {
      assert.equal(await transport.invoke("delete_agent_edit"), null);
    },
  );
  assert.deepEqual(bodies, [{ url: "/api/delete_agent_edit", body: "{}" }]);
});

test("web invoke rejects HTTP 400 with the error string", async () => {
  const transport = await freshTransport();
  const message = "configured checkout path `/x` is not an absolute path";
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async () =>
        new Response(JSON.stringify({ error: message }), { status: 400 }),
    },
    async () => {
      let caught;
      try {
        await transport.invoke("apply_checkout", { checkoutPath: "/x" });
      } catch (error) {
        caught = error;
      }
      assert.equal(caught, message);
      assert.equal(typeof caught, "string");
    },
  );
});

test("web invoke rejects HTTP 409 with the OperationError object", async () => {
  const transport = await freshTransport();
  const operationError = { kind: "unknown_job", job_id: "job-9" };
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async () =>
        new Response(JSON.stringify(operationError), { status: 409 }),
    },
    async () => {
      let caught;
      try {
        await transport.invoke("op_status", { jobId: "job-9" });
      } catch (error) {
        caught = error;
      }
      assert.deepEqual(caught, operationError);
    },
  );
});

test("web invoke rejects an HTML SPA fallback on a 200 API reply instead of returning HTML", async () => {
  const transport = await freshTransport();
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async () =>
        new Response("<!doctype html><html><body>Angular SPA</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    },
    async () => {
      let caught;
      try {
        await transport.invoke("add_skill_destination", {
          name: "Team",
          path: "/skills/team",
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof Error, "HTML must reject, not resolve as a string");
      assert.match(caught.message, /HTML/);
      assert.match(caught.message, /add_skill_destination/);
      assert.match(caught.message, /backend|agenthd-web/);
      assert.match(caught.message, /actualiza|reinic/i);
    },
  );
});

test("web invoke rejects a non-JSON 200 API reply without guessing a string result", async () => {
  const transport = await freshTransport();
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async () =>
        new Response("not json at all", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    },
    async () => {
      await assert.rejects(
        transport.invoke("add_skill_destination", { name: "Team", path: "/skills/team" }),
        /no es JSON|respuesta.*JSON/i,
      );
    },
  );
});

test("web listen resolves only after the SSE instance handshake and cleans up on unlisten", async () => {
  const transport = await freshTransport();
  const { FakeEventSource, sources } = fakeEventSource();
  await withGlobals(
    { isTauri: undefined, EventSource: FakeEventSource },
    async () => {
      const events = [];
      let resolved = false;
      const pending = transport.listen("agenthd-operation", (event) => {
        events.push(event.payload);
      });
      pending.then(() => {
        resolved = true;
      });
      assert.equal(sources.length, 1);
      assert.equal(sources[0].url, "/events");
      await Promise.resolve();
      assert.equal(resolved, false, "listen must not resolve before SSE is operational");

      // A CurrentView before the instance handshake must not leak.
      sources[0].message({ seq: "1", job: null });
      assert.equal(events.length, 0);

      sources[0].instance("inst-test");
      const unlisten = await pending;
      assert.equal(resolved, true);

      const first = { seq: "1", job: null };
      sources[0].message(first);
      assert.deepEqual(events, [first]);

      sources[0].message("{not-json");
      assert.equal(events.length, 1, "malformed SSE data must be ignored");

      unlisten();
      assert.equal(sources[0].closed, true);
      assert.equal(sources[0].onmessage, null);
      assert.equal(sources[0].onerror, null);
      assert.equal(sources[0].listeners.get("agenthd-instance").length, 0);
      sources[0].message({ seq: "2", job: null });
      assert.equal(events.length, 1, "closed listener must not deliver events");
    },
  );
});

test("web listen rejects an initial SSE failure instead of resolving", async () => {
  const transport = await freshTransport();
  const { FakeEventSource, sources } = fakeEventSource();
  await withGlobals(
    { isTauri: undefined, EventSource: FakeEventSource },
    async () => {
      const pending = transport.listen("agenthd-operation", () => {});
      sources[0].error();
      await assert.rejects(pending, /SSE connection failed/);
      assert.equal(sources[0].closed, true);
      assert.equal(sources[0].onmessage, null);
    },
  );
});

test("web listen reconnects after an EventSource error and unlisten cancels the pending reconnect", async () => {
  const transport = await freshTransport();
  const { FakeEventSource, sources } = fakeEventSource();
  const timers = fakeTimers();
  const lifecycle = [];
  await withGlobals(
    {
      isTauri: undefined,
      EventSource: FakeEventSource,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    },
    async () => {
      const events = [];
      const pending = transport.listen(
        "agenthd-operation",
        (event) => {
          events.push(event.payload);
        },
        {
          onDisconnected: () => lifecycle.push("disconnected"),
          onReconnected: () => lifecycle.push("reconnected"),
        },
      );
      sources[0].instance("inst-test");
      const unlisten = await pending;
      assert.equal(sources.length, 1);

      sources[0].error();
      assert.equal(sources[0].closed, true);
      assert.deepEqual(lifecycle, ["disconnected"]);
      assert.equal(timers.timers.size, 1, "error must schedule a reconnect");

      assert.equal(timers.runNext(), true);
      assert.equal(sources.length, 2, "reconnect must open a new EventSource");
      assert.equal(sources[1].url, "/events");
      sources[1].instance("inst-test");
      assert.deepEqual(lifecycle, ["disconnected", "reconnected"]);

      const view = { seq: "3", job: null };
      sources[1].message(view);
      assert.deepEqual(events, [view]);

      sources[1].error();
      assert.equal(timers.timers.size, 1);
      unlisten();
      assert.equal(timers.timers.size, 0, "unlisten must cancel the pending reconnect");
      assert.equal(sources[1].closed, true);
    },
  );
});

test("web listen detects a restarted server instance and blocks further invokes", async () => {
  const transport = await freshTransport();
  const { FakeEventSource, sources } = fakeEventSource();
  const timers = fakeTimers();
  const lifecycle = [];
  let fetchCalls = 0;
  await withGlobals(
    {
      isTauri: undefined,
      EventSource: FakeEventSource,
      fetch: async () => {
        fetchCalls++;
        return new Response("null", { status: 200 });
      },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    },
    async () => {
      const events = [];
      const pending = transport.listen(
        "agenthd-operation",
        (event) => {
          events.push(event.payload);
        },
        {
          onDisconnected: () => lifecycle.push(`disconnected:${events.length}`),
          onReconnected: () => lifecycle.push("reconnected"),
          onInstanceChanged: (message) => lifecycle.push(`changed:${message}`),
        },
      );
      sources[0].instance("inst-old");
      await pending;
      const oldView = { seq: "9", job: null };
      sources[0].message(oldView);
      assert.deepEqual(events, [oldView]);

      sources[0].error();
      assert.equal(timers.runNext(), true);
      sources[1].instance("inst-new");

      assert.ok(
        lifecycle.some((entry) => entry.startsWith("changed:")),
        "instance change must notify the component",
      );
      assert.ok(
        lifecycle.some((entry) => entry.includes("inst-old") && entry.includes("inst-new")),
      );
      assert.ok(!lifecycle.includes("reconnected"));
      assert.equal(sources[1].closed, true, "old stream must close on instance change");

      // New process seq 0 / repeated job ids must never reach the reducer.
      sources[1].message({ seq: "0", job: { id: "job-1" } });
      assert.deepEqual(events, [oldView]);

      let caught;
      try {
        await transport.invoke("op_cancel", { jobId: "job-1" });
      } catch (error) {
        caught = error;
      }
      assert.equal(transport.isWebInstanceChangedError(caught), true);
      assert.equal(fetchCalls, 0, "stale actions must not reach the restarted server");

      await assert.rejects(
        transport.listen("agenthd-operation", () => {}),
        /instance changed/,
      );
    },
  );
});

test("web invoke sends the known instance and detects an HTTP instance change", async () => {
  const transport = await freshTransport();
  const calls = [];
  await withGlobals(
    {
      isTauri: undefined,
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (calls.length === 1) {
          return new Response(JSON.stringify({ seq: "0", job: null }), {
            status: 200,
            headers: { "X-Agenthd-Instance": "inst-http-a" },
          });
        }
        return new Response(
          JSON.stringify({ kind: "failed_preconditions", message: "instance changed" }),
          {
            status: 409,
            headers: { "X-Agenthd-Instance": "inst-http-b" },
          },
        );
      },
    },
    async () => {
      assert.deepEqual(await transport.invoke("op_current"), {
        seq: "0",
        job: null,
      });
      assert.equal(calls[0].headers["X-Agenthd-Instance"], undefined);

      let caught;
      try {
        await transport.invoke("op_cancel", { jobId: "job-1" });
      } catch (error) {
        caught = error;
      }
      assert.equal(calls[1].headers["X-Agenthd-Instance"], "inst-http-a");
      assert.equal(transport.isWebInstanceChangedError(caught), true);

      // Once the instance changed, subsequent actions reject locally.
      await assert.rejects(
        transport.invoke("op_current"),
        /instance changed/,
      );
      assert.equal(calls.length, 2);
    },
  );
});

test("web listen rejects when EventSource is unavailable", async () => {
  const transport = await freshTransport();
  await withGlobals({ isTauri: undefined, EventSource: undefined }, async () => {
    await assert.rejects(
      transport.listen("agenthd-operation", () => {}),
      /EventSource unavailable/,
    );
  });
});

test("Tauri invoke delegates to @tauri-apps/api/core", async () => {
  const transport = await freshTransport();
  const calls = [];
  await withGlobals(
    {
      isTauri: true,
      window: {
        __TAURI_INTERNALS__: {
          invoke: async (command, args) => {
            calls.push({ command, args });
            return { seq: "0", job: null };
          },
        },
      },
    },
    async () => {
      assert.deepEqual(await transport.invoke("op_current", { sample: true }), {
        seq: "0",
        job: null,
      });
    },
  );
  assert.deepEqual(calls, [
    { command: "op_current", args: { sample: true } },
  ]);
});

test("Tauri listen delegates to @tauri-apps/api/event", async () => {
  const transport = await freshTransport();
  const calls = [];
  let callback = null;
  await withGlobals(
    {
      isTauri: true,
      window: {
        __TAURI_INTERNALS__: {
          invoke: async (command, args) => {
            calls.push({ command, args });
            return command === "plugin:event|listen" ? 11 : null;
          },
          transformCallback: (handler) => {
            callback = handler;
            return 5;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: {
          unregisterListener: () => {},
        },
      },
    },
    async () => {
      const events = [];
      const unlisten = await transport.listen("agenthd-operation", (event) => {
        events.push(event.payload);
      });
      assert.equal(calls[0].command, "plugin:event|listen");
      assert.equal(calls[0].args.event, "agenthd-operation");

      callback({
        event: "agenthd-operation",
        id: 3,
        payload: { seq: "0", job: null },
      });
      assert.deepEqual(events, [{ seq: "0", job: null }]);

      await unlisten();
      assert.equal(calls.at(-1).command, "plugin:event|unlisten");
    },
  );
});
