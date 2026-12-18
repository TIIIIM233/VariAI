/**
 * Module worker entry for background exact edge routing.
 *
 * Receives { layout, nodes, textBoxes }, calls the existing pure planner and
 * posts the resulting routes array back. Failures are posted as a structured
 * error object so the request wrapper can surface them asynchronously. This
 * file runs only inside a worker and reads no DOM globals.
 */
import { planEdgeRoutes } from "./routing.mjs";

self.addEventListener("message", (event) => {
  const { layout, nodes, textBoxes } = event.data ?? {};
  try {
    self.postMessage(planEdgeRoutes(layout, nodes, textBoxes));
  } catch (error) {
    self.postMessage({
      error: {
        name: error && error.name ? String(error.name) : "Error",
        message: error && error.message ? String(error.message) : String(error),
      },
    });
  }
});
