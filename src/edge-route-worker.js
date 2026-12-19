// Edge routing takes hundreds of milliseconds on a large song. It runs here so
// the main thread keeps feeding the audio scheduler and painting frames.
import { routeOrthogonalEdges } from './orthogonal-router.js';

self.onmessage = ({ data }) => {
  const { id, rectangles, edges, options } = data;
  try {
    self.postMessage({ id, routes: routeOrthogonalEdges(rectangles, edges, options) });
  } catch (error) {
    self.postMessage({ id, error: error?.message || String(error) });
  }
};
