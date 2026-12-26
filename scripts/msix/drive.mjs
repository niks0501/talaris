// Runs one of the installed app's own commands through the WebView2 debugging
// port, as a click in the window would, and prints the answer as JSON.
//
//   node drive.mjs <command> [<file holding the arguments as JSON>]
import { readFileSync } from "node:fs";

const port = process.env.TALARIS_DEBUG_PORT ?? "9333";
const [command, argsFile] = process.argv.slice(2);
if (!command) throw new Error("Name a command.");

async function pages() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`);
  return (await response.json()).filter((target) => target.type === "page");
}

async function connect(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`Could not reach ${target.url}`));
  });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    waiting.get(message.id)?.(message);
  };
  socket.onclose = () => waiting.forEach((answer) => answer({ closed: true }));
  return {
    send: (method, params = {}) =>
      new Promise((resolve) => {
        const id = ++next;
        waiting.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      }),
    close: () => socket.close(),
  };
}

const open = await pages();
if (!open.length) throw new Error("The app has no window open.");

const args = argsFile ? JSON.parse(readFileSync(argsFile, "utf8").replace(/^\uFEFF/, "")) : {};
const page = await connect(open[0]);
const expression =
  `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})` +
  `.then((value) => JSON.stringify(value ?? null))`;
const { result, closed } = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
page.close();
// hide_panel destroys the window that was asked, so its closing is the answer.
if (closed && command === "hide_panel") {
  console.log("null");
} else if (!result) {
  throw new Error(`The window did not answer ${command}.`);
} else if (result.exceptionDetails) {
  throw new Error(`${command} failed: ${result.exceptionDetails.exception?.value ?? result.exceptionDetails.text}`);
} else {
  console.log(result.result.value);
}
