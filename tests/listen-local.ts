import type { Server } from "node:http";
import type { Express } from "express";

/**
 * Starts a test server on a free port of 127.0.0.1, the address the tests call.
 *
 * `app.listen(0)` listens on every address, and the system may give that same port to another
 * suite that listens on 127.0.0.1 only. The other suite's server then answers instead: a 404, a
 * timeout or a broken connection in a test that has nothing wrong.
 */
export async function listenLocal(app: Express): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
    server.once("error", reject);
  });
}
