import { describe, expect, it, vi } from 'vitest';
import { createEdgeRouteClient } from '../src/edge-route-client.js';

function fakeWorkers() {
  const workers = [];
  const createWorker = () => {
    const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null };
    workers.push(worker);
    return worker;
  };
  return { workers, createWorker };
}

const payload = {
  rectangles: [{ id: 'a', left: 0, right: 10, top: 0, bottom: 10 }],
  edges: [{ id: 'e', from: 'a', to: 'b', element: { notCloneable: () => {} } }],
  options: { clearance: 12 },
};

describe('edge route client', () => {
  it('posts plain edge data and returns the routes', () => {
    const { workers, createWorker } = fakeWorkers();
    const client = createEdgeRouteClient({ createWorker });
    const onRoutes = vi.fn();
    client.request(payload, onRoutes, vi.fn());
    const message = workers[0].postMessage.mock.calls[0][0];
    expect(message.edges).toEqual([{ id: 'e', from: 'a', to: 'b' }]);
    expect(client.busy).toBe(true);
    workers[0].onmessage({ data: { id: message.id, routes: [[{ x: 1, y: 2 }]] } });
    expect(onRoutes).toHaveBeenCalledWith([[{ x: 1, y: 2 }]]);
    expect(client.busy).toBe(false);
  });

  it('replaces a worker that is still routing an older request', () => {
    const { workers, createWorker } = fakeWorkers();
    const client = createEdgeRouteClient({ createWorker });
    const first = vi.fn();
    const second = vi.fn();
    client.request(payload, first, vi.fn());
    const staleId = workers[0].postMessage.mock.calls[0][0].id;
    client.request(payload, second, vi.fn());
    expect(workers[0].terminate).toHaveBeenCalled();
    expect(workers).toHaveLength(2);
    workers[1].onmessage({ data: { id: staleId, routes: [] } });
    expect(second).not.toHaveBeenCalled();
    workers[1].onmessage({ data: { id: workers[1].postMessage.mock.calls[0][0].id, routes: [] } });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith([]);
  });

  it('reports a routing failure to the caller', () => {
    const { workers, createWorker } = fakeWorkers();
    const client = createEdgeRouteClient({ createWorker });
    const onError = vi.fn();
    client.request(payload, vi.fn(), onError);
    const { id } = workers[0].postMessage.mock.calls[0][0];
    workers[0].onmessage({ data: { id, error: 'Cannot route edges without overlap' } });
    expect(onError.mock.calls[0][0].message).toBe('Cannot route edges without overlap');
    expect(client.busy).toBe(false);
  });
});
