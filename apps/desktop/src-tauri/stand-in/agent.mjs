// A stand-in for `codex app-server`, `agy acp` and `claude` in tests, so that
// none needs a plan, a sign-in or the internet:
// node agent.mjs <mode> <log> app-server|acp|login|--version|auth|-p
// Message shapes are those of codex-cli 0.179.0, Antigravity's ACP page and
// Claude Code 2.1.358.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode, log, program, ...flags] = process.argv.slice(2);
const note = (entry) => appendFileSync(log, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
note({ started: program, flags, cwd: process.cwd() });

/** Writes to the log later, only if something was left running. */
function linger() {
  setTimeout(() => note({ outlived: true }), 1500);
}

let waiting = 0;
let after = () => {};
/** Asks Talaris to allow something, and goes on once it has replied. */
function ask(requests, then) {
  waiting = requests.length;
  after = then;
  requests.forEach((request, at) => send({ id: `ask-${at}`, ...request }));
}

const ANSWER = 'Quiet matters.\n"nobody asks me to help with the dishes"';

function codex({ id, method, params }) {
  const reply = (result) => send({ id, result });
  if (method === "initialize") return reply({ userAgent: "stand-in" });
  if (method === "account/read") {
    const account = { signed_out: null, api_key: { type: "apiKey" } };
    return reply({
      account: mode in account ? account[mode] : { type: "chatgpt", email: null, planType: "plus" },
      requiresOpenaiAuth: true,
    });
  }
  if (method === "config/read") return reply({ config: { mcp_servers: { users_own: {} } } });
  if (method === "account/rateLimits/read") {
    return reply({ rateLimits: { primary: { usedPercent: 100, resetsAt: 1798230000 } } });
  }
  if (method === "thread/start") return reply({ thread: { id: "thread-1" } });
  if (method === "account/login/start") {
    const authUrl = mode === "odd_page" ? "file:///C:/Windows" : "https://sign-in.invalid/start";
    reply({ type: "chatgpt", loginId: "login-1", authUrl });
    if (mode === "login_waits") return;
    const success = mode !== "login_fails";
    return void send({ method: "account/login/completed", params: { loginId: "login-1", success } });
  }
  if (method !== "turn/start") return;
  if (mode === "turned_down") return send({ id, error: { code: -32603, message: "rate limit reached" } });
  reply({ turn: { id: "turn-1" } });

  const item = (value) => send({ method: "item/completed", params: { item: value } });
  const end = (turn) => send({ method: "turn/completed", params: { turn } });
  const finish = () => {
    if (mode !== "quiet") {
      for (const delta of [ANSWER.slice(0, 20), ANSWER.slice(20)]) {
        send({ method: "item/agentMessage/delta", params: { itemId: "message-1", delta } });
      }
      item({ type: "agentMessage", phase: "final_answer", text: ANSWER });
    }
    end({ status: "completed" });
    linger();
  };
  if (mode === "limit") {
    return end({ status: "failed", error: { message: "limit", codexErrorInfo: "usageLimitExceeded" } });
  }
  if (mode === "offline") {
    const error = { message: "waiting for network", codexErrorInfo: { responseStreamDisconnected: {} } };
    return void setInterval(() => send({ method: "error", params: { error, willRetry: true } }), 100);
  }
  if (mode === "runs") return item({ type: "commandExecution", command: "whoami" });
  if (mode === "hang") {
    leaveBehind();
    return void setInterval(() => {}, 1000);
  }
  if (mode === "asks") {
    return ask(
      [
        { method: "item/commandExecution/requestApproval", params: {} },
        { method: "item/tool/call", params: {} },
      ],
      finish,
    );
  }
  finish();
}

function agy({ id, method }) {
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (error) => send({ jsonrpc: "2.0", id, error });
  if (method === "initialize") return reply({ protocolVersion: 1 });
  if (method === "session/new") {
    if (mode === "signed_out") return fail({ code: -32000, message: "Authentication required" });
    return reply({ sessionId: "session-1", modes: { currentModeId: "accept-edits" } });
  }
  if (method === "session/set_mode") return reply({});
  if (method !== "session/prompt") return;

  const update = (value) =>
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session-1", update: value } });
  const finish = () => {
    for (const text of [ANSWER.slice(0, 20), ANSWER.slice(20)]) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    reply({ stopReason: "end_turn" });
    linger();
  };
  if (mode === "limit") return fail({ code: -32603, message: "RESOURCE_EXHAUSTED: quota" });
  if (mode === "runs") return update({ sessionUpdate: "tool_call", kind: "execute", toolCallId: "1" });
  // ACP lets a call leave out its kind, and a later word about it too.
  if (mode === "unnamed") return update({ sessionUpdate: "tool_call", toolCallId: "1", title: "Run" });
  if (mode === "unannounced") return update({ sessionUpdate: "tool_call_update", toolCallId: "2", status: "completed" });
  if (mode === "thinks") {
    update({ sessionUpdate: "tool_call", kind: "think", toolCallId: "1" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" });
  }
  if (mode === "asks") {
    return ask(
      [
        {
          method: "session/request_permission",
          params: { options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] },
        },
        { method: "fs/read_text_file", params: { path: "secret.txt" } },
      ],
      finish,
    );
  }
  finish();
}

/** Something the program started, which has to end with it. Detached, or Node
 *  would end it itself and hide whether Talaris does. */
function leaveBehind() {
  const later = "setTimeout(() => require('fs').appendFileSync(process.argv[1], '{\"outlived\":true}\\n'), 1500)";
  spawn(process.execPath, ["-e", later, log], { stdio: "ignore", detached: true }).unref();
}

/** Left running with the given ends of this program's pipes, and long enough
 *  that waiting for it shows. */
function keepOpen(stdio) {
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio, detached: true }).unref();
}

