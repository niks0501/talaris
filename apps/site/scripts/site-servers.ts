import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";

async function verifiedURL(port: number, identity: string) {
  const url = `http://localhost:${port}`;
  const response = await fetch(`${url}/get/`, { redirect: "error", signal: AbortSignal.timeout(30_000) });
  await response.body?.cancel();
  if (!response.ok || response.headers.get("X-Talaris-Instance") !== identity) {
    throw new Error(`Wrong site instance at ${url} (${response.status})`);
  }
  return url;
}

export default async function setup() {
  for (let attempt = 1; ; attempt++) {
    const identity = { preview: randomUUID(), unavailable: randomUUID() };
    // WHY: Both listeners die with Playwright even when interruption skips global teardown.
    const worker = new Worker(new URL("./site-worker.mjs", import.meta.url), {
      workerData: identity,
      stdout: true,
    });
    worker.stdout.pipe(process.stderr, { end: false });
    const stop = async () => {
      await worker.terminate();
      delete process.env.TALARIS_PREVIEW;
      delete process.env.TALARIS_UNAVAILABLE;
    };
    try {
      const [ports] = await once(worker, "message", { signal: AbortSignal.timeout(60_000) });
      process.env.TALARIS_PREVIEW = await verifiedURL(ports.published, identity.preview);
      process.env.TALARIS_UNAVAILABLE = await verifiedURL(ports.unavailable, identity.unavailable);
      return stop;
    } catch (error) {
      await stop();
      if (attempt >= 4 || !(error instanceof Error && /EADDRINUSE|^Port \d+ is already in use$/.test(error.message))) throw error;
    }
  }
}
