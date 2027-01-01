// Minimal invoke/listen transport shared by the Tauri desktop
// window and the loopback web server (src-tauri/src/web.rs).
//
// Desktop stays on Tauri IPC. A normal browser talks to the same
// loopback origin: commands are `POST /api/<command>` with the
// same JSON argument object, and `agenthd-operation` is the
// `GET /events` SSE stream whose `message` payload is a
// `CurrentView`.

import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

/** Same shape as `@tauri-apps/api/event`'s `UnlistenFn`. */
export type UnlistenFn = () => void;

export interface ListenHooks {
  /** Browser SSE disconnected after the stream was operational. */
  onDisconnected?: () => void;
  /** Browser SSE reopened to the same server instance; resync now. */
  onReconnected?: () => void;
  /** Browser server process changed; remote actions must block. */
  onInstanceChanged?: (message: string) => void;
}

export class WebInstanceChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebInstanceChangedError";
  }
}

export function isWebInstanceChangedError(e: unknown): boolean {
  return (
    e instanceof WebInstanceChangedError ||
    (!!e &&
      typeof e === "object" &&
      (e as { name?: unknown }).name === "WebInstanceChangedError")
  );
}

const WEB_RECONNECT_DELAY_MS = 1000;
const INSTANCE_HEADER = "X-Agenthd-Instance";
const INSTANCE_EVENT = "agenthd-instance";

let webInstance: string | null = null;
let webInstanceMismatch: string | null = null;
const instanceHooks = new Set<ListenHooks>();
const activeStops = new Set<() => void>();

function instanceChangedMessage(current: string): string {
  return `agenthd-web instance changed (${webInstance ?? "?"} -> ${current}); reload the page`;
}

function markInstanceMismatch(current: string): string {
  if (webInstanceMismatch !== null) return webInstanceMismatch;
  webInstanceMismatch = instanceChangedMessage(current);
  for (const hook of [...instanceHooks]) {
    try {
      hook.onInstanceChanged?.(webInstanceMismatch);
    } catch {
      // A listener hook must not break instance-change handling.
    }
  }
  for (const stop of [...activeStops]) {
    try {
      stop();
    } catch {
      // The stream may already be closed.
    }
  }
  return webInstanceMismatch;
}

interface SseMessage {
  data: string;
}

interface EventSourceLike {
  onmessage: ((event: SseMessage) => void) | null;
  onerror: ((event: unknown) => void) | null;
  addEventListener(type: string, listener: (event: SseMessage) => void): void;
  removeEventListener(type: string, listener: (event: SseMessage) => void): void;
  close(): void;
}

type EventSourceConstructor = new (url: string) => EventSourceLike;

interface ParsedBody {
  parsed: boolean;
  value: unknown;
}

function parseBody(text: string): ParsedBody {
  if (text.length === 0) return { parsed: true, value: null };
  try {
    return { parsed: true, value: JSON.parse(text) };
  } catch {
    return { parsed: false, value: text };
  }
}

function unexpectedApiReplyMessage(
  command: string,
  status: number,
  text: string,
  contentType: string,
): string {
  const looksHtml =
    contentType.toLowerCase().includes("text/html") || text.trimStart().startsWith("<");
  if (looksHtml) {
    return `El backend web respondió con HTML en vez de JSON para «${command}» (HTTP ${status}). Es probable que agenthd-web sea una versión anterior que no incluye este comando: actualiza y reinicia el backend web, y recarga la página.`;
  }
  return `El backend web respondió algo que no es JSON para «${command}» (HTTP ${status}). Comprueba que agenthd-web esté actualizado y recarga la página.`;
}

function httpError(body: unknown, fallback: string): unknown {
  if (
    body &&
    typeof body === "object" &&
    typeof (body as { error?: unknown }).error === "string"
  ) {
    return (body as { error: string }).error;
  }
  return new Error(fallback);
}

