// Runs the orthogonal edge router in a worker. Only the newest request
// matters: a newer request replaces a worker that is still routing an old one.
function defaultCreateWorker() {
  return new Worker(new URL('./edge-route-worker.js', import.meta.url), { type: 'module' });
}

export function createEdgeRouteClient({ createWorker = defaultCreateWorker } = {}) {
  let worker = null;
  let active = null;
  let nextId = 0;

  function fail(error) {
    const request = active;
    active = null;
    discardWorker();
    if (!request) throw error;
    request.onError(error);
  }

  function discardWorker() {
    worker?.terminate();
    worker = null;
  }

  function ensureWorker() {
    if (worker) return worker;
    worker = createWorker();
    worker.onmessage = ({ data }) => {
      if (!active || data.id !== active.id) return;
      if (data.error) {
        fail(new Error(data.error));
        return;
      }
      const request = active;
      active = null;
      request.onRoutes(data.routes);
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      fail(new Error(`Edge routing worker failed: ${event.message || 'unknown error'}`));
    };
    return worker;
  }

  return {
    get busy() {
      return Boolean(active);
    },
    request({ rectangles, edges, options }, onRoutes, onError) {
      if (active) discardWorker();
      active = { id: ++nextId, onRoutes, onError };
      ensureWorker().postMessage({
        id: active.id,
        rectangles,
        edges: edges.map(({ id, from, to }) => ({ id, from, to })),
        options,
      });
    },
    cancel() {
      if (active) discardWorker();
      active = null;
    },
    destroy() {
      active = null;
      discardWorker();
    },
  };
}
