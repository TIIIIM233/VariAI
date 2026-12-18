/**
 * Background exact edge routing for large graphs.
 *
 * createRouteRequest() owns at most one module worker at a time. start()
 * posts { layout, nodes, textBoxes } to route-worker.mjs and returns true; if
 * no Worker can be created, or construction/posting throws synchronously, it
 * returns false without calling onError so the caller can fall back to a
 * synchronous plan. Results arrive as onResult(routes), asynchronous failures
 * as onError(error). cancel() and every newer start() terminate the previous
 * worker and drop its pending callbacks. Nothing is cached and no routing
 * computation runs on this thread.
 */
const WORKER_URL = new URL("./route-worker.mjs", import.meta.url);

/** Turn a non-array message from the worker into an Error. */
function messageError(data) {
  const detail = data && typeof data === "object" && "error" in data ? data.error : data;
  if (typeof detail === "string" && detail) {
    return new Error(detail);
  }
  const error = new Error(
    detail && typeof detail === "object" && typeof detail.message === "string" && detail.message
      ? detail.message
      : "route worker failed",
  );
  if (detail && typeof detail === "object" && typeof detail.name === "string" && detail.name) {
    error.name = detail.name;
  }
  return error;
}

/** Turn a worker error/messageerror event into an Error. */
function eventError(event, fallback) {
  const cause = event && typeof event === "object" ? event.error : undefined;
  let message = "";
  if (cause && typeof cause === "object" && typeof cause.message === "string") {
    message = cause.message;
  } else if (event && typeof event === "object" && typeof event.message === "string") {
    message = event.message;
  }
  const error = new Error(message || fallback);
  if (cause && typeof cause === "object" && typeof cause.name === "string" && cause.name) {
    error.name = cause.name;
  }
  return error;
}

/**
 * @returns {{
 *   start: (payload: { layout: object, nodes: object, textBoxes: object[] },
 *     onResult: (routes: object[]) => void,
 *     onError: (error: Error) => void) => boolean,
 *   cancel: () => void,
 * }}
 */
export function createRouteRequest() {
  let current = null;

  function detach(worker) {
    try {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
    } catch {
      // A host object may reject writes; termination below still releases it.
    }
  }

  function stop(request) {
    if (current !== request) {
      return;
    }
    current = null;
    detach(request.worker);
    try {
      request.worker.terminate();
    } catch {
      // Termination is best effort; callbacks are already detached.
    }
  }

  function cancel() {
    if (current !== null) {
      stop(current);
    }
  }

  function start(payload, onResult, onError) {
    cancel();
    let WorkerCtor;
    try {
      WorkerCtor = globalThis.Worker;
    } catch {
      return false;
    }
    if (typeof WorkerCtor !== "function") {
      return false;
    }

    let worker;
    try {
      worker = new WorkerCtor(WORKER_URL, { type: "module" });
    } catch {
      return false;
    }
    if (worker === null || (typeof worker !== "object" && typeof worker !== "function")) {
      return false;
    }

    const request = { worker };
    const settle = (callback, value) => {
      if (current !== request) {
        return;
      }
      stop(request);
      if (typeof callback === "function") {
        callback(value);
      }
    };

    try {
      worker.onmessage = (event) => {
        const data = event ? event.data : undefined;
        if (Array.isArray(data)) {
          settle(onResult, data);
        } else {
          settle(onError, messageError(data));
        }
      };
      worker.onerror = (event) => {
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
        settle(onError, eventError(event, "route worker error"));
      };
      worker.onmessageerror = (event) => {
        settle(onError, eventError(event, "route worker message error"));
      };
      current = request;
      worker.postMessage(payload);
    } catch {
      if (current === request) {
        current = null;
        detach(worker);
        try {
          worker.terminate();
        } catch {
          // Ignore termination failures on a worker that never ran.
        }
      }
      return false;
    }
    return true;
  }

  return { start, cancel };
}
