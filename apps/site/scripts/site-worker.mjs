import { once } from "node:events";
import { createServer } from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import { dev, preview } from "astro";

async function listen(unavailable, identity) {
  // WHY: localhost resolves in either order. Hold IPv6 through Astro's strict IPv4 bind,
  // then feed both families into the same HTTP server without reconnecting by port.
  let listener;
  const claim = createServer(socket => {
    if (listener?.listening) listener.emit("connection", socket);
    else socket.destroy();
  });
  claim.listen({ host: "::1", port: 0, ipv6Only: true });
  await once(claim, "listening");
  const { port } = claim.address();
  const config = {
    logLevel: "error",
    server: { host: "127.0.0.1", port, headers: { "X-Talaris-Instance": identity } },
    vite: { server: { strictPort: true, watch: null }, preview: { strictPort: true } },
  };
  if (unavailable) {
    await dev({
      ...config,
      integrations: [{
        name: "test-loopback",
        hooks: { "astro:server:setup": ({ server }) => { listener = server.httpServer; } },
      }],
    });
  } else {
    listener = (await preview(config)).server;
  }
  const actual = listener.address();
  if (actual.address !== config.server.host || actual.port !== port) throw new Error("Unexpected Astro listener");
  listener.once("close", () => { throw new Error("Astro listener closed during Playwright run"); });
  return actual.port;
}

process.env.NODE_ENV = "production";
const published = await listen(false, workerData.preview);
process.env.NODE_ENV = "development";
process.env.TALARIS_NO_STORE = "1";
const unavailable = await listen(true, workerData.unavailable);
parentPort.postMessage({ published, unavailable });