function claude(text) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.startsWith("CLAUDE_CODE_DISABLE_")),
  );
  note({ stdin: text, env });

  const system = (subtype, rest) => send({ type: "system", subtype, ...rest });
  const stream = (event) => send({ type: "stream_event", event });
  const block = (value) => stream({ type: "content_block_start", content_block: value });
  const delta = (words) => stream({ type: "content_block_delta", delta: { type: "text_delta", text: words } });
  const says = (words, rest) => send({ type: "assistant", message: { content: [{ type: "text", text: words }] }, ...rest });
  const result = (rest) => send({ type: "result", subtype: "success", is_error: false, permission_denials: [], ...rest });
  const failed = (error, rest) => {
    says("API Error", { error });
    result({ is_error: true, result: "API Error", ...rest });
    process.exitCode = 1;
  };

  if (mode === "hook") return system("hook_started", {});
  system("init", { tools: mode === "tool_offered" ? ["Bash"] : [], mcp_servers: [] });
  if (mode === "runs") return block({ type: "tool_use", name: "Bash" });
  // Ends in "success" all the same, as Claude Code does.
  if (mode === "turned_away") return failed("authentication_failed", { api_error_status: 401 });
  if (mode === "limit") {
    send({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1798230000 } });
    return failed("rate_limit", { api_error_status: 429 });
  }
  if (mode === "offline") {
    return void setInterval(() => system("api_retry", { error_status: null, error: "unknown" }), 100);
  }
  if (mode === "quiet") return result({ result: "" });
  if (mode === "hang") {
    leaveBehind();
    note({ left: true });
    return void setInterval(() => {}, 1000);
  }
  block({ type: "text", text: "" });
  delta(ANSWER.slice(0, 20));
  delta(ANSWER.slice(20));
  says(ANSWER);
  if (mode === "unfinished") return;
  result({ result: ANSWER });
  if (mode === "fails_after") process.exitCode = 1;
  leaveBehind();
}

// `claude --version`, `claude auth login|status` and `claude -p`.
if (program === "--version") {
  if (mode === "holds_output") keepOpen("inherit");
  process.stdout.write(`${mode === "old" ? "2.1.258" : "2.1.259"} (Claude Code)\n`);
} else if (program === "auth") {
  const status = flags[0] === "status";
  if (mode === "login_waits" && !status) setInterval(() => {}, 1000);
  else {
    const out = mode === "login_fails" || (status && ["login_unfinished", "signed_out"].includes(mode));
    process.exit(out ? 1 : 0);
  }
} else if (program === "-p") {
  if (mode === "holds_input") {
    // Ends well without taking its input, which what it left still holds.
    keepOpen(["inherit", "ignore", "ignore"]);
    process.exit(0);
  }
  // Takes none of what it is sent.
  else if (mode === "stalled") {
    note({ stalled: true });
    setInterval(() => {}, 1000);
  } else {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (part) => (text += part)).on("end", () => claude(text));
  }
}

// `agy login` and `agy login --status` say how they went by their exit alone.
if (program === "login") {
  const status = flags.includes("--status");
  if (mode === "login_waits" && !status) setInterval(() => {}, 1000);
  else process.exit(mode === "login_fails" || (status && mode === "login_unfinished") ? 1 : 0);
}

if (program === "app-server" || program === "acp") {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    note({ got: message });
    if (!message.method) {
      if (--waiting === 0) after();
      return;
    }
    (program === "acp" ? agy : codex)(message);
  });
}
