// Intent: occupied defaults and a concurrent checkout must not substitute another site's Get page.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import setup from "../scripts/site-servers.ts";

async function checkout(t: TestContext, label: string) {
  const root = mkdtempSync(join(tmpdir(), "site checkout "));
  const cwd = join(root, "apps/site");
  mkdirSync(join(cwd, "public"), { recursive: true });
  for (const path of ["src", "dist/get", "astro.config.mjs", "package.json"]) {
    cpSync(path, join(cwd, path), { recursive: true });
  }
  mkdirSync(join(cwd, "node_modules"));
  for (const path of ["node_modules/astro", "../desktop", "../../assets"]) {
    symlinkSync(resolve(path), join(cwd, path), "junction");
  }
  for (const dir of ["public", "dist"]) writeFileSync(join(cwd, dir, "checkout.txt"), label);
  const child = fork(import.meta.filename, ["owner"], { cwd, execArgv: [] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true });
  });
  const urls: string[] = await Promise.race([
    once(child, "message").then(([message]) => message),
    exited.then(([code]) => { throw new Error(`Site setup exited before readiness: ${code}`); }),
  ]);
  async function verify() {
    const [preview, dev] = urls;
    for (const url of urls) {
      assert.equal(await (await fetch(`${url}/checkout.txt`)).text(), label);
    }
    assert.match(await (await fetch(`${preview}/get/`)).text(), /Get it from Microsoft Store/);
    assert.match(await (await fetch(`${dev}/get/`)).text(), /Not released yet/);
  }
  async function stop(interrupt: boolean) {
    if (interrupt) child.kill();
    else child.send("stop");
    const [code] = await exited;
    if (!interrupt) assert.equal(code, 0);
    for (const url of urls) {
      for (const host of ["127.0.0.1", "::1"]) {
        const socket = createServer().listen(Number(new URL(url).port), host);
        await once(socket, "listening");
        socket.close();
      }
    }
  }
  return { verify, stop };
}

if (process.argv[2] === "owner") {
  const orphaned = () => process.exit(1);
  process.once("disconnect", orphaned);
  const stop = await setup();
  process.send?.([process.env.TALARIS_PREVIEW, process.env.TALARIS_UNAVAILABLE]);
  await once(process, "message");
  await stop();
  process.off("disconnect", orphaned);
  process.disconnect();
} else {
  test("both site modes stay private across checkouts and release their listeners", async t => {
    const sentinels = [];
    for (const port of [4329, 4330]) {
      const sentinel = createServer(socket => socket.destroy()).listen(port, "127.0.0.1");
      try {
        await once(sentinel, "listening");
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EADDRINUSE") continue;
        throw error;
      }
      sentinels.push(sentinel);
      t.after(() => { sentinel.close(); });
    }
    const first = await checkout(t, "main");
    const second = await checkout(t, "feature");
    await first.verify();
    await second.verify();
    await first.stop(true);
    await second.verify();
    await second.stop(false);
    for (const sentinel of sentinels) assert.ok(sentinel.listening);
  });
}
