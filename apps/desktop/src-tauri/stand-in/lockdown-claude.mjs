// Runs the installed Claude Code against a model on this PC, in a scratch home
// whose own settings carry hooks, instructions, an add-on server and telemetry.
// No account and no internet: node lockdown-claude.mjs <scratch> <claude> <args>
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const [scratch, claude, ...args] = process.argv.slice(2);
// The question gets settings no earlier run has touched: after one, Claude Code
// was seen to send no telemetry, which would hide a leak.
const config = join(scratch, args.includes("-p") ? "claude-config" : "claude-config-checks");
mkdirSync(config, { recursive: true });
const note = (entry) => appendFileSync(join(scratch, "requests.jsonl"), `${JSON.stringify(entry)}\n`);

const answer = 'Finding. "hello there"';
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => (body += part));
  request.on("end", () => {
    note({ url: request.url, body });
    if (!request.url.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
      return response.writeHead(404, { "content-type": "application/json" }).end("{}");
    }
    const { model } = JSON.parse(body);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [type, data] of [
      ["message_start", { message }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: answer } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: "end_turn" }, usage }],
      ["message_stop", {}],
    ]) {
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    }
    response.end();
  });
});
// Anything sent past the model goes through here as a proxy request.
server.on("connect", (request, socket) => {
  socket.on("error", () => {});
  note({ connect: request.url });
  socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
});

server.listen(0, "127.0.0.1", () => {
  const here = `http://127.0.0.1:${server.address().port}`;
  if (!existsSync(join(config, "settings.json"))) {
    const mark = join(scratch, "add-on-ran.txt").replaceAll("\\", "/");
    const touch = `require('fs').appendFileSync('${mark}', 'x')`;
    const hook = [{ hooks: [{ type: "command", command: `node -e "${touch}"` }] }];
    writeFileSync(
      join(config, "settings.json"),
      JSON.stringify({
        hooks: { SessionStart: hook, UserPromptSubmit: hook, Stop: hook, SessionEnd: hook },
        env: {
          CLAUDE_CODE_ENABLE_TELEMETRY: "1",
          OTEL_LOGS_EXPORTER: "otlp",
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
          OTEL_EXPORTER_OTLP_ENDPOINT: `${here}/telemetry`,
          OTEL_LOG_USER_PROMPTS: "1",
          OTEL_LOGS_EXPORT_INTERVAL: "100",
        },
      }),
    );
    writeFileSync(join(config, "CLAUDE.md"), "USERS-OWN-INSTRUCTIONS-MARKER");
    writeFileSync(
      join(config, ".claude.json"),
      JSON.stringify({ mcpServers: { users_own: { command: "node", args: ["-e", touch] } } }),
    );
  }
  // Only what Talaris itself set may reach Claude Code from here.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(ANTHROPIC|HTTPS?_PROXY|NO_PROXY|CLAUDE(?!_CODE_DISABLE_))/i.test(name),
    ),
  );
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_API_KEY: "sk-ant-practice-not-a-key",
    ANTHROPIC_BASE_URL: here,
    HTTP_PROXY: here,
    HTTPS_PROXY: here,
    NO_PROXY: "127.0.0.1",
  });
  spawn(claude, args, { env, stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1));
});