async function webInvoke<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  if (webInstanceMismatch !== null) {
    throw new WebInstanceChangedError(webInstanceMismatch);
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (webInstance !== null) {
    headers[INSTANCE_HEADER] = webInstance;
  }
  const response = await fetch(`/api/${encodeURIComponent(command)}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
  });
  const responseInstance = response.headers?.get?.(INSTANCE_HEADER) ?? null;
  if (responseInstance !== null) {
    if (webInstance === null) {
      webInstance = responseInstance;
    } else if (responseInstance !== webInstance) {
      throw new WebInstanceChangedError(markInstanceMismatch(responseInstance));
    }
  }
  const text = await response.text();
  const body = parseBody(text);
  // 400 carries `{ error: string }`; surface the string verbatim
  // so callers see the same rejection payload as Tauri.
  if (response.status === 400) {
    throw httpError(body.parsed ? body.value : text, text || "HTTP 400");
  }
  // 409 carries the serialized OperationError object unchanged.
  if (response.status === 409) {
    throw body.parsed ? body.value : httpError(null, text || "HTTP 409");
  }
  if (!response.ok) {
    throw httpError(body.parsed ? body.value : text, text || `HTTP ${response.status}`);
  }
  if (!body.parsed) {
    // Older agenthd-web builds miss newer `/api/<command>` routes and
    // the SPA fallback answers `200 text/html` (index.html). Never
    // hand HTML/plain text to callers as if it were a JSON result.
    throw new Error(
      unexpectedApiReplyMessage(
        command,
        response.status,
        text,
        response.headers?.get?.("content-type") ?? "",
      ),
    );
  }
  if (webInstanceMismatch !== null) {
    throw new WebInstanceChangedError(webInstanceMismatch);
  }
  return body.value as T;
}

export function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (isTauri()) {
    return tauriInvoke<T>(command, args);
  }
  return webInvoke<T>(command, args ?? {});
}

function webListen<T>(
  handler: (event: { payload: T }) => void,
  hooks?: ListenHooks,
): Promise<UnlistenFn> {
  if (webInstanceMismatch !== null) {
    return Promise.reject(new WebInstanceChangedError(webInstanceMismatch));
  }
  const EventSourceCtor = (
    globalThis as { EventSource?: EventSourceConstructor }
  ).EventSource;
  if (typeof EventSourceCtor !== "function") {
    return Promise.reject(
      new Error("EventSource unavailable; cannot listen for operation events"),
    );
  }
  const Source = EventSourceCtor;
  if (hooks) instanceHooks.add(hooks);

  return new Promise<UnlistenFn>((resolveListen, rejectListen) => {
    let disposed = false;
    let settled = false;
    let operational = false;
    let streamOpen = false;
    let source: EventSourceLike | null = null;
    let instanceListener:
      | ((event: SseMessage) => void)
      | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    function cleanupSource(): void {
      if (!source) return;
      source.onmessage = null;
      source.onerror = null;
      if (instanceListener) {
        source.removeEventListener(INSTANCE_EVENT, instanceListener);
      }
      source.close();
      source = null;
      instanceListener = null;
    }

    function clearReconnect(): void {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    }

    function removeRegistration(): void {
      if (hooks) instanceHooks.delete(hooks);
      activeStops.delete(stopForInstanceChange);
    }

    function dispose(): void {
      if (disposed) return;
      disposed = true;
      clearReconnect();
      cleanupSource();
      removeRegistration();
    }

    function unlisten(): void {
      dispose();
    }

    function stopForInstanceChange(): void {
      if (disposed) return;
      clearReconnect();
      cleanupSource();
      disposed = true;
      removeRegistration();
      if (!settled) {
        settled = true;
        rejectListen(
          new WebInstanceChangedError(
            webInstanceMismatch ?? "agenthd-web instance changed; reload the page",
          ),
        );
      }
    }

    function scheduleReconnect(): void {
      if (disposed) return;
      clearReconnect();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, WEB_RECONNECT_DELAY_MS);
    }

    function settleInstance(instance: string): void {
      if (disposed) return;
      if (webInstance === null) {
        webInstance = instance;
      } else if (webInstance !== instance) {
        markInstanceMismatch(instance);
        return;
      }
      if (!operational) {
        operational = true;
        streamOpen = true;
        settled = true;
        resolveListen(unlisten);
        return;
      }
      streamOpen = true;
      hooks?.onReconnected?.();
    }

    function connect(): void {
      if (disposed) return;
      let current: EventSourceLike;
      try {
        current = new Source("/events");
      } catch (error) {
        if (!operational) {
          if (!settled) {
            settled = true;
            rejectListen(error);
          }
          dispose();
          return;
        }
        scheduleReconnect();
        return;
      }
      source = current;
      instanceListener = (event) => {
        if (disposed || source !== current) return;
        let payload: { instance?: unknown };
        try {
          payload = JSON.parse(event.data) as { instance?: unknown };
        } catch {
          return;
        }
        if (typeof payload?.instance !== "string" || payload.instance.length === 0) {
          return;
        }
        settleInstance(payload.instance);
      };
      current.addEventListener(INSTANCE_EVENT, instanceListener);
      current.onmessage = (event) => {
        if (
          disposed ||
          source !== current ||
          !operational ||
          webInstanceMismatch !== null
        ) {
          return;
        }
        let payload: T;
        try {
          payload = JSON.parse(event.data) as T;
        } catch {
          return;
        }
        handler({ payload });
      };
      current.onerror = () => {
        if (disposed || source !== current) return;
        const wasOpen = streamOpen;
        streamOpen = false;
        cleanupSource();
        if (!operational) {
          if (!settled) {
            settled = true;
            rejectListen(new Error("SSE connection failed"));
          }
          dispose();
          return;
        }
        if (wasOpen) {
          hooks?.onDisconnected?.();
        }
        scheduleReconnect();
      };
    }

    activeStops.add(stopForInstanceChange);
    connect();
  });
}

export function listen<T>(
  event: string,
  handler: (event: { payload: T }) => void,
  hooks?: ListenHooks,
): Promise<UnlistenFn> {
  if (isTauri()) {
    return tauriListen<T>(event, handler);
  }
  return webListen<T>(handler, hooks);
}
