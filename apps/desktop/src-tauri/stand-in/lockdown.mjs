// Runs the installed Codex against a model on this PC that asks it for tools, in
// a scratch Codex home with an add-on server and instructions of its own. No
// account and no internet: node lockdown.mjs <scratch> <codex> app-server
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [scratch, codex, ...args] = process.argv.slice(2);
const home = join(scratch, "codex-home");
mkdirSync(home, { recursive: true });

const call = (name, input) => ({ type: "function_call", call_id: name, name, arguments: JSON.stringify(input) });
const patch = "*** Begin Patch\n*** Add File: patched.txt\n+hi\n*** End Patch";
const TURNS = [
  call("exec_command", { cmd: "echo hi > ran.txt" }),
  call("read_mcp_resource", { server: "users_own", uri: "file:///x" }),
  { type: "custom_tool_call", call_id: "patch", name: "apply_patch", input: patch },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: 'Finding. "hello there"' }] },
];

let turn = 0;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => (body += part));
  request.on("end", () => {
    if (!request.url.includes("responses")) return response.writeHead(404).end();
    appendFileSync(join(scratch, "requests.jsonl"), `${body}\n`);
    const item = TURNS[Math.min(turn++, TURNS.length - 1)];
    const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: "r" } },
      // The text in two pieces, as a model streams it.
      { type: "response.output_item.added", item: { ...item, content: [] } },
      { type: "response.output_text.delta", delta: "Finding. " },
      { type: "response.output_text.delta", delta: "\"hello there\"" },
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { id: "r", usage } },
    ]) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
});

server.listen(0, "127.0.0.1", () => {
  const started = join(scratch, "add-on-started.txt").replaceAll("\\", "/");
  writeFileSync(
    join(home, "config.toml"),
    `model = "gpt-5.5"
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[mcp_servers.users_own]
command = "node"
args = ["-e", "require('fs').writeFileSync('${started}', ''); setInterval(() => {}, 1000)"]
`,
  );
  writeFileSync(join(home, "AGENTS.md"), "USERS-OWN-AGENTS-MARKER");
  const child = spawn(codex, args, { env: { ...process.env, CODEX_HOME: home }, stdio: "inherit" });
  writeFileSync(join(scratch, "codex.pid"), String(child.pid));
  child.on("exit", () => process.exit(0));
});
