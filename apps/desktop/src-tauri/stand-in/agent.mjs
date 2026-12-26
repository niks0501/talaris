// A stand-in for `codex app-server` and `agy acp` in tests, so that none needs a
// plan, a sign-in or the internet: node agent.mjs <mode> <log> app-server|acp|login
// Message shapes are those of codex-cli 0.179.0 and Antigravity's ACP page.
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
    // Something the program started, which has to end with it. Detached, or Node
    // would end it itself and hide whether Talaris does.
    spawn(process.execPath, ["-e", "setTimeout(() => require('fs').appendFileSync(process.argv[1], '{\"outlived\":true}\\n'), 1500)", log], { stdio: "ignore", detached: true }).unref();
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

// `agy login` and `agy login --status` say how they went by their exit alone.
if (program === "login") {
  const status = flags.includes("--status");
  if (mode === "login_waits" && !status) setInterval(() => {}, 1000);
  else process.exit(mode === "login_fails" || (status && mode === "login_unfinished") ? 1 : 0);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  note({ got: message });
  if (!message.method) {
    if (--waiting === 0) after();
    return;
  }
  (program === "acp" ? agy : codex)(message);
});
